// agent.js — Claude agent: conversational voice + structured screen output, tools, memory, shopping list.
const fs = require('fs');
const path = require('path');
const Anthropic = require('@anthropic-ai/sdk');
const { data } = require('./data');
const { getWeather, getRoadInfo, getSkiReport } = require('./enrich');
const { getBgCalendar } = require('./bgcal');
const { callCost, spentToday, addSpend, DAILY_BUDGET_USD } = require('./cost');
const spotify = require('./spotify');

// API key: ANTHROPIC_API_KEY env var (Docker/local), or on Lambda an SSM SecureString named by
// ANTHROPIC_API_KEY_PARAM. Fetched once per container on the first Claude call (worker only, so the
// Alexa request path never waits on SSM). A failed fetch is not cached, so the next call retries.
let clientPromise = null;
function getClient() {
  if (!clientPromise) {
    clientPromise = (async () => {
      if (process.env.ANTHROPIC_API_KEY) return new Anthropic();
      const name = process.env.ANTHROPIC_API_KEY_PARAM;
      if (!name) throw new Error('Set ANTHROPIC_API_KEY or ANTHROPIC_API_KEY_PARAM');
      const { SSMClient, GetParameterCommand } = require('@aws-sdk/client-ssm');
      const { Parameter } = await new SSMClient({}).send(new GetParameterCommand({ Name: name, WithDecryption: true }));
      return new Anthropic({ apiKey: Parameter.Value });
    })().catch((e) => { clientPromise = null; throw e; });
  }
  return clientPromise;
}
const MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-5-5';           // search / reasoning / recipes
const FAST_MODEL = process.env.CLAUDE_FAST_MODEL || 'claude-haiku-5-5';   // simple commands
const ROUTING = (process.env.MODEL_ROUTING || 'on') !== 'off';
// Effort: lower = less thinking = faster. Sonnet 5.5 defaults to high, which is slow for voice; medium keeps
// search answers solid. Set CLAUDE_EFFORT=low to go faster, or =high for the old behaviour.
const SMART_EFFORT = process.env.CLAUDE_EFFORT || 'medium';
const FAST_EFFORT = process.env.CLAUDE_FAST_EFFORT || 'low';
const TZ = process.env.TZ_NAME || 'Europe/Sofia';
const MAX_ROUNDS = 8;
const MAX_TOOL_CALLS = 6;              // client tool calls per question; beyond this the model must answer
const HISTORY_TURNS = 20;              // messages kept (10 exchanges)
const HISTORY_FRESH_MS = 6 * 3600e3;   // after 6 h of silence the conversation starts fresh (memory facts stay)

let automations = {};
try { automations = JSON.parse(fs.readFileSync(path.join(__dirname, 'automations.json'), 'utf8')); } catch { /* none */ }
// Skip entries that still hold a placeholder URL, so the agent never offers an action that can't run.
automations = Object.fromEntries(Object.entries(automations).filter(([, a]) => a && a.url && !a.url.includes('REPLACE')));

// ---------------- tools ----------------
const tools = [
  {
    type: 'web_search_20250305',
    name: 'web_search',
    max_uses: 3,
    allowed_callers: ['direct'],
    // Web search rejects some country codes (BG gives 400 "Country code BG is not supported"),
    // so send country only when SEARCH_COUNTRY is set; city and timezone still localize results.
    user_location: {
      type: 'approximate',
      city: process.env.SEARCH_CITY || 'Sofia',
      timezone: TZ,
      ...(process.env.SEARCH_COUNTRY ? { country: process.env.SEARCH_COUNTRY } : {}),
    },
  },
  {
    name: 'get_weather',
    description: 'Weather now and daily forecast from Open-Meteo (structured model data, fast and free). Use it for ALL weather questions instead of web_search. For Bulgarian places it adds the official NIMH warnings for the region (yellow, orange, red), air quality for towns, and sea temperature and waves on the Black Sea coast. For ski resorts (Bansko, Borovets, Pamporovo, Vitosha, Dobrinishte) and peaks (Musala, Vihren, Cherni Vrah, Botev, Malyovitsa, Seven Rila Lakes) it returns mountain-height conditions, freezing level and new snow.',
    input_schema: {
      type: 'object',
      properties: {
        place: { type: 'string', description: 'Town, resort, peak or seaside place, e.g. "Sofia", "Bansko", "Musala", "Sozopol". Default: home (Sofia).' },
        days: { type: 'integer', description: 'Forecast days, 1-7. Default 3.' },
        elevation: { type: 'number', description: 'Optional height in metres for a mountain point (not needed for the listed resorts).' },
      },
    },
  },
  {
    name: 'get_bg_calendar',
    description: 'Bulgarian calendar, computed locally: whether a date is a public holiday or day off (including days moved to Monday), upcoming days off, Orthodox Easter dates, and name days (imen den) for a date or for a first name. Use it for "is Monday a day off", "when is Easter", "who has a name day today", "when is Georgi\'s name day".',
    input_schema: {
      type: 'object',
      properties: {
        date: { type: 'string', description: 'YYYY-MM-DD. Default: today.' },
        name: { type: 'string', description: 'A first name to find the name day for, e.g. "Dimitar".' },
        days: { type: 'integer', description: 'How many days ahead to list days off. Default 60.' },
      },
    },
  },
  {
    name: 'get_road_info',
    description: 'Bulgarian road conditions from local sources: official АПИ road closures, roadworks, reversible lanes and weather warnings (text in Bulgarian), plus live congestion from BGtoll toll cameras (current vs usual speed, every 15 min). With destination: the roads on the way from home (Sofia). Without destination: around a place. Use it for any "how is the road / traffic / roads to X" question. It has no drive times.',
    input_schema: {
      type: 'object',
      properties: {
        destination: { type: 'string', description: 'Where the user is driving to, e.g. "Bansko".' },
        origin: { type: 'string', description: 'Start point. Default: home (Sofia).' },
        area: { type: 'string', description: 'Place to check around, when there is no destination.' },
      },
    },
  },
  {
    name: 'get_ski_report',
    description: 'Live ski report for Bansko, Borovets, Pamporovo or Dobrinishte: resort open or closed, lifts and slopes open, snow depth, report date, plus the resort\'s own live status (Bansko and Borovets: lift and slope lists; Pamporovo: open counts and notice). Vitosha has no live source. Use it for ski conditions, open lifts or runs and reported snow.',
    input_schema: {
      type: 'object',
      properties: { resort: { type: 'string', description: 'Resort name, e.g. "Bansko".' } },
      required: ['resort'],
    },
  },
  {
    name: 'shopping_list',
    description: 'The user\'s shopping list (the only shopping list you have). add/remove take items; list shows it; clear empties it (confirm with the user first).',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'remove', 'list', 'clear'] },
        items: { type: 'array', items: { type: 'string' }, description: 'Item names, e.g. ["chia seeds", "almond milk"]' },
      },
      required: ['action'],
    },
  },
  {
    name: 'memory',
    description: 'Long-term memory about the user across conversations. remember: store a durable fact or preference the user tells you (e.g. "is vegetarian", "partner is called Vicky"). forget: remove facts containing the text. list: show all.',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['remember', 'forget', 'list'] },
        fact: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'start_walkthrough',
    description: 'Start a step-by-step walkthrough (recipe, how-to, exercise). Saves the steps so the user can say "next", "previous" or "repeat" at their own pace, even minutes later. Call it whenever the user wants to be guided step by step.',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'e.g. "Chia seed pudding"' },
        steps: { type: 'array', items: { type: 'string' }, description: 'One action per step, spoken-friendly, 1-2 sentences each.' },
      },
      required: ['title', 'steps'],
    },
  },
];
if (spotify.enabled) tools.push(...spotify.tools);
if (Object.keys(automations).length) {
  tools.push({
    name: 'run_automation',
    description: 'Trigger one of the configured automations (webhooks). Returns HTTP status and body.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', enum: Object.keys(automations) },
        params: { type: 'object', description: 'Optional JSON payload for the webhook.' },
      },
      required: ['name'],
    },
  });
}

const norm = (s) => s.trim().toLowerCase();
// Over the daily budget the agent keeps the free tools (weather, roads, ski reports, lists) but loses the paid web tools.
const WEB_TOOLS = new Set(['web_search']);
const budgetTools = tools.filter((t) => !WEB_TOOLS.has(t.name));
const DATA_TOOLS = new Set(['get_weather', 'get_road_info', 'get_ski_report']);
const READ_ONLY_TOOLS = new Set(['get_weather', 'get_road_info', 'get_ski_report', 'get_bg_calendar']);

async function runTool(userId, name, input) {
  switch (name) {
    case 'get_weather':
      return getWeather(input);

    case 'get_road_info':
      return getRoadInfo(input);

    case 'get_bg_calendar':
      return getBgCalendar(input);

    case 'get_ski_report':
      return getSkiReport(input);

    case 'play_music':
      return spotify.playMusic(input);

    case 'music_control':
      return spotify.musicControl(input);

    case 'spotify_playlist':
      return spotify.playlistTool(input);

    case 'start_walkthrough': {
      const steps = (input.steps || []).map((x) => String(x).trim()).filter(Boolean);
      if (!steps.length) return 'No steps given.';
      await data.put(userId, 'walkthrough', { title: input.title || 'Steps', steps, i: 0, at: Date.now() });
      return `Saved ${steps.length} steps. In your speech: one short intro sentence, then read step 1 exactly, then tell the user to say "Alexa, next" when ready. Do NOT ask another question. The screen will show the step automatically.`;
    }

    case 'shopping_list': {
      let list = (await data.get(userId, 'shopping')) || [];
      const items = (input.items || []).map((s) => s.trim()).filter(Boolean);
      if (input.action === 'add') {
        for (const it of items) if (!list.some((x) => norm(x) === norm(it))) list.push(it);
      } else if (input.action === 'remove') {
        list = list.filter((x) => !items.some((it) => norm(x).includes(norm(it))));
      } else if (input.action === 'clear') {
        list = [];
      }
      if (input.action !== 'list') await data.put(userId, 'shopping', list);
      return list.length ? `Shopping list now (${list.length}): ${list.join(', ')}` : 'Shopping list is empty.';
    }

    case 'memory': {
      let facts = (await data.get(userId, 'memory')) || [];
      if (input.action === 'remember' && input.fact) {
        if (!facts.some((f) => norm(f) === norm(input.fact))) facts.push(input.fact.trim());
        facts = facts.slice(-50);
        await data.put(userId, 'memory', facts);
        return `Remembered. ${facts.length} facts stored.`;
      }
      if (input.action === 'forget' && input.fact) {
        const before = facts.length;
        facts = facts.filter((f) => !norm(f).includes(norm(input.fact)));
        await data.put(userId, 'memory', facts);
        return `Forgot ${before - facts.length} fact(s).`;
      }
      return facts.length ? facts.map((f) => `- ${f}`).join('\n') : 'Nothing remembered yet.';
    }

    case 'run_automation': {
      const a = automations[input.name];
      if (!a) return `Unknown automation: ${input.name}`;
      const method = a.method || 'POST';
      const res = await fetch(a.url, {
        method,
        headers: { 'Content-Type': 'application/json', ...(a.headers || {}) },
        body: method === 'GET' ? undefined : JSON.stringify(input.params || {}),
        signal: AbortSignal.timeout(15000),
      });
      return `HTTP ${res.status}: ${(await res.text()).slice(0, 2000)}`;
    }
  }
  return `Unknown tool: ${name}`;
}

// ---------------- prompt ----------------
// Stable part: identical on every request, so it can be cached together with the tools.
// Nothing that changes per request (time, memory facts, list size) may go in here.
function stableSystemPrompt() {
  const autoList = Object.entries(automations)
    .map(([k, v]) => `- ${k}: ${v.description}${v.confirm ? ' (ask for confirmation first)' : ''}`).join('\n');

  return `You are a friendly, sharp home assistant speaking through an Amazon Echo Show (speaker + touch screen).

HOW TO TALK
- Sound like a person in a real conversation: warm, natural, contractions, no robotic phrasing. Vary your openings; don't start every answer the same way.
- Speech is listened to, not read: short sentences, no lists or symbols, numbers said naturally.
- Write speech the way a person would say it: "minus ten degrees", not "-10°C"; "about thirty centimeters", not "30 cm"; "the resort's website", not "skiresort.com". No URLs, domain names, abbreviations or brackets. Name at most one source, only when it matters. Usually 1 to 4 sentences. Give the gist out loud and put the details on the screen.
- Answer and stop. Don't end with a question or an offer by default. Add one short offer only when the next step is obvious and clearly useful (e.g. adding recipe ingredients to the shopping list).
- When the user asks for something, or says yes to something you offered, do it right away in this same turn: search, then answer. Never ask permission to search, and don't ask for details you can reasonably assume (the user lives near Sofia, Bulgaria).
- Never make up numbers (temperatures, prices, snow depth, times, scores). Get them from a tool in this turn, or say you couldn't find them.
- If sources are thin or disagree, give your best answer with one light caveat. Don't list which sources were stale.
- Your earlier answers in this conversation were based on the tools you used at the time (tool details are not kept; answers marked [searched] came from web_search or a live data tool). Stand by them. Never announce a correction, never say "I need to correct myself", and never say an earlier answer wasn't backed by a search. If new results differ, just give the current figure naturally.
- If the user says goodbye or is clearly done, say a short goodbye and add <end/>.

WHAT YOU CAN DO (and ONLY this)
- get_weather for any weather, forecast, air quality or sea temperature question (never web_search for weather). When it lists an official warning above green, say it in one short clause (for example "there's a yellow warning for wind"). Mention air quality only when asked or when it is poor or worse.
- get_bg_calendar for Bulgarian public holidays, days off, Easter and name days. Say names in their English form.
- get_road_info for traffic and road conditions in Bulgaria. Its official notices are in Bulgarian: translate and summarize them in English, keep only what matters for the drive (closures, reversible lanes, fog, ice, accidents, slow stretches) and skip far-off side roads. It has no drive times: never quote a drive time with traffic; if asked how long, give a rough normal drive time and say traffic can add to it.
- get_ski_report for ski conditions (open lifts and runs, snow depth); say how recent the report is. Add get_weather for the mountain forecast when useful. For other resorts use web_search.
- web_search for anything else current or factual you are not sure about (news, prices, opening hours, road closures and passes, sports, recipes). Use as few searches as you need; one good search is usually enough.
- shopping_list: your own shopping list for the user. Use it whenever they want to add, remove or hear items.
- memory: remember durable facts and preferences the user tells you, and use them.
- start_walkthrough: guide the user step by step (cooking, how-tos). Use it when they say "step by step", "walk me through", "guide me". The user then says "next", "previous" or "repeat" whenever they are ready, which the device handles without you.
- The current date and time are given below; use them directly.
${spotify.enabled ? `- play_music and music_control: Spotify on this Echo ("${spotify.DEVICE_NAME}"). The user's spoken description is often vague or misheard: work out the real title and artist first (your own knowledge, or one web_search when unsure, e.g. "the Bulgarian song from Eurovision 2007"), then call play_music with a precise query. When music starts, say only one short line naming what's playing (e.g. "Here's Molitva by Marija Šerifović."), no question and no offer, and skip the display.
- spotify_playlist: the user's own playlists and Liked Songs. "Add this (song) to my gym playlist" means the song playing now: call add without a query. "Like this song" / "save this song": action like. Confirm in one short line what was added and where. Never create a playlist the user didn't ask for; if none matches, ask first.
` : '- No music service is connected.\n'}${autoList ? `- run_automation with these automations:\n${autoList}` : '- No home automations are configured yet.'}
Never offer or promise an action you have no tool for. If asked for something you can't do, say so briefly and suggest what you can do instead.
Never say you did something unless the tool call succeeded.

OUTPUT FORMAT (always, every answer)
<speech>what you say out loud</speech>
<display>
# Short title
Structured screen version: "- " bullets, "1. " numbered steps, "## " sub-headings, short lines.
</display>
The display is optional for trivial answers (e.g. "done"). For recipes, plans, lists, comparisons and search results ALWAYS include it: ingredients as bullets, steps numbered.
For weather, road and ski answers keep the display to a title and at most six short lines: the user is waiting on a voice answer, and a long screen block makes it late.
Recipes: say the name, cooking time and one tip out loud; full ingredients and steps go on the screen. Then offer to add ingredients to the shopping list.`;
}
const STABLE_SYSTEM = stableSystemPrompt(); // automations.json is read once at cold start

// Volatile part: goes AFTER the cache breakpoint, so changing it never invalidates the cached prefix.
function dynamicSystemPrompt(facts, shoppingCount, overBudget) {
  const now = new Date().toLocaleString('en-GB', { timeZone: TZ, dateStyle: 'full', timeStyle: 'short' });
  return `Current time: ${now} (${TZ}).

WHAT YOU KNOW ABOUT THE USER
${facts.length ? facts.map((f) => `- ${f}`).join('\n') : '- Nothing yet.'}
Shopping list currently has ${shoppingCount} item(s).${overBudget ? `
TODAY'S SPENDING LIMIT IS REACHED: web search is off until tomorrow. Weather, roads, ski reports and lists still work. If the user needs a web search, say briefly that it's paused for today.` : ''}`;
}

// ---------------- model routing ----------------
// Haiku only for plain commands (list, memory, time). Replies like "yes", "sure" or "ok" usually accept an offer
// that needs a search, so they go to the smart model, and so does anything after the assistant asked a question.
// GUESS: keyword rules tuned for how I expect the skill to be used. No extra model call (that would cost latency).
// Order matters: anything that smells like search/reasoning goes to the smart model, even if it also
// mentions the list or the time ("what time does Lidl close" -> smart). Unknown -> smart (safe default).
const SMART_RE = /\b(calendar|appointments?|meetings?|schedule|events?|reminders?|remind me|weather|forecast|warnings?|air quality|holidays?|day off|name ?days?|easter|rain|snow|ski|lifts?|traffic|road|roads|drive|driving|news|price|prices|cost|costs|cheap|open|opens|close|closes|closing|hours|recipe|recipes|cook|bake|ingredients? for|how (do|does|to|long|much|many|can|should)|why|explain|compare|difference|best|recommend|suggest|plan|idea|ideas|step by step|walk me through|guide me|search|look up|find|latest|score|match|translate|who (is|was|won)|when (is|was|does)|where)\b/i;
const FAST_RE = /\b(playlists?|like this|save this song|pause|resume|unpause|skip|next song|next track|previous song|volume|louder|quieter|what('s| is) (playing|this song)|what song|stop the music|shopping|list|add|remove|delete|put|take off|remember|forget|what do you (know|remember)|what time is it|time is it|what('s| is) the (time|date)|today'?s date|what day|turn (on|off)|switch (on|off))\b/i;
const FAST_MAX_WORDS = 14;

function pickRoute(userText, history = []) {
  if (!ROUTING) return 'smart';
  const t = String(userText || '').trim();
  if (SMART_RE.test(t)) return 'smart';
  const last = history[history.length - 1];
  const lastSpeech = last && last.role === 'assistant' ? (/<speech>([\s\S]*?)<\/speech>/i.exec(String(last.content)) || [])[1] || '' : '';
  if (/\?\s*$/.test(lastSpeech)) return 'smart';      // a reply to our question: keep the full model
  if (t.split(/\s+/).length <= FAST_MAX_WORDS && FAST_RE.test(t)) return 'fast';
  return 'smart';
}

// ---------------- output parsing ----------------
function parseAnswer(raw) {
  const sp = /<speech>([\s\S]*?)<\/speech>/i.exec(raw);
  const dp = /<display>([\s\S]*?)<\/display>/i.exec(raw);
  let speech = sp ? sp[1] : raw.replace(/<display>[\s\S]*?<\/display>/i, '').replace(/<[^>]+>/g, '');
  speech = speech.replace(/[*#_`>]/g, '').replace(/\s+/g, ' ').trim() || 'Done.';
  return { speech, display: dp ? dp[1].trim() : null, end: /<end\s*\/>/i.test(raw) };
}

// ---------------- main ----------------
// onSpeech (optional): called once with { speech, music? } as soon as the spoken part of the final answer is
// written, while the screen text is still being generated. The skill falls back to it when time runs out.
async function runAgent(userId, userText, { onSpeech } = {}) {
  const [hist, facts, shopping, spent] = await Promise.all([
    data.get(userId, 'history'), data.get(userId, 'memory'), data.get(userId, 'shopping'), spentToday(),
  ]);
  const history = hist && Date.now() - hist.at < HISTORY_FRESH_MS ? hist.turns : [];
  const overBudget = spent >= DAILY_BUDGET_USD;
  const route = overBudget ? 'fast' : pickRoute(userText, history);
  const turnTools = overBudget ? budgetTools : tools;
  if (overBudget) console.log(`[cost] over daily budget: spent=$${spent.toFixed(3)} budget=$${DAILY_BUDGET_USD}`);
  const model = route === 'fast' ? FAST_MODEL : MODEL;
  const effort = route === 'fast' ? FAST_EFFORT : SMART_EFFORT;
  // Cache order is tools -> system -> messages. Breakpoint 1 (1 h TTL) covers tools + stable system;
  // the top-level cache_control (breakpoint 2) caches the growing conversation inside a tool loop.
  // Caches are per model: Haiku and Sonnet each keep their own copy.
  const system = [
    { type: 'text', text: STABLE_SYSTEM, cache_control: { type: 'ephemeral', ttl: '1h' } },
    { type: 'text', text: dynamicSystemPrompt(facts || [], (shopping || []).length, overBudget) },
  ];
  const messages = [...history, { role: 'user', content: userText }];
  const t0 = Date.now();

  const client = await getClient();
  let raw = '';
  let walkthrough = false;
  let music = false;
  let searched = false;
  let toolCalls = 0;
  const turnCost = { usd: 0, searches: 0, fetches: 0 };
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const params = {
      model, max_tokens: 2000, system, tools: turnTools, messages,
      cache_control: { type: 'ephemeral' },
      ...(effort ? { output_config: { effort } } : {}),
    };
    let resp;
    if (onSpeech && !walkthrough && typeof client.messages.stream === 'function') {
      let sent = false;
      const stream = client.messages.stream(params);
      stream.on('text', (_delta, snapshot) => {
        if (sent || !/<\/speech>/i.test(snapshot)) return;
        sent = true;
        console.log(`[llm] speech_ready round=${round} ms=${Date.now() - t0}`);
        Promise.resolve().then(() => onSpeech({ speech: parseAnswer(snapshot).speech, ...(music ? { music: true } : {}) }))
          .catch((e) => console.warn(`[speech] ${e.message}`));
      });
      resp = await stream.finalMessage();
    } else {
      resp = await client.messages.create(params);
    }
    const u = resp.usage || {};
    console.log(`[llm] route=${route} model=${model} round=${round} stop=${resp.stop_reason} ms=${Date.now() - t0} ` +
      `in=${u.input_tokens} cache_read=${u.cache_read_input_tokens} cache_write=${u.cache_creation_input_tokens} out=${u.output_tokens}`);
    const c = callCost(model, u);
    turnCost.usd += c.usd; turnCost.searches += c.searches; turnCost.fetches += c.fetches;

    if (resp.content.some((b) => ['server_tool_use', 'web_search_tool_result'].includes(b.type))) searched = true;
    if (resp.stop_reason === 'pause_turn') {            // long web search: send it back to continue
      messages.push({ role: 'assistant', content: resp.content });
      continue;
    }
    if (resp.stop_reason === 'tool_use') {
      messages.push({ role: 'assistant', content: resp.content });
      const calls = resp.content.filter((x) => x.type === 'tool_use');   // server tools (web_search) are already resolved
      const runOne = async (b, n) => {
        if (b.name === 'start_walkthrough') walkthrough = true;
        if (DATA_TOOLS.has(b.name)) searched = true;      // live data counts like a search for the [searched] tag
        let out;
        const tTool = Date.now();
        if (n > MAX_TOOL_CALLS) out = 'Tool limit for this question reached. Answer now with what you have.';
        else {
          try { out = await runTool(userId, b.name, b.input || {}); } catch (e) { out = `Tool error: ${e.message}`; }
        }
        if ((['play_music', 'spotify_playlist'].includes(b.name) && /^PLAYING/.test(String(out)))
          || (b.name === 'music_control' && ['resume', 'next', 'previous'].includes((b.input || {}).action) && /^Done/.test(String(out)))) music = true;
        console.log(`[tool] ${b.name}(${JSON.stringify(b.input)}) ms=${Date.now() - tTool} -> ${String(out).slice(0, 200)}`);
        return { type: 'tool_result', tool_use_id: b.id, content: String(out) };
      };
      // Read-only lookups asked for in the same step run side by side (three resort reports: one wait, not three).
      // Anything that changes state (lists, memory, music, automations) keeps the model's order.
      const first = toolCalls + 1;
      toolCalls += calls.length;
      let results;
      if (calls.length > 1 && calls.every((b) => READ_ONLY_TOOLS.has(b.name))) {
        results = await Promise.all(calls.map((b, i) => runOne(b, first + i)));
      } else {
        results = [];
        for (let i = 0; i < calls.length; i++) results.push(await runOne(calls[i], first + i));
      }
      messages.push({ role: 'user', content: results });
      continue;
    }
    raw = resp.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    break;
  }
  if (!raw) raw = '<speech>That took me too many steps. Could you ask it a bit more specifically?</speech>';
  const day = await addSpend(turnCost.usd, turnCost);
  console.log(`[cost] turn usd=${turnCost.usd.toFixed(4)} searches=${turnCost.searches} fetches=${turnCost.fetches} tools=${toolCalls}` +
    `${day ? ` today_usd=${day.usd.toFixed(3)} today_turns=${day.turns}` : ''}`);

  const answer = parseAnswer(raw);
  if (walkthrough) answer.walkthrough = true;
  if (music) answer.music = true;   // the skill closes the session so the reprompt doesn't talk over the music
  // keep a compact text-only history (tool details are not needed for follow-ups)
  const turns = [...history,
    { role: 'user', content: userText },
    { role: 'assistant', content: `${searched ? '[searched] ' : ''}<speech>${answer.speech}</speech>${answer.display ? `\n<display>\n${answer.display}\n</display>` : ''}` },
  ].slice(-HISTORY_TURNS);
  await data.put(userId, 'history', { at: Date.now(), turns });
  return answer;
}

module.exports = { runAgent, parseAnswer, pickRoute };

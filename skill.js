// skill.js — Alexa skill logic, shared by Docker (server.js), Azure Functions and AWS Lambda (lambda.js).
const Alexa = require('ask-sdk-core');
const { store } = require('./jobs');
const { data } = require('./data');

const SKILL_ID = process.env.ALEXA_SKILL_ID; // amzn1.ask.skill.xxxx — rejects requests from other skills
const ALLOWED_USERS = (process.env.ALLOWED_USER_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
const ANSWER_BUDGET_MS = 6500; // Alexa gives the endpoint ~8 s; keep a safety margin
const PENDING_FRESH_MS = 5 * 60e3; // an unanswered job older than this is ignored
// After "this one's taking longer", any short reply ("okay", "yes", "result", "give me the result") collects it.
const RESULT_RE = /\b(result|results|answer|ready|done|finished|tell me|go ahead)\b/i;
const WAIT_SPEECH = 'This one is taking a little longer. Say okay in a few seconds and I will read it out.';
const WAIT_REPROMPT = 'Say okay when you are ready for the answer.';

// ---------- helpers ----------
const userIdOf = (h) => Alexa.getUserId(h.requestEnvelope);
const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Spoken text -> SSML-safe text with pronunciation fixes. Alexa reads the adjective "live" (live webcams,
// live traffic) like the verb ("liv"), so force "laɪv" when a typical noun follows.
const LIVE_ADJ = /\blive(?=\s+(?:web\s?cams?|cams?|cameras?|reports?|traffic|updates?|streams?|feeds?|scores?|coverage|data|maps?|music|shows?|broadcasts?|results?|views?|pictures?|status|conditions|tracking|info|information|news|sports?|games?|matches|events?|concerts?|chat)\b)/gi;
const toSsml = (t) => esc(t).replace(LIVE_ADJ, (w) => `<phoneme alphabet="ipa" ph="laɪv">${w}</phoneme>`);
// Keep in sync with invocationName in interaction-model.json (fallback if the console rejects it: "my agent").
const INVOCATION = process.env.INVOCATION_NAME || 'agent';
// "open agent", "continue with the agent", "back to my agent", or just "agent", said inside an open session.
const LAUNCH_RE = /^(?:(?:open|start|launch|ask|resume|run|use|talk to|continue with|go back to|back to)\s+)?(?:(?:the|my)\s+)?(?:home\s+)?agent$/i;
// Stay-in-agent mode: after an answer the mic listens ~8 s, then the reprompt plays and the mic listens ~8 s
// more. Optional silence at the start of the reprompt stretches that window; during it "Alexa, ..." still reaches the
// agent without the invocation name. Off (0) until tried on a device. SSML allows at most 10 s per break.
const LINGER_S = Math.max(0, Math.min(60, Number(process.env.SESSION_LINGER_S ?? 0) || 0));
const lingerReprompt = (text) => '<break time="10s"/>'.repeat(Math.floor(LINGER_S / 10))
  + (LINGER_S % 10 ? `<break time="${LINGER_S % 10}s"/>` : '') + text;

function aplSupported(h) {
  const ifs = Alexa.getSupportedInterfaces(h.requestEnvelope);
  return !!(ifs && ifs['Alexa.Presentation.APL']);
}

// "# Title / ## sub / - bullet / 1. step" -> title + APL text markup
function displayToApl(display, fallbackTitle) {
  const lines = (display || '').split('\n').map((l) => l.trim());
  let title = fallbackTitle || '';
  const out = [];
  for (const l of lines) {
    if (!l) { if (out.length && out[out.length - 1] !== '') out.push(''); continue; }
    if (/^#\s+/.test(l) && !title) { title = l.replace(/^#\s+/, ''); continue; }
    if (/^#\s+/.test(l)) { title = l.replace(/^#\s+/, ''); continue; }
    if (/^#{2,}\s+/.test(l)) { out.push(`<b>${esc(l.replace(/^#{2,}\s+/, ''))}</b>`); continue; }
    if (/^[-*•]\s+/.test(l)) { out.push(`•  ${esc(l.replace(/^[-*•]\s+/, ''))}`); continue; }
    out.push(esc(l.replace(/\*\*(.+?)\*\*/g, '$1')));
  }
  return { title, body: out.join('<br>').replace(/(<br>){3,}/g, '<br><br>') };
}

function withScreen(h, builder, question, answer) {
  if (!aplSupported(h)) return builder;
  const { title, body } = displayToApl(answer.display || answer.speech, question);
  return builder.addDirective({
    type: 'Alexa.Presentation.APL.RenderDocument',
    token: 'agentAnswer',
    document: {
      type: 'APL',
      version: '2023.3',
      mainTemplate: {
        parameters: ['payload'],
        items: [{
          type: 'Container', width: '100vw', height: '100vh',
          paddingLeft: '5vw', paddingRight: '5vw', paddingTop: '5vh', paddingBottom: '3vh',
          items: [
            { type: 'Text', text: '${payload.d.q}', fontSize: '20dp', color: '#9AA0A6', maxLines: 1 },
            { type: 'Text', text: '${payload.d.title}', fontSize: '34dp', fontWeight: 'bold', paddingTop: '1vh', paddingBottom: '2vh' },
            {
              type: 'ScrollView', grow: 1, shrink: 1,
              item: { type: 'Text', text: '${payload.d.body}', fontSize: '26dp', lineHeight: 1.35 },
            },
          ],
        }],
      },
    },
    datasources: { d: { q: `“${question || ''}”`, title: title || '', body } },
  });
}

const WALK_FRESH_MS = 12 * 3600e3;
const NEXT_HINT = `Say “Alexa, next” · “Alexa, repeat” · “Alexa, previous”. Later: “Alexa, ask ${INVOCATION} for the next step”.`;

function stepScreen(h, builder, w) {
  if (!aplSupported(h)) return builder;
  return builder.addDirective({
    type: 'Alexa.Presentation.APL.RenderDocument',
    token: 'walkthrough',
    document: {
      type: 'APL', version: '2023.3',
      mainTemplate: {
        parameters: ['payload'],
        items: [{
          type: 'Container', width: '100vw', height: '100vh',
          paddingLeft: '6vw', paddingRight: '6vw', paddingTop: '6vh', paddingBottom: '4vh',
          items: [
            { type: 'Text', text: '${payload.d.title}', fontSize: '24dp', color: '#9AA0A6' },
            { type: 'Text', text: '${payload.d.counter}', fontSize: '30dp', fontWeight: 'bold', paddingTop: '1vh' },
            { type: 'ScrollView', grow: 1, shrink: 1, paddingTop: '3vh',
              item: { type: 'Text', text: '${payload.d.step}', fontSize: '40dp', lineHeight: 1.3 } },
            { type: 'Text', text: '${payload.d.hint}', fontSize: '18dp', color: '#9AA0A6' },
          ],
        }],
      },
    },
    datasources: { d: {
      title: w.title, counter: `Step ${w.i + 1} of ${w.steps.length}`,
      step: esc(w.steps[w.i]), hint: w.i + 1 < w.steps.length ? NEXT_HINT : 'Last step. Enjoy!',
    } },
  });
}

// mic closed, step stays on screen; "Alexa, next" works while the card is up, the one-shot phrase works anytime
function stepResponse(h, w, speech) {
  return stepScreen(h, h.responseBuilder, w).speak(toSsml(speech)).getResponse();
}

async function loadWalk(uid) {
  const w = await data.get(uid, 'walkthrough');
  return w && w.steps && Date.now() - w.at < WALK_FRESH_MS ? w : null;
}

async function respond(h, question, answer) {
  if (answer.walkthrough) {
    const w = await loadWalk(userIdOf(h));
    if (w) return stepResponse(h, w, answer.speech);
  }
  // Music just started on Spotify: say the one-liner and close the session, so no APL card covers the
  // Now Playing screen and no "Anything else?" reprompt talks over the music.
  if (answer.music) return h.responseBuilder.speak(toSsml(answer.speech)).withShouldEndSession(true).getResponse();
  const rb = withScreen(h, h.responseBuilder, question, answer).speak(toSsml(answer.speech));
  if (answer.end) return rb.withShouldEndSession(true).getResponse();
  return rb.reprompt(lingerReprompt('Anything else?')).getResponse();
}

// The job started by the last question, if it is recent and nobody has collected the answer yet.
async function pendingJob(uid) {
  const job = await store.get(uid);
  if (!job) return null;
  const started = Number(String(job.jobId || '').split('-')[0]);
  return started && Date.now() - started < PENDING_FRESH_MS ? job : null;
}

// Read out a pending answer, waiting up to the Alexa budget if it is still running.
async function deliverPending(h, uid, job) {
  let answer = job.done ? job.answer : await store.wait(uid, job.jobId, ANSWER_BUDGET_MS);
  if (answer === null || answer === undefined) {
    return h.responseBuilder.speak('Almost there. Say okay again in a moment.').reprompt(WAIT_REPROMPT).getResponse();
  }
  await store.clear(uid);
  return respond(h, job.question, answer);
}

async function progressive(h, speech) {
  // "Let me check…" while the agent works. Purely cosmetic; failures are ignored.
  try {
    const svc = h.serviceClientFactory.getDirectiveServiceClient();
    await svc.enqueue({
      header: { requestId: h.requestEnvelope.request.requestId },
      directive: { type: 'VoicePlayer.Speak', speech },
    });
  } catch (_) { /* not critical */ }
}

// ---------- turn log ----------
// One JSON line per Alexa request in CloudWatch: what Alexa heard, what the skill said back, how long it took.
// Find them with the filter pattern "[turn]". Only the tail of the user and session ids is logged.
const plain = (ssml) => String(ssml || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const clip = (t, n) => (t.length > n ? `${t.slice(0, n)}...` : t);
const tail = (id) => String(id || '').slice(-6);
function logTurn(h, response, err) {
  try {
    const env = h.requestEnvelope;
    const req = env.request;
    const t0 = h.attributesManager.getRequestAttributes().t0;
    const line = {
      type: req.type,
      intent: req.intent ? req.intent.name : undefined,
      heard: req.intent ? Alexa.getSlotValue(env, 'query') || undefined : undefined,
      said: response && response.outputSpeech ? clip(plain(response.outputSpeech.ssml || response.outputSpeech.text), 700) : undefined,
      ends: response ? response.shouldEndSession : undefined,
      ms: t0 ? Date.now() - t0 : undefined,
      user: tail(Alexa.getUserId(env)),
      session: env.session ? tail(env.session.sessionId) : undefined,
      newSession: env.session ? env.session.new || undefined : undefined,
      locale: req.locale,
      reason: req.reason,                       // SessionEndedRequest: USER_INITIATED / EXCEEDED_MAX_REPROMPTS / ERROR
      alexaError: req.error || undefined,       // SessionEndedRequest with reason ERROR: Alexa's own complaint
      error: err ? err.message : undefined,
      userId: err && err.message === 'USER_NOT_ALLOWED' ? Alexa.getUserId(env) : undefined, // full id, to add to AllowedUserIds
    };
    console.log(`[turn] ${JSON.stringify(line)}`);
  } catch (e) { console.warn(`[turn] log failed: ${e.message}`); }
}
const TimerInterceptor = { process(h) { h.attributesManager.getRequestAttributes().t0 = Date.now(); } };
const TurnLogInterceptor = { process(h, response) { logTurn(h, response); } };

// ---------- handlers ----------
const GuardInterceptor = {
  process(h) {
    if (ALLOWED_USERS.length && !ALLOWED_USERS.includes(userIdOf(h))) {
      throw new Error('USER_NOT_ALLOWED');
    }
  },
};

const LaunchHandler = {
  canHandle: (h) => Alexa.getRequestType(h.requestEnvelope) === 'LaunchRequest',
  handle: (h) => h.responseBuilder
    .speak('Hey! What can I do for you?')
    .reprompt('What do you need?')
    .getResponse(),
};

const ChatHandler = {
  canHandle: (h) => Alexa.getRequestType(h.requestEnvelope) === 'IntentRequest'
    && Alexa.getIntentName(h.requestEnvelope) === 'ChatIntent',
  async handle(h) {
    const q = Alexa.getSlotValue(h.requestEnvelope, 'query');
    if (!q) return h.responseBuilder.speak('Sorry, I did not catch that.').reprompt('Say it again?').getResponse();

    // "open agent" / "continue with the agent" said inside an open session arrives here; greet instead of a 5 s agent run
    if (LAUNCH_RE.test(q.trim())) return LaunchHandler.handle(h);
    const uid = userIdOf(h);
    const job = await pendingJob(uid);
    if (job && (q.trim().split(/\s+/).length <= 4 || RESULT_RE.test(q))) return deliverPending(h, uid, job);
    await progressive(h, 'Let me check.');

    const jobId = await store.start(uid, q);
    const answer = await store.wait(uid, jobId, ANSWER_BUDGET_MS);

    if (answer === null) {
      return h.responseBuilder.speak(WAIT_SPEECH).reprompt(WAIT_REPROMPT).getResponse();
    }
    await store.clear(uid);
    return respond(h, q, answer);
  },
};

const ResultHandler = {
  canHandle: (h) => Alexa.getRequestType(h.requestEnvelope) === 'IntentRequest'
    && Alexa.getIntentName(h.requestEnvelope) === 'ResultIntent',
  async handle(h) {
    const uid = userIdOf(h);
    const job = await pendingJob(uid);
    if (!job) return h.responseBuilder.speak('Nothing is pending. What would you like?').reprompt('What next?').getResponse();
    return deliverPending(h, uid, job);
  },
};

const STEP_WORDS = /^(next|next step|go on|continue|i'?m ready|ready|done|previous|previous step|go back|back|repeat|repeat that|again|say that again)$/i;

async function handleStep(h, kind) {
  const uid = userIdOf(h);
  const w = await loadWalk(uid);
  if (!w) {
    return h.responseBuilder.speak('There is no recipe or walkthrough in progress. What would you like to do?')
      .reprompt('What would you like to do?').getResponse();
  }
  if (kind === 'next') {
    if (w.i + 1 >= w.steps.length) {
      await data.put(uid, 'walkthrough', null);
      return h.responseBuilder.speak(`That was the last step of ${esc(w.title)}. Enjoy!`).withShouldEndSession(true).getResponse();
    }
    w.i += 1;
  } else if (kind === 'previous') {
    w.i = Math.max(0, w.i - 1);
  }
  w.at = Date.now();
  await data.put(uid, 'walkthrough', w);
  const last = w.i + 1 === w.steps.length ? ' That is the last step.' : '';
  return stepResponse(h, w, `Step ${w.i + 1}. ${w.steps[w.i]}${last}`);
}

const StepHandler = {
  canHandle(h) {
    if (Alexa.getRequestType(h.requestEnvelope) !== 'IntentRequest') return false;
    const n = Alexa.getIntentName(h.requestEnvelope);
    if (['AMAZON.NextIntent', 'AMAZON.PreviousIntent', 'AMAZON.RepeatIntent'].includes(n)) return true;
    // safety net: the catch-all slot sometimes grabs "next"
    return n === 'ChatIntent' && STEP_WORDS.test((Alexa.getSlotValue(h.requestEnvelope, 'query') || '').trim());
  },
  async handle(h) {
    const n = Alexa.getIntentName(h.requestEnvelope);
    const q = (Alexa.getSlotValue(h.requestEnvelope, 'query') || '').toLowerCase();
    const kind = n === 'AMAZON.PreviousIntent' || /previous|back/.test(q) ? 'previous'
      : n === 'AMAZON.RepeatIntent' || /repeat|again/.test(q) ? 'repeat' : 'next';
    if (n === 'ChatIntent' && !(await loadWalk(userIdOf(h)))) return ChatHandler.handle(h); // no walkthrough: normal chat
    return handleStep(h, kind);
  },
};

const HelpHandler = {
  canHandle: (h) => Alexa.getRequestType(h.requestEnvelope) === 'IntentRequest'
    && Alexa.getIntentName(h.requestEnvelope) === 'AMAZON.HelpIntent',
  handle: (h) => h.responseBuilder
    .speak('Just talk to me normally. For example: give me a chia pudding recipe, add oat milk to my shopping list, or what is happening in the news today.')
    .reprompt('What do you need?').getResponse(),
};

const StopHandler = {
  canHandle: (h) => Alexa.getRequestType(h.requestEnvelope) === 'IntentRequest'
    && ['AMAZON.StopIntent', 'AMAZON.CancelIntent'].includes(Alexa.getIntentName(h.requestEnvelope)),
  handle: (h) => h.responseBuilder.speak('Bye.').withShouldEndSession(true).getResponse(),
};

const FallbackHandler = {
  canHandle: (h) => Alexa.getRequestType(h.requestEnvelope) === 'IntentRequest'
    && Alexa.getIntentName(h.requestEnvelope) === 'AMAZON.FallbackIntent',
  handle: (h) => h.responseBuilder.speak('Sorry, say that again?').reprompt('Say that again?').getResponse(),
};

const SessionEndedHandler = {
  canHandle: (h) => Alexa.getRequestType(h.requestEnvelope) === 'SessionEndedRequest',
  handle: (h) => h.responseBuilder.getResponse(),
};

const ErrorHandler = {
  canHandle: () => true,
  handle(h, err) {
    if (err.message !== 'USER_NOT_ALLOWED') console.error('Skill error:', err.stack || err.message);
    const response = err.message === 'USER_NOT_ALLOWED'
      ? h.responseBuilder.speak('This assistant is private.').withShouldEndSession(true).getResponse()
      : h.responseBuilder.speak('Something went wrong.').reprompt('Try again?').getResponse();
    logTurn(h, response, err); // response interceptors do not run after an error
    return response;
  },
};

// ---------- wiring ----------
const builder = Alexa.SkillBuilders.custom()
  .addRequestInterceptors(TimerInterceptor, GuardInterceptor)
  .addResponseInterceptors(TurnLogInterceptor)
  .addRequestHandlers(LaunchHandler, StepHandler, ChatHandler, ResultHandler, HelpHandler, StopHandler,
    FallbackHandler, SessionEndedHandler)
  .addErrorHandlers(ErrorHandler)
  .withApiClient(new Alexa.DefaultApiClient());
if (SKILL_ID) builder.withSkillId(SKILL_ID);
const skill = builder.create();

module.exports = { skill };

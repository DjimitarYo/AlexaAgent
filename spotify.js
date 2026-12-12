// spotify.js — play music on the Echo through the Spotify Web API (the Echo is a Spotify Connect device).
// Needs Spotify Premium and a Spotify app (Development Mode is fine). One-time login with tools/spotify-spike.js
// on the PC gives a refresh token, kept in an SSM SecureString (SPOTIFY_TOKEN_PARAM) or, for Docker, in
// SPOTIFY_REFRESH_TOKEN. Spotify sometimes rotates the refresh token on refresh: the new one is written back to SSM,
// otherwise the old one stops working (invalid_grant).
const CLIENT_ID = process.env.SPOTIFY_CLIENT_ID || '';
const TOKEN_PARAM = process.env.SPOTIFY_TOKEN_PARAM || '';
const DEVICE_NAME = process.env.SPOTIFY_DEVICE || 'Homie Alexa';
const API = 'https://api.spotify.com/v1';
const TIMEOUT_MS = 6000;

const enabled = !!(CLIENT_ID && (TOKEN_PARAM || process.env.SPOTIFY_REFRESH_TOKEN));

let ssm = null;
const ssmClient = () => {
  if (!ssm) { const { SSMClient } = require('@aws-sdk/client-ssm'); ssm = new SSMClient({}); }
  return ssm;
};

async function readRefreshToken() {
  if (!TOKEN_PARAM) return process.env.SPOTIFY_REFRESH_TOKEN;
  const { GetParameterCommand } = require('@aws-sdk/client-ssm');
  const { Parameter } = await ssmClient().send(new GetParameterCommand({ Name: TOKEN_PARAM, WithDecryption: true }));
  return Parameter.Value.trim();
}

async function saveRefreshToken(value) {
  if (!TOKEN_PARAM) { process.env.SPOTIFY_REFRESH_TOKEN = value; return; }
  const { PutParameterCommand } = require('@aws-sdk/client-ssm');
  await ssmClient().send(new PutParameterCommand({ Name: TOKEN_PARAM, Value: value, Type: 'SecureString', Overwrite: true }));
}

// Access token cached per container (valid 1 h). Concurrent callers share one refresh.
let access = { token: null, exp: 0 };
let refreshing = null;

async function refreshOnce(refreshToken) {
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: CLIENT_ID }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, body };
}

async function accessToken() {
  if (access.token && Date.now() < access.exp) return access.token;
  if (!refreshing) {
    refreshing = (async () => {
      let rt = await readRefreshToken();
      let r = await refreshOnce(rt);
      // Another container may have just rotated the token: re-read it once and retry.
      if (!r.ok && r.body.error === 'invalid_grant' && TOKEN_PARAM) {
        const again = await readRefreshToken();
        if (again !== rt) { rt = again; r = await refreshOnce(rt); }
      }
      if (!r.ok) throw new Error(`Spotify login failed (${r.status} ${r.body.error || ''}). Re-run the login (RUNBOOK §4d).`);
      if (r.body.refresh_token && r.body.refresh_token !== rt) {
        await saveRefreshToken(r.body.refresh_token);
        console.log('[spotify] refresh token rotated and saved');
      }
      access = { token: r.body.access_token, exp: Date.now() + (r.body.expires_in - 120) * 1000 };
      return access.token;
    })().finally(() => { refreshing = null; });
  }
  return refreshing;
}

async function api(method, path, body) {
  const t0 = Date.now();
  const res = await fetch(API + path, {
    method,
    headers: { Authorization: `Bearer ${await accessToken()}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  console.log(`[api] spotify ${method} ${path.split('?')[0]} HTTP ${res.status} ms=${Date.now() - t0}`);
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
  return { status: res.status, body: json };
}

const errText = (r) => {
  const m = (r.body && r.body.error && (r.body.error.message || r.body.error)) || `HTTP ${r.status}`;
  // A token from before the playlist feature lacks the playlist scopes.
  return /scope/i.test(String(m)) ? `${m}. The Spotify login is missing a permission: redo the login (RUNBOOK §4d).` : m;
};

async function findDevice() {
  const r = await api('GET', '/me/player/devices');
  if (r.status !== 200) throw new Error(`could not list Spotify devices: ${errText(r)}`);
  const list = r.body.devices || [];
  const want = DEVICE_NAME.toLowerCase();
  const dev = list.find((d) => d.name.toLowerCase() === want) || list.find((d) => d.name.toLowerCase().includes(want));
  return { dev, list };
}

const describe = (it) => it && `${it.name}${it.artists ? ` by ${it.artists.map((a) => a.name).join(', ')}` : ''}${it.owner ? ` (playlist by ${it.owner.display_name})` : ''}`;

// "play X": search (Development Mode returns at most 10 results), play the top hit on the Echo.
async function playMusic({ query, type = 'track', shuffle } = {}) {
  if (!query) return 'No query given.';
  if (!['track', 'album', 'artist', 'playlist'].includes(type)) type = 'track';
  const { dev, list } = await findDevice();
  if (!dev) {
    return `The Echo ("${DEVICE_NAME}") is not visible to Spotify right now (visible: ${list.map((d) => d.name).join(', ') || 'none'}). ` +
      'Tell the user to say "Alexa, play Spotify" once to wake it, then ask again.';
  }
  const s = await api('GET', `/search?${new URLSearchParams({ q: query, type, limit: '5' })}`);
  if (s.status !== 200) return `Spotify search failed: ${errText(s)}`;
  const items = ((s.body[`${type}s`] || {}).items || []).filter(Boolean);
  if (!items.length) return `No ${type} found on Spotify for "${query}". Try a different spelling or a broader query.`;
  const top = items[0];
  if (shuffle !== undefined) await api('PUT', `/me/player/shuffle?state=${!!shuffle}&device_id=${encodeURIComponent(dev.id)}`);
  const body = type === 'track' ? { uris: [top.uri] } : { context_uri: top.uri };
  const p = await api('PUT', `/me/player/play?device_id=${encodeURIComponent(dev.id)}`, body);
  if (p.status !== 204 && p.status !== 200) return `Spotify could not start playback: ${errText(p)}`;
  const others = items.slice(1, 4).map(describe).join('; ');
  return `PLAYING ${type}: ${describe(top)} on ${dev.name}.${others ? ` Other matches: ${others}.` : ''} ` +
    'If this is clearly not what the user meant, call play_music again with a better query.';
}

async function musicControl({ action, value, query } = {}) {
  if (action === 'now_playing') {
    const r = await api('GET', '/me/player');
    if (r.status === 204 || !r.body) return 'Nothing is playing on Spotify.';
    if (r.status !== 200) return `Spotify error: ${errText(r)}`;
    const it = r.body.item;
    return `${r.body.is_playing ? 'Playing' : 'Paused'}: ${describe(it) || 'unknown'} on ${r.body.device && r.body.device.name}` +
      `${it && it.album ? `, album ${it.album.name}` : ''}. Volume ${r.body.device && r.body.device.volume_percent}%.`;
  }
  const { dev } = await findDevice();
  const q = dev ? `device_id=${encodeURIComponent(dev.id)}` : '';
  let r;
  switch (action) {
    case 'pause': r = await api('PUT', `/me/player/pause?${q}`); break;
    case 'resume': r = await api('PUT', `/me/player/play?${q}`); break;
    case 'next': r = await api('POST', `/me/player/next?${q}`); break;
    case 'previous': r = await api('POST', `/me/player/previous?${q}`); break;
    case 'volume_up':
    case 'volume_down': {
      const cur = await api('GET', '/me/player');
      const now = cur.status === 200 && cur.body && cur.body.device ? cur.body.device.volume_percent : null;
      if (now === null || now === undefined) return 'Could not read the current volume (nothing playing?).';
      const step = Number(value) > 0 ? Number(value) : 15;
      value = Math.max(0, Math.min(100, now + (action === 'volume_up' ? step : -step)));
      r = await api('PUT', `/me/player/volume?volume_percent=${value}&${q}`); break;
    }
    case 'volume': {
      const v = Math.max(0, Math.min(100, Math.round(Number(value))));
      if (!Number.isFinite(v)) return 'Give a volume from 0 to 100.';
      value = v;
      r = await api('PUT', `/me/player/volume?volume_percent=${v}&${q}`); break;
    }
    case 'queue': {
      if (!query) return 'No song given to queue.';
      const s = await api('GET', `/search?${new URLSearchParams({ q: query, type: 'track', limit: '3' })}`);
      const top = s.status === 200 && ((s.body.tracks || {}).items || []).filter(Boolean)[0];
      if (!top) return `No track found for "${query}".`;
      r = await api('POST', `/me/player/queue?uri=${encodeURIComponent(top.uri)}&${q}`);
      if (r.status < 300) return `Queued ${describe(top)}.`;
      break;
    }
    default: return `Unknown action: ${action}`;
  }
  if (r.status < 300) return `Done: ${action}${action.startsWith('volume') ? ` (now ${value}%)` : ''}.`;
  if (r.status === 404) return 'No active Spotify playback on the Echo. Start something with play_music first.';
  return `Spotify error: ${errText(r)}`;
}

// ---------- playlists and Liked Songs ----------
// Needs scopes playlist-read-private playlist-modify-private playlist-modify-public user-library-modify (new login).
const normName = (t) => String(t || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/\b(my|the|playlist|list)\b/g, ' ').replace(/[^a-z0-9Ѐ-ӿ]+/g, ' ').trim();

async function myPlaylists() {
  const out = [];
  for (let offset = 0; offset < 200; offset += 50) {
    const r = await api('GET', `/me/playlists?limit=50&offset=${offset}`);
    if (r.status !== 200) throw new Error(`could not list playlists: ${errText(r)}`);
    out.push(...(r.body.items || []).filter(Boolean));
    if (!r.body.next) break;
  }
  return { list: out };
}

// Exact name, then contains, then all words present. Only playlists the user owns can be changed.
function matchPlaylist(list, name) {
  const want = normName(name);
  if (!want) return { hit: null, close: [] };
  const n = (p) => normName(p.name);
  const exact = list.filter((p) => n(p) === want);
  if (exact.length) return { hit: exact[0], close: exact.slice(1) };
  const contains = list.filter((p) => n(p).includes(want) || (n(p) && want.includes(n(p))));
  if (contains.length === 1) return { hit: contains[0], close: [] };
  const words = want.split(' ');
  const allWords = list.filter((p) => words.every((w) => n(p).includes(w)));
  if (allWords.length === 1) return { hit: allWords[0], close: [] };
  return { hit: null, close: (contains.length ? contains : allWords).slice(0, 5) };
}

async function currentTrack() {
  const r = await api('GET', '/me/player');
  return r.status === 200 && r.body && r.body.item && r.body.item.uri ? r.body.item : null;
}

async function trackFor(query) {
  if (!query) return currentTrack();
  const s = await api('GET', `/search?${new URLSearchParams({ q: query, type: 'track', limit: '3' })}`);
  return s.status === 200 ? ((s.body.tracks || {}).items || []).filter(Boolean)[0] || null : null;
}

async function createPlaylist(name, isPublic) {
  const r = await api('POST', '/me/playlists', { name, public: !!isPublic, description: 'Made by voice with Home Agent' });
  if (r.status !== 201 && r.status !== 200) throw new Error(`could not create playlist: ${errText(r)}`);
  return r.body;
}

async function playlistTool({ action, playlist, query, create_if_missing: createIfMissing, public: isPublic } = {}) {
  if (action === 'list') {
    const { list } = await myPlaylists();
    return list.length ? `Your playlists (${list.length}): ${list.map((p) => p.name).join('; ')}` : 'You have no playlists yet.';
  }
  if (action === 'like') {
    const t = await trackFor(query);
    if (!t) return query ? `No track found for "${query}".` : 'Nothing is playing, so there is no song to like.';
    const r = await api('PUT', `/me/library?uris=${encodeURIComponent(t.uri)}`);
    return r.status < 300 ? `Saved ${describe(t)} to Liked Songs.` : `Could not save to Liked Songs: ${errText(r)}`;
  }
  if (!playlist) return 'Which playlist? Give its name.';
  if (action === 'create') {
    const p = await createPlaylist(playlist, isPublic);
    return `Created ${isPublic ? 'public' : 'private'} playlist "${p.name}".`;
  }
  const { list } = await myPlaylists();
  let { hit, close } = matchPlaylist(list, playlist);
  if (action === 'play') {
    if (!hit) return close.length ? `Several playlists match "${playlist}": ${close.map((p) => p.name).join('; ')}. Ask which one.`
      : `No playlist of yours is called "${playlist}". (For public playlists use play_music with type playlist.)`;
    const { dev } = await findDevice();
    if (!dev) return `The Echo ("${DEVICE_NAME}") is not visible to Spotify right now.`;
    const r = await api('PUT', `/me/player/play?device_id=${encodeURIComponent(dev.id)}`, { context_uri: hit.uri });
    return r.status < 300 ? `PLAYING playlist: ${hit.name} on ${dev.name}.` : `Spotify could not start playback: ${errText(r)}`;
  }
  if (action === 'add') {
    const t = await trackFor(query);
    if (!t) return query ? `No track found for "${query}".` : 'Nothing is playing, so there is no song to add. Ask which song.';
    let created = false;
    if (!hit) {
      if (close.length) return `Several playlists match "${playlist}": ${close.map((p) => p.name).join('; ')}. Ask which one.`;
      if (!createIfMissing) return `No playlist called "${playlist}". Ask the user whether to create it (then call again with create_if_missing true).`;
      hit = await createPlaylist(playlist, isPublic);
      created = true;
    }
    const r = await api('POST', `/playlists/${encodeURIComponent(hit.id)}/items`, { uris: [t.uri] });
    if (r.status === 403 && !/scope/i.test(errText(r))) return `Spotify refused: "${hit.name}" is probably not your own playlist, so it can't be changed.`;
    if (r.status >= 300) return `Could not add to "${hit.name}": ${errText(r)}`;
    return `${created ? `Created playlist "${hit.name}" and added` : 'Added'} ${describe(t)} to "${hit.name}".`;
  }
  return `Unknown action: ${action}`;
}

const tools = [
  {
    name: 'play_music',
    description: 'Play music on the Echo through Spotify. Spotify search is literal, so first work out the exact title and artist ' +
      'from the user\'s description (from your knowledge, or one web_search if unsure), then search precisely, e.g. ' +
      'query "track:Molitva artist:Marija Serifovic". For an artist use type artist; for a mood or genre use type playlist ' +
      '(e.g. "chill jazz"). Plays the top result immediately.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Precise Spotify search query. Field filters allowed: track:, artist:, album:, year:.' },
        type: { type: 'string', enum: ['track', 'album', 'artist', 'playlist'], description: 'Default track.' },
        shuffle: { type: 'boolean', description: 'Optional: shuffle on/off (useful for artists and playlists).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'music_control',
    description: 'Control Spotify on the Echo: pause, resume, next, previous, volume (set to value 0-100), volume_up / volume_down (value = step, default 15), queue (query = song to add next), now_playing (what is playing).',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['pause', 'resume', 'next', 'previous', 'volume', 'volume_up', 'volume_down', 'queue', 'now_playing'] },
        value: { type: 'number', description: 'Volume percent for action volume, or step for volume_up/volume_down.' },
        query: { type: 'string', description: 'Song to queue for action queue.' },
      },
      required: ['action'],
    },
  },
  {
    name: 'spotify_playlist',
    description: 'The user\'s own Spotify playlists and Liked Songs. add: add a song to a playlist (no query = the song playing now; ' +
      'query = a precise search like "track:Molitva artist:Marija Serifovic"). create: new playlist (private unless public is true). ' +
      'play: play one of the user\'s own playlists on the Echo. list: their playlist names. like: save a song (default: the one playing) to Liked Songs. ' +
      'Playlist names are matched loosely ("gym" finds "Gym 2026"); if several match or none exists, the result says so: ask the user, and only ' +
      'create a missing playlist after they agree (create_if_missing true).',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'create', 'play', 'list', 'like'] },
        playlist: { type: 'string', description: 'Playlist name as the user said it.' },
        query: { type: 'string', description: 'Song to add or like; omit for the song playing now.' },
        create_if_missing: { type: 'boolean', description: 'For add: create the playlist if none matches (only after the user agreed).' },
        public: { type: 'boolean', description: 'For create: make it public. Default private.' },
      },
      required: ['action'],
    },
  },
];

module.exports = { enabled, tools, playMusic, musicControl, playlistTool, matchPlaylist, DEVICE_NAME };

// enrich.js — structured data tools: weather (Open-Meteo), Bulgarian road info (АПИ + BGtoll) and ski reports
// (banskoski.com + skiresort.com), with a small cache.
// Plain fetch, no SDKs. Results are short text summaries, so they cost few tokens in the conversation.
const { data } = require('./data');

const TZ = process.env.TZ_NAME || 'Europe/Sofia';
const HOME_PLACE = process.env.HOME_PLACE || 'Sofia';
const HTTP_TIMEOUT_MS = 5000;

// ---------------- cache ----------------
// In-memory per container, plus DynamoDB (shared pseudo-user "_cache") so cold starts and the
// Alexa/worker split still hit it. Keeps repeat questions free and inside the API free tiers.
const mem = new Map();
const CACHE_USER = '_cache';

async function cached(key, ttlMs, fn, { force = false } = {}) {   // force: skip the read, fetch and store (scheduled refresh)
  const now = Date.now();
  const m = mem.get(key);
  if (!force && m && now - m.at < ttlMs) return m.v;
  if (!force) {
    try {
      const d = await data.get(CACHE_USER, key);
      if (d && now - d.at < ttlMs) { mem.set(key, d); return d.v; }
    } catch (e) { console.warn(`[cache] read ${key}: ${e.message}`); }
  }
  const v = await fn();
  const entry = { at: now, v };
  mem.set(key, entry);
  if (mem.size > 200) mem.delete(mem.keys().next().value);
  try { await data.put(CACHE_USER, key, entry); } catch (e) { console.warn(`[cache] write ${key}: ${e.message}`); }
  return v;
}

const UA = 'home-agent/1.0 (personal Alexa skill; low volume, cached)';

async function getText(url, label, timeoutMs = HTTP_TIMEOUT_MS, { anyStatus = false } = {}) {
  const t0 = Date.now();
  let res; let body;
  try {
    res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html,application/json' }, signal: AbortSignal.timeout(timeoutMs) });
    body = await res.text();
  } catch (e) {
    // name/cause tell timeout (TimeoutError) from refused or reset connections (cause.code ECONNRESET, ENOTFOUND, ...)
    const why = [e.name, e.cause && (e.cause.code || e.cause.message), e.message].filter(Boolean).join(' ');
    console.warn(`[api] ${label} FAILED ${why} ms=${Date.now() - t0}`);
    throw e;
  }
  console.log(`[api] ${label} HTTP ${res.status} bytes=${body.length} ms=${Date.now() - t0}`);
  if (!res.ok && !anyStatus) throw new Error(`${label} HTTP ${res.status}`);
  return body;
}
const getJson = async (url, label, timeoutMs) => JSON.parse(await getText(url, label, timeoutMs));
const FEED_TIMEOUT_MS = 9000;   // the road feeds are 0.7-0.9 MB; the worker has time, Alexa is already told "let me check"

// Big shared feeds (hundreds of KB) are kept only in memory, never in DynamoDB (400 KB item limit).
const rawMem = new Map();
async function memCached(key, ttlMs, fn) {
  const m = rawMem.get(key);
  if (m && Date.now() - m.at < ttlMs) return m.v;
  const v = await fn();
  rawMem.set(key, { at: Date.now(), v });
  return v;
}

// ---------------- places ----------------
// Ski resorts: base and top lift heights so one call gives valley and summit weather.
// Coordinates are approximate resort centres; heights from the resorts' published ranges.
const RESORTS = {
  bansko:     { name: 'Bansko',          lat: 41.80, lon: 23.45, base: 990,  top: 2530, region: 'Благоевград' },
  borovets:   { name: 'Borovets',        lat: 42.25, lon: 23.58, base: 1350, top: 2560, region: 'София' },
  pamporovo:  { name: 'Pamporovo',       lat: 41.64, lon: 24.69, base: 1450, top: 1926, region: 'Смолян' },
  vitosha:    { name: 'Vitosha (Aleko)', lat: 42.58, lon: 23.29, base: 1500, top: 2290, region: 'София (столица)' },
  dobrinishte:{ name: 'Dobrinishte',     lat: 41.79, lon: 23.53, base: 1100, top: 2200, region: 'Благоевград' },
};
// Peaks and high huts hikers ask about: one point at summit height (approximate coordinates, published heights).
const PEAKS = {
  musala:           { name: 'Musala peak',          lat: 42.179, lon: 23.585, top: 2925, region: 'София' },
  vihren:           { name: 'Vihren peak',          lat: 41.767, lon: 23.399, top: 2914, region: 'Благоевград' },
  'cherni vrah':    { name: 'Cherni Vrah (Vitosha)', lat: 42.563, lon: 23.278, top: 2290, region: 'София (столица)' },
  botev:            { name: 'Botev peak',           lat: 42.717, lon: 24.917, top: 2376, region: 'Пловдив' },
  malyovitsa:       { name: 'Malyovitsa peak',      lat: 42.171, lon: 23.367, top: 2729, region: 'София' },
  'seven rila lakes': { name: 'Seven Rila Lakes',   lat: 42.203, lon: 23.320, top: 2300, region: 'Кюстендил' },
};
const PEAK_ALIASES = { 'мусала': 'musala', 'вихрен': 'vihren', 'черни връх': 'cherni vrah', 'cherni vruh': 'cherni vrah', 'black peak': 'cherni vrah',
  'ботев': 'botev', 'мальовица': 'malyovitsa', 'maliovitsa': 'malyovitsa', 'rila lakes': 'seven rila lakes', 'седемте рилски езера': 'seven rila lakes' };
function findPeak(place) {
  const p = String(place || '').toLowerCase();
  const has = (k) => (/^[a-z ]+$/.test(k) ? new RegExp(`\\b${k}\\b`).test(p) : p.includes(k));   // "botev" must not match Botevgrad
  for (const [k, r] of Object.entries(PEAKS)) if (has(k)) return r;
  for (const [alias, k] of Object.entries(PEAK_ALIASES)) if (has(alias)) return PEAKS[k];
  return null;
}
// Black Sea coast: places that also get sea temperature and waves.
const COAST_RE = /\b(varna|burgas|bourgas|sozopol|nes+ebar|sunny beach|golden sands|balchik|pomorie|primorsko|tsarevo|ahtopol|obzor|byala|sinemorets|kavarna|shabla|albena|kiten|lozenets|sveti vlas|black sea|seaside|coast)\b|варна|бургас|созопол|несебър|слънчев бряг|златни пясъци|балчик|поморие|приморско|царево|ахтопол|обзор|синеморец|каварна|шабла|албена|китен|черно море|морето/i;
const RESORT_ALIASES = { aleko: 'vitosha', 'банско': 'bansko', 'боровец': 'borovets', 'пампорово': 'pamporovo', 'витоша': 'vitosha' };

function findResort(place) {
  const p = String(place || '').toLowerCase();
  for (const [k, r] of Object.entries(RESORTS)) if (p.includes(k)) return r;
  for (const [alias, k] of Object.entries(RESORT_ALIASES)) if (p.includes(alias)) return RESORTS[k];
  return null;
}

// Open-Meteo geocoding (free, no key). Prefers Bulgarian matches, falls back to worldwide.
async function geocode(place) {
  const q = String(place || '').trim();
  if (!q) throw new Error('No place given');
  const pk = findPeak(q);
  if (pk) return { name: pk.name, lat: pk.lat, lon: pk.lon, peak: pk, region: pk.region };
  const r = findResort(q);
  if (r) return { name: r.name, lat: r.lat, lon: r.lon, resort: r, region: r.region };
  return cached(`geo:${q.toLowerCase()}`, 30 * 86400e3, async () => {
    const base = `https://geocoding-api.open-meteo.com/v1/search?count=1&language=en&format=json&name=${encodeURIComponent(q)}`;
    let j = await getJson(`${base}&countryCode=BG`, 'geocode');
    if (!j.results || !j.results.length) j = await getJson(base, 'geocode');
    const g = j.results && j.results[0];
    if (!g) throw new Error(`Place not found: ${q}`);
    const parts = [g.name, g.admin1 !== g.name ? g.admin1 : null, g.country_code !== 'BG' ? g.country : null];
    return { name: parts.filter(Boolean).join(', '), lat: g.latitude, lon: g.longitude, admin1: g.admin1 || '' };
  });
}

// ---------------- weather ----------------
const WMO = {
  0: 'clear', 1: 'mainly clear', 2: 'partly cloudy', 3: 'overcast', 45: 'fog', 48: 'freezing fog',
  51: 'light drizzle', 53: 'drizzle', 55: 'heavy drizzle', 56: 'freezing drizzle', 57: 'freezing drizzle',
  61: 'light rain', 63: 'rain', 65: 'heavy rain', 66: 'freezing rain', 67: 'freezing rain',
  71: 'light snow', 73: 'snow', 75: 'heavy snow', 77: 'snow grains',
  80: 'rain showers', 81: 'rain showers', 82: 'violent rain showers', 85: 'snow showers', 86: 'heavy snow showers',
  95: 'thunderstorm', 96: 'thunderstorm with hail', 99: 'thunderstorm with hail',
};
const wmo = (c) => WMO[c] || `code ${c}`;
const r0 = (x) => (x === null || x === undefined ? '?' : Math.round(x));
const r1 = (x) => (x === null || x === undefined ? '?' : Math.round(x * 10) / 10);

const CURRENT = 'temperature_2m,apparent_temperature,weather_code,wind_speed_10m,wind_gusts_10m,precipitation';
const DAILY = 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,snowfall_sum,wind_gusts_10m_max';
const MOUNTAIN_HOURLY = 'snow_depth,freezing_level_height';

function forecastUrl(points, days, withMountain) {
  const q = new URLSearchParams({
    latitude: points.map((p) => p.lat).join(','),
    longitude: points.map((p) => p.lon).join(','),
    current: CURRENT, daily: DAILY, timezone: TZ, forecast_days: String(days),
  });
  if (points.some((p) => p.elevation !== undefined)) q.set('elevation', points.map((p) => p.elevation ?? 'nan').join(','));
  if (withMountain) { q.set('hourly', MOUNTAIN_HOURLY); q.set('forecast_hours', '1'); }
  return `https://api.open-meteo.com/v1/forecast?${q}`;
}

function summarizeLocation(label, j) {
  const c = j.current || {};
  const lines = [`${label}${j.elevation !== undefined ? ` (${r0(j.elevation)} m)` : ''}:`,
    `  now ${r0(c.temperature_2m)}°C (feels ${r0(c.apparent_temperature)}°C), ${wmo(c.weather_code)}, wind ${r0(c.wind_speed_10m)} km/h gusts ${r0(c.wind_gusts_10m)} km/h`];
  if (j.hourly && j.hourly.snow_depth) {
    const sd = j.hourly.snow_depth[0];
    const fl = j.hourly.freezing_level_height && j.hourly.freezing_level_height[0];
    lines.push(`  model snow depth ${sd === null || sd === undefined ? '?' : r0(sd * 100)} cm (a model estimate, not the resort report), freezing level ${r0(fl)} m`);
  }
  const d = j.daily || {};
  (d.time || []).forEach((day, i) => {
    const snow = d.snowfall_sum && d.snowfall_sum[i] ? `, snow ${r1(d.snowfall_sum[i])} cm` : '';
    lines.push(`  ${day}: ${wmo(d.weather_code[i])}, ${r0(d.temperature_2m_min[i])} to ${r0(d.temperature_2m_max[i])}°C, ` +
      `precip ${r1(d.precipitation_sum[i])} mm (${r0(d.precipitation_probability_max[i])}%)${snow}, gusts ${r0(d.wind_gusts_10m_max[i])} km/h`);
  });
  return lines.join('\n');
}

// ---- official warnings: НИМХ through Meteoalarm (CAP alerts per NUTS3 region, Bulgarian + English), hosted by EUMETNET.
const METEOALARM_URL = 'https://feeds.meteoalarm.org/api/v1/warnings/feeds-bulgaria';
const NUTS3 = {
  'Видин': 'BG311', 'Монтана': 'BG312', 'Враца': 'BG313', 'Плевен': 'BG314', 'Ловеч': 'BG315', 'Велико Търново': 'BG321',
  'Габрово': 'BG322', 'Русе': 'BG323', 'Разград': 'BG324', 'Силистра': 'BG325', 'Варна': 'BG331', 'Добрич': 'BG332',
  'Шумен': 'BG333', 'Търговище': 'BG334', 'Бургас': 'BG341', 'Сливен': 'BG342', 'Ямбол': 'BG343', 'Стара Загора': 'BG344',
  'София (столица)': 'BG411', 'София': 'BG412', 'Благоевград': 'BG413', 'Перник': 'BG414', 'Кюстендил': 'BG415',
  'Пловдив': 'BG421', 'Хасково': 'BG422', 'Пазарджик': 'BG423', 'Смолян': 'BG424', 'Кърджали': 'BG425',
};
const LEVEL_RANK = { yellow: 1, orange: 2, red: 3 };
const asList = (x) => (Array.isArray(x) ? x : x ? [x] : []);

// Warnings above green for one region that are still valid and start within `days` days. Returns [{level, type, onset, expires}].
function warningsFor(feed, regionName, days = 3, now = Date.now()) {
  const code = NUTS3[regionName];
  const out = new Map();
  for (const w of asList(feed && feed.warnings)) {
    const infos = asList(w.alert && w.alert.info);
    const info = infos.find((i) => /^en/i.test(i.language || '')) || infos[0];
    if (!info) continue;
    const param = (n) => String((asList(info.parameter).find((p) => p.valueName === n) || {}).value || '');
    const level = (param('awareness_level').split(';')[1] || '').trim().toLowerCase();
    if (!LEVEL_RANK[level]) continue;
    const inArea = infos.some((i) => asList(i.area).some((a) =>
      asList(a.geocode).some((g) => g.value === code) || String(a.areaDesc || '').trim() === regionName));
    if (!code || !inArea) continue;
    const onset = Date.parse(info.onset || info.effective); const expires = Date.parse(info.expires);
    if (expires && expires < now) continue;
    if (onset && onset > now + days * 86400e3) continue;
    const type = (param('awareness_type').split(';')[1] || info.event || 'weather').trim().toLowerCase();
    const k = `${type}|${info.onset}|${info.expires}`;
    if (!out.has(k) || LEVEL_RANK[level] > LEVEL_RANK[out.get(k).level]) out.set(k, { level, type, onset, expires });
  }
  return [...out.values()].sort((a, b) => (a.onset || 0) - (b.onset || 0) || LEVEL_RANK[b.level] - LEVEL_RANK[a.level]);
}
// The feed is ~300 KB, takes 2-4 s and sometimes answers HTTP 500, so it must not sit in the answer path.
// A scheduled run (refreshFeeds, every 30 min) stores the extracted warnings of all regions (a few hundred bytes).
// Answers read that copy, up to 9 h old (the schedule pauses overnight). Only when nothing is stored do they fetch, and then wait 2 s at most.
const WARNINGS_KEEP_MS = 9 * 3600e3;
// A failed download is remembered for 10 minutes, so an outage costs one wait, not one per question.
const WARNINGS_DOWN_MS = 10 * 60e3;
function loadWarnings({ force = false } = {}) {
  return cached('meteoalarm.regions', WARNINGS_KEEP_MS, async () => {
    if (!force) {
      const down = mem.get('meteoalarm.down') || await data.get(CACHE_USER, 'meteoalarm.down').catch(() => null);
      if (down && Date.now() - down.at < WARNINGS_DOWN_MS) { mem.set('meteoalarm.down', down); throw new Error('meteoalarm marked down'); }
    }
    try {
      const feed = await getJson(METEOALARM_URL, 'meteoalarm', force ? FEED_TIMEOUT_MS : 2000);
      return Object.fromEntries(Object.keys(NUTS3).map((r) => [r, warningsFor(feed, r, 16)]));
    } catch (e) {
      const down = { at: Date.now(), v: e.message };
      mem.set('meteoalarm.down', down);
      await data.put(CACHE_USER, 'meteoalarm.down', down).catch(() => {});
      throw e;
    }
  }, { force });
}
const fmtWhen = (ms) => (ms ? new Date(ms).toLocaleString('en-GB', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '?');
async function warningsLine(regionName, days) {
  if (!regionName || !NUTS3[regionName]) return null;
  const all = await loadWarnings();
  const now = Date.now();
  const ws = (all[regionName] || []).filter((w) => !(w.expires && w.expires < now) && !(w.onset && w.onset > now + (days || 3) * 86400e3));
  if (!ws.length) return `Official warnings (NIMH via Meteoalarm), ${regionName} region: none above green.`;
  return `Official warnings (NIMH via Meteoalarm), ${regionName} region: ` +
    ws.slice(0, 6).map((w) => `${w.level.toUpperCase()} for ${w.type} from ${fmtWhen(w.onset)} to ${fmtWhen(w.expires)}`).join('; ') + '. Mention these.';
}

// ---- air quality (Open-Meteo, CAMS European model: a city-scale estimate, not a street station)
const AQI_BANDS = [[20, 'good'], [40, 'fair'], [60, 'moderate'], [80, 'poor'], [100, 'very poor'], [Infinity, 'extremely poor']];
const aqiBand = (v) => AQI_BANDS.find(([max]) => v <= max)[1];
async function airLine(loc) {
  const j = await getJson(`https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${loc.lat}&longitude=${loc.lon}&current=european_aqi,pm10,pm2_5&timezone=${encodeURIComponent(TZ)}`, 'open-meteo-air');
  const c = j.current || {};
  if (c.european_aqi === null || c.european_aqi === undefined) return null;
  return `Air quality now (model estimate): European index ${r0(c.european_aqi)} (${aqiBand(c.european_aqi)}), PM2.5 ${r0(c.pm2_5)}, PM10 ${r0(c.pm10)} µg/m³.`;
}

// ---- sea (Open-Meteo marine): water temperature and waves for the Black Sea coast
async function seaLine(loc) {
  const j = await getJson(`https://marine-api.open-meteo.com/v1/marine?latitude=${loc.lat}&longitude=${loc.lon}&current=wave_height,sea_surface_temperature&timezone=${encodeURIComponent(TZ)}`, 'open-meteo-marine');
  const c = j.current || {};
  const bits = [];
  if (c.sea_surface_temperature !== null && c.sea_surface_temperature !== undefined) bits.push(`water ${r0(c.sea_surface_temperature)}°C`);
  if (c.wave_height !== null && c.wave_height !== undefined) bits.push(`waves ${r1(c.wave_height)} m`);
  return bits.length ? `Sea now: ${bits.join(', ')}.` : null;
}

async function getWeather({ place, days, elevation } = {}) {
  const n = Math.min(Math.max(parseInt(days, 10) || 3, 1), 7);
  const loc = await geocode(place || HOME_PLACE);
  const mountain = !!(loc.resort || loc.peak);
  const points = loc.resort
    ? [{ lat: loc.lat, lon: loc.lon, elevation: loc.resort.base, label: `${loc.name} base` },
       { lat: loc.lat, lon: loc.lon, elevation: loc.resort.top, label: `${loc.name} top` }]
    : loc.peak
      ? [{ lat: loc.lat, lon: loc.lon, elevation: loc.peak.top, label: loc.name }]
      : [{ lat: loc.lat, lon: loc.lon, elevation: elevation ? Number(elevation) : undefined, label: loc.name }];
  const region = loc.region || regionBg(loc.admin1);
  const coastal = !mountain && COAST_RE.test(`${place || ''} ${loc.name}`);
  const key = `wx2:${points.map((p) => `${p.lat},${p.lon},${p.elevation ?? ''}`).join('|')}:${n}`;
  return cached(key, 30 * 60e3, async () => {
    let j;
    try {
      j = await getJson(forecastUrl(points, n, mountain), 'open-meteo');
    } catch (e) {
      if (!mountain) throw e;
      j = await getJson(forecastUrl(points, n, false), 'open-meteo');   // mountain extras unavailable: plain forecast
    }
    const arr = Array.isArray(j) ? j : [j];
    const text = arr.map((x, i) => summarizeLocation(points[i].label, x)).join('\n');
    // Extras are best effort: a failed one is left out (and logged by getText), the forecast still answers.
    const extras = await Promise.allSettled([
      warningsLine(region, n),
      mountain ? null : airLine(loc),
      coastal ? seaLine(loc) : null,
    ]);
    const extraLines = extras.map((x) => (x.status === 'fulfilled' ? x.value : null)).filter(Boolean);
    return [`Forecast (Open-Meteo, °C, km/h, local time ${TZ}):\n${text}`, ...extraLines].join('\n');
  });
}

// ---------------- roads (Bulgaria) ----------------
// 1) АПИ (Road Infrastructure Agency): official closures, roadworks, weather restrictions, accidents. The JSON feed
//    behind traffic.api.bg/road-status (public, no key). ~400 entries, region + road + severity + validity window.
// 2) BGtoll: toll-camera speed feed behind bgtoll.bg/traffic_passes (public, no key, undocumented). ~560 points,
//    15-min status normal / busy / slowdown / likely_congestion with current vs. usual speed.
// There is no local drive-time (ETA) source; the model can estimate from distance if asked.
const API_BG_URL = 'https://traffic.api.bg/EsriBg.RIA.Public.WebApi/api/road-closures/newsletter?lang=bg';
const BGTOLL_URL = 'https://bgtoll.bg/traffic_passes/?feed=speed';

// GeoNames English oblast names -> the Bulgarian region names АПИ uses.
const REGION_BG = {
  blagoevgrad: 'Благоевград', burgas: 'Бургас', varna: 'Варна', 'veliko tarnovo': 'Велико Търново', vidin: 'Видин',
  vratsa: 'Враца', gabrovo: 'Габрово', dobrich: 'Добрич', kardzhali: 'Кърджали', kyustendil: 'Кюстендил', lovech: 'Ловеч',
  montana: 'Монтана', pazardzhik: 'Пазарджик', pernik: 'Перник', pleven: 'Плевен', plovdiv: 'Пловдив', razgrad: 'Разград',
  ruse: 'Русе', silistra: 'Силистра', sliven: 'Сливен', smolyan: 'Смолян', 'sofia-capital': 'София (столица)',
  'sofia capital': 'София (столица)', sofia: 'София', 'stara zagora': 'Стара Загора', targovishte: 'Търговище',
  haskovo: 'Хасково', shumen: 'Шумен', yambol: 'Ямбол',
};
function regionBg(admin1) {
  const a = String(admin1 || '').toLowerCase().replace(/\s*(province|oblast|region)\s*$/, '').trim();
  return REGION_BG[a] || Object.entries(REGION_BG).find(([k]) => a.startsWith(k))?.[1] || null;
}

// Known trips from home: waypoints for the congestion corridor and the regions the road passes through.
const SOFIA = { lat: 42.6977, lon: 23.3219 };
const CORRIDORS = {
  // roads: АПИ road numbers on the usual route (region alone pulls in far-off side roads)
  bansko: { regions: ['София (столица)', 'София', 'Перник', 'Кюстендил', 'Благоевград'], roads: /^(A-6|A-3L?|I-1|II-19) /,
    path: [SOFIA, { lat: 42.61, lon: 23.06 }, { lat: 42.27, lon: 23.10 }, { lat: 42.01, lon: 23.09 }, { lat: 41.89, lon: 23.11 }, { lat: 41.88, lon: 23.46 }, { lat: 41.84, lon: 23.49 }] },
  borovets: { regions: ['София (столица)', 'София'], roads: /^(II-82|III-822) /,
    path: [SOFIA, { lat: 42.55, lon: 23.45 }, { lat: 42.34, lon: 23.56 }, { lat: 42.27, lon: 23.61 }] },
  pamporovo: { regions: ['София (столица)', 'София', 'Пазарджик', 'Пловдив', 'Смолян'], roads: /^(A-1|II-86) /,
    path: [SOFIA, { lat: 42.19, lon: 24.33 }, { lat: 42.14, lon: 24.75 }, { lat: 42.01, lon: 24.87 }, { lat: 41.65, lon: 24.69 }] },
};
CORRIDORS.dobrinishte = CORRIDORS.bansko;

function km(a, b) {
  const x = (b.lon - a.lon) * 111.32 * Math.cos(((a.lat + b.lat) / 2) * Math.PI / 180);
  return Math.hypot(x, (b.lat - a.lat) * 110.57);
}
function kmToSegment(p, a, b) {           // flat-earth projection; fine at country scale
  const k = Math.cos(a.lat * Math.PI / 180);
  const ax = a.lon * k, ay = a.lat, bx = b.lon * k, by = b.lat, px = p.lon * k, py = p.lat;
  const dx = bx - ax, dy = by - ay; const L = dx * dx + dy * dy;
  const t = L ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L)) : 0;
  return km(p, { lat: (ay + t * dy), lon: (ax + t * dx) / k });
}
const nearPath = (p, path, maxKm) => path.slice(1).some((b, i) => kmToSegment(p, path[i], b) <= maxKm);

// "11.12.2026 17:00" -> epoch ms (Sofia local time; DST offset approximated by month)
function parseBgDate(s) {
  const m = /^(\d{2})\.(\d{2})\.(\d{4})(?: (\d{2}):(\d{2}))?/.exec(String(s || '').trim());
  if (!m) return null;
  const month = Number(m[2]); const off = month >= 4 && month <= 10 ? 3 : 2;
  return Date.UTC(+m[3], month - 1, +m[1], (+m[4] || 0) - off, +m[5] || 0);
}

const TYPE_SCORE = { fullRoadClosure: 5, laneClosures: 3, carriagewayClosures: 3, singleLaneNarrowing: 2, noClosure: 0 };
const REASON_SCORE = { accident: 3, obstruction: 2, weather: 3, visibility: 2, roadSurfaceCondition: 1 };
const SEV_SCORE = { highest: 3, high: 2, normal: 1 };

function apiRelevant(items, regions, now = Date.now(), roads = null) {
  const inRegion = (x) => String(x.region || '').split(',').some((r) => regions.includes(r.trim()));
  return items.filter((x) => {
    if (!inRegion(x)) return false;
    if (roads && !roads.test(`${(x.road && x.road.title) || ''} `)) return false;
    const start = parseBgDate(x.startDate); const end = parseBgDate(x.endDate);
    if (end && end < now) return false;
    if (x.validityStatusCode === 'upcoming' && !(start && start - now < 48 * 3600e3)) return false;
    if (x.validityStatusCode !== 'active' && x.validityStatusCode !== 'upcoming') return false;
    // "no closure" maintenance notices are noise for a driver; keep only warnings (weather, fog, accidents)
    if (x.closureTypeCode === 'noClosure' && !REASON_SCORE[x.closureReasonCode]) return false;
    return true;
  }).map((x) => {
    const roadTitle = (x.road && x.road.title) || x.roadId || '';
    const major = /^(A-|I-)/.test(roadTitle) ? 1 : 0;
    const score = (TYPE_SCORE[x.closureTypeCode] ?? 1) + (REASON_SCORE[x.closureReasonCode] || 0) + (SEV_SCORE[x.severityCode] || 0) + major
      + (x.closureSource === 'reversibleLane' ? 1 : 0);
    return { x, score, roadTitle };
  }).sort((a, b) => b.score - a.score || (b.x.lastEditedEpoch || 0) - (a.x.lastEditedEpoch || 0));
}

function formatApi(rel, max = 8) {
  return rel.slice(0, max).map(({ x, roadTitle }) => {
    let text = String(x.title || '').replace(/^[^:]{1,40}:\s*/, '').replace(/\.$/, '');
    // reversible-lane notices carry the schedule only in the description
    if (x.description && (x.closureSource === 'reversibleLane' || text.length < 30)) text = `${text}: ${String(x.description).slice(0, 260)}`;
    const bits = [x.closureType, x.closureReason].filter(Boolean).join(', ');
    const when = x.validityStatusCode === 'upcoming' ? `starts ${x.startDate}` : (x.endDate && !x.endDate.startsWith('31.12.9999') ? `until ${x.endDate}` : 'no end date');
    return `- ${roadTitle.replace(/ Автомагистрала /, ' ')}: ${text}${bits ? ` [${bits}]` : ''} (${when}; updated ${x.lastEditedDate})`;
  });
}

const STATUS_RANK = { likely_congestion: 3, slowdown: 2, busy: 1 };
function bgtollRelevant(feed, keep) {
  const pts = Object.values((feed && feed.points) || {}).filter((p) => p.fresh !== false && keep(p));
  const counts = pts.reduce((m, p) => ({ ...m, [p.status]: (m[p.status] || 0) + 1 }), {});
  const flagged = pts.filter((p) => STATUS_RANK[p.status] >= 2 || (p.status === 'busy' && p.speed_ratio && p.speed_ratio < 0.85))
    .sort((a, b) => (STATUS_RANK[b.status] || 0) - (STATUS_RANK[a.status] || 0) || (a.speed_ratio || 1) - (b.speed_ratio || 1));
  return { pts, counts, flagged };
}
function formatBgtoll({ pts, counts, flagged }, ageMin) {
  if (!pts.length) return ['- no toll-camera points on this stretch'];
  const c = ['normal', 'busy', 'slowdown', 'likely_congestion'].filter((k) => counts[k]).map((k) => `${counts[k]} ${k.replace('_', ' ')}`).join(', ');
  const lines = [`- ${pts.length} camera points: ${c || 'no reliable reading'} (data ${Math.round(ageMin || 0)} min old)`];
  for (const p of flagged.slice(0, 5)) {
    lines.push(`- ${p.status.replace('_', ' ')} at ${p.nameENG || p.name} (one direction): ${Math.round(p.current_speed_kmh)} km/h vs usual ${Math.round(p.expected_speed_kmh)} km/h`);
  }
  return lines;
}

const short = (p) => String(p.name).split(",")[0];
async function getRoadInfo({ destination, area, origin } = {}) {
  const dest = destination ? await geocode(destination) : null;
  const key = dest ? Object.keys(CORRIDORS).find((k) => findResort(destination) === RESORTS[k] || String(destination).toLowerCase().includes(k)) : null;
  const home = await geocode(origin || HOME_PLACE);
  let regions; let keep; let label; let roads = null;
  if (dest && key && !origin) {
    ({ regions, roads } = CORRIDORS[key]);
    const { path } = CORRIDORS[key];
    keep = (p) => nearPath(p, path, 6);
    label = `${short(home)} -> ${short(dest)}`;
  } else if (dest) {
    regions = [...new Set([regionBg(home.admin1) || 'София (столица)', 'София', regionBg(dest.admin1)].filter(Boolean))];
    keep = (p) => nearPath(p, [home, dest], 12);
    label = `${short(home)} -> ${short(dest)} (straight-line corridor, approximate)`;
  } else {
    const loc = area ? await geocode(area) : home;
    regions = [...new Set([regionBg(loc.admin1) || (loc === home ? 'София (столица)' : null), loc === home ? 'София' : null].filter(Boolean))];
    keep = (p) => km(p, loc) <= 25;
    label = `around ${short(loc)}`;
  }
  const searchHint = dest ? `${short(dest)} днес` : `${area ? short(await geocode(area)) : 'София'} днес`;
  const cacheKey = `road:${label}:${regions.join('|')}`;
  return cached(cacheKey, 5 * 60e3, async () => {
    const [api, toll] = await Promise.allSettled([
      memCached('api.bg', 10 * 60e3, () => getJson(API_BG_URL, 'api.bg', FEED_TIMEOUT_MS)),
      memCached('bgtoll', 5 * 60e3, () => getJson(BGTOLL_URL, 'bgtoll', FEED_TIMEOUT_MS)),
    ]);
    const lines = [`Roads ${label} (regions: ${regions.join(', ')})`];
    lines.push('Official restrictions (АПИ, Bulgarian text; translate when speaking):');
    if (api.status === 'fulfilled' && Array.isArray(api.value)) {
      const rel = apiRelevant(api.value, regions, Date.now(), roads);
      lines.push(...(rel.length ? formatApi(rel) : ['- none in these regions']));
    } else lines.push(`- unavailable right now: do one web_search for "пътна обстановка ${searchHint}" (today's road reports) and use only items dated today`);
    lines.push('Live congestion (BGtoll toll cameras, updated every 15 min):');
    if (toll.status === 'fulfilled' && toll.value && toll.value.points) {
      lines.push(...formatBgtoll(bgtollRelevant(toll.value, keep), toll.value.source_age_minutes));
    } else lines.push('- unavailable right now');
    if (api.status !== 'fulfilled' && toll.status !== 'fulfilled') throw new Error('both road sources failed');
    lines.push('No drive-time source: do not quote a drive time with traffic.');
    return lines.join('\n');
  }).catch((e) => {
    console.warn(`[road] ${e.message}`);
    return `The road data feeds did not answer. Do one web_search for "пътна обстановка ${searchHint}" (today's Bulgarian road reports), use only items dated today, and say the information comes from news reports. If that finds nothing, say so; do not guess.`;
  });
}

// ---------------- ski reports ----------------
// banskoski.com: the official Bansko lift/slope status (icons open.png / close.png), snow cover, news ticker.
// skiresort.com: snow depth, lifts and slopes open, resort status and the report date for every resort.
const SKI_PAGES = {
  bansko: { official: 'https://banskoski.com/en/page/lifts-and-ski-slopes', skiresort: 'https://www.skiresort.com/en/ski-resort/bansko/snow-report/' },
  borovets: { official: 'https://www.borovets-bg.com/en/information/lifts-status', skiresort: 'https://www.skiresort.com/en/ski-resort/borovets/snow-report/' },
  pamporovo: { official: 'https://pamporovo.me/en', skiresort: 'https://www.skiresort.com/en/ski-resort/pamporovo/snow-report/' },
  dobrinishte: { skiresort: 'https://www.skiresort.com/en/ski-resort/dobrinishte/' },
};
const decode = (s) => String(s || '').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/\s+/g, ' ').trim();

function parseSkiresort(html) {
  const f = (name) => {
    const m = new RegExp(`data-live-field="${name}"[^>]*>([^<]*)<`).exec(html);
    return m ? decode(m[1]) : '';
  };
  return {
    status: f('statusLabel'), note: f('statusNote'), updated: f('snowreportChangeDateLabel'),
    snowTop: f('snowTop'), snowBase: f('snowBase'), quality: f('snowreportSnowquality'), lastSnow: f('snowreportLastsnowLabel'),
    lifts: f('liftLabel'), slopes: f('slopeLabel'), seasonStart: f('seasonStartLabel'), seasonEnd: f('seasonEndLabel'),
  };
}

function parseBanskoski(html) {
  const row = /<span class="title">([^<]+)<\/span>\s*<span class="status">\s*<img[^>]*src="[^"]*\/(open|close)[^"\/]*\.png"/gi;
  const split = html.search(/<h3>\s*Ski slopes\s*<\/h3>/i);
  const lifts = []; const slopes = [];
  for (const m of html.matchAll(row)) (split >= 0 && m.index > split ? slopes : lifts).push({ name: decode(m[1]), open: m[2].toLowerCase() === 'open' });
  const snow = [...html.matchAll(/<div class="title">\s*([^<]+?)\s*<\/div>\s*<div class="snow-cover">\s*<span>(\d+)<\/span>/g)].map((m) => `${decode(m[1])} ${m[2]} cm`);
  const news = (/<div class="marquee">[\s\S]*?<p>([\s\S]*?)<\/p>/.exec(html) || [])[1];
  return { lifts, slopes, snow, news: news ? decode(news.replace(/<[^>]+>/g, '')) : '' };
}

// borovets-bg.com: every page carries the header dropdown: "0/12 Open lifts", "0/31 Open slopes", "20 cm - 15 cm Snow cover"
// and one list of lifts__item rows (lifts first, then slopes) with data-status="open|closed|...".
function parseBorovets(html) {
  const counts = {};
  for (const m of html.matchAll(/top-menu__button-count">\s*(\d+)\s*\/\s*(\d+)\s*<[\s\S]{0,700}?button-hover-inner">\s*Open (lifts|slopes)/g)) counts[m[3]] = { open: +m[1], total: +m[2] };
  const rows = [...html.matchAll(/lifts__item js-filter-box" data-status="([a-z_-]+)"[\s\S]*?lifts__item-title">\s*([^<]+?)\s*</g)]
    .map((m) => ({ name: decode(m[2]).replace(/ - Closed for the summer$/i, ''), open: m[1] !== 'closed', partly: /part/.test(m[1]) }));
  const nl = counts.lifts ? counts.lifts.total : 0;
  const snowM = /(\d+)\s*cm\s*-\s*(\d+)\s*cm\s*<\/span>[\s\S]{0,800}?Snow cover/.exec(html);
  return { lifts: rows.slice(0, nl), slopes: rows.slice(nl), counts, snow: snowM ? [`${snowM[1]} cm top, ${snowM[2]} cm base`] : [], news: '' };
}

// pamporovo.me (server-rendered Angular): only the open-lift and open-slope counts and the news ticker are in the page.
function parsePamporovo(html) {
  const badge = (icon) => { const i = html.indexOf(`img/${icon}.svg`); const m = i >= 0 && /menu-icon-badge[^>]*>[\s\S]{0,200}?>\s*(\d+)\s*</.exec(html.slice(i, i + 1500)); return m ? +m[1] : null; };
  const news = (/sliding-text[^>]*>[\s\S]{0,300}?<p>([\s\S]*?)<\/p>/.exec(html) || [])[1];
  return { lifts: [], slopes: [], counts: { lifts: { open: badge('lift') }, slopes: { open: badge('ski') } }, snow: [], news: news ? decode(news.replace(/<[^>]+>/g, '')) : '' };
}

const OFFICIAL = { bansko: ['banskoski.com', parseBanskoski], borovets: ['borovets-bg.com', parseBorovets], pamporovo: ['pamporovo.me', parsePamporovo] };

const SKI_KEEP_MS = 45 * 60e3;   // the scheduled refresh rewrites these every 30 min in season
async function getSkiReport({ resort } = {}, { force = false } = {}) {
  const r = findResort(resort);
  const key = r && Object.keys(RESORTS).find((k) => RESORTS[k] === r);
  const pages = key && SKI_PAGES[key];
  if (!pages) return `No snow report source for "${resort}". Supported: Bansko, Borovets, Pamporovo, Dobrinishte. Vitosha has no live lift status online; use web_search for news about its lifts.`;
  return cached(`ski:${key}`, SKI_KEEP_MS, async () => {
    // An answer waits 2.5 s at most for the resort's own page (pamporovo.me is 1.2 MB and slow); the refresh waits longer.
    // anyStatus: pamporovo.me serves its full page with HTTP 404, so the parser decides whether the page is usable.
    const [off, sr] = await Promise.allSettled([
      pages.official ? getText(pages.official, `ski-official-${key}`, force ? FEED_TIMEOUT_MS : 2500, { anyStatus: true }) : Promise.resolve(null),
      getText(pages.skiresort, `skiresort-${key}`),
    ]);
    const lines = [`${r.name} ski report:`];
    if (sr.status === 'fulfilled') {
      const s = parseSkiresort(sr.value);
      const empty = !s.updated && !s.status && !/\d/.test(`${s.snowTop}${s.snowBase}`);
      if (empty) lines.push('- skiresort.com has no current report for this resort (no date, no snow depth), which usually means it has not opened for the season yet');
      else lines.push(`- skiresort.com report dated ${s.updated || 'unknown'}: ${s.status || 'status unknown'}${s.note ? ` (${s.note})` : ''}`);
      if (s.lifts || s.slopes) lines.push(`- open: ${[s.lifts, s.slopes].filter(Boolean).join(', ')}`);
      if (s.snowTop || s.snowBase) lines.push(`- snow depth: ${s.snowTop || '?'} cm top, ${s.snowBase || '?'} cm base${s.quality && s.quality !== '-' ? `, ${s.quality.toLowerCase()}` : ''}${s.lastSnow && s.lastSnow !== '-' ? `, last snowfall ${s.lastSnow}` : ''}`);
      if (s.seasonStart) lines.push(`- season: ${s.seasonStart} to ${s.seasonEnd || '?'}`);
    } else lines.push('- skiresort.com report unavailable right now');
    const [site, parse] = OFFICIAL[key] || [];
    const b = off.status === 'fulfilled' && off.value && parse ? parse(off.value) : null;
    const c0 = (b && b.counts) || {};
    const usable = b && (b.lifts.length || b.slopes.length || b.snow.length || (c0.lifts && c0.lifts.open != null) || (c0.slopes && c0.slopes.open != null));
    if (usable) {
      const open = (xs) => xs.filter((x) => x.open).map((x) => x.name + (x.partly ? ' (partly)' : ''));
      const c = b.counts || {};
      if (b.lifts.length) lines.push(`- official ${site} (live): lifts open ${open(b.lifts).length} of ${b.lifts.length}: ${open(b.lifts).join(', ') || 'none'}`);
      else if (c.lifts && c.lifts.open != null) lines.push(`- official ${site} (live): ${c.lifts.open} lifts open`);
      if (b.slopes.length) lines.push(`- slopes open ${open(b.slopes).length} of ${b.slopes.length}: ${open(b.slopes).join(', ') || 'none'}`);
      else if (c.slopes && c.slopes.open != null) lines.push(`- ${c.slopes.open} slopes open`);
      if (b.snow.length) lines.push(`- official snow cover: ${b.snow.join(', ')}`);
      if (b.news) lines.push(`- resort notice: ${b.news.slice(0, 300)}`);
    } else if (pages.official) lines.push(`- official ${site} status unavailable right now`);
    if (sr.status !== 'fulfilled' && !usable) throw new Error('all ski sources failed');
    const warn = await warningsLine(r.region, 2).catch(() => null);   // wind warnings are what close the upper lifts
    if (warn && !/none above green/.test(warn)) lines.push(`- ${warn}`);
    return lines.join('\n');
  }, { force }).catch((e) => {
    console.warn(`[ski] ${e.message}`);
    return `The ${r.name} snow report sites did not answer. Use web_search for a recent report.`;
  });
}

// Run by the schedule in template.yaml (lambda.js, event.refresh). Fetches the slow sources with long timeouts and
// stores the results, so answers only ever read the cache. Ski pages are skipped outside the season.
async function refreshFeeds(now = new Date()) {
  const t0 = Date.now();
  const month = now.getUTCMonth() + 1;
  const skiSeason = month >= 11 || month <= 4;
  const w = await loadWarnings({ force: true }).then(() => 'ok', (e) => `failed (${e.message})`);
  const ski = skiSeason
    ? await Promise.all(Object.keys(SKI_PAGES).map((k) => getSkiReport({ resort: k }, { force: true }).then((t) => `${k}:${/did not answer/.test(t) ? 'failed' : 'ok'}`)))
    : ['off-season'];
  console.log(`[refresh] warnings=${w} ski=${ski.join(',')} ms=${Date.now() - t0}`);
}

module.exports = {
  getWeather, getRoadInfo, getSkiReport, refreshFeeds, geocode, findResort, cached, RESORTS, PEAKS, warningsLine,
  _internal: { warningsFor, aqiBand, findPeak, NUTS3, summarizeLocation, forecastUrl, km, kmToSegment, nearPath, parseBgDate, apiRelevant, formatApi, bgtollRelevant, formatBgtoll, parseSkiresort, parseBanskoski, parseBorovets, parsePamporovo, regionBg, CORRIDORS },
};

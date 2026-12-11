// enrich.js — structured data tools: weather (Open-Meteo) and traffic (TomTom), with a small cache.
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

async function cached(key, ttlMs, fn) {
  const now = Date.now();
  const m = mem.get(key);
  if (m && now - m.at < ttlMs) return m.v;
  try {
    const d = await data.get(CACHE_USER, key);
    if (d && now - d.at < ttlMs) { mem.set(key, d); return d.v; }
  } catch (e) { console.warn(`[cache] read ${key}: ${e.message}`); }
  const v = await fn();
  const entry = { at: now, v };
  mem.set(key, entry);
  if (mem.size > 200) mem.delete(mem.keys().next().value);
  try { await data.put(CACHE_USER, key, entry); } catch (e) { console.warn(`[cache] write ${key}: ${e.message}`); }
  return v;
}

async function getJson(url, label) {
  const t0 = Date.now();
  const res = await fetch(url, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  const body = await res.text();
  console.log(`[api] ${label} HTTP ${res.status} ms=${Date.now() - t0}`);
  if (!res.ok) throw new Error(`${label} HTTP ${res.status}: ${body.slice(0, 200)}`);
  return JSON.parse(body);
}

// ---------------- secrets ----------------
// Same pattern as the Anthropic key: env var wins (Docker/local), else an SSM SecureString named by *_PARAM.
const secretPromises = {};
function getSecret(envName) {
  if (process.env[envName]) return Promise.resolve(process.env[envName]);
  const param = process.env[`${envName}_PARAM`];
  if (!param) return Promise.resolve(null);
  if (!secretPromises[envName]) {
    secretPromises[envName] = (async () => {
      const { SSMClient, GetParameterCommand } = require('@aws-sdk/client-ssm');
      try {
        const { Parameter } = await new SSMClient({}).send(new GetParameterCommand({ Name: param, WithDecryption: true }));
        return Parameter.Value;
      } catch (e) {
        if (e.name === 'ParameterNotFound') { delete secretPromises[envName]; return null; }   // not set up yet; re-check next time
        throw e;
      }
    })().catch((e) => { delete secretPromises[envName]; throw e; });
  }
  return secretPromises[envName];
}

// ---------------- places ----------------
// Ski resorts: base and top lift heights so one call gives valley and summit weather.
// Coordinates are approximate resort centres; heights from the resorts' published ranges.
const RESORTS = {
  bansko:     { name: 'Bansko',          lat: 41.80, lon: 23.45, base: 990,  top: 2530 },
  borovets:   { name: 'Borovets',        lat: 42.25, lon: 23.58, base: 1350, top: 2560 },
  pamporovo:  { name: 'Pamporovo',       lat: 41.64, lon: 24.69, base: 1450, top: 1926 },
  vitosha:    { name: 'Vitosha (Aleko)', lat: 42.58, lon: 23.29, base: 1500, top: 2290 },
  dobrinishte:{ name: 'Dobrinishte',     lat: 41.79, lon: 23.53, base: 1100, top: 2200 },
};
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
  const r = findResort(q);
  if (r) return { name: r.name, lat: r.lat, lon: r.lon, resort: r };
  return cached(`geo:${q.toLowerCase()}`, 30 * 86400e3, async () => {
    const base = `https://geocoding-api.open-meteo.com/v1/search?count=1&language=en&format=json&name=${encodeURIComponent(q)}`;
    let j = await getJson(`${base}&countryCode=BG`, 'geocode');
    if (!j.results || !j.results.length) j = await getJson(base, 'geocode');
    const g = j.results && j.results[0];
    if (!g) throw new Error(`Place not found: ${q}`);
    const parts = [g.name, g.admin1 !== g.name ? g.admin1 : null, g.country_code !== 'BG' ? g.country : null];
    return { name: parts.filter(Boolean).join(', '), lat: g.latitude, lon: g.longitude };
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

async function getWeather({ place, days, elevation } = {}) {
  const n = Math.min(Math.max(parseInt(days, 10) || 3, 1), 7);
  const loc = await geocode(place || HOME_PLACE);
  const points = loc.resort
    ? [{ lat: loc.lat, lon: loc.lon, elevation: loc.resort.base, label: `${loc.name} base` },
       { lat: loc.lat, lon: loc.lon, elevation: loc.resort.top, label: `${loc.name} top` }]
    : [{ lat: loc.lat, lon: loc.lon, elevation: elevation ? Number(elevation) : undefined, label: loc.name }];
  const key = `wx:${points.map((p) => `${p.lat},${p.lon},${p.elevation ?? ''}`).join('|')}:${n}`;
  return cached(key, 30 * 60e3, async () => {
    let j;
    try {
      j = await getJson(forecastUrl(points, n, !!loc.resort), 'open-meteo');
    } catch (e) {
      if (!loc.resort) throw e;
      j = await getJson(forecastUrl(points, n, false), 'open-meteo');   // mountain extras unavailable: plain forecast
    }
    const arr = Array.isArray(j) ? j : [j];
    const text = arr.map((x, i) => summarizeLocation(points[i].label, x)).join('\n');
    return `Forecast (Open-Meteo, °C, km/h, local time ${TZ}):\n${text}`;
  });
}

// ---------------- traffic ----------------
const TOMTOM = 'https://api.tomtom.com';
const INCIDENT_FIELDS = '{incidents{geometry{type,coordinates},properties{iconCategory,magnitudeOfDelay,events{description},from,to,length,delay,roadNumbers}}}';
const DELAY_WORD = { 0: 'unknown delay', 1: 'minor', 2: 'moderate', 3: 'major', 4: 'closure/indefinite' };
const MAX_BBOX_KM2 = 10000; // TomTom incidentDetails limit
const mins = (s) => Math.round((s || 0) / 60);

function bboxOf(points, padDeg = 0.02) {
  const lats = points.map((p) => p.lat); const lons = points.map((p) => p.lon);
  return { minLat: Math.min(...lats) - padDeg, maxLat: Math.max(...lats) + padDeg, minLon: Math.min(...lons) - padDeg, maxLon: Math.max(...lons) + padDeg };
}
function bboxKm2(b) {
  const midLat = ((b.minLat + b.maxLat) / 2) * Math.PI / 180;
  return (b.maxLat - b.minLat) * 111 * (b.maxLon - b.minLon) * 111 * Math.cos(midLat);
}
function km(a, b) {
  const x = (b.lon - a.lon) * 111 * Math.cos(((a.lat + b.lat) / 2) * Math.PI / 180);
  const y = (b.lat - a.lat) * 111;
  return Math.hypot(x, y);
}
function firstCoord(geom) {
  if (!geom || !geom.coordinates) return null;
  const c = geom.type === 'Point' ? geom.coordinates : geom.coordinates[0];
  return c ? { lon: c[0], lat: c[1] } : null;
}

async function incidents(key, bbox, nearPoints) {
  const b = `${bbox.minLon.toFixed(4)},${bbox.minLat.toFixed(4)},${bbox.maxLon.toFixed(4)},${bbox.maxLat.toFixed(4)}`;
  const j = await getJson(`${TOMTOM}/traffic/services/5/incidentDetails?key=${key}&bbox=${b}` +
    `&fields=${encodeURIComponent(INCIDENT_FIELDS)}&language=en-GB&timeValidityFilter=present`, 'tomtom-incidents');
  let list = (j.incidents || []).map((i) => ({ ...i.properties, at: firstCoord(i.geometry) }));
  if (nearPoints) list = list.filter((i) => i.at && nearPoints.some((p) => km(p, i.at) < 0.5));   // on the route only
  const rank = (i) => ({ 4: 4, 3: 3, 2: 2, 1: 1 }[i.magnitudeOfDelay] || 0);   // closures first, then major..minor
  list.sort((a, b2) => rank(b2) - rank(a) || (b2.delay || 0) - (a.delay || 0));
  return list.slice(0, 6).map((i) => {
    const what = (i.events || []).map((e) => e.description).filter(Boolean).join(', ') || 'incident';
    const road = i.roadNumbers && i.roadNumbers.length ? ` on ${i.roadNumbers.join('/')}` : '';
    const where = i.from || i.to ? ` from ${i.from || '?'} to ${i.to || '?'}` : '';
    return `- ${what}${road}${where} (${DELAY_WORD[i.magnitudeOfDelay] || 'delay'}${i.delay ? `, +${mins(i.delay)} min` : ''})`;
  });
}

async function getTraffic({ destination, origin, area } = {}) {
  const key = await getSecret('TOMTOM_API_KEY');
  if (!key) return 'Live traffic is not set up yet (no TomTom API key). Say so briefly; you may use web_search for road news instead.';

  if (!destination) {
    const loc = await geocode(area || HOME_PLACE);
    const pad = 0.2;   // ~ 30 x 45 km around the place
    const bbox = { minLat: loc.lat - pad, maxLat: loc.lat + pad, minLon: loc.lon - pad * 1.3, maxLon: loc.lon + pad * 1.3 };
    return cached(`tf:area:${loc.lat},${loc.lon}`, 5 * 60e3, async () => {
      const list = await incidents(key, bbox, null);
      return `Traffic incidents around ${loc.name} now (TomTom):\n${list.length ? list.join('\n') : '- none reported'}`;
    });
  }

  const [from, to] = await Promise.all([geocode(origin || HOME_PLACE), geocode(destination)]);
  return cached(`tf:route:${from.lat},${from.lon}:${to.lat},${to.lon}`, 5 * 60e3, async () => {
    const j = await getJson(`${TOMTOM}/routing/1/calculateRoute/${from.lat},${from.lon}:${to.lat},${to.lon}/json?key=${key}` +
      '&traffic=true&travelMode=car&computeTravelTimeFor=all&sectionType=traffic&language=en-GB', 'tomtom-route');
    const route = j.routes && j.routes[0];
    if (!route) return `No route found from ${from.name} to ${to.name}.`;
    const s = route.summary;
    const lines = [`Drive ${from.name} -> ${to.name} now (TomTom, live traffic):`,
      `- ${Math.round(s.lengthInMeters / 1000)} km, ${mins(s.travelTimeInSeconds)} min with traffic` +
      `${s.noTrafficTravelTimeInSeconds ? ` (${mins(s.noTrafficTravelTimeInSeconds)} min without)` : ''}, traffic delay ${mins(s.trafficDelayInSeconds)} min`];
    const sections = (route.sections || []).filter((x) => x.sectionType === 'TRAFFIC');
    const counts = sections.reduce((m, x) => ({ ...m, [x.simpleCategory]: (m[x.simpleCategory] || 0) + 1 }), {});
    if (sections.length) lines.push(`- on the route: ${Object.entries(counts).map(([k, v]) => `${v} ${k.toLowerCase().replace('_', ' ')}`).join(', ')}`);

    // Named incidents along the route (one extra call), only when the area fits TomTom's bbox limit.
    const pts = (route.legs || []).flatMap((l) => l.points || []).map((p) => ({ lat: p.latitude, lon: p.longitude }));
    if (sections.length && pts.length) {
      const bbox = bboxOf(pts);
      if (bboxKm2(bbox) <= MAX_BBOX_KM2) {
        const step = Math.max(1, Math.floor(pts.length / 400));
        const near = pts.filter((_, i) => i % step === 0);
        try { lines.push(...await incidents(key, bbox, near)); } catch (e) { console.warn(`[traffic] incidents: ${e.message}`); }
      }
    }
    return lines.join('\n');
  });
}

module.exports = { getWeather, getTraffic, geocode, findResort, cached, RESORTS, _internal: { bboxKm2, km, summarizeLocation, forecastUrl } };

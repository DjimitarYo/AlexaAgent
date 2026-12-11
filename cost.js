// cost.js — estimate what each Claude call costs, keep a daily total, and enforce a soft daily budget.
// Prices are USD per million tokens (Claude API list prices, Dec 2026). Override with PRICES_JSON if they change,
// e.g. PRICES_JSON='{"claude-sonnet-5-5":{"in":2,"out":10}}'.
const { data } = require('./data');

const PRICES = {
  'claude-sonnet-5-5': { in: 2, out: 10 },
  'claude-haiku-5-5': { in: 0.1, out: 0.5 },
  ...(() => { try { return JSON.parse(process.env.PRICES_JSON || '{}'); } catch { return {}; } })(),
};
const WEB_SEARCH_USD = 0.01;   // $10 per 1,000 searches; web fetch has no fee beyond the page tokens
const DAILY_BUDGET_USD = Number(process.env.DAILY_BUDGET_USD || 3);
const TZ = process.env.TZ_NAME || 'Europe/Sofia';
const USAGE_USER = '_usage';

// Cache writes: 1.25x input (5 min TTL) or 2x (1 h TTL); cache reads 0.1x input.
function callCost(model, u = {}) {
  const p = PRICES[model] || PRICES['claude-sonnet-5-5'];
  const cc = u.cache_creation || {};
  const w1h = cc.ephemeral_1h_input_tokens || 0;
  const w5m = cc.ephemeral_5m_input_tokens ?? Math.max((u.cache_creation_input_tokens || 0) - w1h, 0);
  const searches = (u.server_tool_use && u.server_tool_use.web_search_requests) || 0;
  const usd = ((u.input_tokens || 0) * p.in + w5m * p.in * 1.25 + w1h * p.in * 2
    + (u.cache_read_input_tokens || 0) * p.in * 0.1 + (u.output_tokens || 0) * p.out) / 1e6
    + searches * WEB_SEARCH_USD;
  return { usd, searches, fetches: (u.server_tool_use && u.server_tool_use.web_fetch_requests) || 0 };
}

const today = () => new Date().toLocaleDateString('en-CA', { timeZone: TZ });   // YYYY-MM-DD in local time

async function spentToday() {
  try { const d = await data.get(USAGE_USER, today()); return d ? d.usd : 0; } catch { return 0; }
}

// Read-modify-write is fine here: one household, a few questions a minute at most.
async function addSpend(usd, extra = {}) {
  const k = today();
  try {
    const d = (await data.get(USAGE_USER, k)) || { usd: 0, turns: 0, searches: 0, fetches: 0 };
    d.usd = Math.round((d.usd + usd) * 1e5) / 1e5;
    d.turns += 1;
    d.searches += extra.searches || 0;
    d.fetches += extra.fetches || 0;
    await data.put(USAGE_USER, k, d);
    return d;
  } catch (e) { console.warn(`[cost] could not record spend: ${e.message}`); return null; }
}

module.exports = { callCost, spentToday, addSpend, DAILY_BUDGET_USD, PRICES };

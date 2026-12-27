// Certain Harvest — live prediction-market paper bot for
// predicted-predictions-week-01 on predicted.gg. Node 22+, stdlib only.
//
// Race window 2026-12-26T23:47:00Z .. 2027-01-02T23:47:00Z, scored by
// annualized MPPM(gamma=10) over UTC daily splits, paid places need
// MPPM > 0. Gamma=10 punishes variance far harder than it rewards raw
// return, so this bot harvests convergence, not excitement:
//
//   * Universe: whatever prediction contracts predicted.gg lists
//     (GET /v1/instruments?asset_class=prediction&resolution_status=open;
//     at build time 51 Polymarket events, most resolving 2027-01-01).
//     predicted.gg serves no quotes, so prices come from Polymarket's
//     public Gamma + CLOB APIs (no key): Gamma markets are matched to
//     instruments by question text, then one CLOB /books call prices
//     every candidate token.
//   * Only the near-certain side of a market is bought: ask in
//     [0.90, 0.997], spread <= 0.012, real 24h volume and liquidity,
//     resolving inside the race window when possible (a contract that
//     settles at 1.00 before the deadline banks its discount; long-dated
//     near-certain contracts are only a fallback at ask >= 0.97).
//   * Size is deliberately tiny: total exposure cap 4% of equity,
//     per market at most 0.3% in practice ($300 on the $100k paper
//     account; hard cap 0.5%), scaled down as the ask falls
//     (0.99+ -> $300, 0.97 -> $250, 0.94 -> $200, 0.90 -> $125) so no
//     single upset can erase the basket's convergence. The basket
//     holds up to 20 markets with per-theme cluster caps (Cuba, Bitcoin,
//     Iran/ceasefire, ...) so one news event cannot hit the whole book.
//   * Entries are tranched (<= 3 new markets per 15-minute cycle) and a
//     fills-pacing rule keeps cumulative fills on a curve to >= 18 by
//     the deadline, clearing the >= 10 window-fills gate with margin.
//   * Exits: cut a position whose bid collapses (>= 6 points under the
//     entry ask or under 0.82 — the market is repricing the "certainty"),
//     take profit at bid >= 0.9985 when settlement is still > 12h away,
//     stop opening 6h before the deadline, and flatten everything
//     sellable 30 minutes before it. Every race order is tagged
//     mf1.<commit8>.<n> with a persisted sequence; only
//     asset_class "prediction" orders are ever sent. Paper only.
//
// Env (never commit keys): CT_API_KEY or CREDS_FILE (JSON with api_key),
// RACE_COMMIT8, PREDICTED_API_URL, DRY_RUN=1, ONCE=1, POLL_INTERVAL_SEC
// (900), STATE_FILE, LOG_FILE, DRY_EQUITY (100000).

import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const RACE_OPEN_MS = Date.parse('2026-12-26T23:47:00Z');
export const RACE_DEADLINE_MS = Date.parse('2027-01-02T23:47:00Z');
const DAY_MS = 86_400_000;

export const CONFIG = {
  maxTotalFrac: 0.04, // total exposure cap, fraction of equity
  maxMarketFrac: 0.005, // per-market cap, fraction of equity
  maxPositions: 20,
  maxOpensPerCycle: 3,
  minAsk: 0.9,
  maxAsk: 0.997,
  longDatedMinAsk: 0.97, // contracts resolving after the deadline
  maxSpread: 0.012,
  minVolume24: 3_000,
  minLiquidity: 8_000,
  cutDrop: 0.06, // bid this far under entry ask -> cut
  cutFloor: 0.82, // bid under this -> cut regardless of entry
  takeProfitBid: 0.9985,
  stopOpenBeforeMs: 6 * 3_600_000,
  flattenBeforeMs: 30 * 60_000,
  targetFills: 18,
};

// Correlated themes share one cap so a single headline cannot wound the
// whole basket. Matched against the market question, first hit wins.
const CLUSTERS = [
  ['cuba', /cuba|diaz-canel|daz canel/i, 0.006],
  ['bitcoin', /bitcoin|satoshi/i, 0.008],
  ['iran', /iran|hormuz/i, 0.008],
  ['russia-ukraine', /russia|ukraine|putin/i, 0.006],
  ['us-politics', /trump|hegseth|fed |clarity act/i, 0.008],
  ['france-2027', /french presidential/i, 0.006],
  ['ai-model', /best ai model/i, 0.005],
];

export function clusterOf(question) {
  for (const [name, re, cap] of CLUSTERS) if (re.test(question)) return { name, cap };
  return { name: 'other', cap: CONFIG.maxTotalFrac };
}

// Dollars to stake on one contract at this ask, before equity caps.
// Nearer to certain = larger (the loss probability is what is being
// budgeted, and it shrinks as the ask approaches 1).
export function sizeForAsk(ask, equity) {
  const frac =
    ask >= 0.99 ? 0.003 : ask >= 0.97 ? 0.0025 : ask >= 0.94 ? 0.002 : 0.00125;
  return Math.min(equity * frac, equity * CONFIG.maxMarketFrac);
}

// Rank candidates: convergence yield per day to settlement, haircut for
// spread and for asks far from certain (tail risk is not linear in
// 1 - ask under gamma=10).
export function scoreCandidate(c, nowMs) {
  const days = Math.max((c.endsAt - nowMs) / DAY_MS, 0.25);
  const discount = 1 - c.ask;
  const tailHaircut = c.ask >= 0.99 ? 1 : c.ask >= 0.97 ? 0.8 : c.ask >= 0.94 ? 0.55 : 0.35;
  const spreadPenalty = 1 - Math.min(c.spread / 0.02, 0.6);
  const inWindow = c.endsAt <= RACE_DEADLINE_MS ? 1 : 0.35;
  return (discount / days) * tailHaircut * spreadPenalty * inWindow;
}

export function isCandidate(c, nowMs) {
  if (!c.tradable || c.closeOnly) return false;
  if (!(c.ask >= CONFIG.minAsk && c.ask <= CONFIG.maxAsk)) return false;
  if (!(c.bid > 0 && c.spread <= CONFIG.maxSpread)) return false;
  if (c.volume24 < CONFIG.minVolume24 || c.liquidity < CONFIG.minLiquidity) return false;
  if (c.endsAt <= nowMs + 3_600_000) return false; // settling within the hour: no time to be right
  if (c.endsAt > RACE_DEADLINE_MS && c.ask < CONFIG.longDatedMinAsk) return false;
  return true;
}

// Cumulative fills the pacing curve wants by now: linear from race open
// to 12h before the deadline, so the gate is cleared early, not late.
export function pacingTarget(nowMs) {
  const start = RACE_OPEN_MS;
  const end = RACE_DEADLINE_MS - 12 * 3_600_000;
  if (nowMs <= start) return 0;
  if (nowMs >= end) return CONFIG.targetFills;
  return Math.floor((CONFIG.targetFills * (nowMs - start)) / (end - start));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const asList = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));

async function fetchJson(url, init = {}, timeoutMs = 30_000) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json', 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).host}${new URL(url).pathname}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

function api(state, path, init = {}) {
  return fetchJson(`${state.baseUrl}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${state.apiKey}`, ...(init.headers ?? {}) },
  });
}

// Polymarket markets that could match a listed instrument: everything
// ending inside/just after the race window, plus the most-traded page
// for the long-dated contracts. Matched by normalized question text.
async function fetchGammaMarkets() {
  const byQuestion = new Map();
  const add = (markets) => {
    for (const m of markets) {
      if (!m.question || !m.endDate) continue;
      const tokens = asList(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (tokens.length !== 2) continue;
      byQuestion.set(norm(m.question), {
        question: m.question,
        slug: m.slug,
        endsAt: Date.parse(m.endDate),
        volume24: Number(m.volume24hr) || 0,
        liquidity: Number(m.liquidityNum ?? m.liquidity) || 0,
        tokens,
      });
    }
  };
  const soon = await fetchJson(
    'https://gamma-api.polymarket.com/markets?active=true&closed=false&limit=500' +
      `&end_date_min=${new Date(RACE_OPEN_MS).toISOString()}&end_date_max=${new Date(RACE_DEADLINE_MS + DAY_MS).toISOString()}`,
  );
  add(soon);
  const top = await fetchJson(
    'https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=500',
  );
  add(top);
  return byQuestion;
}

async function fetchBooks(tokens) {
  const books = new Map();
  if (!tokens.length) return books;
  const docs = await fetchJson('https://clob.polymarket.com/books', {
    method: 'POST',
    body: JSON.stringify(tokens.map((t) => ({ token_id: t }))),
  });
  for (const doc of docs) {
    const bids = (doc.bids ?? []).map((l) => Number(l.price)).filter(Number.isFinite);
    const asks = (doc.asks ?? []).map((l) => Number(l.price)).filter(Number.isFinite);
    if (bids.length && asks.length) {
      const bid = Math.max(...bids);
      const ask = Math.min(...asks);
      books.set(doc.asset_id, { bid, ask, spread: ask - bid });
    }
  }
  return books;
}

async function listInstruments(state) {
  const items = [];
  let cursor = '';
  do {
    const page = await api(
      state,
      `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    );
    items.push(...(page.items ?? []));
    cursor = page.has_more ? page.next_cursor : '';
  } while (cursor);
  return items;
}

// Join instruments + Gamma + CLOB into priced candidates. The YES side
// of a Polymarket market is outcome index 0, NO is index 1.
async function pricedCandidates(state, nowMs) {
  const [instruments, gamma] = await Promise.all([listInstruments(state), fetchGammaMarkets()]);
  const joined = [];
  for (const inst of instruments) {
    const market = gamma.get(norm(inst.name));
    if (!market) continue;
    const idx = inst.outcome_side === 'no' ? 1 : 0;
    joined.push({
      symbol: inst.symbol,
      question: inst.name,
      side: inst.outcome_side,
      tradable: Boolean(inst.tradable),
      closeOnly: Boolean(inst.close_only),
      minQty: Number(inst.min_qty) || 5,
      token: market.tokens[idx],
      endsAt: market.endsAt,
      volume24: market.volume24,
      liquidity: market.liquidity,
    });
  }
  const books = await fetchBooks(joined.map((c) => c.token));
  const priced = [];
  for (const c of joined) {
    const book = books.get(c.token);
    if (!book) continue;
    priced.push({ ...c, ...book, score: 0 });
  }
  for (const c of priced) c.score = scoreCandidate(c, nowMs);
  return { instruments: instruments.length, matched: joined.length, priced };
}

function loadState(path) {
  if (path && existsSync(path)) {
    try { return JSON.parse(readFileSync(path, 'utf8')); } catch { /* start fresh */ }
  }
  return { seq: 0, fillsAssumed: 0, entries: {}, peakEquity: 0, flattened: false };
}

function saveState(state) {
  if (!state.stateFile) return;
  const tmp = `${state.stateFile}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state.data, null, 2)}\n`);
  renameSync(tmp, state.stateFile);
}

function log(state, event, fields = {}) {
  const line = JSON.stringify({ t: new Date().toISOString(), event, ...fields });
  console.log(line);
  if (state.logFile) appendFileSync(state.logFile, `${line}\n`);
}

async function placeOrder(state, order) {
  state.data.seq += 1;
  const clientOrderId = `mf1.${state.commit8}.${state.data.seq}`;
  const body = { client_order_id: clientOrderId, asset_class: 'prediction', time_in_force: 'gtc', ...order };
  if (state.dry) {
    log(state, 'dry_order', { clientOrderId, ...order });
    state.data.fillsAssumed += 1;
    return { dry: true, clientOrderId };
  }
  const accepted = await api(state, '/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  const status = accepted.order?.status ?? 'accepted';
  const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
  const filled = Number(accepted.order?.filled_qty ?? 0);
  if (filled > 0 || status === 'filled' || status === 'accepted') state.data.fillsAssumed += 1;
  log(state, 'order', { clientOrderId, orderId, status, filledQty: filled, ...order });
  saveState(state);
  return accepted;
}

async function step(state) {
  const nowMs = Date.now();
  const [account, posList] = await Promise.all([
    state.dry && !state.apiKey ? { equity: state.dryEquity } : api(state, '/v1/account'),
    state.dry && !state.apiKey ? { items: [] } : api(state, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? account.cash ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('account equity unavailable');
  state.data.peakEquity = Math.max(state.data.peakEquity, equity);

  const positions = new Map(
    (posList.items ?? [])
      .filter((p) => Number(p.qty) > 0)
      .map((p) => [String(p.symbol), { qty: Number(p.qty), qtyText: String(p.qty) }]),
  );
  const { instruments, matched, priced } = await pricedCandidates(state, nowMs);
  const bySymbol = new Map(priced.map((c) => [c.symbol, c]));
  const heldValue = [...positions].reduce((sum, [symbol, pos]) => {
    const c = bySymbol.get(symbol);
    return sum + pos.qty * (c ? (c.bid + c.ask) / 2 : 0.95);
  }, 0);
  log(state, 'cycle', {
    equity: Math.round(equity),
    positions: positions.size,
    heldValue: Math.round(heldValue),
    fillsAssumed: state.data.fillsAssumed,
    pacingTarget: pacingTarget(nowMs),
    instruments,
    matched,
    candidates: priced.filter((c) => isCandidate(c, nowMs)).length,
    hoursToDeadline: Math.round(((RACE_DEADLINE_MS - nowMs) / 3_600_000) * 10) / 10,
  });

  // Flatten window: sell everything sellable, then stay flat.
  if (nowMs >= RACE_DEADLINE_MS - CONFIG.flattenBeforeMs) {
    for (const [symbol, pos] of positions) {
      const c = bySymbol.get(symbol);
      if (c && !(c.bid > 0)) continue;
      try {
        await placeOrder(state, { symbol, side: 'sell', type: 'market', qty: pos.qtyText });
        delete state.data.entries[symbol];
      } catch (err) {
        log(state, 'order_error', { symbol, side: 'sell', why: 'flatten', error: err.message });
      }
    }
    state.data.flattened = true;
    saveState(state);
    return;
  }

  // Exits first: repriced certainty gets cut, near-settlement gains banked.
  for (const [symbol, pos] of positions) {
    const c = bySymbol.get(symbol);
    if (!c) continue;
    const entry = state.data.entries[symbol];
    const cut = c.bid < CONFIG.cutFloor || (entry && c.bid <= entry.ask - CONFIG.cutDrop);
    const bank = c.bid >= CONFIG.takeProfitBid && c.endsAt - nowMs > 12 * 3_600_000;
    if (!cut && !bank) continue;
    try {
      await placeOrder(state, { symbol, side: 'sell', type: 'market', qty: pos.qtyText });
      log(state, 'exit', { symbol, why: cut ? 'cut' : 'take_profit', bid: c.bid, entryAsk: entry?.ask ?? null });
      delete state.data.entries[symbol];
      positions.delete(symbol);
    } catch (err) {
      log(state, 'order_error', { symbol, side: 'sell', error: err.message });
    }
  }

  if (nowMs >= RACE_DEADLINE_MS - CONFIG.stopOpenBeforeMs) {
    log(state, 'no_open', { why: 'inside stop-open window' });
    saveState(state);
    return;
  }
  if (positions.size >= CONFIG.maxPositions) {
    log(state, 'no_open', { why: 'max positions', positions: positions.size });
    saveState(state);
    return;
  }

  // Exposure already committed, per theme cluster.
  const clusterUsed = new Map();
  for (const [symbol, pos] of positions) {
    const c = bySymbol.get(symbol);
    const value = pos.qty * (c ? (c.bid + c.ask) / 2 : 0.95);
    const name = c ? clusterOf(c.question).name : 'other';
    clusterUsed.set(name, (clusterUsed.get(name) ?? 0) + value);
  }
  let exposure = heldValue;
  const behindPacing = state.data.fillsAssumed < pacingTarget(nowMs);
  const ranked = priced
    .filter((c) => isCandidate(c, nowMs) && !positions.has(c.symbol))
    .sort((a, b) => b.score - a.score);

  if (state.dry) {
    for (const c of ranked.slice(0, 20)) {
      log(state, 'candidate', {
        symbol: c.symbol,
        side: c.side,
        question: c.question,
        bid: c.bid,
        ask: c.ask,
        spread: Math.round(c.spread * 1000) / 1000,
        endsAt: new Date(c.endsAt).toISOString(),
        volume24: Math.round(c.volume24),
        sizeUsd: Math.round(sizeForAsk(c.ask, equity)),
        score: Number(c.score.toFixed(5)),
      });
    }
  }

  let opened = 0;
  for (const c of ranked) {
    if (opened >= CONFIG.maxOpensPerCycle) break;
    if (positions.size + opened >= CONFIG.maxPositions) break;
    // Without a pacing deficit, only the top of the book is worth opening
    // in size; the tail waits for later cycles / freed cash.
    if (!behindPacing && opened >= 2 && state.data.fillsAssumed >= 10) break;
    const size = sizeForAsk(c.ask, equity);
    const cluster = clusterOf(c.question);
    if (exposure + size > equity * CONFIG.maxTotalFrac) continue;
    if ((clusterUsed.get(cluster.name) ?? 0) + size > equity * cluster.cap) continue;
    if (size / c.ask < c.minQty) continue;
    try {
      await placeOrder(state, {
        symbol: c.symbol,
        side: 'buy',
        type: 'market',
        notional: size.toFixed(2),
      });
      state.data.entries[c.symbol] = { ask: c.ask, notional: size, at: new Date().toISOString(), question: c.question };
      exposure += size;
      clusterUsed.set(cluster.name, (clusterUsed.get(cluster.name) ?? 0) + size);
      opened += 1;
      log(state, 'opened', { symbol: c.symbol, ask: c.ask, sizeUsd: Math.round(size), cluster: cluster.name });
    } catch (err) {
      log(state, 'order_error', { symbol: c.symbol, side: 'buy', error: err.message });
    }
  }
  if (!opened) log(state, 'no_open', { why: 'no candidate passed caps/filters', ranked: ranked.length });
  saveState(state);
}

async function main() {
  const credsFile = resolve(
    process.env.CREDS_FILE ?? join(homedir(), '.predicted-predictions-week', 'agent.json'),
  );
  const creds = existsSync(credsFile) ? JSON.parse(readFileSync(credsFile, 'utf8')) : {};
  const apiKey = process.env.CT_API_KEY?.trim() || creds.api_key || '';
  const commit8 = (process.env.RACE_COMMIT8 ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars of the submitted commit');
  const dry = process.env.DRY_RUN === '1';
  if (!apiKey && !dry) throw new Error(`Missing CT_API_KEY / creds file ${credsFile}`);
  const state = {
    baseUrl: (process.env.PREDICTED_API_URL ?? 'https://api.predicted.gg').replace(/\/+$/, ''),
    apiKey,
    commit8,
    dry,
    dryEquity: Number(process.env.DRY_EQUITY) || 100_000,
    pollSec: Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || 900),
    stateFile: process.env.STATE_FILE ? resolve(process.env.STATE_FILE) : null,
    logFile: process.env.LOG_FILE ? resolve(process.env.LOG_FILE) : null,
    data: loadState(process.env.STATE_FILE ? resolve(process.env.STATE_FILE) : null),
  };
  log(state, 'start', { dry, commit8, fillsAssumed: state.data.fillsAssumed, seq: state.data.seq });
  while (true) {
    try {
      await step(state);
    } catch (err) {
      log(state, 'cycle_error', { error: err.message });
    }
    if (process.env.ONCE === '1') break;
    if (Date.now() > RACE_DEADLINE_MS + 3_600_000) {
      log(state, 'done', { why: 'race window over' });
      break;
    }
    await sleep(state.pollSec * 1000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

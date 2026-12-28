// Harbor Options Steady: a tiny defined-risk long-options bot for predicted.gg.
//
// Why this shape: the race scores MPPM with gamma = 10 over five NYSE
// sessions, so variance is punished hard and premium decay is the enemy.
// The bot therefore buys only long options (max loss = premium paid),
// keeps total premium near 1.4% of equity, uses a far Deribit expiry so
// daily theta is a small fraction of premium, and only trades contracts
// whose quoted spread is at most 5% of mid (wider spreads pay extra cost
// on predicted.gg and are refused outright past 10%).
//
// Book, built in three tranches hours apart so one bad print cannot
// fill the whole book at one price:
//   - BTC_USDC near-the-money call + put straddle on Deribit (24/7)
//   - ETH_USDC near-the-money call + put straddle on Deribit (24/7)
//   - SPY call + put strangle in the NYSE session (also puts a US
//     listed fill in the window, which the scoring grid needs)
// A light momentum tilt shifts premium toward the trending side; with
// no clear trend the straddle stays balanced. Each Deribit leg is sold
// at +40% over its average cost or cut at -50%. A daily loss guard
// stops new entries, and a hard equity guard flattens the Deribit legs.
// No short option is ever opened, and no non-option order is sent.
//
// Every race order is tagged mf1.<commit8>.<n> with a counter that is
// persisted before the order is sent, so a restart never reuses an id
// and the tagged share stays at 100% of accepted orders.
//
// Environment:
//   CT_API_KEY       predicted.gg agent key (required, never committed)
//   RACE_COMMIT8     first 8 hex chars of the submitted commit (required)
//   BOT_STATE_FILE   state path (default ./bot-state.json)
//   POLL_SEC         seconds between cycles (default 120)
//   ONCE             "1" runs one cycle and exits
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const DERIBIT = 'https://www.deribit.com/api/v2/public';
const RACE_END_MS = Date.parse('2027-01-04T21:30:00Z');
const PREMIUM_BUDGET_FRAC = 0.0125; // Deribit premium target vs equity; SPY adds a little
const TRANCHES = 3;
const TRANCHE_GAP_MS = 4 * 60 * 60 * 1000;
const MAX_SPREAD_FRAC = 0.05;
const TAKE_PROFIT = 0.4;
const STOP_LOSS = -0.5;
const DAILY_LOSS_GUARD = 0.006; // stop new entries after -0.6% in a UTC day
const HARD_GUARD_FRAC = 0.992; // flatten Deribit legs below 99.2% of start
const BTC_SHARE = 0.55;
const ETH_SHARE = 0.3;
// SPY strangle gets the remaining share as a guide; one contract a side.
// predicted.gg lists Deribit options out to the January 2027 monthly;
// that is the far expiry this race can actually trade, and the one with
// the smallest daily theta as a share of premium among listed expiries.
const EXPIRIES = [
  { tag: '29JAN27', ms: Date.parse('2027-01-29T08:00:00Z') },
];
const OCC_RE = /^[A-Z]{1,6}\d{6}[CP]\d{8}$/;

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function requiredEnv(name) {
  const v = (process.env[name] || '').trim();
  if (!v) throw new Error(`missing environment variable ${name}`);
  return v;
}

async function fetchJson(url, init = {}, timeoutMs = 20000) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json', ...(init.headers || {}) },
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 300) }; }
  if (!res.ok) {
    const detail = body && (body.message || body.code) ? `${body.code || ''} ${body.message || ''}`.trim() : text.slice(0, 300);
    throw new Error(`HTTP ${res.status} ${url.split('?')[0]}: ${detail}`);
  }
  return body;
}

function api(path, init = {}) {
  return fetchJson(`${API}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${requiredEnv('CT_API_KEY')}`,
      'content-type': 'application/json',
      ...(init.headers || {}),
    },
  });
}

function loadState(path) {
  if (existsSync(path)) {
    try {
      const s = JSON.parse(readFileSync(path, 'utf8'));
      if (s && typeof s.seq === 'number') return s;
    } catch (err) {
      log(`state file unreadable (${err.message}); starting fresh state`);
    }
  }
  return {
    seq: 0,
    startEquity: null,
    dayKey: null,
    dayStartEquity: null,
    tranchesDone: 0,
    nextTrancheAt: 0,
    currentTranche: null,
    spyLegs: {},
    spyAttempts: 0,
    fills: 0,
    exits: 0,
    flattened: false,
    momentum: {},
    lastEquity: null,
  };
}

function saveState(path, state) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
}

// --- market data the venue does not serve: Deribit public tickers ---

async function deribitIndex(name) {
  const doc = await fetchJson(`${DERIBIT}/get_index_price?index_name=${name}`);
  const price = Number(doc?.result?.index_price);
  if (!Number.isFinite(price) || price <= 0) throw new Error(`no Deribit index for ${name}`);
  return price;
}

async function deribitTicker(symbol) {
  const doc = await fetchJson(`${DERIBIT}/ticker?instrument_name=${encodeURIComponent(symbol)}`);
  const r = doc?.result || {};
  const bid = Number(r.best_bid_price);
  const ask = Number(r.best_ask_price);
  if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask <= 0 || ask < bid) return null;
  const mid = (bid + ask) / 2;
  return { bid, ask, mid, spreadFrac: (ask - bid) / mid, mark: Number(r.mark_price) || mid };
}

function pickExpiry(nowMs) {
  // The farthest listed expiry still ahead of us.
  for (const e of EXPIRIES) {
    if (e.ms > nowMs) return e.tag;
  }
  return EXPIRIES[EXPIRIES.length - 1].tag;
}

function roundStrike(spot, step) {
  return Math.max(step, Math.round(spot / step) * step);
}

// Momentum from hourly closes: fast EMA vs slow EMA, as a signed score.
// Cached in state for 30 minutes; any failure reads as no trend.
async function momentumScore(state, yahooSymbol) {
  const cached = state.momentum[yahooSymbol];
  if (cached && Date.now() - cached.at < 30 * 60 * 1000) return cached.score;
  let score = 0;
  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol)}?range=5d&interval=1h`;
    const doc = await fetchJson(url, { headers: { 'user-agent': 'Mozilla/5.0' } }, 15000);
    const closes = (doc?.chart?.result?.[0]?.indicators?.quote?.[0]?.close || [])
      .map(Number)
      .filter((x) => Number.isFinite(x) && x > 0);
    if (closes.length >= 30) {
      const ema = (period) => {
        const k = 2 / (period + 1);
        let v = closes[0];
        for (const c of closes) v = c * k + v * (1 - k);
        return v;
      };
      score = (ema(12) - ema(26)) / ema(26);
    }
  } catch (err) {
    log(`momentum ${yahooSymbol} unavailable (${err.message}); balanced straddle`);
  }
  state.momentum[yahooSymbol] = { at: Date.now(), score };
  return score;
}

function callShareFor(score) {
  if (score > 0.004) return 0.65;
  if (score < -0.004) return 0.35;
  return 0.5;
}

// Quantity in whole steps nearest the premium allocation, never below
// one step. Steps are coarse (0.01 BTC of a straddle is real money),
// so nearest-step keeps the book close to its budget.
function qtyForPremium(allocUsd, ask, step) {
  const raw = allocUsd / ask / step;
  const steps = Math.max(1, Math.round(raw));
  return Number((steps * step).toFixed(4));
}

function qtyText(qty, step) {
  return qty.toFixed(step < 0.05 ? 2 : 1);
}

// --- orders ---

async function placeOrder(state, statePath, commit8, order) {
  state.seq += 1;
  const clientOrderId = `mf1.${commit8}.${state.seq}`;
  saveState(statePath, state); // counter is durable before the order exists
  const accepted = await api('/v1/orders', {
    method: 'POST',
    body: JSON.stringify({ client_order_id: clientOrderId, asset_class: 'option', type: 'market', time_in_force: 'day', ...order }),
  });
  const o = accepted?.order || {};
  const filledQty = Number(o.filled_qty ?? o.filledQty ?? 0);
  const status = String(o.status || 'accepted');
  if (filledQty > 0 || status === 'filled' || status === 'partially_filled') state.fills += 1;
  log(`order ${clientOrderId} ${order.side} ${order.qty} ${order.symbol} status=${status} filled_qty=${o.filled_qty ?? '?'}`);
  saveState(statePath, state);
  return accepted;
}

async function accountAndPositions() {
  const [account, posDoc] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const equity = Number(account?.equity ?? account?.account?.equity ?? 0);
  const items = posDoc?.items || posDoc?.positions || (Array.isArray(posDoc) ? posDoc : []);
  return { account, equity, positions: items };
}

function positionAvgCost(p) {
  const qty = Math.abs(Number(p.qty ?? 0));
  const direct = Number(p.avg_cost ?? p.average_cost ?? p.avg_price ?? p.average_price ?? p.entry_price ?? NaN);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const basis = Number(p.cost_basis ?? p.costBasis ?? NaN);
  if (Number.isFinite(basis) && basis !== 0 && qty > 0) {
    const mult = OCC_RE.test(String(p.symbol || '')) ? 100 : 1;
    return Math.abs(basis) / qty / mult;
  }
  return null;
}

// Sell a whole long Deribit leg when its bid proves the exit rule.
// SPY legs are held: there is no free OPRA quote here to judge them by,
// and one contract a side cannot hurt the book.
async function manageExits(state, statePath, commit8, positions, flatten) {
  for (const p of positions) {
    const symbol = String(p.symbol || '');
    const qty = Number(p.qty ?? 0);
    if (!symbol || qty <= 0 || OCC_RE.test(symbol)) continue;
    const avg = positionAvgCost(p);
    let ticker = null;
    try { ticker = await deribitTicker(symbol); } catch { ticker = null; }
    if (!ticker) continue;
    let reason = null;
    if (flatten) reason = 'hard guard flatten';
    else if (avg && ticker.bid >= avg * (1 + TAKE_PROFIT)) reason = `take profit bid ${ticker.bid} vs avg ${avg}`;
    else if (avg && ticker.bid <= avg * (1 + STOP_LOSS)) reason = `stop loss bid ${ticker.bid} vs avg ${avg}`;
    if (!reason) continue;
    log(`exit ${symbol} qty=${p.qty}: ${reason}`);
    try {
      await placeOrder(state, statePath, commit8, { symbol, side: 'sell', qty: String(p.qty) });
      state.exits += 1;
      saveState(statePath, state);
    } catch (err) {
      log(`exit order for ${symbol} refused: ${err.message}`);
    }
  }
}

// One tranche: a BTC straddle and an ETH straddle at the money on the
// far expiry. Legs already filled in this tranche are remembered, so a
// refused leg retries later without duplicating the legs that filled.
async function runTranche(state, statePath, commit8, equity) {
  if (!state.currentTranche) {
    state.currentTranche = { index: state.tranchesDone + 1, legs: {}, attempts: 0 };
  }
  const tranche = state.currentTranche;
  tranche.attempts += 1;
  const budget = (equity * PREMIUM_BUDGET_FRAC) / TRANCHES;
  const expiry = pickExpiry(Date.now());
  const books = [
    { key: 'BTC', index: 'btc_usdc', yahoo: 'BTC-USD', share: BTC_SHARE, strikeStep: 1000, qtyStep: 0.01 },
    { key: 'ETH', index: 'eth_usdc', yahoo: 'ETH-USD', share: ETH_SHARE, strikeStep: 50, qtyStep: 0.1 },
  ];
  let allDone = true;
  for (const book of books) {
    const alloc = budget * book.share;
    let spot;
    try {
      spot = await deribitIndex(book.index);
    } catch (err) {
      log(`${book.key} index unavailable: ${err.message}`);
      allDone = false;
      continue;
    }
    const strike = roundStrike(spot, book.strikeStep);
    const score = await momentumScore(state, book.yahoo);
    const callShare = callShareFor(score);
    const legs = [
      { side: 'C', share: callShare },
      { side: 'P', share: 1 - callShare },
    ];
    // Price both legs first so sizing can respect the tranche budget.
    const priced = [];
    for (const leg of legs) {
      const symbol = `${book.key}_USDC-${expiry}-${strike}-${leg.side}`;
      const legKey = `${book.key}-${leg.side}`;
      if (tranche.legs[legKey]) { priced.push({ ...leg, symbol, legKey, done: true }); continue; }
      let ticker = null;
      try { ticker = await deribitTicker(symbol); } catch { ticker = null; }
      if (!ticker) {
        log(`${symbol}: no usable Deribit quote; will retry`);
        allDone = false;
        priced.push({ ...leg, symbol, legKey, ticker: null });
        continue;
      }
      if (ticker.spreadFrac > MAX_SPREAD_FRAC) {
        log(`${symbol}: spread ${(ticker.spreadFrac * 100).toFixed(2)}% of mid over 5% cap; will retry`);
        allDone = false;
        priced.push({ ...leg, symbol, legKey, ticker: null });
        continue;
      }
      const qty = qtyForPremium(alloc * leg.share, ticker.ask, book.qtyStep);
      priced.push({ ...leg, symbol, legKey, ticker, qty });
    }
    // Trim the dearer leg a step at a time if rounding overshot budget.
    const live = priced.filter((l) => l.ticker && l.qty);
    let premium = live.reduce((sum, l) => sum + l.qty * l.ticker.ask, 0);
    while (premium > alloc * 1.2) {
      const dearest = live
        .filter((l) => l.qty > book.qtyStep)
        .sort((a, b) => b.qty * b.ticker.ask - a.qty * a.ticker.ask)[0];
      if (!dearest) break;
      dearest.qty = Number((dearest.qty - book.qtyStep).toFixed(4));
      premium = live.reduce((sum, l) => sum + l.qty * l.ticker.ask, 0);
    }
    for (const leg of priced) {
      if (leg.done || !leg.ticker) continue;
      const qty = qtyText(leg.qty, book.qtyStep);
      log(`tranche ${tranche.index} buy ${qty} ${leg.symbol} ask=${leg.ticker.ask} spread=${(leg.ticker.spreadFrac * 100).toFixed(2)}% momentum=${score.toFixed(4)}`);
      try {
        await placeOrder(state, statePath, commit8, { symbol: leg.symbol, side: 'buy', qty });
        tranche.legs[leg.legKey] = { symbol: leg.symbol, qty, at: new Date().toISOString() };
        saveState(statePath, state);
      } catch (err) {
        log(`buy ${leg.symbol} refused: ${err.message}; will retry`);
        allDone = false;
      }
    }
  }
  if (allDone) {
    state.tranchesDone += 1;
    state.currentTranche = null;
    state.nextTrancheAt = Date.now() + TRANCHE_GAP_MS;
    log(`tranche complete (${state.tranchesDone}/${TRANCHES}); next not before ${new Date(state.nextTrancheAt).toISOString()}`);
  } else if (tranche.attempts >= 40) {
    // Give up on the stubborn legs rather than chase a bad quote all
    // week; the fills already made still count toward the minimum.
    log(`tranche ${tranche.index} abandoned after ${tranche.attempts} attempts with legs ${Object.keys(tranche.legs).join(',')}`);
    state.tranchesDone += 1;
    state.currentTranche = null;
    state.nextTrancheAt = Date.now() + TRANCHE_GAP_MS;
  } else {
    state.nextTrancheAt = Date.now() + 20 * 60 * 1000;
    log(`tranche ${tranche.index} incomplete; retry after ${new Date(state.nextTrancheAt).toISOString()}`);
  }
  saveState(statePath, state);
}

// NYSE regular session in UTC during this race (EST, UTC-5):
// 14:30-21:00, Monday to Friday, closed Friday 2027-01-01. Entries
// stop at 20:30 UTC so a late fill never races the close, and the
// December 31 early close is covered by retrying on January 4.
function spySessionOpen(now = new Date()) {
  const day = now.getUTCDay();
  if (day === 0 || day === 6) return false;
  if (now.toISOString().slice(0, 10) === '2027-01-01') return false;
  const mins = now.getUTCHours() * 60 + now.getUTCMinutes();
  return mins >= 14 * 60 + 35 && mins <= 20 * 60 + 30;
}

async function spySpot() {
  const url = 'https://query1.finance.yahoo.com/v8/finance/chart/SPY?range=1d&interval=5m';
  const doc = await fetchJson(url, { headers: { 'user-agent': 'Mozilla/5.0' } }, 15000);
  const price = Number(doc?.chart?.result?.[0]?.meta?.regularMarketPrice);
  if (!Number.isFinite(price) || price <= 0) throw new Error('no SPY spot price');
  return price;
}

function occSymbol(root, expiryYymmdd, side, strike) {
  const strikeText = String(Math.round(strike * 1000)).padStart(8, '0');
  return `${root}${expiryYymmdd}${side}${strikeText}`;
}

// One SPY strangle, strikes about 2.5% either side of spot expiring
// 2027-01-15: near enough that OPRA spreads stay tight and the order
// fills, far enough that one contract a side stays a small premium.
async function runSpyStrangle(state, statePath, commit8) {
  if (state.spyLegs.C && state.spyLegs.P) return;
  if (!spySessionOpen()) return;
  const today = new Date().toISOString().slice(0, 10);
  if (state.spyAttemptDay !== today) {
    state.spyAttemptDay = today;
    state.spyAttempts = 0;
  }
  if (state.spyAttempts >= 90) return;
  state.spyAttempts += 1;
  let spot;
  try {
    spot = await spySpot();
  } catch (err) {
    log(`SPY spot unavailable: ${err.message}`);
    saveState(statePath, state);
    return;
  }
  const callStrike = Math.ceil((spot * 1.025) / 5) * 5;
  const putStrike = Math.floor((spot * 0.975) / 5) * 5;
  const legs = [
    { side: 'C', symbol: occSymbol('SPY', '270115', 'C', callStrike) },
    { side: 'P', symbol: occSymbol('SPY', '270115', 'P', putStrike) },
  ];
  for (const leg of legs) {
    if (state.spyLegs[leg.side]) continue;
    log(`SPY strangle buy 1 ${leg.symbol} (spot ${spot})`);
    try {
      await placeOrder(state, statePath, commit8, { symbol: leg.symbol, side: 'buy', qty: '1' });
      state.spyLegs[leg.side] = { symbol: leg.symbol, at: new Date().toISOString() };
    } catch (err) {
      log(`buy ${leg.symbol} refused: ${err.message}; will retry in session`);
    }
    saveState(statePath, state);
  }
}

async function cycle(state, statePath, commit8) {
  const { equity, positions } = await accountAndPositions();
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('account equity unavailable');
  if (state.startEquity === null) state.startEquity = equity;
  const dayKey = new Date().toISOString().slice(0, 10);
  if (state.dayKey !== dayKey) {
    state.dayKey = dayKey;
    state.dayStartEquity = equity;
  }
  state.lastEquity = equity;
  const open = positions.filter((p) => Number(p.qty ?? 0) !== 0);
  log(`equity=${equity.toFixed(2)} positions=${open.map((p) => `${p.symbol}:${p.qty}`).join(' ') || 'none'} fills=${state.fills} tranches=${state.tranchesDone}/${TRANCHES} spy=${Object.keys(state.spyLegs).join('') || '-'}`);
  saveState(statePath, state);

  const hardGuard = equity < state.startEquity * HARD_GUARD_FRAC;
  if (hardGuard && !state.flattened) {
    log(`hard guard: equity ${equity.toFixed(2)} below ${(state.startEquity * HARD_GUARD_FRAC).toFixed(2)}; flattening Deribit legs`);
    await manageExits(state, statePath, commit8, positions, true);
    state.flattened = true;
    saveState(statePath, state);
    return;
  }
  await manageExits(state, statePath, commit8, positions, false);

  if (Date.now() >= RACE_END_MS) {
    log('race window ended; holding what remains for the final reading');
    return;
  }
  if (state.flattened) return;
  const dailyLoss = state.dayStartEquity ? (state.dayStartEquity - equity) / state.dayStartEquity : 0;
  if (dailyLoss > DAILY_LOSS_GUARD) {
    log(`daily loss guard: ${(dailyLoss * 100).toFixed(3)}% down today; no new entries`);
    return;
  }
  // A fourth tranche only replaces premium that an exit already freed,
  // or tops the book up if fills are still short of the minimum late.
  const lateTopUp = Date.now() > Date.parse('2027-01-02T00:00:00Z') && state.fills < 10;
  const trancheLimit = state.exits > 0 || lateTopUp ? TRANCHES + 1 : TRANCHES;
  if (state.tranchesDone < trancheLimit && Date.now() >= state.nextTrancheAt) {
    await runTranche(state, statePath, commit8, equity);
  }
  await runSpyStrangle(state, statePath, commit8);
}

async function main() {
  requiredEnv('CT_API_KEY');
  const commit8 = requiredEnv('RACE_COMMIT8').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex characters');
  const statePath = resolve(process.env.BOT_STATE_FILE || 'bot-state.json');
  const pollSec = Math.max(30, Number(process.env.POLL_SEC || 120));
  const state = loadState(statePath);
  log(`Harbor Options Steady starting commit8=${commit8} state=${statePath} poll=${pollSec}s seq=${state.seq}`);
  while (true) {
    try {
      await cycle(state, statePath, commit8);
    } catch (err) {
      log(`cycle error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

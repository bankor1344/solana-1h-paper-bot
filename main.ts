// Solana 1H Bar paper bot (solana-bars-1h universe, 72h final).
// Slightly more beta than a purely selective variant: a shorter warm-up
// and looser entry thresholds, so a rising final window is captured
// earlier, while the regime sizing still cuts exposure in a downtrend.
//
// The dev window is a broad downtrend where buy-and-hold loses ~8.6% and
// plain momentum loses more: buying strength without a regime filter is
// just beta with fees. So this bot is selective and mostly in cash unless
// a symbol shows a real uptrend (12h momentum, EMA5 above EMA13, a
// volatility-scaled score), sizes by regime (full 25% weights only when
// the equal-weight index itself is rising over 24h, smaller otherwise),
// and exits on a stop, a trailing stop, or loss of rank after a minimum
// hold. A pace rule relaxes the filters late in the window if fills are
// behind the 8-trade guardrail, with small weights so the forced trades
// cannot do much damage. Deterministic: history comes only from bars.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const WARM_BARS = 18; // bars of history before the first entry
const REGIME_MIN = 0.008; // index 24h return that counts as risk-on
const K_ON = 4;
const K_OFF = 2;
const W_ON = 0.25;
const W_OFF = 0.15;
const MIN_MOM12 = 0.02;
const MIN_SCORE = 0.5;
const EXIT_SCORE = -0.5;
const STOP = 0.05;
const TRAIL = 0.04;
const TRAIL_MIN_RET = 0.01;
const MIN_HOLD = 8;
const SLIPPAGE_BPS = 300;

interface Sym {
  closes: number[];
  emaFast: number;
  emaSlow: number;
  firstClose: number;
}

interface Held {
  entrySeq: number;
  peakClose: number;
}

const syms = new Map<string, Sym>();
const held = new Map<string, Held>();
const pending = new Map<string, number>(); // symbol -> seq decided
let fills = 0;

function ema(prev: number, x: number, span: number): number {
  const k = 2 / (span + 1);
  return prev === 0 ? x : x * k + prev * (1 - k);
}

function mom(s: Sym, h: number): number {
  const c = s.closes;
  if (c.length <= h) return c[c.length - 1]! / c[0]! - 1;
  return c[c.length - 1]! / c[c.length - 1 - h]! - 1;
}

function vol(s: Sym): number {
  const c = s.closes;
  const from = Math.max(1, c.length - 24);
  const rets: number[] = [];
  for (let i = from; i < c.length; i++) rets.push(Math.log(c[i]! / c[i - 1]!));
  if (rets.length < 2) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance) || 0.01;
}

await runBars({
  onBatch(state, batch) {
    for (const f of batch.fills) {
      pending.delete(f.symbol);
      if (f.status !== 'filled') continue;
      fills += 1;
      if (f.side === 'buy' && !held.has(f.symbol)) {
        const s = syms.get(f.symbol);
        held.set(f.symbol, {
          entrySeq: batch.seq,
          peakClose: s ? s.closes[s.closes.length - 1]! : 0,
        });
      }
      if (f.side === 'sell') held.delete(f.symbol);
    }
    for (const [symbol, seq] of pending) {
      if (batch.seq - seq > 2) pending.delete(symbol);
    }

    for (const bar of batch.bars) {
      const close = Number(bar.c);
      let s = syms.get(bar.symbol);
      if (!s) {
        s = { closes: [], emaFast: 0, emaSlow: 0, firstClose: close };
        syms.set(bar.symbol, s);
      }
      s.closes.push(close);
      if (s.closes.length > 200) s.closes.shift();
      s.emaFast = ema(s.emaFast, close, 5);
      s.emaSlow = ema(s.emaSlow, close, 13);
    }

    if (state.warmingUp) return [];
    const tradingSeq = batch.seq - state.warmupBars;
    if (tradingSeq < WARM_BARS && held.size === 0) return [];

    const symbols = state.hello.symbols.map((x) => x.symbol).filter((x) => syms.has(x));
    if (symbols.length === 0) return [];

    // Equal-weight index momentum over 24h (or since the start).
    let indexNow = 0;
    let indexThen = 0;
    for (const symbol of symbols) {
      const s = syms.get(symbol)!;
      indexNow += s.closes[s.closes.length - 1]! / s.firstClose;
      const back = s.closes[Math.max(0, s.closes.length - 1 - 24)]!;
      indexThen += back / s.firstClose;
    }
    const indexMom = indexNow / indexThen - 1;
    const riskOn = indexMom > REGIME_MIN;

    // Pace rule for the 8-trade guardrail in a 72-bar final.
    const behindPace = tradingSeq >= 36 && fills < 8;
    const desperate = tradingSeq >= 52 && fills < 8;

    const score = new Map<string, number>();
    for (const symbol of symbols) {
      const s = syms.get(symbol)!;
      const trend = s.emaFast / s.emaSlow - 1;
      score.set(symbol, (mom(s, 6) + 0.5 * mom(s, 12) + 2 * trend) / Math.sqrt(vol(s)));
    }
    const ranked = [...symbols].sort(
      (a, b) => score.get(b)! - score.get(a)! || (a < b ? -1 : 1),
    );

    const k = desperate ? 3 : behindPace ? 3 : riskOn ? K_ON : K_OFF;
    const weight = desperate ? 0.08 : behindPace ? 0.12 : riskOn ? W_ON : W_OFF;
    const minMom12 = desperate ? -1 : behindPace ? -0.05 : MIN_MOM12;
    const minScore = desperate ? -Infinity : behindPace ? -1 : MIN_SCORE;

    const want: string[] = [];
    for (const symbol of ranked) {
      if (want.length >= k) break;
      const s = syms.get(symbol)!;
      if (!desperate && s.emaFast < s.emaSlow) continue;
      if (mom(s, 12) < minMom12) continue;
      if (score.get(symbol)! < minScore) continue;
      want.push(symbol);
    }

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_bar;

    // Exits.
    for (const symbol of [...held.keys()].sort()) {
      const pos = state.positions.get(symbol);
      const s = syms.get(symbol);
      const h = held.get(symbol)!;
      if (!pos || !s || pending.has(symbol)) continue;
      const close = s.closes[s.closes.length - 1]!;
      if (close > h.peakClose) h.peakClose = close;
      const value = Number(state.value(symbol, pos.qty)) / 1e6;
      const cost = Number(pos.cost) / 1e6;
      const ret = cost > 0 ? value / cost - 1 : 0;
      const keep =
        want.includes(symbol) ||
        (ranked.slice(0, k + 1).includes(symbol) &&
          score.get(symbol)! > EXIT_SCORE &&
          mom(s, 12) > -0.02);
      const sell =
        ret < -STOP ||
        (h.peakClose > 0 && close < h.peakClose * (1 - TRAIL) && ret > TRAIL_MIN_RET) ||
        (!keep && batch.seq - h.entrySeq >= MIN_HOLD) ||
        (desperate && batch.seq - h.entrySeq >= 4 && !want.includes(symbol));
      if (sell && orders.length < maxOrders) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        pending.set(symbol, batch.seq);
      }
    }

    // Entries.
    let cash = state.cash;
    const equity = Number(state.equity);
    let openCount = state.positions.size;
    for (const symbol of want) {
      if (orders.length >= maxOrders) break;
      if (state.positions.has(symbol) || pending.has(symbol)) continue;
      if (openCount >= Math.max(k, 1)) break;
      if (openCount >= state.hello.caps.max_open_positions) break;
      const room = state.weightRoom(symbol);
      let amount = BigInt(Math.floor(weight * equity));
      if (amount > room) amount = room;
      if (amount > cash) amount = cash;
      if (amount < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: amount,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      pending.set(symbol, batch.seq);
      cash -= amount;
      openCount += 1;
    }

    return orders;
  },
});

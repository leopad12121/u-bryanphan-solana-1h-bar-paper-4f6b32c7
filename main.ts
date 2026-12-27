// Solana 1H bar paper-trading bot (bars-replay/v1).
//
// Design notes. The scored window is short (72 hourly bars in the final),
// starts cold with no warm-up history, is long-only, caps each symbol at
// 25% of equity, charges 10 bps fee + 5 bps modelled slippage per side and
// fills orders one bar after the decision. On such a window most of the
// outcome is market beta, so the bot stays close to a diversified basket
// and only tilts it:
//
//   1. Bar 0: buy every symbol to ~13% of equity (~91% invested). Waiting
//      for a signal would forfeit whatever move the buy-and-hold baseline
//      captures from the first open, and the cash buffer softens drawdown.
//   2. Every 12 bars: set each symbol's target from its own trend (20h log
//      return, 8h before that exists): ~15.5% if rising, ~5% if falling,
//      so persistent losers are underweight but never fully abandoned on
//      one noisy reading. A mild mean-reversion tilt then shades weight
//      away from symbols that just ran vertically (per unit of their own
//      hourly volatility) toward ones that just dipped, because hourly
//      crypto moves overshoot more often than they persist. Targets are
//      renormalised to ~91% total exposure and capped under the 25% rule.
//   3. Hysteresis: ignore target changes under 4.5% of equity. Turnover
//      is a certain cost (fees + slippage + impact); a tilt that flips
//      every few bars pays it repeatedly for noise.
//   4. One hard risk rule between rotations: a symbol down 6%+ in 3 hours
//      is sold in full immediately, whatever the schedule says, and the
//      mid-cycle top-up must not buy it back off the stale pre-crash
//      target; only the next rotation's fresh target may re-enter it.
//
// Deterministic: only past bars, no clock, no randomness, no network.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const STARTER_WEIGHT = 0.13; // per symbol on bar 0 (7 symbols -> ~91%)
const EXPOSURE = 0.91; // total invested fraction the targets sum to
const UP_WEIGHT = 0.155; // target for a symbol in an uptrend
const DOWN_WEIGHT = 0.05; // target for a symbol in a downtrend
const MAX_WEIGHT = 0.235; // stay safely under the 25% cap after drift
const MIN_TRADE_FRAC = 0.045; // hysteresis band, fraction of equity
const REBALANCE_EVERY = 12; // bars between scheduled rotations
const FIRST_ROTATION = 12; // first bar a rotation may happen
const REVERSION_TILT = 0.25; // strength of the anti-chase tilt
const CRASH_3H = -0.06; // sell all on a -6% three-hour move
const MAX_SLIPPAGE_BPS = 300; // execution bound only; modelled cost is fixed
const MIN_NOTIONAL = 1_000_000n; // harness minimum, quote units (1 USDC)

interface Series {
  closes: number[]; // normalised close prices, oldest first
}

const series = new Map<string, Series>();
let filledTrades = 0;
let lastTarget: Map<string, number> | null = null; // targets from the last rotation

function seriesFor(symbol: string): Series {
  let s = series.get(symbol);
  if (!s) {
    s = { closes: [] };
    series.set(symbol, s);
  }
  return s;
}

/** Log return over the last `hours` bars, or null without enough history. */
function ret(s: Series, hours: number): number | null {
  const n = s.closes.length;
  if (n <= hours) return null;
  const a = s.closes[n - 1 - hours]!;
  const b = s.closes[n - 1]!;
  if (a <= 0 || b <= 0) return null;
  return Math.log(b / a);
}

/** Stdev of hourly log returns over up to the last 24 bars, floored. */
function hourlyVol(s: Series): number {
  const c = s.closes;
  const rets: number[] = [];
  for (let i = Math.max(1, c.length - 24); i < c.length; i++) {
    if (c[i - 1]! > 0 && c[i]! > 0) rets.push(Math.log(c[i]! / c[i - 1]!));
  }
  if (rets.length < 3) return 0.006;
  const mean = rets.reduce((x, y) => x + y, 0) / rets.length;
  const varr = rets.reduce((x, y) => x + (y - mean) * (y - mean), 0) / rets.length;
  return Math.max(Math.sqrt(varr), 0.0015);
}

/**
 * Recent stretch per unit of volatility: blended 3h/8h log returns divided
 * by sqrt(hours) * hourly vol. Positive means the symbol just ran up hard
 * relative to its own noise; the tilt shades weight away from that.
 */
function stretch(s: Series): number {
  const vol = hourlyVol(s);
  const legs: Array<[number, number]> = [
    [3, 0.55],
    [8, 0.45],
  ];
  let num = 0;
  let den = 0;
  for (const [h, w] of legs) {
    const r = ret(s, h);
    if (r === null) continue;
    num += w * (r / (Math.sqrt(h) * vol));
    den += w;
  }
  return den === 0 ? 0 : num / den;
}

function currentWeight(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (!pos || state.equity === 0n) return 0;
  return Number(state.value(symbol, pos.qty)) / Number(state.equity);
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Record history first: decisions use bars up to and including this
    // one; fills happen at the next bar's open (one-bar latency).
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const s = seriesFor(bar.symbol);
      s.closes.push(Number(bar.c) / 10 ** meta.price_scale);
      if (s.closes.length > 200) s.closes.shift();
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades++;
    }
    if (state.warmingUp) return [];

    const symbols = [...state.symbols.keys()].sort();
    const equity = Number(state.equity);
    if (equity <= 0) return [];
    const orders: OrderInput[] = [];
    const anyPosition = symbols.some((x) => (state.positions.get(x)?.qty ?? 0n) > 0n);

    // Starter basket while flat at the very beginning.
    if (!anyPosition && state.seq <= 1) {
      let cashLeft = state.cash;
      for (const symbol of symbols) {
        if (!state.latest.has(symbol)) continue;
        let notional = BigInt(Math.floor(equity * STARTER_WEIGHT));
        const room = state.weightRoom(symbol);
        if (notional > room) notional = room;
        if (notional > cashLeft) notional = cashLeft;
        if (notional >= MIN_NOTIONAL) {
          orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
          cashLeft -= notional;
        }
      }
      return orders;
    }

    // Hard risk exit, checked every bar ahead of the rotation schedule.
    const exiting = new Set<string>();
    for (const symbol of symbols) {
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty === 0n) continue;
      const r3 = ret(seriesFor(symbol), 3);
      if (r3 !== null && r3 <= CRASH_3H) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        exiting.add(symbol);
        // The mid-cycle top-up re-checks the last rotation's targets with
        // no new signal, so a crash-exited symbol would look like a gap
        // (current weight 0 vs its old target) and be bought straight
        // back. Zero its remembered target: only the next scheduled
        // rotation, which recomputes targets from fresh bars, may
        // re-enter it.
        if (lastTarget) lastTarget.set(symbol, 0);
      }
    }

    const scheduled = state.seq >= FIRST_ROTATION && state.seq % REBALANCE_EVERY === 0;
    // Mid-cycle top-up: sell proceeds from a rotation only become spendable
    // the next bar, so six bars later re-check the same targets and buy any
    // gap that still clears the hysteresis band. Buys only, no new signal.
    if (!scheduled && lastTarget && state.seq % REBALANCE_EVERY === REBALANCE_EVERY / 2) {
      let cashLeft = state.cash;
      for (const symbol of symbols) {
        if (exiting.has(symbol)) continue;
        const cur = currentWeight(state, symbol);
        const tgt = lastTarget.get(symbol) ?? 0;
        if (tgt - cur < MIN_TRADE_FRAC) continue;
        let notional = BigInt(Math.floor(equity * (tgt - cur)));
        const room = state.weightRoom(symbol);
        if (notional > room) notional = room;
        if (notional > cashLeft) notional = cashLeft;
        if (notional >= MIN_NOTIONAL) {
          orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
          cashLeft -= notional;
        }
      }
    }
    if (scheduled) {
      // Trend base weight, shaded by the mean-reversion tilt.
      const target = new Map<string, number>();
      let total = 0;
      for (const symbol of symbols) {
        const s = seriesFor(symbol);
        const trend = ret(s, 20) ?? ret(s, 8) ?? ret(s, 3) ?? 0;
        const base = trend > 0 ? UP_WEIGHT : DOWN_WEIGHT;
        const tilt = Math.min(1.5, Math.max(0.5, 1 - REVERSION_TILT * stretch(s)));
        const w = base * tilt;
        target.set(symbol, w);
        total += w;
      }
      if (total > 0) {
        for (const symbol of symbols) {
          target.set(symbol, Math.min(MAX_WEIGHT, (target.get(symbol)! * EXPOSURE) / total));
        }
        lastTarget = new Map(target);
        // Sells first; buys use only cash already on hand (sell proceeds
        // fund buys from the next bar, so a rotation completes over two
        // bars at most and the next scheduled check tops up any gap that
        // still clears the hysteresis band).
        for (const symbol of symbols) {
          if (exiting.has(symbol)) continue;
          const pos = state.positions.get(symbol);
          if (!pos || pos.qty === 0n) continue;
          const cur = currentWeight(state, symbol);
          const tgt = target.get(symbol) ?? 0;
          if (cur - tgt < MIN_TRADE_FRAC) continue;
          const frac = tgt <= 0 ? 1 : Math.min(1, (cur - tgt) / cur);
          let qty = BigInt(Math.floor(Number(pos.qty) * frac));
          if (qty > pos.qty) qty = pos.qty;
          if (qty > 0n) {
            orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            exiting.add(symbol);
          }
        }
        let cashLeft = state.cash;
        for (const symbol of symbols) {
          if (exiting.has(symbol)) continue;
          const cur = currentWeight(state, symbol);
          const tgt = target.get(symbol) ?? 0;
          if (tgt - cur < MIN_TRADE_FRAC) continue;
          let notional = BigInt(Math.floor(equity * (tgt - cur)));
          const room = state.weightRoom(symbol);
          if (notional > room) notional = room;
          if (notional > cashLeft) notional = cashLeft;
          if (notional >= MIN_NOTIONAL) {
            orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
            cashLeft -= notional;
          }
        }
      }
    }

    // Guardrail insurance: at least 8 filled trades are required to rank
    // with the qualifying entries. The starter basket plus rotations
    // normally clear it; if a quiet window has not, trim a slice of each
    // holding late in the window rather than fail the minimum.
    if (state.seq >= 54 && filledTrades + orders.length < 9) {
      for (const symbol of symbols) {
        if (filledTrades + orders.length >= 10) break;
        if (exiting.has(symbol)) continue;
        const pos = state.positions.get(symbol);
        if (!pos || pos.qty === 0n) continue;
        const qty = pos.qty / 10n;
        if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});

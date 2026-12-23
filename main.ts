// Clean hourly Solana paper bot: trend-filtered, inverse-volatility allocation.
//
// Idea (no fitted parameters, no lookahead — only bars already received):
//  - Start diversified: equal slices of every priced symbol, 84% invested,
//    because the scored window opens with no warm-up history.
//  - Every 12 bars, keep only symbols in an uptrend (close above its EMA and
//    a non-negative trailing return over the history available so far).
//    Weight survivors by inverse hourly volatility, cap each at 24% of
//    equity, and scale total exposure by market breadth: the fewer symbols
//    in an uptrend, the more cash is held (cash beats buy-and-hold in a
//    falling market, which is the baseline to beat).
//  - Risk caps checked every bar: exit a position down 6% from its average
//    cost or 8% from its peak close since entry, then cool that symbol off
//    for 12 bars. A portfolio drawdown past 8% from peak equity halves the
//    target exposure at the next rebalance.
//  - Trades use a 1.2%-of-equity hysteresis band so fees (10 bps + slippage
//    + impact per fill) are not spent on noise. Sells go first; buys follow
//    on the next bar, since sell proceeds cannot fund same-reply buys.
// Deterministic: no clock, no randomness, no environment reads.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 12;
const MAX_WEIGHT = 0.24;
const INITIAL_EXPOSURE = 0.84;
const BAND = 0.012; // ignore target drifts smaller than 1.2% of equity
const STOP_FROM_COST = 0.06;
const STOP_FROM_PEAK = 0.08;
const COOLDOWN_BARS = 12;
const MAX_SLIPPAGE_BPS = 800;

const history = new Map<string, number[]>();
const peakWhileHeld = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let pendingTarget: Map<string, number> | null = null;
let peakEquity = 0;
let firstTradeSeq = -1;

function price(state: BarsState, symbol: string): number | null {
  const info = state.symbols.get(symbol);
  const close = state.close(symbol);
  if (!info || close === null) return null;
  return Number(close) / 10 ** info.price_scale;
}

function ema(values: number[], span: number): number {
  const k = 2 / (span + 1);
  let out = values[0]!;
  for (let i = 1; i < values.length; i++) out = values[i]! * k + out * (1 - k);
  return out;
}

function trailingReturn(values: number[], lookback: number): number {
  const n = Math.min(lookback, values.length - 1);
  if (n <= 0) return 0;
  return values[values.length - 1]! / values[values.length - 1 - n]! - 1;
}

function hourlyVol(values: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, values.length - 24); i < values.length; i++) {
    if (values[i - 1]! > 0) rets.push(Math.log(values[i]! / values[i - 1]!));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varSum = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.max(Math.sqrt(varSum), 0.0015);
}

/** Target weights (fraction of equity) for this rebalance. */
function targetWeights(state: BarsState): Map<string, number> {
  const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => price(state, s) !== null);
  const target = new Map<string, number>(symbols.map((s) => [s, 0]));
  if (symbols.length === 0) return target;

  const haveHistory = symbols.some((s) => (history.get(s)?.length ?? 0) >= 8);
  if (!haveHistory) {
    const each = Math.min(INITIAL_EXPOSURE / symbols.length, MAX_WEIGHT);
    for (const s of symbols) target.set(s, each);
    return target;
  }

  const survivors: { symbol: string; invVol: number }[] = [];
  for (const s of symbols) {
    if ((cooldownUntil.get(s) ?? -1) > state.seq) continue;
    const values = history.get(s) ?? [];
    if (values.length < 8) continue;
    const last = values[values.length - 1]!;
    const trend = last > ema(values, Math.min(12, values.length));
    const momentum = trailingReturn(values, 18) >= -0.005;
    if (trend && momentum) survivors.push({ symbol: s, invVol: 1 / hourlyVol(values) });
  }
  if (survivors.length === 0) return target; // all cash until a trend reappears

  const breadth = survivors.length / symbols.length;
  let exposure = 0.35 + 0.6 * breadth; // 35%..95% invested by breadth
  const equity = Number(state.equity);
  if (peakEquity > 0 && equity < 0.92 * peakEquity) exposure *= 0.5;

  const totalInvVol = survivors.reduce((a, x) => a + x.invVol, 0);
  for (const x of survivors) {
    target.set(x.symbol, Math.min(MAX_WEIGHT, (exposure * x.invVol) / totalInvVol));
  }
  return target;
}

/** Orders moving the book toward target; sells first, buys deferred a bar. */
function tradeToward(state: BarsState, target: Map<string, number>, allowBuys: boolean): OrderInput[] {
  const equity = Number(state.equity);
  const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
  const sells: OrderInput[] = [];
  const buys: OrderInput[] = [];
  let cashLeft = state.cash;

  for (const { symbol } of state.hello.symbols) {
    const held = state.positions.get(symbol);
    const heldValue = held ? Number(state.value(symbol, held.qty)) : 0;
    const wantValue = (target.get(symbol) ?? 0) * equity;
    const diff = wantValue - heldValue;
    if (diff < -BAND * equity && held && held.qty > 0n) {
      const sellValue = Math.min(-diff, heldValue);
      const qty = sellValue >= heldValue * 0.98 ? held.qty : (held.qty * BigInt(Math.floor(sellValue))) / BigInt(Math.max(1, Math.floor(heldValue)));
      if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    } else if (diff > BAND * equity && allowBuys) {
      let amount = BigInt(Math.floor(diff));
      const room = state.weightRoom(symbol);
      if (amount > room) amount = room;
      if (amount > cashLeft) amount = cashLeft;
      const impact = state.impactBps(symbol, amount);
      if (impact !== null && impact > 80n) amount = (amount * 80n) / impact; // keep impact cost bounded
      if (amount >= BigInt(minNotional) && amount > 0n) {
        buys.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashLeft -= amount;
      }
    }
  }
  if (sells.length > 0) {
    pendingTarget = target; // buys next bar, once proceeds are cash
    return sells.slice(0, state.hello.caps.max_orders_per_bar);
  }
  return buys.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state) {
    for (const { symbol } of state.hello.symbols) {
      const p = price(state, symbol);
      if (p === null) continue;
      const values = history.get(symbol) ?? [];
      values.push(p);
      history.set(symbol, values);
      if (state.positions.has(symbol)) {
        peakWhileHeld.set(symbol, Math.max(peakWhileHeld.get(symbol) ?? p, p));
      } else {
        peakWhileHeld.delete(symbol);
      }
    }
    peakEquity = Math.max(peakEquity, Number(state.equity));
    if (state.warmingUp) return [];
    if (firstTradeSeq < 0) firstTradeSeq = state.seq;

    // Risk exits first, every bar.
    const exits: OrderInput[] = [];
    for (const [symbol, pos] of state.positions) {
      const p = price(state, symbol);
      if (p === null || pos.cost === 0n) continue;
      const value = Number(state.value(symbol, pos.qty));
      const peak = peakWhileHeld.get(symbol) ?? p;
      if (value < Number(pos.cost) * (1 - STOP_FROM_COST) || p < peak * (1 - STOP_FROM_PEAK)) {
        exits.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cooldownUntil.set(symbol, state.seq + COOLDOWN_BARS);
      }
    }
    if (exits.length > 0) {
      pendingTarget = null;
      return exits.slice(0, state.hello.caps.max_orders_per_bar);
    }

    if (pendingTarget !== null) {
      const target = pendingTarget;
      pendingTarget = null;
      return tradeToward(state, target, true);
    }

    const sinceFirst = state.seq - firstTradeSeq;
    if (sinceFirst % REBALANCE_EVERY === 0) {
      return tradeToward(state, targetWeights(state), true);
    }
    return [];
  },
});

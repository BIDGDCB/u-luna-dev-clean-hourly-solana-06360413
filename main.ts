// Clean hourly Solana paper bot: trend-filtered, downside-vol allocation.
//
// Idea (no fitted parameters, no lookahead — only bars already received):
//  - Start diversified but modest: equal slices of every priced symbol,
//    66% invested, because the scored window opens with no warm-up history
//    and the opener is placed with zero trend information.
//  - Every 12 bars, keep only symbols in an uptrend (close above its EMA,
//    the EMA itself rising, and a non-negative trailing return over the
//    history available so far). Weight survivors by inverse *downside*
//    volatility — upside jumps should not be penalised the way plain
//    volatility penalises them — tilted by trend strength (trailing return
//    per unit of volatility, squashed with tanh so one spike cannot grab
//    the whole book). Cap each at 24% of equity and redistribute any capped
//    excess to the uncapped survivors (water-filling) instead of leaving
//    that exposure idle in cash.
//  - Scale total exposure by market breadth (the fewer symbols in an
//    uptrend, the more cash is held — cash beats buy-and-hold in a falling
//    market, which is the baseline to beat) and by the volatility regime:
//    when the median hourly volatility across the universe is elevated,
//    the same nominal exposure carries more risk, so exposure is cut.
//  - Risk caps checked every bar: exit a position down 6% from its average
//    cost, or down from its peak close since entry by a trailing stop that
//    tightens as the gain grows (8% normally, 5% once up 12%, 4% once up
//    25%) so a winning position locks in rather than round-tripping. A
//    stopped symbol cools off for 12 bars. A portfolio drawdown past 8%
//    from peak equity halves the target exposure at the next rebalance.
//  - Trades use a 1.2%-of-equity hysteresis band so fees (10 bps + slippage
//    + impact per fill) are not spent on noise. Sells go first; buys follow
//    on the next bar, since sell proceeds cannot fund same-reply buys.
// Deterministic: no clock, no randomness, no environment reads.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 12;
const MAX_WEIGHT = 0.24;
// Starter exposure before any trend signal exists: deliberately below the
// breadth-scaled target, since the equal-weight opener holds every symbol
// (memecoins included) with zero information. Scale up at the first
// rebalance once the trend filter has something to say.
const INITIAL_EXPOSURE = 0.66;
const BAND = 0.012; // ignore target drifts smaller than 1.2% of equity
const STOP_FROM_COST = 0.06;
const STOP_FROM_PEAK = 0.08;
const COOLDOWN_BARS = 12;
const MAX_SLIPPAGE_BPS = 800;
// Median hourly vol at/below this is a calm regime (full exposure); above
// it, exposure scales down toward a 0.55 floor as vol rises.
const CALM_MEDIAN_VOL = 0.012;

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

function hourlyReturns(values: number[]): number[] {
  const rets: number[] = [];
  for (let i = Math.max(1, values.length - 24); i < values.length; i++) {
    if (values[i - 1]! > 0) rets.push(Math.log(values[i]! / values[i - 1]!));
  }
  return rets;
}

function hourlyVol(values: number[]): number {
  const rets = hourlyReturns(values);
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varSum = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.max(Math.sqrt(varSum), 0.0015);
}

/** Downside deviation: like volatility, but only losing hours count. */
function downsideVol(values: number[]): number {
  const rets = hourlyReturns(values);
  if (rets.length < 3) return 0.01;
  const downSq = rets.reduce((a, r) => a + (r < 0 ? r * r : 0), 0) / rets.length;
  // Floor well above zero so a symbol that simply never dipped in a short
  // window does not claim infinite weight.
  return Math.max(Math.sqrt(downSq), 0.0025);
}

function median(values: number[]): number {
  if (values.length === 0) return CALM_MEDIAN_VOL;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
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

  const survivors: { symbol: string; rawWeight: number }[] = [];
  for (const s of symbols) {
    if ((cooldownUntil.get(s) ?? -1) > state.seq) continue;
    const values = history.get(s) ?? [];
    if (values.length < 8) continue;
    const last = values[values.length - 1]!;
    const span = Math.min(12, values.length);
    const trendNow = ema(values, span);
    // EMA slope: compare against the EMA three bars ago so a price merely
    // bouncing above a still-falling average does not qualify.
    const trendBefore = ema(values.slice(0, -3), span);
    const momentum = trailingReturn(values, 18);
    if (last > trendNow && trendNow >= trendBefore && momentum >= -0.005) {
      const strength = momentum / Math.max(hourlyVol(values) * Math.sqrt(18), 0.01);
      const tilt = 0.7 + 0.3 * Math.tanh(strength); // 0.4..1.0, bounded
      survivors.push({ symbol: s, rawWeight: tilt / downsideVol(values) });
    }
  }
  if (survivors.length === 0) return target; // all cash until a trend reappears

  const breadth = survivors.length / symbols.length;
  let exposure = 0.35 + 0.6 * breadth; // 35%..95% invested by breadth
  const medianVol = median(symbols.map((s) => hourlyVol(history.get(s) ?? [])));
  if (medianVol > CALM_MEDIAN_VOL) {
    exposure *= Math.max(0.55, CALM_MEDIAN_VOL / medianVol);
  }
  const equity = Number(state.equity);
  if (peakEquity > 0 && equity < 0.92 * peakEquity) exposure *= 0.5;
  // Market-beta guard: everything in this universe trades with SOL, so a
  // sharp SOL drop over the last 6 hours usually drags even the symbols
  // still passing the trend filter. De-risk into it instead of waiting for
  // each name to break its own EMA at the next rebalance.
  const solValues = history.get('SOL') ?? [];
  if (solValues.length >= 7) {
    const solDrop = trailingReturn(solValues, 6);
    if (solDrop < -0.08) exposure *= 0.35;
    else if (solDrop < -0.04) exposure *= 0.6;
  }

  // Water-filling: assign proportionally, cap at MAX_WEIGHT, then hand the
  // capped excess to whoever is still uncapped, until it is placed or
  // everyone is capped.
  let remaining = exposure;
  let pool = [...survivors];
  while (pool.length > 0 && remaining > 1e-9) {
    const totalRaw = pool.reduce((a, x) => a + x.rawWeight, 0);
    const capped = pool.filter((x) => (remaining * x.rawWeight) / totalRaw > MAX_WEIGHT);
    if (capped.length === 0) {
      for (const x of pool) target.set(x.symbol, (remaining * x.rawWeight) / totalRaw);
      break;
    }
    for (const x of capped) {
      target.set(x.symbol, MAX_WEIGHT);
      remaining -= MAX_WEIGHT;
    }
    pool = pool.filter((x) => !capped.includes(x));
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

    // Risk exits first, every bar. The trailing stop tightens once a
    // position is well in profit, locking the gain in.
    const exits: OrderInput[] = [];
    for (const [symbol, pos] of state.positions) {
      const p = price(state, symbol);
      if (p === null || pos.cost === 0n) continue;
      const value = Number(state.value(symbol, pos.qty));
      const gain = value / Number(pos.cost) - 1;
      const trail = gain > 0.25 ? 0.04 : gain > 0.12 ? 0.05 : STOP_FROM_PEAK;
      const peak = peakWhileHeld.get(symbol) ?? p;
      if (value < Number(pos.cost) * (1 - STOP_FROM_COST) || p < peak * (1 - trail)) {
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

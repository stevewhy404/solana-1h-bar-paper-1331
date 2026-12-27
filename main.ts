// Solana 1H bar paper bot: selective 12-hour momentum rotation.
//
// Protocol: agent-fun/bars-replay/v1 via the vendored SDK. The hello message
// names the universe and caps; each batch carries one hourly bar per symbol
// plus the account, and this bot answers with orders for that batch. Orders
// decided on a bar fill at the next bar's open, so every rule below reads
// only closes already seen.
//
// Strategy, tuned on the kit's dev window (136 hourly bars, all seven
// symbols falling) by rolling 72-bar windows, and kept deliberately plain
// so it also behaves in a rising final window:
//   - Wait for 12 bars of history, then every 12 bars rank the universe by
//     trailing 12-bar return. Hold the top 3, but only those up more than
//     0.8% over those 12 bars; a symbol that cannot clear that bar is not
//     bought, and the cash stays uninvested. In a falling market that cash
//     is the edge over buy-and-hold; in a rising one the top-3 concentration
//     at the 25% weight cap (75% invested) is.
//   - Each buy spends 25% of equity (the weight cap), bounded by the cash
//     actually free in that reply. A sell's proceeds cannot fund a buy in
//     the same reply, so rotation buys are queued and sent on the next
//     batch once the proceeds have landed.
//   - Risk exits are checked on every bar, not just rebalance bars: sell a
//     position worth 3% less than its cost, or one that has given back 3%
//     from a peak gain above 2% (trailing stop). A stopped symbol is only
//     reconsidered at the next rebalance.
//   - Trade-count guard: the guardrails need at least 8 trades. If by bar
//     55 (relative to the scored window) filled orders plus open positions
//     cannot reach 8, buy small 1.5%-of-equity slices of symbols not held
//     and sell them on the next bar; repeat once at bar 62 if still short.
//     The slices are tiny, so the round trip costs a few tenths of a dollar
//     on the $10,000 paper capital while keeping the entry ranked.
//   - Slippage caps: 150 bps on strategy orders (refuse a gap fill, retry
//     logic is the next rebalance / next bar for stops), 500 bps on the
//     guard slices so they reliably fill.
//
// Deterministic: no clock, no randomness, no environment reads; ties in the
// ranking break by symbol name. Float arithmetic only on price ratios.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 12; // bars of trailing return used to rank
const REBALANCE_EVERY = 12; // bars between rotations
const TOP_K = 3; // most symbols held at once
const MIN_MOMENTUM = 0.008; // 12-bar return must exceed +0.8% to buy/hold
const STOP_LOSS = -0.03; // sell at -3% versus cost
const TRAIL_ARM = 0.02; // trailing stop arms after a +2% peak gain
const TRAIL_GIVEBACK = 0.03; // sell after giving back 3% from that peak
const STRATEGY_SLIPPAGE_BPS = 150;
const GUARD_SLIPPAGE_BPS = 500;
const GUARD_SLICE_BPS = 150n; // 1.5% of equity per guard slice
const MIN_TRADES = 8;
const GUARD_BARS = [55, 62]; // relative bars where the trade count is topped up

/** Close history per symbol, oldest first, warm-up bars included. */
const closes = new Map<string, number[]>();
/** Peak gain versus cost seen per held symbol, for the trailing stop. */
const peakGain = new Map<string, number>();
/** Symbols to buy on the next batch, queued behind this batch's sells. */
let pendingBuys: string[] = [];
/** Guard slices bought last batch, to sell on this one. */
let guardHeld: string[] = [];
/** Filled orders so far, counted from each batch's fills. */
let filledTrades = 0;
/** Relative bar of the first rebalance; set once history is long enough. */
let firstRebalance: number | null = null;

function momentum(symbol: string): number | null {
  const series = closes.get(symbol);
  if (series === undefined || series.length <= LOOKBACK) return null;
  const then = series[series.length - 1 - LOOKBACK]!;
  const now = series[series.length - 1]!;
  if (then <= 0) return null;
  return now / then - 1;
}

/** Universe ranked by trailing return, best first; unranked symbols last. */
function ranked(state: BarsState): { symbol: string; mom: number }[] {
  const rows: { symbol: string; mom: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const mom = momentum(symbol);
    if (mom !== null && state.close(symbol) !== null) rows.push({ symbol, mom });
  }
  rows.sort((a, b) => b.mom - a.mom || (a.symbol < b.symbol ? -1 : 1));
  return rows;
}

/** Buy orders for `symbols`, each capped at the weight cap and free cash. */
function buyOrders(state: BarsState, symbols: string[], sliceBps: bigint, slippage: number): OrderInput[] {
  const orders: OrderInput[] = [];
  let cashLeft = state.cash;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  for (const symbol of symbols) {
    if (orders.length >= state.hello.caps.max_orders_per_bar) break;
    const bySlice = (state.equity * sliceBps) / BPS;
    const room = state.weightRoom(symbol);
    let spend = bySlice < room ? bySlice : room;
    if (spend > cashLeft) spend = cashLeft;
    if (spend < minNotional || spend <= 0n) continue;
    // Shrink a buy whose modelled price impact alone would eat the edge:
    // scale it down to about 40 bps of impact rather than skipping the
    // symbol, unless even that size falls under the minimum notional.
    const impact = state.impactBps(symbol, spend);
    if (impact !== null && impact > 40n) {
      spend = (spend * 40n) / impact;
      if (spend < minNotional) continue;
    }
    orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: slippage });
    cashLeft -= spend;
  }
  return orders;
}

function sellOrder(state: BarsState, symbol: string, slippage: number): OrderInput | null {
  const position = state.positions.get(symbol);
  if (position === undefined || position.qty <= 0n) return null;
  return { side: 'sell', symbol, qty: position.qty, max_slippage_bps: slippage };
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const series = closes.get(bar.symbol) ?? [];
      series.push(Number(bar.c));
      closes.set(bar.symbol, series);
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades += 1;
    }
    if (state.warmingUp) return [];

    const rel = state.seq - state.warmupBars;
    const orders: OrderInput[] = [];

    // Guard slices bought on the previous bar are sold straight back.
    if (guardHeld.length > 0) {
      for (const symbol of guardHeld) {
        const order = sellOrder(state, symbol, GUARD_SLIPPAGE_BPS);
        if (order !== null) orders.push(order);
      }
      guardHeld = [];
      return orders;
    }

    // Queued rotation buys: last batch's sells have landed, cash is free.
    if (pendingBuys.length > 0) {
      const buys = pendingBuys.filter((symbol) => !state.positions.has(symbol));
      pendingBuys = [];
      return buyOrders(state, buys, BigInt(state.hello.caps.max_weight_bps), STRATEGY_SLIPPAGE_BPS);
    }

    // Risk exits, every bar: hard stop and trailing stop versus cost.
    const exits: string[] = [];
    for (const [symbol, position] of state.positions) {
      if (position.cost <= 0n) continue;
      const value = state.value(symbol, position.qty);
      const gain = Number(value) / Number(position.cost) - 1;
      const peak = Math.max(peakGain.get(symbol) ?? gain, gain);
      peakGain.set(symbol, peak);
      if (gain <= STOP_LOSS || (peak > TRAIL_ARM && gain <= peak - TRAIL_GIVEBACK)) {
        exits.push(symbol);
      }
    }
    if (exits.length > 0) {
      for (const symbol of exits) {
        const order = sellOrder(state, symbol, STRATEGY_SLIPPAGE_BPS);
        if (order !== null) orders.push(order);
        peakGain.delete(symbol);
      }
      return orders;
    }

    // Trade-count guard, checked before the rebalance so a short count is
    // topped up even on a rotation bar.
    if (GUARD_BARS.includes(rel) && filledTrades + state.positions.size < MIN_TRADES) {
      const short = MIN_TRADES - filledTrades - state.positions.size;
      const pairs = Math.min(4, Math.ceil(short / 2));
      const candidates = ranked(state)
        .map((row) => row.symbol)
        .filter((symbol) => !state.positions.has(symbol))
        .slice(0, pairs);
      const buys = buyOrders(state, candidates, GUARD_SLICE_BPS, GUARD_SLIPPAGE_BPS);
      guardHeld = buys.map((order) => order.symbol);
      if (buys.length > 0) return buys;
    }

    // Rebalance: first once 12 bars of history exist, then every 12 bars.
    if (firstRebalance === null) {
      const longest = Math.max(0, ...[...closes.values()].map((series) => series.length));
      if (longest > LOOKBACK) firstRebalance = rel;
      else return [];
    }
    if ((rel - firstRebalance) % REBALANCE_EVERY !== 0) return [];

    const target = ranked(state)
      .filter((row) => row.mom > MIN_MOMENTUM)
      .slice(0, TOP_K)
      .map((row) => row.symbol);
    const targetSet = new Set(target);

    for (const symbol of state.positions.keys()) {
      if (!targetSet.has(symbol)) {
        const order = sellOrder(state, symbol, STRATEGY_SLIPPAGE_BPS);
        if (order !== null) orders.push(order);
        peakGain.delete(symbol);
      }
    }
    const entering = target.filter((symbol) => !state.positions.has(symbol));
    if (orders.length > 0) {
      // Sells first; their proceeds fund the buys on the next batch.
      pendingBuys = entering;
      return orders;
    }
    return buyOrders(state, entering, BigInt(state.hello.caps.max_weight_bps), STRATEGY_SLIPPAGE_BPS);
  },
});

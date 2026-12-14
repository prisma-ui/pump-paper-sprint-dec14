// Pump.fun Paper Sprint: Sharpest 6h Trader Wins.
//
// House rules that shape this bot (from the kit):
//  - 10 SOL paper capital, 6 hours of pump.fun bonding-curve replay,
//    ranked on net PnL after fees; a prize needs PnL above holding cash.
//  - Minimum bar: a round trip of at least 0.01 SOL on at least 20
//    distinct coins and maximum drawdown of 50% or less. Entries that
//    miss the bar rank below every entry that meets it, so hitting 20
//    real trades is not optional and neither is capital protection.
//  - Fees are roughly 1.25% a side (protocol + creator) plus a tx fee
//    per order, so a round trip starts about 2.5% underwater. Churn
//    is death; every trade must have a plausible multi-x right tail.
//  - Deterministic: the run is executed twice and the action logs must
//    match byte for byte, so no clock, no Math.random, no environment.
//
// Strategy — disciplined right-tail momentum, authored fresh:
//  Most pump.fun coins die. The few that pay do so by attracting many
//  distinct buyers quickly while sell volume stays small. So this bot
//  only buys coins that have already proven broad demand (many unique
//  buyers, buy volume dominating sell volume, real SOL in the curve,
//  price up from birth but not yet vertical), in small fixed stakes,
//  and then manages the exit mechanically: bank half on a double,
//  trail the rest, cut losers fast, and never let one coin or a bad
//  hour threaten the drawdown bar. If the strict filter is pacing
//  behind the 20-coin minimum, the bar relaxes in tiers rather than
//  missing the minimum outright.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from "./vendor/makefun-bot.ts";

// ---- sizing -------------------------------------------------------------
const STAKE_STRICT = LAMPORTS_PER_SOL / 20n; // 0.05 SOL on proven momentum
const STAKE_RELAXED = (LAMPORTS_PER_SOL * 35n) / 1000n; // 0.035 SOL
const STAKE_FALLBACK = LAMPORTS_PER_SOL / 40n; // 0.025 SOL, minimum-bar trades
const MIN_BUY = LAMPORTS_PER_SOL / 50n; // never below 0.02 SOL (bar is 0.01)
const MAX_OPEN = 10; // concurrent positions; capital stays mostly in cash
const TARGET_COINS = 26; // aim past the 20-coin minimum with margin

// ---- time (slots; ~0.4s each, 6h window is roughly 54,000 slots) --------
const WINDOW_SLOTS = 54_000;
const EXIT_ALL_AFTER = 51_000; // flatten ourselves before the replay ends
const MAX_COIN_AGE = 4_500; // ~30 min: momentum coins prove it early or die
const TIME_STOP = 6_750; // ~45 min without progress means the thesis failed
const HARD_TIME_STOP = 13_500; // ~90 min: recycle capital in a 6h sprint

// ---- exits --------------------------------------------------------------
// Revision after re-reading the fee schedule: with ~2.5% round-trip
// fees and 2-slot latency, exits must trigger earlier than instinct
// says — bank half at 2x rather than 2.2x, arm the trail at +50%, and
// cut losers at -35% before slippage on the way out deepens the hole.
const TAKE_HALF_AT = 2.0; // bank half the position at +100% net of cost
const TAKE_ALL_AT = 4.0; // a 4x in this market is a gift; take it
const TRAIL_ARM_AT = 1.5; // trailing stop arms once up 50%
const TRAIL_GIVEBACK = 0.62; // exit if value falls to 62% of its peak ratio
const HARD_STOP = 0.65; // cut at -35%; fees make deeper holes unrecoverable

// ---- slippage (bps): latency is 2 slots, momentum moves fast ------------
const BUY_SLIPPAGE_BPS = 1_200;
const SELL_SLIPPAGE_BPS = 2_500; // exiting matters more than the last tick

interface CoinStats {
  createdSlot: number;
  firstPrice: number;
  buys: number;
  sells: number;
  buyVolSol: number;
  sellVolSol: number;
  maxBuySol: number;
  buyers: Set<string>;
  attempts: number;
  entrySlot: number;
  peakRatio: number;
  soldHalf: boolean;
}

const stats = new Map<string, CoinStats>();
const tradedCoins = new Set<string>(); // distinct coins with a filled buy
let firstSlot: number | null = null;
let peakEquitySol = 10;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function statsFor(mint: string, slot: number): CoinStats {
  let s = stats.get(mint);
  if (s === undefined) {
    s = {
      createdSlot: slot,
      firstPrice: 0,
      buys: 0,
      sells: 0,
      buyVolSol: 0,
      sellVolSol: 0,
      maxBuySol: 0,
      buyers: new Set<string>(),
      attempts: 0,
      entrySlot: -1,
      peakRatio: 0,
      soldHalf: false,
    };
    stats.set(mint, s);
  }
  return s;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot === null) firstSlot = batch.slot;
    const elapsed = batch.slot - firstSlot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Fold this batch's events into per-coin demand statistics.
    for (const e of batch.events) {
      if (e.event === "CreateEvent") {
        const s = statsFor(e.mint, e.slot);
        s.createdSlot = e.slot;
        s.firstPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      } else if (e.event === "TradeEvent") {
        const s = statsFor(e.mint, e.slot);
        const sol = Number(BigInt(e.quote_amount)) / 1e9;
        if (s.firstPrice === 0) {
          s.firstPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        }
        if (e.is_buy) {
          s.buys += 1;
          s.buyVolSol += sol;
          if (sol > s.maxBuySol) s.maxBuySol = sol;
          s.buyers.add(e.user);
        } else {
          s.sells += 1;
          s.sellVolSol += sol;
        }
      }
    }

    // A rejected or failed buy may be retried once if the coin still
    // qualifies; a filled buy counts toward the 20-coin minimum.
    // Fixer revision: soldHalf is set when the take-half order is sent,
    // so a rejected/failed half-sell (slippage in a fast move is exactly
    // when banking half matters) would never be retried and the whole
    // position would ride unbanked. Reset the flag on any non-filled
    // sell so the exit logic re-evaluates next batch; full-exit
    // conditions are checked before take-half, so this cannot downgrade
    // a stop/trail/flatten exit into a half-sell while they still hold.
    for (const f of batch.fills) {
      if (f.side === "buy" && f.status === "filled") tradedCoins.add(f.mint);
      if (f.side === "sell" && f.status !== "filled") {
        const s = stats.get(f.mint);
        if (s !== undefined) s.soldHalf = false;
      }
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // Mark equity (cash + positions at curve price) for the drawdown
    // guard: stop opening new risk well before the 50% bar is in play.
    let equitySol = Number(state.cash) / 1e9;
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      equitySol += (Number(holding.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves)) / 1e9;
    }
    if (equitySol > peakEquitySol) peakEquitySol = equitySol;
    const riskOff = equitySol < 6.2 || equitySol < peakEquitySol * 0.68;

    // ---- exits first: protecting the right tail beats finding new coins --
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      const s = stats.get(mint);
      if (curve === undefined || holding.cost_lamports === 0n) continue;
      const valueSol =
        (Number(holding.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves)) / 1e9;
      const ratio = valueSol / (Number(holding.cost_lamports) / 1e9);
      if (s !== undefined && ratio > s.peakRatio) s.peakRatio = ratio;
      const age = s !== undefined && s.entrySlot >= 0 ? batch.slot - s.entrySlot : 0;

      let sellTokens: bigint | null = null;
      if (elapsed > EXIT_ALL_AFTER || curve.complete) sellTokens = holding.token_amount;
      else if (ratio >= TAKE_ALL_AT) sellTokens = holding.token_amount;
      else if (ratio <= HARD_STOP) sellTokens = holding.token_amount;
      else if (s !== undefined && s.peakRatio >= TRAIL_ARM_AT && ratio <= s.peakRatio * TRAIL_GIVEBACK) {
        sellTokens = holding.token_amount;
      } else if (age > HARD_TIME_STOP) sellTokens = holding.token_amount;
      else if (age > TIME_STOP && ratio < 1.25) sellTokens = holding.token_amount;
      else if (ratio >= TAKE_HALF_AT && s !== undefined && !s.soldHalf) {
        sellTokens = holding.token_amount / 2n;
        s.soldHalf = true;
      }
      if (sellTokens !== null && sellTokens > 0n) {
        orders.push({ side: "sell", mint, token_amount: sellTokens, max_slippage_bps: SELL_SLIPPAGE_BPS });
        pendingMints.add(mint);
      }
    }

    // ---- entries ----------------------------------------------------------
    // Pacing: if filled coins are behind the pace needed for TARGET_COINS
    // by window end, relax the demand filter in tiers. Early on, be picky.
    const paceNeeded = (TARGET_COINS * elapsed) / WINDOW_SLOTS;
    const deficit = paceNeeded - tradedCoins.size;
    const tier = elapsed > WINDOW_SLOTS * 0.72 && tradedCoins.size < 20 ? 2 : deficit > 3 ? 1 : 0;

    if (!riskOff && elapsed < EXIT_ALL_AFTER - 1_500) {
      const tx = state.txFeeLamports();
      let free = state.freeCashLamports();
      let slots = Math.min(MAX_OPEN, state.hello.caps.max_open_positions) - state.committedPositionCount();

      // Rank this batch's traded coins by proven demand, strongest first,
      // so a limited order budget goes to the best setups deterministically.
      const seen = new Set<string>();
      const candidates: { mint: string; score: number }[] = [];
      for (const e of batch.events) {
        if (e.event !== "TradeEvent" || seen.has(e.mint)) continue;
        seen.add(e.mint);
        const s = stats.get(e.mint);
        if (s !== undefined) candidates.push({ mint: e.mint, score: s.buyers.size * 2 + s.buys });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      for (const { mint } of candidates) {
        if (orders.length >= maxOrders || slots <= 0) break;
        if (pendingMints.has(mint) || state.positions.has(mint)) continue;
        const s = stats.get(mint);
        const curve = state.curves.get(mint);
        if (s === undefined || curve === undefined || curve.complete) continue;
        if (s.attempts >= 2) continue; // one entry idea per coin, one retry max
        if (batch.slot - s.createdSlot > MAX_COIN_AGE * (tier + 1)) continue;

        const realSol = Number(curve.real_quote_reserves) / 1e9;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const gain = s.firstPrice > 0 ? price / s.firstPrice : 0;
        const dominance = s.buyVolSol / Math.max(s.sellVolSol, 0.001);
        const whaleShare = s.buyVolSol > 0 ? s.maxBuySol / s.buyVolSol : 1;

        // Tier 0 is the real strategy; tiers 1-2 only exist so the
        // 20-coin minimum bar is met in a quiet window.
        const qualifies =
          tier === 0
            ? realSol >= 1.2 && realSol <= 45 && s.buys >= 10 && s.buyers.size >= 7 &&
              dominance >= 2.5 && whaleShare <= 0.45 && gain >= 1.15 && gain <= 5
            : tier === 1
              ? realSol >= 0.6 && realSol <= 55 && s.buys >= 6 && s.buyers.size >= 4 &&
                dominance >= 1.8 && whaleShare <= 0.6 && gain >= 1.05 && gain <= 7
              : realSol >= 0.3 && s.buys >= 3 && s.buyers.size >= 3 && dominance >= 1.2;

        if (!qualifies) continue;

        const stake = tier === 0 ? STAKE_STRICT : tier === 1 ? STAKE_RELAXED : STAKE_FALLBACK;
        const cap = state.maxBuyLamports(mint);
        const amount = cap < stake ? cap : stake;
        if (amount < MIN_BUY) continue;
        if (free < amount + tx) continue;

        orders.push({ side: "buy", mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        s.attempts += 1;
        if (s.entrySlot < 0) s.entrySlot = batch.slot;
        free -= amount + tx;
        slots -= 1;
        pendingMints.add(mint);
      }
    }

    return orders;
  },
});

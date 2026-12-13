// Pump.fun 6h paper replay bot.
//
// Strategy, in one paragraph: most fresh bonding curves are exit liquidity for
// whoever bought first, so this bot only buys three narrow setups and scales
// into them over several batches (each order is capped at 1% of the real SOL
// reserve, so size has to be accumulated, not sent at once).
//
//   1. "pocket"  - a curve crossing 6 SOL of real reserve whose very first buy
//      was a modest 0.4-1.6 SOL, where no single buyer accounts for more than
//      38% of recent buy volume, the creator has not sold, and holder rewards
//      are off. A moderate first buy plus broad follow-through reads as
//      organic demand rather than a bundled launch that dumps on followers.
//      Accumulate up to 1.5 SOL while the price stays within 20% of the
//      average entry; take profit at +18%, stop at -16%, trail after +14%.
//   2. "grad"    - a curve crossing 52 SOL of real reserve is on a graduation
//      run; momentum into completion is the one late-stage move that tends to
//      continue. Accumulate up to 0.8 SOL, take profit at +25%, stop at -15%.
//   3. "filler"  - the same organic-launch signature seen earlier, at the
//      3 SOL crossing, bought small (one capped order) and only when fewer
//      than three positions are open. It keeps the distinct-coin count
//      comfortably over the guardrail without crowding out the main setups.
//
// Everything is deterministic: decisions depend only on the event stream, the
// account state and fixed constants. No clock, no randomness, no network.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const MIN_ORDER = 11_000_000n; // just over the 0.01 SOL round-trip guardrail
const BUY_SLIPPAGE_BPS = 2000;
const SELL_SLIPPAGE_BPS = 6000;
const ACCUMULATE_GAP_SLOTS = 3;
const HISTORY_KEEP = 400;
const FLOW_WINDOW_SLOTS = 150;

type Setup = 'pocket' | 'grad' | 'filler';

interface SetupRule {
  targetLamports: bigint;
  accumulatePremium: number; // max price vs average entry while adding
  accumulateRealLo: number; // SOL of real reserve
  accumulateRealHi: number;
  takeProfit: number;
  stopLoss: number;
  trailArm: number;
  trailDrop: number;
  maxHoldSlots: number;
}

const RULES: Record<Setup, SetupRule> = {
  pocket: {
    targetLamports: 1_500_000_000n,
    accumulatePremium: 0.2,
    accumulateRealLo: 4.5,
    accumulateRealHi: 16,
    takeProfit: 0.18,
    stopLoss: 0.16,
    trailArm: 0.14,
    trailDrop: 0.09,
    maxHoldSlots: 1000,
  },
  grad: {
    targetLamports: 800_000_000n,
    accumulatePremium: 0.1,
    accumulateRealLo: 45,
    accumulateRealHi: 82,
    takeProfit: 0.25,
    stopLoss: 0.15,
    trailArm: 0.25,
    trailDrop: 0.13,
    maxHoldSlots: 3000,
  },
  filler: {
    targetLamports: 50_000_000n,
    accumulatePremium: 0,
    accumulateRealLo: 0,
    accumulateRealHi: 0,
    takeProfit: 0.18,
    stopLoss: 0.16,
    trailArm: 99,
    trailDrop: 0.1,
    maxHoldSlots: 700,
  },
};

// Organic-launch signature shared by the pocket and filler setups.
const FIRST_BUY_LO_SOL = 0.4;
const FIRST_BUY_HI_SOL = 1.6;
const POCKET_MAX_BUYER_SHARE = 0.38;
const FILLER_MAX_BUYER_SHARE = 0.5;
const FILLER_MAX_OPEN_POSITIONS = 3;

interface TradeMark {
  slot: number;
  isBuy: boolean;
  sol: number;
}

interface MintWatch {
  creator: string | null;
  holderRewards: boolean;
  firstBuySol: number | null;
  creatorSold: boolean;
  history: TradeMark[];
  seenCrossings: Set<number>;
}

interface OpenTrade {
  setup: Setup;
  entrySlot: number;
  lastBuySlot: number;
  peakPrice: number;
}

const watches = new Map<string, MintWatch>();
const openTrades = new Map<string, OpenTrade>();

function watchFor(mint: string): MintWatch {
  let watch = watches.get(mint);
  if (watch === undefined) {
    watch = {
      creator: null,
      holderRewards: false,
      firstBuySol: null,
      creatorSold: false,
      history: [],
      seenCrossings: new Set(),
    };
    watches.set(mint, watch);
  }
  return watch;
}

/** Share of recent buy volume taken by the single largest buy. */
function largestBuyerShare(watch: MintWatch, slot: number): number {
  let buySol = 0;
  let largest = 0;
  for (const mark of watch.history) {
    if (mark.slot <= slot - FLOW_WINDOW_SLOTS || !mark.isBuy) continue;
    buySol += mark.sol;
    if (mark.sol > largest) largest = mark.sol;
  }
  return largest / Math.max(buySol, 0.01);
}

function organicLaunch(watch: MintWatch): boolean {
  return (
    watch.firstBuySol !== null &&
    watch.firstBuySol >= FIRST_BUY_LO_SOL &&
    watch.firstBuySol <= FIRST_BUY_HI_SOL &&
    !watch.holderRewards
  );
}

function spotPrice(state: BotState, mint: string): number | null {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return null;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function realReserveSol(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  return curve === undefined ? 0 : Number(curve.real_quote_reserves) / LAMPORTS;
}

/** SOL already committed to buy orders queued in the current batch. */
let queuedSpendLamports = 0n;

/** Size one buy: the per-batch cap, the setup target, and a cash guard. */
function buySize(state: BotState, mint: string, rule: SetupRule, alreadySpent: bigint): bigint {
  const cap = state.maxBuyLamports(mint);
  const remainingTarget = rule.targetLamports - alreadySpent;
  // freeCashLamports only sees orders from earlier batches, so subtract what
  // this batch has already queued before applying the one-third cash guard.
  const uncommitted = state.freeCashLamports() - queuedSpendLamports;
  const cashGuard = uncommitted > 0n ? uncommitted / 3n : 0n;
  let size = cap;
  if (remainingTarget < size) size = remainingTarget;
  if (cashGuard < size) size = cashGuard;
  return size;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const crossed = new Map<string, number[]>();
    const touched = new Set<string>();

    // Fold this batch's events into the per-mint watch state, noting which
    // real-reserve crossings happened for the first time.
    const realBefore = new Map<string, number>();
    for (const event of batch.events) {
      const watch = watchFor(event.mint);
      if (!realBefore.has(event.mint)) {
        const curve = state.curves.get(event.mint);
        // state already includes this batch, so reconstruct the pre-batch
        // reserve from the first event we see for the mint below instead.
        realBefore.set(event.mint, curve === undefined ? 0 : -1);
      }
      if (event.event === 'CreateEvent') {
        watch.creator = event.creator;
        watch.holderRewards = event.is_holder_reward;
        realBefore.set(event.mint, 0);
      } else if (event.event === 'TradeEvent') {
        const sol = Number(BigInt(event.quote_amount)) / LAMPORTS;
        const realAfter = Number(BigInt(event.real_quote_reserves)) / LAMPORTS;
        let before = realBefore.get(event.mint) ?? -1;
        if (before < 0) {
          // First trade seen for a mint whose create we missed (or whose
          // pre-batch reserve we could not read): infer it from this trade.
          before = event.is_buy ? Math.max(0, realAfter - sol) : realAfter + sol;
          realBefore.set(event.mint, before);
        }
        for (const level of [3, 6, 52]) {
          if (before < level && realAfter >= level && !watch.seenCrossings.has(level)) {
            watch.seenCrossings.add(level);
            const list = crossed.get(event.mint) ?? [];
            list.push(level);
            crossed.set(event.mint, list);
          }
        }
        realBefore.set(event.mint, realAfter);
        if (watch.firstBuySol === null && event.is_buy) watch.firstBuySol = sol;
        if (!event.is_buy && watch.creator !== null && event.user === watch.creator) {
          watch.creatorSold = true;
        }
        watch.history.push({ slot: event.slot, isBuy: event.is_buy, sol });
        if (watch.history.length > HISTORY_KEEP) {
          watch.history.splice(0, watch.history.length - HISTORY_KEEP);
        }
        touched.add(event.mint);
      }
    }

    const pendingMints = new Set<string>();
    let pendingBuys = 0;
    for (const pending of state.pending.values()) {
      pendingMints.add(pending.order.mint);
      if (pending.order.side === 'buy') pendingBuys += 1;
    }

    const orders: OrderInput[] = [];
    queuedSpendLamports = 0n;
    const maxPositions = state.hello.caps.max_open_positions;

    // Exits first: take profit, stop loss, trailing stop, or time stop.
    for (const [mint, trade] of openTrades) {
      const holding = state.positions.get(mint);
      if (holding === undefined) {
        // Closed by the harness (completion/flatten) or never filled; if a
        // buy is still in flight keep the record, otherwise forget it.
        if (!pendingMints.has(mint)) openTrades.delete(mint);
        continue;
      }
      if (pendingMints.has(mint)) continue;
      const price = spotPrice(state, mint);
      if (price === null) continue;
      if (price > trade.peakPrice) trade.peakPrice = price;
      const averageEntry = Number(holding.cost_lamports) / Number(holding.token_amount);
      const ret = price / averageEntry - 1;
      const rule = RULES[trade.setup];
      const age = slot - trade.entrySlot;
      const shouldExit =
        ret >= rule.takeProfit ||
        ret <= -rule.stopLoss ||
        age >= rule.maxHoldSlots ||
        (trade.peakPrice / averageEntry - 1 >= rule.trailArm &&
          price <= trade.peakPrice * (1 - rule.trailDrop));
      if (shouldExit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pendingMints.add(mint);
      }
    }

    // Accumulate into open trades that are still behaving: add one capped
    // order every few slots while price has not run away from average entry
    // and the curve is still in the setup's reserve band.
    for (const [mint, trade] of openTrades) {
      const holding = state.positions.get(mint);
      if (holding === undefined || pendingMints.has(mint)) continue;
      const rule = RULES[trade.setup];
      if (holding.cost_lamports >= rule.targetLamports) continue;
      if (slot - trade.lastBuySlot < ACCUMULATE_GAP_SLOTS) continue;
      const price = spotPrice(state, mint);
      if (price === null) continue;
      const averageEntry = Number(holding.cost_lamports) / Number(holding.token_amount);
      if (price > averageEntry * (1 + rule.accumulatePremium)) continue;
      const real = realReserveSol(state, mint);
      if (real < rule.accumulateRealLo || real > rule.accumulateRealHi) continue;
      const size = buySize(state, mint, rule, holding.cost_lamports);
      if (size < MIN_ORDER) continue;
      orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS });
      queuedSpendLamports += size;
      trade.lastBuySlot = slot;
      pendingMints.add(mint);
    }

    // New entries, best setup first.
    interface Candidate {
      priority: number;
      mint: string;
      setup: Setup;
    }
    const candidates: Candidate[] = [];
    for (const mint of touched) {
      if (openTrades.has(mint) || pendingMints.has(mint)) continue;
      const levels = crossed.get(mint);
      if (levels === undefined) continue;
      const watch = watchFor(mint);
      if (levels.includes(52)) {
        candidates.push({ priority: 1, mint, setup: 'grad' });
      } else if (
        levels.includes(6) &&
        organicLaunch(watch) &&
        !watch.creatorSold &&
        largestBuyerShare(watch, slot) <= POCKET_MAX_BUYER_SHARE
      ) {
        candidates.push({ priority: 2, mint, setup: 'pocket' });
      } else if (
        levels.includes(3) &&
        organicLaunch(watch) &&
        largestBuyerShare(watch, slot) <= FILLER_MAX_BUYER_SHARE
      ) {
        candidates.push({ priority: 3, mint, setup: 'filler' });
      }
    }
    candidates.sort((a, b) => a.priority - b.priority || (a.mint < b.mint ? -1 : 1));

    let committed = state.committedPositionCount();
    for (const candidate of candidates) {
      if (committed >= maxPositions) break;
      if (candidate.setup === 'filler' && committed >= FILLER_MAX_OPEN_POSITIONS) continue;
      const rule = RULES[candidate.setup];
      const size = buySize(state, candidate.mint, rule, 0n);
      if (size < MIN_ORDER) continue;
      const price = spotPrice(state, candidate.mint);
      if (price === null) continue;
      orders.push({
        side: 'buy',
        mint: candidate.mint,
        quote_lamports: size,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      queuedSpendLamports += size;
      openTrades.set(candidate.mint, {
        setup: candidate.setup,
        entrySlot: slot,
        lastBuySlot: slot,
        peakPrice: price,
      });
      committed += 1;
      pendingBuys += 1;
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});

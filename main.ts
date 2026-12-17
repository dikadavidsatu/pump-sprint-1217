// Pump.fun 6H Paper Sprint bot (agent-fun/replay/v2).
//
// Strategy, in one paragraph: most pump.fun launches are negative-expectancy
// after the ~1.25% curve fee on each side, so this bot trades only two
// narrow, early, observable situations and otherwise holds cash.
//   Tier 1 "repeat creator": the creator already launched a coin earlier in
//     this window whose real SOL reserve reached at least 3 SOL (tracked
//     live from the event stream; no outside data). Buy the new launch in
//     its first slots, take profit fast.
//   Tier 2 "crowd confirmation": at least 7 distinct non-creator wallets
//     bought within the first 10 slots while the real reserve is still at
//     most 10 SOL and the creator has not sold. Buy once, ride a short move.
// Position size is the harness cap itself (1% of real reserve per reply):
// the first buy is deliberately small because early reserves are small, and
// the only adds allowed are dip adds (price 15-25% below the entry decision
// price, at least 3 slots later, up to a per-coin stake cap). Adding into
// strength tested badly on the dev window and is not done.
// Exits are mechanical: take-profit, stop-loss, a trailing stop armed at
// +10% liquidation value, or a short time limit, whichever comes first.
// A pacing probe (tiny 0.012 SOL round trips on liquid curves) only runs if
// the count of coins with a >=0.01 SOL round trip lags the pace needed to
// clear the 20-coin guardrail inside a 6-hour final window.
//
// Deterministic: no clock, no environment, no randomness. Block time comes
// from the events themselves; iteration order is insertion order throughout.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const FEE_KEEP = 0.9875; // 1 - (95 + 30) bps curve fees, approximately

// Tier 1: repeat creator, fast exit.
const T1_PREV_BEST_RQ = 3; // SOL of real reserve on a prior coin by this creator
const T1_MAX_AGE = 3; // slots since CreateEvent
const T1_MIN_RQ = 0.3; // SOL
const T1_STAKE = 0.35; // SOL cap per coin including dip adds
const T1_TP = 0.15;
const T1_SL = 0.12;
const T1_HOLD = 10; // slots

// Tier 2: crowd confirmation.
const T2_BUYERS = 7; // distinct non-creator buyers
const T2_MAX_AGE = 10;
const T2_MAX_RQ = 10; // SOL
const T2_STAKE = 0.5;
const T2_TP = 0.3;
const T2_SL = 0.15;
const T2_HOLD = 60;

// Shared risk rules.
const TRAIL_ARM = 0.1; // arm trailing stop at +10% liquidation ratio
const TRAIL_FRAC = 0.15; // exit 15% below the best ratio seen
const DIP_ADD_DELAY = 3; // slots between buys on one coin
const DIP_ADD_HI = 0.85; // add only at/below 85% of entry decision price...
const DIP_ADD_LO = 0.75; // ...and at/above 75% (deeper is a collapse, not a dip)
const MIN_BUY = 0.003; // SOL; below this the tx fee dominates
const MIN_ADD = 0.005;
const MAX_EXPOSURE = 4; // SOL committed across open positions
const BUY_SLIPPAGE_BPS = 3000;
const SELL_SLIPPAGE_BPS = 10_000;

// Guardrail pacing probes.
const PROBE_TARGET_COINS = 24;
const PROBE_PACE_SECS = 16_200; // reach the target by 4.5h of a 6h window
const PROBE_STAKE = 0.012; // SOL, just over the 0.01 round-trip minimum
const PROBE_MIN_RQ = 5; // SOL of real reserve: liquid enough to exit
const PROBE_MIN_AGE = 50; // slots
const PROBE_HOLD = 3; // slots before selling the probe back

interface CoinInfo {
  createSlot: number;
  creator: string;
  prevBestRq: number; // creator's best real reserve before this coin, SOL
  buyers: Set<string>; // distinct non-creator buyers in the first 15 slots
  devSold: boolean;
  complete: boolean;
}

interface Position {
  entrySlot: number;
  tp: number;
  sl: number;
  hold: number;
  stake: number; // SOL
  committed: number; // SOL sent in buys (filled or in flight)
  probe: boolean;
  lastBuySlot: number;
  entryPrice: number; // virtual quote / virtual tokens at decision time
  bestRatio: number;
  exiting: boolean;
}

interface SentOrder {
  mint: string;
  side: 'buy' | 'sell';
  sol: number; // buy amount in SOL (0 for sells)
}

const coins = new Map<string, CoinInfo>();
const creatorBestRq = new Map<string, number>(); // creator -> best real reserve seen, SOL
const positions = new Map<string, Position>();
const entered = new Set<string>(); // one main/probe entry per coin, ever
const sent = new Map<string, SentOrder>(); // client_id -> order, until its fill
const buyFilledSol = new Map<string, number>(); // mint -> SOL of filled buys
const shift = new Map<string, { dq: number; dt: number }>(); // own impact on reserves
let orderSeq = 0;
let firstBlockTime: number | null = null;
let firstSlot: number | null = null;

function solOf(lamports: bigint): number {
  return Number(lamports) / 1e9;
}

/** Liquidation value in SOL of the held tokens, net of curve fees, at the
 *  latest recorded reserves shifted by our own fills. */
function liquidationSol(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || tokens <= 0n) return 0;
  const sh = shift.get(mint) ?? { dq: 0, dt: 0 };
  const vq = solOf(curve.virtual_quote_reserves) + sh.dq;
  const vt = Number(curve.virtual_token_reserves) + sh.dt;
  const t = Number(tokens);
  if (vt + t <= 0 || vq <= 0) return 0;
  return ((t * vq) / (vt + t)) * FEE_KEEP;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot === null) firstSlot = slot;

  // --- fold fills into our bookkeeping -------------------------------------
  for (const fill of batch.fills) {
    const mine = sent.get(fill.client_id);
    if (mine !== undefined) sent.delete(fill.client_id);
    if (fill.status === 'filled') {
      const sh = shift.get(fill.mint) ?? { dq: 0, dt: 0 };
      const quote = solOf(BigInt(fill.quote_lamports));
      const tokens = Number(BigInt(fill.token_amount));
      if (fill.side === 'buy') {
        sh.dq += quote / (2 - FEE_KEEP); // quote paid includes fees; curve part approx
        sh.dt -= tokens;
        buyFilledSol.set(fill.mint, (buyFilledSol.get(fill.mint) ?? 0) + quote);
      } else {
        sh.dq -= quote / FEE_KEEP;
        sh.dt += tokens;
      }
      shift.set(fill.mint, sh);
    } else if (mine !== undefined) {
      // Rejected or failed: nothing traded. Release the commitment so a
      // later dip add or a fresh exit attempt is not blocked by a ghost.
      const pos = positions.get(mine.mint);
      if (pos !== undefined) {
        if (mine.side === 'buy') {
          pos.committed = Math.max(0, pos.committed - mine.sol);
          const held = state.positions.get(mine.mint);
          if ((held === undefined || held.token_amount === 0n) && pos.committed <= 0) {
            positions.delete(mine.mint);
          }
        } else {
          pos.exiting = false;
        }
      }
    }
  }

  // --- fold events into coin tracking --------------------------------------
  const touched: string[] = [];
  const touchedSet = new Set<string>();
  for (const e of batch.events) {
    if (e.block_time !== null && firstBlockTime === null) firstBlockTime = e.block_time;
    if (e.event === 'CreateEvent') {
      if (!coins.has(e.mint)) {
        coins.set(e.mint, {
          createSlot: e.slot,
          creator: e.creator,
          prevBestRq: creatorBestRq.get(e.creator) ?? 0,
          buyers: new Set(),
          devSold: false,
          complete: false,
        });
      }
    } else if (e.event === 'TradeEvent') {
      const info = coins.get(e.mint);
      if (info !== undefined) {
        const rq = solOf(BigInt(e.real_quote_reserves));
        if (rq > (creatorBestRq.get(info.creator) ?? 0)) creatorBestRq.set(info.creator, rq);
        if (e.is_buy) {
          if (e.user !== info.creator && e.slot - info.createSlot <= 15 && info.buyers.size < 64) {
            info.buyers.add(e.user);
          }
        } else if (e.user === info.creator) {
          info.devSold = true;
        }
      }
      if (!touchedSet.has(e.mint)) {
        touchedSet.add(e.mint);
        touched.push(e.mint);
      }
    } else {
      const info = coins.get(e.mint);
      if (info !== undefined) info.complete = true;
    }
  }

  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const sendBuy = (mint: string, sol: number): void => {
    const id = `b${++orderSeq}`;
    sent.set(id, { mint, side: 'buy', sol });
    orders.push({
      side: 'buy',
      client_id: id,
      mint,
      quote_lamports: BigInt(Math.round(sol * 1e9)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
  };
  const sendSellAll = (mint: string, tokens: bigint): void => {
    const id = `s${++orderSeq}`;
    sent.set(id, { mint, side: 'sell', sol: 0 });
    orders.push({
      side: 'sell',
      client_id: id,
      mint,
      token_amount: tokens,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
  };

  // Drop positions the harness closed (completion / flatten) or that are
  // fully sold: no tokens held, nothing committed, no order in flight.
  for (const [mint, pos] of positions) {
    const held = state.positions.get(mint);
    const hasTokens = held !== undefined && held.token_amount > 0n;
    let inFlight = false;
    for (const o of sent.values()) if (o.mint === mint) inFlight = true;
    // A filled exit leaves committed > 0 behind; exiting (or a completion
    // close, or a rejected buy that released its commitment) with no tokens
    // and nothing in flight means the position is over.
    if (!hasTokens && !inFlight && (pos.exiting || pos.committed <= 0 || coins.get(mint)?.complete)) {
      positions.delete(mint);
    }
  }

  // --- exits and dip adds on held positions --------------------------------
  for (const [mint, pos] of positions) {
    if (orders.length >= maxOrders) break;
    const info = coins.get(mint);
    if (info === undefined || info.complete || pos.exiting) continue;
    const held = state.positions.get(mint);
    if (held === undefined || held.token_amount <= 0n) continue;
    const cost = solOf(held.cost_lamports);
    const ratio = cost > 0 ? liquidationSol(state, mint, held.token_amount) / cost : 1;
    if (ratio > pos.bestRatio) pos.bestRatio = ratio;
    const heldSlots = slot - pos.entrySlot;
    let exit = false;
    if (pos.probe) {
      exit = heldSlots >= PROBE_HOLD;
    } else if (
      ratio - 1 >= pos.tp ||
      ratio - 1 <= -pos.sl ||
      heldSlots >= pos.hold ||
      (pos.bestRatio >= 1 + TRAIL_ARM && ratio <= pos.bestRatio * (1 - TRAIL_FRAC))
    ) {
      exit = true;
    }
    if (exit) {
      sendSellAll(mint, held.token_amount);
      pos.exiting = true;
      continue;
    }
    // Dip add: average down once the price is 15-25% under the entry
    // decision price, never into strength, never past the stake cap.
    if (
      !pos.probe &&
      pos.committed < pos.stake &&
      slot - pos.lastBuySlot >= DIP_ADD_DELAY &&
      !info.devSold
    ) {
      const curve = state.curves.get(mint);
      if (curve !== undefined && curve.virtual_token_reserves > 0n) {
        const price = solOf(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (price <= pos.entryPrice * DIP_ADD_HI && price >= pos.entryPrice * DIP_ADD_LO) {
          const cap = solOf(state.maxBuyLamports(mint));
          const amt = Math.min(pos.stake - pos.committed, cap);
          if (amt >= MIN_ADD && solOf(state.freeCashLamports()) > amt + 0.01) {
            sendBuy(mint, amt);
            pos.committed += amt;
            pos.lastBuySlot = slot;
          }
        }
      }
    }
  }

  // --- new entries ----------------------------------------------------------
  let exposure = 0;
  for (const pos of positions.values()) exposure += pos.committed;
  const freeCash = solOf(state.freeCashLamports());
  for (const mint of touched) {
    if (orders.length >= maxOrders) break;
    if (entered.has(mint) || positions.has(mint)) continue;
    if (positions.size >= state.hello.caps.max_open_positions) break;
    const info = coins.get(mint);
    const curve = state.curves.get(mint);
    if (info === undefined || curve === undefined || info.complete || info.devSold) continue;
    const age = slot - info.createSlot;
    const rq = solOf(curve.real_quote_reserves);
    let tier: { stake: number; tp: number; sl: number; hold: number } | null = null;
    if (info.prevBestRq >= T1_PREV_BEST_RQ && age <= T1_MAX_AGE && rq >= T1_MIN_RQ) {
      tier = { stake: T1_STAKE, tp: T1_TP, sl: T1_SL, hold: T1_HOLD };
    } else if (info.buyers.size >= T2_BUYERS && age <= T2_MAX_AGE && rq <= T2_MAX_RQ && rq > 0) {
      tier = { stake: T2_STAKE, tp: T2_TP, sl: T2_SL, hold: T2_HOLD };
    }
    if (tier === null) continue;
    if (exposure + tier.stake > MAX_EXPOSURE) continue;
    const cap = solOf(state.maxBuyLamports(mint));
    const amt = Math.min(tier.stake, cap);
    if (amt < MIN_BUY || freeCash < amt + 0.01) continue;
    if (curve.virtual_token_reserves <= 0n) continue;
    sendBuy(mint, amt);
    positions.set(mint, {
      entrySlot: slot,
      tp: tier.tp,
      sl: tier.sl,
      hold: tier.hold,
      stake: tier.stake,
      committed: amt,
      probe: false,
      lastBuySlot: slot,
      entryPrice: solOf(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves),
      bestRatio: 0,
      exiting: false,
    });
    entered.add(mint);
    exposure += tier.stake;
  }

  // --- guardrail pacing probe ----------------------------------------------
  if (orders.length < maxOrders && positions.size < state.hello.caps.max_open_positions) {
    let elapsedSecs = 0;
    const bt = batch.events.find((e) => e.block_time !== null)?.block_time ?? null;
    if (bt !== null && firstBlockTime !== null) elapsedSecs = bt - firstBlockTime;
    else if (firstSlot !== null) elapsedSecs = (slot - firstSlot) * 0.4;
    const target = Math.min(PROBE_TARGET_COINS, (PROBE_TARGET_COINS * elapsedSecs) / PROBE_PACE_SECS);
    let distinct = 0;
    for (const v of buyFilledSol.values()) if (v >= 0.01) distinct++;
    let probeOpen = false;
    for (const pos of positions.values()) if (pos.probe) probeOpen = true;
    if (distinct < target && !probeOpen) {
      for (const mint of touched) {
        if (entered.has(mint) || positions.has(mint)) continue;
        const info = coins.get(mint);
        const curve = state.curves.get(mint);
        if (info === undefined || curve === undefined || info.complete) continue;
        const rq = solOf(curve.real_quote_reserves);
        if (rq < PROBE_MIN_RQ || slot - info.createSlot < PROBE_MIN_AGE) continue;
        if (PROBE_STAKE > solOf(state.maxBuyLamports(mint))) continue;
        if (curve.virtual_token_reserves <= 0n) continue;
        sendBuy(mint, PROBE_STAKE);
        positions.set(mint, {
          entrySlot: slot,
          tp: 9,
          sl: 9,
          hold: 9999,
          stake: PROBE_STAKE,
          committed: PROBE_STAKE,
          probe: true,
          lastBuySlot: slot,
          entryPrice: solOf(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves),
          bestRatio: 0,
          exiting: false,
        });
        entered.add(mint);
        break;
      }
    }
  }

  return orders;
}

await runBot({ onBatch });

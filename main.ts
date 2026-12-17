// Breadth-Confirmed Flow, Trailing Exit
//
// Idea in one line: do not chase the first green candle. Wait until a coin is
// old enough to have survived its opening seconds, then buy only when many
// distinct wallets are still pushing buy flow uphill, size small enough that
// the ~1.25%-per-side fee stack is a toll rather than the whole trade, and
// leave on a trailing stop instead of a fixed target.
//
// Everything below is deterministic: decisions read only batch slots, trade
// events, fills and reserves delivered by the harness. No clock, no random,
// no network, no environment.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// A six hour replay at roughly 0.4s per slot. Only used as a pacing ruler for
// the 20-distinct-coin guardrail and for refusing fresh risk near the end;
// if the real window runs a little longer or shorter the ruler still points
// the right way because every threshold is a fraction, not a deadline.
const WINDOW_SLOTS = 54_000;
const FLOW_WINDOW = 150; // slots of trade history kept for entry scoring
const MIN_AGE_SLOTS = 75; // skip the brand-new-coin rug zone
const MIN_TRADES = 22;
const MIN_REAL_SOL = 10; // also keeps the 100bps-of-reserve cap usable
const BASE_TICKET_SOL = 0.15;
const MIN_TICKET_SOL = 0.045;
const MAX_TICKET_SOL = 0.22;
const FILLER_TICKET_SOL = 0.05;
const HARD_STOP = -0.14;
const MAX_HOLD_SLOTS = 1_800;
const STALE_SLOTS = 400;
const REENTRY_COOLDOWN = 700;
const TARGET_DISTINCT = 24; // guardrail is 20; aim a little past it

type Tape = {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
};

type Coin = {
  mint: string;
  firstSlot: number;
  lastTradeSlot: number;
  tape: Tape[];
  peakPrice: number;
  lastWasBuy: boolean;
};

type Held = {
  entrySlot: number;
  peakRatio: number;
  scaledOut: boolean;
  filler: boolean;
};

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const cooldownUntil = new Map<string, number>();
const fillerMints = new Set<string>();
const roundTripped = new Set<string>();
const boughtEver = new Set<string>();

let firstSlot = -1;
let startCash = 0;
let peakEquity = 0;
let lossStreak = 0;
let entryPauseUntil = -1;
// Cost basis remembered at sell time so a fill can be scored win/loss even
// after the position has vanished from the account snapshot.
const pendingSellCost = new Map<string, number>();

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  // Scale before converting so the ratio keeps useful precision.
  return Number((vQuote * 1_000_000_000n) / vToken) / 1_000_000_000;
}

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { mint, firstSlot: slot, lastTradeSlot: slot, tape: [], peakPrice: 0, lastWasBuy: false };
    coins.set(mint, c);
  }
  return c;
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      coinFor(e.mint, e.slot);
    } else if (e.event === 'TradeEvent') {
      const c = coinFor(e.mint, e.slot);
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      c.lastTradeSlot = e.slot;
      c.lastWasBuy = e.is_buy;
      if (price > c.peakPrice) c.peakPrice = price;
      c.tape.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(BigInt(e.quote_amount)) / SOL,
        user: e.user,
        price,
      });
      // Keep a little more than the scoring window so acceleration halves
      // stay populated; prune lazily instead of on every event.
      if (c.tape.length > 400) {
        const cutoff = e.slot - FLOW_WINDOW * 2;
        c.tape = c.tape.filter((t) => t.slot >= cutoff);
      }
    }
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      boughtEver.add(f.mint);
      if (!held.has(f.mint)) {
        held.set(f.mint, {
          entrySlot: f.slot,
          peakRatio: 1,
          scaledOut: false,
          filler: fillerMints.has(f.mint),
        });
      }
    } else {
      const cost = pendingSellCost.get(f.client_id);
      pendingSellCost.delete(f.client_id);
      if (cost !== undefined && cost > 0) {
        const got = Number(BigInt(f.quote_lamports)) / SOL;
        if (got >= cost) {
          lossStreak = 0;
        } else {
          lossStreak += 1;
          if (lossStreak >= 2) {
            // Two losers in a row usually means the tape regime turned.
            // Sit out briefly instead of paying fees to learn it a third time.
            entryPauseUntil = batch.slot + 300;
            lossStreak = 0;
          }
        }
      }
      if (Number(BigInt(f.quote_lamports)) >= 0.01 * SOL) roundTripped.add(f.mint);
      cooldownUntil.set(f.mint, batch.slot + REENTRY_COOLDOWN);
    }
  }
}

type Flow = {
  buySol: number;
  sellSol: number;
  buyers: number;
  buyShare: number;
  netSol: number;
  accel: number;
  priceNow: number;
  priceThen: number;
  recentSellSol: number;
  // Share of buy volume from the single largest buyer. Breadth is only real
  // if no one wallet is most of the "crowd".
  whaleShare: number;
};

function flowOf(c: Coin, slot: number): Flow {
  const from = slot - FLOW_WINDOW;
  const mid = slot - FLOW_WINDOW / 2;
  let buySol = 0;
  let sellSol = 0;
  let earlyBuy = 0;
  let lateBuy = 0;
  let recentSellSol = 0;
  const buyers = new Set<string>();
  const perBuyer = new Map<string, number>();
  let priceThen = 0;
  let priceNow = 0;
  for (const t of c.tape) {
    if (t.slot < from) continue;
    if (priceThen === 0 && t.price > 0) priceThen = t.price;
    if (t.price > 0) priceNow = t.price;
    if (t.buy) {
      buySol += t.sol;
      buyers.add(t.user);
      perBuyer.set(t.user, (perBuyer.get(t.user) ?? 0) + t.sol);
      if (t.slot < mid) earlyBuy += t.sol;
      else lateBuy += t.sol;
    } else {
      sellSol += t.sol;
      if (t.slot >= slot - 25) recentSellSol += t.sol;
    }
  }
  const total = buySol + sellSol;
  return {
    buySol,
    sellSol,
    buyers: buyers.size,
    buyShare: total > 0 ? buySol / total : 0,
    netSol: buySol - sellSol,
    accel: earlyBuy > 0 ? lateBuy / earlyBuy : lateBuy > 0 ? 2 : 0,
    priceNow,
    priceThen,
    recentSellSol,
    whaleShare: buySol > 0 ? Math.max(0, ...perBuyer.values()) / buySol : 1,
  };
}

// Estimated net proceeds of selling the whole position right now: curve value
// less roughly one side of protocol+creator fees. Deliberately a touch
// pessimistic so stops trigger on economics, not on hope.
function netValueSol(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  const gross = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves)
    * (Number(tokens) / SOL);
  return gross * 0.985;
}

function equitySol(state: BotState): number {
  let eq = Number(state.cash) / SOL;
  for (const [mint, pos] of state.positions) eq += netValueSol(state, mint, pos.token_amount);
  return eq;
}

function pendingMints(state: BotState, side: 'buy' | 'sell'): Set<string> {
  const out = new Set<string>();
  for (const p of state.pending.values()) if (p.order.side === side) out.add(p.order.mint);
  return out;
}

function exits(state: BotState, batch: Batch, fraction: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const selling = pendingMints(state, 'sell');
  for (const [mint, pos] of state.positions) {
    if (selling.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    let h = held.get(mint);
    if (!h) {
      h = { entrySlot: batch.slot, peakRatio: 1, scaledOut: false, filler: fillerMints.has(mint) };
      held.set(mint, h);
    }
    const cost = Number(pos.cost_lamports) / SOL;
    if (cost <= 0) continue;
    const value = netValueSol(state, mint, pos.token_amount);
    const ratio = value / cost;
    if (ratio > h.peakRatio) h.peakRatio = ratio;
    const pnl = ratio - 1;
    const age = batch.slot - h.entrySlot;
    const c = coins.get(mint);
    const flow = c ? flowOf(c, batch.slot) : null;

    let sellAll = false;
    let sellHalf = false;
    if (pnl <= HARD_STOP) sellAll = true;
    // Trailing exit: once a trade has paid for its fees several times over,
    // protect the gain rather than naming a target the tape never promised.
    if (h.peakRatio >= 1.18 && ratio <= h.peakRatio * 0.91) sellAll = true;
    // Breakeven guard: a trade that was up double digits and round-trips to
    // flat has told us the move is over; do not let fees turn it red.
    if (h.peakRatio >= 1.1 && ratio <= 1.01 && age > 90) sellAll = true;
    if (h.peakRatio >= 1.4 && ratio <= h.peakRatio * 0.88) sellAll = true;
    // Bank half of a strong move, let the rest ride the trail.
    if (!h.scaledOut && pnl >= 0.28) sellHalf = true;
    // Flow reversal while still near flat: the crowd that justified entry left.
    if (flow && age > 60 && flow.sellSol > 0.6 && flow.buyShare < 0.35 && pnl < 0.06) sellAll = true;
    // Time discipline: dead money blocks one of only five seats.
    const softHold = h.filler ? 450 : 900;
    if (age >= softHold && pnl < 0.04) sellAll = true;
    if (age >= MAX_HOLD_SLOTS) sellAll = true;
    if (c && batch.slot - c.lastTradeSlot >= STALE_SLOTS && age > 120) sellAll = true;
    // Late window: flatten on our terms before the harness does it for us.
    if (fraction >= 0.985) sellAll = true;

    if (sellAll || sellHalf) {
      const tokens = sellHalf && !sellAll ? pos.token_amount / 2n : pos.token_amount;
      if (tokens === 0n) continue;
      if (sellHalf && !sellAll) h.scaledOut = true;
      const id = state.clientId();
      // Attribute half the cost to a half sale for win/loss bookkeeping.
      pendingSellCost.set(id, sellHalf && !sellAll ? cost / 2 : cost);
      orders.push({
        side: 'sell',
        client_id: id,
        mint,
        token_amount: tokens,
        max_slippage_bps: 1000,
      });
      if (sellAll) held.delete(mint);
    }
  }
  return orders;
}

type Candidate = { mint: string; score: number; ticketSol: number; filler: boolean };

function candidates(
  state: BotState,
  batch: Batch,
  fraction: number,
  behindPace: boolean,
  sizeScale: number,
): Candidate[] {
  const buying = pendingMints(state, 'buy');
  const out: Candidate[] = [];
  for (const curve of state.curves.values()) {
    const mint = curve.mint;
    if (curve.complete || state.positions.has(mint) || buying.has(mint)) continue;
    if ((cooldownUntil.get(mint) ?? -1) > batch.slot) continue;
    const c = coins.get(mint);
    if (!c) continue;
    const age = batch.slot - (curve.created_slot ?? c.firstSlot);
    const realSol = Number(curve.real_quote_reserves) / SOL;
    const flow = flowOf(c, batch.slot);
    if (flow.priceNow <= 0 || flow.priceThen <= 0) continue;
    const drift = flow.priceNow / flow.priceThen - 1;
    // A coin that already round-tripped far off its peak is distribution,
    // not momentum, however busy the tape looks.
    const offPeak = c.peakPrice > 0 ? flow.priceNow / c.peakPrice - 1 : 0;

    const strong =
      age >= MIN_AGE_SLOTS &&
      curve.trades >= MIN_TRADES &&
      realSol >= MIN_REAL_SOL &&
      flow.buyers >= 6 &&
      flow.whaleShare <= 0.45 &&
      flow.buyShare >= 0.65 &&
      flow.netSol >= 0.8 &&
      flow.accel >= 0.9 &&
      drift >= 0.03 &&
      drift <= 0.4 &&
      offPeak >= -0.15 &&
      flow.recentSellSol <= flow.buySol * 0.3 &&
      c.lastWasBuy;

    // Filler exists only to satisfy the distinct-coin guardrail when pacing
    // says we are behind. It is still a real trade with real exits, just a
    // smaller ticket and a lower (not absent) bar.
    const filler =
      !strong &&
      behindPace &&
      fraction > 0.4 &&
      !roundTripped.has(mint) &&
      !boughtEver.has(mint) &&
      age >= 40 &&
      curve.trades >= 12 &&
      realSol >= 5 &&
      // Very late and still short of 20 distinct coins, breadth of two is
      // acceptable for a 0.05 SOL filler; earlier it is not.
      flow.buyers >= (fraction > 0.82 ? 2 : 3) &&
      flow.whaleShare <= 0.7 &&
      flow.buyShare >= 0.55 &&
      flow.netSol >= 0.25 &&
      drift >= -0.02 &&
      drift <= 0.3 &&
      offPeak >= -0.2 &&
      c.lastWasBuy;

    if (!strong && !filler) continue;

    const capSol = Number(state.maxBuyLamports(mint)) / SOL;
    let ticket = filler
      ? FILLER_TICKET_SOL
      : Math.min(MAX_TICKET_SOL, BASE_TICKET_SOL * sizeScale * (0.8 + Math.min(flow.buyers, 14) / 35));
    ticket = Math.min(ticket, capSol * 0.92);
    if (ticket < MIN_TICKET_SOL) continue;

    // Rank by breadth first, then net flow, then acceleration. One whale
    // should never outrank a crowd.
    const score = filler
      ? flow.buyers + flow.netSol
      : flow.buyers * 2 + Math.min(flow.netSol, 6) + flow.accel + drift * 4 - (strong ? 0 : 100);
    out.push({ mint, score: strong ? score + 100 : score, ticketSol: ticket, filler: !strong });
  }
  out.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  return out;
}

await runBot({
  onHello(state) {
    startCash = Number(state.cash) / SOL;
    peakEquity = startCash;
  },
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    ingest(batch);
    const elapsed = Math.max(0, batch.slot - firstSlot);
    const fraction = Math.min(1, elapsed / WINDOW_SLOTS);

    const eq = equitySol(state);
    if (eq > peakEquity) peakEquity = eq;
    // Drawdown guardrail is 50%; stop adding risk long before that, and
    // shrink tickets while underwater so a bad regime cannot compound.
    const underwater = startCash > 0 && eq < startCash * 0.93;
    const riskOff = startCash > 0 && eq < startCash * 0.84;
    const sizeScale = underwater ? 0.6 : 1;

    const orders = exits(state, batch, fraction);
    const maxOrders = state.hello.caps.max_orders_per_batch;
    if (orders.length >= maxOrders) return orders.slice(0, maxOrders);

    const distinctDone = roundTripped.size;
    const distinctInPlay = new Set<string>([...roundTripped, ...state.positions.keys()]).size;
    const expectedByNow = TARGET_DISTINCT * fraction;
    const behindPace = distinctInPlay < expectedByNow - 2 || (fraction > 0.7 && distinctDone < 20);

    const mayEnter =
      !riskOff &&
      batch.slot >= entryPauseUntil &&
      fraction < 0.96 &&
      state.committedPositionCount() < state.hello.caps.max_open_positions;
    if (!mayEnter) return orders;

    const freeSol = Number(state.freeCashLamports()) / SOL;
    if (freeSol < MIN_TICKET_SOL + 0.02) return orders;

    const picks = candidates(state, batch, fraction, behindPace, sizeScale);
    let seats = state.hello.caps.max_open_positions - state.committedPositionCount();
    let cashLeft = freeSol - 0.02;
    let added = 0;
    for (const pick of picks) {
      if (seats <= 0 || added >= 2 || orders.length >= maxOrders) break;
      const ticket = Math.min(pick.ticketSol, cashLeft);
      if (ticket < MIN_TICKET_SOL) continue;
      if (pick.filler) fillerMints.add(pick.mint);
      orders.push({
        side: 'buy',
        mint: pick.mint,
        quote_lamports: BigInt(Math.floor(ticket * SOL)),
        max_slippage_bps: pick.filler ? 600 : 800,
      });
      seats -= 1;
      cashLeft -= ticket;
      added += 1;
    }
    return orders;
  },
});

// Warung momentum bot for the pump.fun 6-hour paper sprint (agent-fun/replay/v2).
//
// Idea, in plain terms: most fresh pump.fun curves are noise that eats the 1.25%-per-side
// curve fee, and chasing strength on this template bought local tops in dev replay, so this
// bot is deliberately picky, small at first, and dip-first. It watches every curve's tape
// and only opens a main position on a mature curve (real SOL reserve already meaningful,
// not a brand-new launch) whose price sits well below its ~700-slot high while buyers are
// already stepping back in (recent net flow positive, last trades mostly buys): a dip being
// bought, not a collapse still falling. (A momentum shape is still scored in code but its
// inflow bar is set out of reach; dev replay showed it bleeding fees.)
// The first buy is a toe in the water. Size is layered in two ways: into strength (position
// up, price stepped up, flow positive) or into a deepening dip that buyers are still
// absorbing, which scales the average entry down. Exits are a hard stop, a trailing stop
// once up, a take-profit cap, a flow-fade exit, an instant exit when the creator dumps,
// and a time limit.
//
// Anti-zero-trade guarantee (two independent mechanisms):
//   - Probe pacing: round trips of 0.011 SOL on liquid curves are opened on a schedule tied
//     to elapsed slots, so the >=20-coin guardrail is met even in a dead market, and the bot
//     can never sit at zero trades for the whole race. Each probe is sold as soon as it lands.
//   - Progressive loosening: the longer no main entry has fired, the more the entry
//     thresholds relax (in steps), so a quiet or one-directional market still produces
//     main entries instead of a perfect signal that never comes.
//
// Deterministic: no clock, no randomness, no I/O; iteration only over insertion-ordered
// maps fed by the batch stream, and candidates are ranked by an explicit score with the
// mint string as tie-break, so the two graded executions agree byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

// --- sizing (SOL) ---
const INITIAL_SOL = 0.05; // first tranche of a main position
const ADD_SOL = [0.08, 0.13]; // layered adds, only into strength
const MAX_POSITION_SOL = 0.3;
const MAX_EXPOSURE_SOL = 1.3; // sum of main positions, well under the 10 SOL capital
const MIN_BUY_SOL = 0.011; // guardrail round trip is 0.01 SOL; never send dust
const PROBE_SOL = 0.011;
const TARGET_COINS = 30; // guardrail needs 20; pace probes toward 30 for margin
const RACE_SLOTS = 54_000; // ~6h at 0.4s/slot; only used for probe pacing

// --- entry shape ---
const MIN_AGE = 1000; // slots since CreateEvent before a main entry
const MIN_RQ_SOL = 6; // real SOL reserve window for main entries
const MAX_RQ_SOL = 60;
const WINDOW = 45; // momentum lookback, slots
const MIN_NET_SOL = 999; // momentum shape disabled: dev replay showed chasing strength bleeds fees // net inflow over WINDOW (scaled by loosening)
const MIN_BUYERS = 8;
const MIN_PRICE_UP = 0.05;
const MAX_PRICE_UP = 0.6;
const NEAR_HIGH = 0.94;
const MAX_BUYER_SHARE = 0.42;
const DIP_WINDOW = 700; // lookback for the dip high
const DIP_MIN = 0.28; // price at least this far below the DIP_WINDOW high
const DIP_MAX = 0.45; // ...and not further (a collapse, not a dip)
const DIP_MIN_RQ_SOL = 10;
const BUY_SLIP_BPS = 900;
const PROBE_SLIP_BPS = 1500;

// --- exits ---
const STOP_LOSS = 0.13;
const TRAIL_ARM = 0.09;
const TRAIL = 0.17;
const TAKE_PROFIT = 0.5;
const MAX_HOLD = 1100; // slots; extended while comfortably up
const MAX_HOLD_UP = 2600;
const COOLDOWN = 1500;
const MAX_ENTRIES_PER_COIN = 1;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  invested: number;
  peakValue: number;
  lastValue: number;
  lastAddPrice: number;
  adds: number;
  exiting: boolean;
  filled: boolean;
  dip: boolean;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const probes = new Set<Pubkey>();
const myCoins = new Set<Pubkey>();
let firstSlot: number | null = null;
let lastMainEntrySlot = -1;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, creator: null, trades: [], entries: 0, lastExit: -1e12 };
    tapes.set(mint, t);
  }
  return t;
}

function flow(t: Tape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

/** Loosening factor for entry thresholds: 1 normally, smaller the longer we have waited. */
function loosen(now: number): number {
  if (firstSlot === null) return 1;
  const idle = lastMainEntrySlot < 0 ? now - firstSlot : now - lastMainEntrySlot;
  if (idle > 14_000) return 0.45;
  if (idle > 9_000) return 0.6;
  if (idle > 5_000) return 0.75;
  if (idle > 2_500) return 0.88;
  return 1;
}

interface Signal {
  score: number;
  dip: boolean;
}

/** Score a curve for a main entry; null when neither shape is present. Higher is better. */
function entrySignal(t: Tape, now: number, rqSol: number, relax: number): Signal | null {
  if (t.created === null || now - t.created < MIN_AGE * relax) return null;
  if (rqSol < MIN_RQ_SOL * relax || rqSol > MAX_RQ_SOL) return null;

  // Momentum window stats.
  const from = now - WINDOW;
  const mid = now - WINDOW / 2;
  let buySol = 0;
  let sellSol = 0;
  let netOld = 0;
  let netNew = 0;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  const byUser = new Map<string, number>();
  for (const tr of t.trades) {
    if (tr.slot <= from) {
      startPrice = tr.price;
      continue;
    }
    if (startPrice < 0) startPrice = tr.price;
    const signed = tr.buy ? tr.sol : -tr.sol;
    if (tr.slot <= mid) netOld += signed;
    else netNew += signed;
    if (tr.buy) {
      buySol += tr.sol;
      byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
    } else {
      sellSol += tr.sol;
    }
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  if (last <= 0 || startPrice <= 0) return null;
  const net = buySol - sellSol;
  let top = 0;
  for (const v of byUser.values()) if (v > top) top = v;
  const buyerShare = buySol > 0 ? top / buySol : 1;
  const up = last / startPrice - 1;

  const momentumOk =
    net >= MIN_NET_SOL * relax &&
    byUser.size >= Math.max(3, Math.round(MIN_BUYERS * relax)) &&
    up >= MIN_PRICE_UP * relax &&
    up <= MAX_PRICE_UP &&
    last >= high * NEAR_HIGH &&
    netNew > 0 &&
    netNew >= 0.9 * netOld &&
    buyerShare <= MAX_BUYER_SHARE &&
    sellSol <= 0.35 * buySol;
  if (momentumOk) {
    const score = net / Math.max(rqSol, 1) + byUser.size * 0.02 + Math.min(up, 0.5);
    return { score, dip: false };
  }

  // Dip-buy shape: well below the longer high, buyers already back.
  if (rqSol < DIP_MIN_RQ_SOL * relax) return null;
  let dipHigh = 0;
  for (const tr of t.trades) {
    if (tr.slot > now - DIP_WINDOW && tr.price > dipHigh) dipHigh = tr.price;
  }
  if (dipHigh <= 0) return null;
  const dd = 1 - last / dipHigh;
  if (dd < DIP_MIN * relax || dd > DIP_MAX) return null;
  const recent = t.trades.slice(-6);
  const recentBuys = recent.filter((tr) => tr.buy).length;
  if (recent.length < 4 || recentBuys < 4) return null;
  if (!recent[recent.length - 1]!.buy) return null;
  if (flow(t, now, 25) < 0.25 * relax) return null;
  if (byUser.size < 3) return null;
  return { score: dd + Math.min(net, 2) * 0.1, dip: true };
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const now = batch.slot;
  if (firstSlot === null) firstSlot = now;
  const traded = new Set<Pubkey>();
  const creatorDump = new Set<Pubkey>();
  const bigSell = new Set<Pubkey>();

  for (const f of batch.fills) {
    if (f.status === 'filled' && f.side === 'buy' && !f.client_id.startsWith('_')) {
      myCoins.add(f.mint);
    }
  }
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const t = tapeOf(e.mint);
      t.created = e.slot;
      t.creator = e.creator;
    } else if (e.event === 'TradeEvent') {
      const t = tapeOf(e.mint);
      const sol = Number(e.sol_amount) / LAMPORTS;
      const vt = Number(e.virtual_token_reserves);
      const price = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
      if (price > 0) t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
      traded.add(e.mint);
      if (!e.is_buy && t.creator !== null && e.user === t.creator && sol >= 0.4) {
        creatorDump.add(e.mint);
      }
      if (!e.is_buy && sol >= 2.5) bigSell.add(e.mint);
    }
  }
  // Prune tapes we touched so memory stays bounded over a 6h window.
  for (const mint of traded) {
    const t = tapes.get(mint)!;
    let cut = 0;
    while (cut < t.trades.length && t.trades[cut]!.slot <= now - DIP_WINDOW - 60) cut++;
    if (cut > 0) t.trades.splice(0, cut);
    if (t.trades.length > 4000) t.trades.splice(0, t.trades.length - 4000);
  }

  const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
  const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
  for (const po of state.pending.values()) {
    const cur = pendingByMint.get(po.order.mint) ?? { buy: false, sell: false };
    if (po.order.side === 'buy') cur.buy = true;
    else cur.sell = true;
    pendingByMint.set(po.order.mint, cur);
  }

  const orders: OrderInput[] = [];
  const cap = state.hello.caps.max_orders_per_batch;
  const tx = Number(state.txFeeLamports()) / LAMPORTS;
  let free = Number(state.freeCashLamports()) / LAMPORTS;
  let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();

  // --- exits first ---
  for (const [mint, h] of held) {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined) {
      if (!pendingByMint.has(mint)) {
        held.delete(mint);
        const t = tapeOf(mint);
        if (h.filled) t.lastExit = now;
        else t.entries = Math.max(0, t.entries - 1);
      }
      continue;
    }
    h.filled = true;
    if (curve === undefined || curve.complete) continue;
    const mk = marks.get(mint);
    const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
    const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
    const tokens = Number(pos.token_amount);
    if (vt <= 0 || tokens <= 0) continue;
    const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
    const cost = Number(pos.cost_lamports) / LAMPORTS;
    if (value > h.peakValue) h.peakValue = value;
    h.lastValue = value;
    const t = tapeOf(mint);
    let exit = h.exiting;
    if (!exit && creatorDump.has(mint)) exit = true;
    if (!exit && value < cost * (1 - STOP_LOSS)) exit = true;
    if (!exit && value > cost * (1 + TAKE_PROFIT)) exit = true;
    if (!exit && h.peakValue >= cost * (1 + TRAIL_ARM) && value < h.peakValue * (1 - TRAIL)) exit = true;
    if (!exit && bigSell.has(mint) && value < cost * 1.05) exit = true;
    if (!exit && flow(t, now, 30) < -1.8 && value < cost * 1.03) exit = true;
    const holdLimit = value > cost * 1.12 ? MAX_HOLD_UP : MAX_HOLD;
    if (!exit && now - h.opened > holdLimit) exit = true;
    if (!exit) continue;
    h.exiting = true;
    if (pendingByMint.get(mint)?.sell) continue;
    if (orders.length >= cap) break;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
  }

  // --- probes: sell as soon as the buy has landed ---
  for (const mint of [...probes]) {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined) {
      if (!pendingByMint.has(mint)) probes.delete(mint);
      continue;
    }
    if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
    if (orders.length >= cap) break;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
  }

  // --- layered adds into strength ---
  let exposure = 0;
  for (const [mint, h] of held) {
    const pos = state.positions.get(mint);
    exposure += Math.max(h.invested, pos ? Number(pos.cost_lamports) / LAMPORTS : 0);
  }
  for (const mint of traded) {
    if (orders.length >= cap) break;
    const h = held.get(mint);
    if (h === undefined || h.exiting || !h.filled || h.adds >= ADD_SOL.length) continue;
    if (pendingByMint.has(mint)) continue;
    const curve = state.curves.get(mint);
    const pos = state.positions.get(mint);
    if (curve === undefined || curve.complete || pos === undefined) continue;
    const vt = Number(curve.virtual_token_reserves);
    if (vt <= 0) continue;
    const price = Number(curve.virtual_quote_reserves) / vt;
    const cost = Number(pos.cost_lamports) / LAMPORTS;
    // Layered adds, two ways in: into strength (price stepped up, position up, flow
    // positive) or into a deepening dip that buyers are still absorbing (price down
    // 6%+ from the last tranche, flow positive, not in free-fall).
    const intoStrength =
      price >= h.lastAddPrice * 1.04 && h.lastValue >= cost * 1.03 && flow(tapeOf(mint), now, WINDOW) >= 0.3;
    const intoDip =
      h.dip && price <= h.lastAddPrice * 0.94 && h.lastValue >= cost * 0.84 && flow(tapeOf(mint), now, 25) >= 0.15;
    if (!intoStrength && !intoDip) continue;
    const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
    if (rqSol > MAX_RQ_SOL) continue;
    const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    let amount = Math.min(capSol, ADD_SOL[h.adds]!, MAX_POSITION_SOL - h.invested, MAX_EXPOSURE_SOL - exposure);
    if (amount > free - tx) amount = free - tx;
    if (amount < MIN_BUY_SOL) continue;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
      max_slippage_bps: BUY_SLIP_BPS,
    });
    free -= amount + tx;
    exposure += amount;
    h.invested += amount;
    h.adds++;
    h.lastAddPrice = price;
  }

  // --- new main entries, best score first, at most two per batch ---
  const relax = loosen(now);
  const candidates: { mint: Pubkey; score: number; dip: boolean; price: number; rqSol: number }[] = [];
  if (slotsLeft > 0 && exposure < MAX_EXPOSURE_SOL) {
    for (const mint of traded) {
      if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
      if (state.positions.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const t = tapeOf(mint);
      if (t.entries >= MAX_ENTRIES_PER_COIN || now - t.lastExit < COOLDOWN) continue;
      const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
      const sig = entrySignal(t, now, rqSol, relax);
      if (sig === null) continue;
      const vt = Number(curve.virtual_token_reserves);
      if (vt <= 0) continue;
      candidates.push({
        mint,
        score: sig.score,
        dip: sig.dip,
        price: Number(curve.virtual_quote_reserves) / vt,
        rqSol,
      });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  }
  let opened = 0;
  for (const c of candidates) {
    if (orders.length >= cap || slotsLeft <= 0 || opened >= 2) break;
    const capSol = Number(state.maxBuyLamports(c.mint)) / LAMPORTS;
    let amount = Math.min(capSol, INITIAL_SOL, MAX_EXPOSURE_SOL - exposure);
    if (amount > free - tx) amount = free - tx;
    if (amount < MIN_BUY_SOL) continue;
    orders.push({
      side: 'buy',
      mint: c.mint,
      quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
      max_slippage_bps: BUY_SLIP_BPS,
    });
    free -= amount + tx;
    exposure += amount;
    slotsLeft--;
    opened++;
    lastMainEntrySlot = now;
    const t = tapeOf(c.mint);
    t.entries++;
    held.set(c.mint, {
      opened: now,
      invested: amount,
      peakValue: 0,
      lastValue: 0,
      lastAddPrice: c.price,
      adds: 0,
      exiting: false,
      filled: false,
      dip: c.dip,
    });
  }

  // --- probe pacing: never zero trades, guardrail coins on schedule ---
  const elapsed = firstSlot === null ? 0 : now - firstSlot;
  const pace = Math.min(1, elapsed / RACE_SLOTS);
  const needCoins = Math.ceil(TARGET_COINS * pace);
  if (myCoins.size < needCoins && slotsLeft > 0 && probes.size < 2 && orders.length < cap) {
    // Prefer a liquid curve that is not actively crashing; deterministic order by mint
    // among the traded set after sorting by reserve descending.
    const options: { mint: Pubkey; rqSol: number }[] = [];
    for (const mint of traded) {
      if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
      if (state.positions.has(mint) || myCoins.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (rqSol < 2.2) continue; // 1% cap must comfortably cover the probe
      if (flow(tapeOf(mint), now, 20) < -1.2) continue;
      options.push({ mint, rqSol });
    }
    options.sort((a, b) => b.rqSol - a.rqSol || (a.mint < b.mint ? -1 : 1));
    const pick = options[0];
    if (pick !== undefined && free >= PROBE_SOL + 2 * tx) {
      orders.push({
        side: 'buy',
        mint: pick.mint,
        quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
        max_slippage_bps: PROBE_SLIP_BPS,
      });
      probes.add(pick.mint);
      free -= PROBE_SOL + tx;
      slotsLeft--;
    }
  }

  return orders;
}

await runBot({ onBatch });

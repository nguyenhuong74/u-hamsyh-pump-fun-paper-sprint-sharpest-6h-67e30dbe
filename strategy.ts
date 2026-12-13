// Young-burst flipper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: most pump.fun curves die within minutes, but the ones that live tend to show it
// immediately — a tight burst of small, dispersed buys right after creation that lifts the
// price a few percent while the curve is still young. This bot only trades that burst:
// it buys a fresh curve once, in one small fixed stake, and flips it fast on a take-profit,
// a stop-loss, a trailing stop, or a short time limit. No pyramiding, no averaging down,
// no holding losers hoping they come back. A second entry on the same curve is allowed
// only after a cooldown and only on a brand-new burst.
//
// Guardrail pacing: the run must round-trip at least 0.01 SOL on at least 20 distinct
// coins. If the burst entries lag that pace (coins traded vs. block time elapsed over the
// 6h window), the bot opens tiny probe round trips (buy 0.02 SOL, sell as soon as it
// lands) on liquid curves it does not already hold, just enough to stay on pace.
//
// Deterministic by construction: no clock, no environment, no randomness; iteration only
// over insertion-ordered maps fed by the batch stream, and every threshold is a constant.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Trades looked back for a burst (count, not slots: young curves trade fast). */
  burstTrades: number;
  /** Buys needed inside the burst window. */
  minBuys: number;
  /** Distinct buying wallets inside the burst window. */
  minBuyers: number;
  /** Net SOL (buys minus sells) inside the burst window. */
  minNetSol: number;
  /** Price now over the first trade price of the burst window, minus 1. */
  minPriceUp: number;
  /** Largest single buyer's share of the burst window's buy SOL. */
  maxTopBuyerShare: number;
  /** Real SOL reserve bounds at entry (skip dust curves and already-huge ones). */
  minRealSol: number;
  maxRealSol: number;
  /** Slots since the CreateEvent before an entry is allowed (skip the very first trades). */
  minAgeSlots: number;
  /** Slots since the CreateEvent after which a curve is too old to enter. */
  maxAgeSlots: number;
  /** SOL staked on one position (single buy, no adds). */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage allowed on buys (bps); sells go out wide open. */
  buySlipBps: number;
  /** Take profit: sell when close value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Stop loss: sell when close value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop arms once value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** Trailing stop: sell when value falls this far below its peak. */
  trailDrop: number;
  /** Exit after this many slots held (unless up at least holdIfUp). */
  maxHoldSlots: number;
  /** The time limit does not apply while the position is up at least this much. */
  holdIfUp: number;
  /** Exit when net SOL over the last fadeTrades trades falls below -fadeNetSol. */
  fadeTrades: number;
  fadeNetSol: number;
  /** Exit on any single recorded sell of at least this many SOL. */
  bigSellSol: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldownSlots: number;
  /** Most entries per curve over the run. */
  maxEntriesPerCurve: number;
  /** Guardrail pacing: distinct coins to round-trip by the end of the window. */
  targetCoins: number;
  /** Window length in seconds, for pacing (6h sprint). */
  paceSecs: number;
  /** Probe round-trip size (SOL). */
  probeSol: number;
  /** Most probe positions open at once. */
  maxProbes: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
}

export const DEFAULT_PARAMS: Params = {
  burstTrades: 12,
  minBuys: 4,
  minBuyers: 3,
  minNetSol: 0.3,
  minPriceUp: 0.6,
  maxTopBuyerShare: 0.6,
  minRealSol: 0.5,
  maxRealSol: 40,
  minAgeSlots: 20,
  maxAgeSlots: 1500,
  stakeSol: 0.25,
  minBuySol: 0.01,
  buySlipBps: 1500,
  takeProfit: 0.5,
  stopLoss: 0.2,
  trailArm: 0.15,
  trailDrop: 0.15,
  maxHoldSlots: 900,
  holdIfUp: 0.2,
  fadeTrades: 20,
  fadeNetSol: 0.5,
  bigSellSol: 2,
  cooldownSlots: 300,
  maxEntriesPerCurve: 2,
  targetCoins: 25,
  paceSecs: 21_600,
  probeSol: 0.02,
  maxProbes: 1,
  maxExposureSol: 2.5,
};

const LAMPORTS = 1e9;
/** Curve fees: protocol 95 bps + creator 30 bps. */
const CURVE_FEE = 0.0125;
const BPS_PER_UNIT = 10_000;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint. */
  const probes = new Set<Pubkey>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** The burst signal: a tight window of dispersed buys lifting the price on a young curve. */
  const burstSignal = (t: Tape, now: number, realSol: number): boolean => {
    if (realSol < p.minRealSol || realSol > p.maxRealSol) return false;
    if (t.created === null) return false;
    const age = now - t.created;
    if (age < p.minAgeSlots || age > p.maxAgeSlots) return false;
    const window = t.trades.slice(-p.burstTrades);
    if (window.length < p.burstTrades) return false;
    // The last recorded trade must be a buy: momentum is still arriving, not spent.
    if (!window[window.length - 1]!.buy) return false;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    const buyers = new Map<string, number>();
    for (const tr of window) {
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        buyers.set(tr.user, (buyers.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
    }
    if (buys < p.minBuys || buyers.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    const firstPrice = window[0]!.price;
    const lastPrice = window[window.length - 1]!.price;
    if (firstPrice <= 0 || lastPrice / firstPrice - 1 < p.minPriceUp) return false;
    let top = 0;
    for (const v of buyers.values()) if (v > top) top = v;
    if (top > p.maxTopBuyerShare * buySol) return false;
    return true;
  };

  /** Net recorded SOL (buys minus sells) over the last `n` trades. */
  const flow = (t: Tape, n: number): number => {
    let net = 0;
    const start = Math.max(0, t.trades.length - n);
    for (let i = start; i < t.trades.length; i++) {
      const tr = t.trades[i]!;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
        }
      }
      // Keep tapes short: only the recent trades ever matter.
      const keep = Math.max(p.burstTrades, p.fadeTrades) + 5;
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        if (t.trades.length > keep) t.trades.splice(0, t.trades.length - keep);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      /** Close value of a position in SOL, curve and tx fees deducted. */
      const closeValue = (mint: Pubkey, pos: { token_amount: bigint }): number => {
        const curve = state.curves.get(mint);
        if (curve === undefined) return 0;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      };

      // Exits first: every held position is judged on its close value.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const value = closeValue(mint, pos);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        let exit = h.exiting;
        const t = tapeOf(mint);
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value <= cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trailDrop)) exit = true;
        if (!exit && now - h.opened > p.maxHoldSlots && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit && flow(t, p.fadeTrades) < -p.fadeNetSol) exit = true;
        if (!exit && bigSell.has(mint)) exit = true;
        if (!exit) continue;
        h.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        if (sellPending) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probes: sell the whole probe as soon as its buy has landed.
      for (const mint of probes) {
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

      // Entries: one fixed stake per burst, never more than the exposure guard allows.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        if (slotsLeft <= 0) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
        const t = tapes.get(mint)!;
        if (t.entries >= p.maxEntriesPerCurve || now - t.lastExit < p.cooldownSlots) continue;
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (!burstSignal(t, now, realSol)) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        // Size at 90% of the cap: the harness caps buys at 1% of the mint's real
        // reserve, and our own earlier sells on the same curve shrink that reserve
        // below what the chain events show, so sizing at the full cap gets rejected.
        let amount = Math.min(capSol * 0.9, p.stakeSol, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, lastValue: 0 });
        t.entries++;
        slotsLeft--;
      }

      // Guardrail pacing: open a probe when distinct coins traded lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        if (needCoins) {
          const minRq = (p.probeSol * BPS_PER_UNIT) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            // A probe is still a buy: it must fit the same 1%-of-real-reserve cap.
            const probeCap = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS * 0.9;
            const probeAmount = Math.min(p.probeSol, probeCap);
            if (probeAmount < p.minBuySol) continue;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(probeAmount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.add(mint);
            free -= probeAmount + tx;
          }
        }
      }
      return orders;
    },
  };
}

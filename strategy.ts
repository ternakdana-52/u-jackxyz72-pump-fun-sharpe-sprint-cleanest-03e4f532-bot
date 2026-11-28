// Pump.fun Sharpe Sprint — "Clean Sweep": a bot tuned for hourly Sharpe ratio, not raw PnL.
//
// The final window is ranked by hourly Sharpe, so what matters is a smooth equity curve:
// many small, roughly equal, independent wins and no single coin or single hour deciding
// the result. Everything below follows from that:
//
// - One fixed stake per position (0.15 SOL), bought in a single order, never pyramided.
//   A runner gets no extra size, so no coin can dominate the PnL the way a momentum
//   pyramid lets it: the top-3-coin share of PnL stays low by construction.
// - Entries only on a *steady* climb, not a vertical one: the entry window is split into
//   thirds and each third must show non-negative net inflow with the newest third the
//   strongest, spread over several distinct buyers, with no single trade accounting for
//   most of the rise. A one-trade spike that dumps straight after is exactly the trade
//   that wrecks an hourly Sharpe.
// - Every exit is tight and early: a 6% stop loss, a 12% take-profit that banks the win
//   instead of riding it into a round trip, a 10% trailing stop armed at +6%, a fade
//   exit when flow turns, and a short maximum hold (~4 minutes). Positions rarely live
//   across an hour boundary, so the hourly marks stay close to cash.
// - The guardrail probes are a safety net only: the main strategy is expected to clear
//   the 20-coin bar on its own, and probes fire only when fills or coins lag the pace
//   the elapsed block time implies.
// - An hourly circuit breaker pauses new entries for the rest of an hour once that
//   hour's portfolio value has fallen 0.15 SOL below where the hour started, so one
//   bad hour cannot compound into a deep drawdown; exits always keep running.
//
// Deterministic by construction: no clock, no environment reads, no randomness; every
// iteration is over insertion-ordered maps and sets fed by the batch stream, so two runs
// of the same window produce the same orders.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry window in slots. */
  window: number;
  /** Net buy SOL (buys minus sells) over the window. */
  minNetSol: number;
  /** Buy trades in the window. */
  minBuys: number;
  /** Distinct buying wallets in the window. */
  minBuyers: number;
  /** Price now over price at the window start, minus 1. */
  minPriceUp: number;
  /** Upper bound on that rise: skip curves that already ran too far inside one window. */
  maxPriceUp: number;
  /** Price now at least this share of the window's high. */
  nearHigh: number;
  /** Largest single wallet's share of the window's buy SOL. */
  maxBuyerShare: number;
  /** Largest single trade's share of the window's price rise; above this the move is a spike. */
  maxSpikeShare: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: number;
  /** SOL in one position (single buy, no pyramid). */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exits. */
  stopLoss: number;
  takeProfit: number;
  trail: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  fadeWindow: number;
  /** Exit when net SOL over the fade window falls below -fadeNetSol. */
  fadeNetSol: number;
  /** Exit on any single recorded sell of at least this many SOL. */
  bigSellSol: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most positions open at once. */
  maxMain: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
  /** Guardrail pacing targets (fills / coins over paceSecs of block time). */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  /** Pause new entries for the rest of an hour once that hour's portfolio value has
      fallen this far below where the hour started (caps one bad hour's damage). */
  maxHourLossSol: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 40,
  minNetSol: 0.5,
  minBuys: 4,
  minBuyers: 4,
  minPriceUp: 0.02,
  maxPriceUp: 0.2,
  nearHigh: 0.93,
  maxBuyerShare: 0.6,
  maxSpikeShare: 0.5,
  minRqSol: 1,
  maxRqSol: 40,
  minAge: 1500,
  stakeSol: 0.15,
  minBuySol: 0.01,
  buySlipBps: 1500,
  stopLoss: 0.06,
  takeProfit: 0.12,
  trail: 0.1,
  trailArm: 0.06,
  fadeWindow: 20,
  fadeNetSol: 0.5,
  bigSellSol: 5,
  maxHold: 1200,
  cooldown: 300,
  maxEntries: 2,
  maxMain: 5,
  maxExposureSol: 0.75,
  targetCoins: 30,
  targetFills: 150,
  paceSecs: 21_600,
  probeSol: 0.02,
  maxProbes: 1,
  maxHourLossSol: 0.15,
};

const LAMPORTS = 1e9;
/** Curve fee taken on both sides of a trade: 95 bps protocol + 30 bps creator. */
const CURVE_FEE = 0.0125;
const BPS_PER_UNIT = 10_000;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CurveTape {
  created: number | null;
  trades: TapeTrade[];
  entries: number;
  lastExitSlot: number;
}

interface OpenPosition {
  openedSlot: number;
  bestValueSol: number;
  investedSol: number;
  lastValueSol: number;
  exitArmed: boolean;
  sawFill: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, CurveTape>();
  const open = new Map<Pubkey, OpenPosition>();
  /** Probe round trips in flight, by mint: false while the buy is out, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  /** Hour bucket (block time / 3600) the circuit breaker is tracking, and the
      portfolio value when that hour started. */
  let hourBucket = -1;
  let hourStartValueSol = 0;
  const keepSlots = Math.max(p.window, p.fadeWindow) + 5;

  const tapeFor = (mint: Pubkey): CurveTape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExitSlot: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots, newest first. */
  const recentFlow = (t: CurveTape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /**
   * Is this curve a buy right now? The window is cut into thirds; the climb must be
   * steady (every third non-negative net flow, newest third strongest), spread over
   * several buyers, and free of any single trade that made most of the rise.
   */
  const entryOk = (t: CurveTape, now: number, realSol: number): boolean => {
    if (realSol < p.minRqSol || realSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    const from = now - p.window;
    const third = p.window / 3;
    const flowThirds = [0, 0, 0];
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let startPrice = -1;
    let high = 0;
    let lastPrice = 0;
    let biggestJump = 0;
    let prevPrice = -1;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        prevPrice = tr.price;
        continue;
      }
      if (startPrice < 0) {
        startPrice = tr.price;
        prevPrice = tr.price;
      }
      const signed = tr.buy ? tr.sol : -tr.sol;
      const idx = tr.slot <= from + third ? 0 : tr.slot <= from + 2 * third ? 1 : 2;
      flowThirds[idx] = (flowThirds[idx] ?? 0) + signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (prevPrice > 0 && tr.price > prevPrice) {
        const jump = tr.price / prevPrice - 1;
        if (jump > biggestJump) biggestJump = jump;
      }
      prevPrice = tr.price;
      if (tr.price > high) high = tr.price;
      lastPrice = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    // Steady climb: no third may be net selling, and the newest third must carry the most.
    if (flowThirds[0]! < 0 || flowThirds[1]! < 0 || flowThirds[2]! < 0) return false;
    if (flowThirds[2]! < flowThirds[1]! || flowThirds[1]! < flowThirds[0]!) return false;
    if (startPrice <= 0) return false;
    const rise = lastPrice / startPrice - 1;
    if (rise < p.minPriceUp || rise > p.maxPriceUp) return false;
    if (lastPrice < high * p.nearHigh) return false;
    // No single trade may have made most of the rise: that is a spike, not a climb.
    if (biggestJump > p.maxSpikeShare * rise) return false;
    let topBuyer = 0;
    for (const v of byUser.values()) if (v > topBuyer) topBuyer = v;
    if (topBuyer > p.maxBuyerShare * buySol) return false;
    return true;
  };

  /** What a position would bring back if sold now (curve + tx fees deducted), in SOL. */
  const closeValueSol = (tokens: number, vq: number, vt: number, txSol: number): number =>
    ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - txSol;

  /**
   * Portfolio value in SOL: cash plus every open position at its close value.
   * Marks are used where the batch carries them, else the curve's latest reserves.
   */
  const portfolioValueSol = (state: BotState, marks: Map<Pubkey, { virtual_token_reserves: string; virtual_quote_reserves: string }>, txSol: number): number => {
    let value = Number(state.cash) / LAMPORTS;
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      const mk = marks.get(mint);
      const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
      const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
      value += closeValueSol(Number(holding.token_amount), vq, vt, txSol);
    }
    return value;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
      const touched = new Set<Pubkey>();

      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeFor(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeFor(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          touched.add(e.mint);
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
        }
      }
      for (const mint of touched) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keepSlots) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingMints = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingMints.set(po.order.mint, (pendingMints.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;

      // --- Hourly circuit breaker: stop opening new positions once this hour has
      // already lost maxHourLossSol of portfolio value; exits still run. ---
      let hourPaused = false;
      if (lastBlockTime !== null) {
        const bucket = Math.floor(lastBlockTime / 3600);
        const value = portfolioValueSol(state, marks, txSol);
        if (bucket !== hourBucket) {
          hourBucket = bucket;
          hourStartValueSol = value;
        } else if (value < hourStartValueSol - p.maxHourLossSol) {
          hourPaused = true;
        }
      }

      // --- Exits first: sell every open position whose exit has triggered. ---
      for (const [mint, pos] of open) {
        const holding = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (holding === undefined) {
          if (!pendingMints.has(mint)) {
            open.delete(mint);
            const t = tapeFor(mint);
            if (pos.sawFill) t.lastExitSlot = now;
            else t.entries--;
          }
          continue;
        }
        pos.sawFill = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(holding.token_amount);
        const value = closeValueSol(tokens, vq, vt, txSol);
        const cost = Number(holding.cost_lamports) / LAMPORTS;
        if (value > pos.bestValueSol) pos.bestValueSol = value;
        pos.lastValueSol = value;
        let exit = pos.exitArmed;
        // Bank the win: a capped upside is steadier than riding a runner into a round trip.
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && pos.bestValueSol >= cost * (1 + p.trailArm) && value < pos.bestValueSol * (1 - p.trail)) exit = true;
        if (!exit && recentFlow(tapeFor(mint), now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && bigSell.has(mint)) exit = true;
        if (!exit && now - pos.openedSlot > p.maxHold) exit = true;
        if (!exit) continue;
        pos.exitArmed = true;
        if (pendingMints.has(mint)) {
          let sellOut = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellOut = true;
          }
          if (sellOut) continue;
        }
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
      }

      // --- Probe sells: dump a probe as soon as its buy has landed. ---
      for (const [mint, selling] of probes) {
        const holding = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (holding === undefined) {
          if (!pendingMints.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // --- Entries: one fixed stake each, no pyramid, no adding. Skipped entirely
      // while the hourly circuit breaker is tripped. ---
      let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - open.size;
      let exposureSol = 0;
      for (const [mint, pos] of open) {
        exposureSol += Math.max(pos.investedSol, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of touched) {
        if (hourPaused) break;
        if (orders.length >= orderCap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingMints.has(mint) || probes.has(mint)) continue;
        if (open.has(mint)) continue;
        if (slotsLeft <= 0 || mainLeft <= 0) continue;
        const t = tapes.get(mint)!;
        if (t.entries >= p.maxEntries || now - t.lastExitSlot < p.cooldown) continue;
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (!entryOk(t, now, realSol)) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol, p.maxExposureSol - exposureSol);
        if (amount > freeSol - txSol) amount = freeSol - txSol;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        freeSol -= amount + txSol;
        exposureSol += amount;
        open.set(mint, {
          openedSlot: now,
          bestValueSol: 0,
          investedSol: amount,
          lastValueSol: 0,
          exitArmed: false,
          sawFill: false,
        });
        t.entries++;
        slotsLeft--;
        mainLeft--;
      }

      // --- Guardrail pacing: open a probe when fills or coins lag the pace. ---
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstBlockTime !== null && lastBlockTime !== null) {
        const pace = Math.min(1, (lastBlockTime - firstBlockTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minReal = (p.probeSol * BPS_PER_UNIT) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of touched) {
            if (orders.length >= orderCap || probes.size >= p.maxProbes) break;
            if (open.has(mint) || probes.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minReal * 1.5) continue;
            if (freeSol < p.probeSol + 2 * txSol) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            freeSol -= p.probeSol + txSol;
          }
        }
      }
      return orders;
    },
  };
}

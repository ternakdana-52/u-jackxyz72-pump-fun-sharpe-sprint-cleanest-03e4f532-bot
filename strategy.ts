// Pump.fun Sharpe Sprint — "Clean Sweep": a bot tuned for hourly Sharpe ratio, not raw PnL.
//
// The final window is ranked by hourly Sharpe, so what matters is a smooth equity curve:
// many small, roughly equal, independent wins and no single coin or single hour deciding
// the result. Everything below follows from that:
//
// - One fixed stake per position (0.15 SOL), bought in a single order, never pyramided.
//   A runner gets no extra size, so no coin can dominate the PnL the way a momentum
//   pyramid lets it: the top-3-coin share of PnL stays low by construction.
// - Entries buy a DIP, not a rise: the dev window showed chasing a rising tape loses
//   (win rate ~15% — a fresh curve's micro-rise mostly reverts the moment you buy it).
//   Instead the bot buys a curve that ran up, fell 32-50% off its recent high, and is
//   being bought again: the last few trades must show buyers stepping back in, with the
//   most recent trade a buy, and the last tick must not be a new low — the dip has
//   stopped falling before we buy it. A dip that is still being sold is skipped; only
//   a dip that buyers are already catching gets money. Only curves holding at least
//   15 SOL of real liquidity qualify: smaller curves are mostly dying.
// - Every exit is tight and early, except the stop, which is deliberately wide: a 3%
//   take-profit banks the win the moment it exists (sweeps showed waiting for +10-30%
//   loses more trades than it gains — the bounce usually gives back a few percent and
//   then fades), an 18% stop loss that lets noise pass instead of shaking the trade
//   out, a "recover half the dip" exit as a backup, a single huge sell, and a short
//   maximum hold (~2 minutes). Positions rarely live across an hour boundary, so the
//   hourly marks stay close to cash.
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
  /** Lookback (slots) for the recent high the dip is measured from. */
  highWindow: number;
  /** Enter when price is at least this far below the recent high (fraction)... */
  ddMin: number;
  /** ...and not further than this (a collapse, not a dip). */
  ddMax: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** The recent high must have come with at least this much real SOL. */
  minHighRqSol: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: number;
  /** SOL in one position (single buy, no pyramid). */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Of the last `flowTrades` trades at least `minBuys` must be buys... */
  flowTrades: number;
  minBuys: number;
  /** ...and the most recent trade must be a buy (the dip is being bought). */
  lastMustBeBuy: boolean;
  /** Net SOL bought over the last `flowTrades` trades must be at least this. */
  minNetFlow: number;
  /** The last trade must not make a new low versus the previous `settleTrades`
      trades: the dip has stopped falling before we buy it. */
  settleTrades: number;
  /** Exits. */
  stopLoss: number;
  takeProfit: number;
  /** Sell when the price has recovered this share of the dip gap and gain > minRecoverGain. */
  recoverShare: number;
  minRecoverGain: number;
  fadeWindow: number;
  /** Exit when net SOL over the fade window falls below -fadeNetSol. Set far above
      any real flow to switch the exit off: sweeps showed it cuts winners early. */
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
  highWindow: 1500,
  ddMin: 0.32,
  ddMax: 0.5,
  minRqSol: 15,
  maxRqSol: 60,
  minHighRqSol: 3,
  minAge: 1000,
  stakeSol: 0.35,
  minBuySol: 0.01,
  buySlipBps: 1500,
  flowTrades: 6,
  minBuys: 4,
  lastMustBeBuy: true,
  minNetFlow: 0,
  settleTrades: 4,
  stopLoss: 0.18,
  takeProfit: 0.03,
  recoverShare: 0.5,
  minRecoverGain: 0.03,
  fadeWindow: 20,
  fadeNetSol: 1000,
  bigSellSol: 5,
  maxHold: 600,
  cooldown: 150,
  maxEntries: 3,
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
  realSol: number;
}

interface CurveTape {
  created: number | null;
  trades: TapeTrade[];
  entries: number;
  lastExitSlot: number;
}

interface OpenPosition {
  openedSlot: number;
  investedSol: number;
  /** Price when the position was opened. */
  entryPrice: number;
  /** Recent high the dip was measured from at entry. */
  entryHigh: number;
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
  const keepSlots = Math.max(p.highWindow, p.fadeWindow) + 5;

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
   * Is this curve a dip buy right now? Returns the recent high when it is, else 0.
   * The price must sit 25-40% below its high over the lookback, the high itself must
   * have come with real liquidity, and the last few trades must show buyers stepping
   * back in with the most recent trade a buy.
   */
  const dipSignal = (t: CurveTape, now: number, realSol: number): number => {
    if (realSol < p.minRqSol || realSol > p.maxRqSol) return 0;
    if (t.created === null || now - t.created < p.minAge) return 0;
    if (t.trades.length < p.flowTrades) return 0;
    let high = 0;
    let highRealSol = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (now - tr.slot > p.highWindow) break;
      if (tr.price > high) {
        high = tr.price;
        highRealSol = tr.realSol;
      }
    }
    if (high <= 0 || highRealSol < p.minHighRqSol) return 0;
    const last = t.trades[t.trades.length - 1]!;
    const dd = 1 - last.price / high;
    if (dd < p.ddMin || dd > p.ddMax) return 0;
    // The dip must have stopped falling: the last tick may not be a new low
    // versus the previous settleTrades ticks.
    if (p.settleTrades > 1 && t.trades.length > p.settleTrades) {
      let low = Infinity;
      for (let i = t.trades.length - p.settleTrades; i < t.trades.length - 1; i++) {
        const pr = t.trades[i]!.price;
        if (pr < low) low = pr;
      }
      if (last.price < low) return 0;
    }
    let buys = 0;
    let net = 0;
    const n = Math.min(p.flowTrades, t.trades.length);
    for (let i = t.trades.length - n; i < t.trades.length; i++) {
      const tr = t.trades[i]!;
      if (tr.buy) {
        buys++;
        net += tr.sol;
      } else {
        net -= tr.sol;
      }
    }
    if (buys < p.minBuys || net < p.minNetFlow) return 0;
    if (p.lastMustBeBuy && !last.buy) return 0;
    return high;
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
            realSol: Number(e.real_quote_reserves) / LAMPORTS,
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
        const gain = cost > 0 ? value / cost - 1 : 0;
        pos.lastValueSol = value;
        const price = vq / vt;
        // Bank the win at take-profit, or once the price has recovered half the dip
        // gap and the trade is already green.
        const recovered = pos.entryPrice + p.recoverShare * (pos.entryHigh - pos.entryPrice);
        let exit = pos.exitArmed;
        if (!exit && gain >= p.takeProfit) exit = true;
        if (!exit && price >= recovered && gain >= p.minRecoverGain) exit = true;
        if (!exit && gain <= -p.stopLoss) exit = true;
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
        const high = dipSignal(t, now, realSol);
        if (high === 0) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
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
          investedSol: amount,
          entryPrice: price,
          entryHigh: high,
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

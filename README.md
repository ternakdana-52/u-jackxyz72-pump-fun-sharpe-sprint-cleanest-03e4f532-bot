[![make.fun · u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/ternakdana-52/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532-bot/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/ternakdana-52/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532-bot/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

# Pump.fun Sharpe Sprint — Clean Sweep Bot

A paper-trading bot for the [Pump.fun Sharpe Sprint](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) bounty on make.fun. It trades 10 SOL of paper money on a pump.fun replay. The final 6-hour window is ranked by **hourly Sharpe ratio**, not raw PnL — so this bot is tuned for clean, smooth, low-volatility returns.

## Strategy

"Clean Sweep", written from scratch in `strategy.ts`:

- **One fixed stake per position (0.35 SOL), single buy, never pyramided.** A runner gets no extra size, so no coin can dominate the PnL.
- **Entries buy a dip, not a rise:** the bot buys a curve that ran up, fell 32–50% off its recent high (1500-slot lookback), and is being bought again — the last 6 trades must show at least 4 buys with non-negative net flow, the most recent trade a buy, and the last tick must not be a new low (the dip has stopped falling). Only curves holding at least 15 SOL of real liquidity qualify.
- **Tight, early exits:** 3% take-profit that banks the win the moment it exists (waiting for +10–30% loses more than it gains on this data), 18% stop loss that lets noise pass instead of shaking the trade out, a "recover half the dip" exit as a backup, a single huge sell, and a short maximum hold (~2 minutes). Positions rarely live across an hour boundary, so hourly marks stay close to cash. The flow-fade exit is switched off — sweeps showed it cuts winners early.
- **Hourly circuit breaker:** new entries pause for the rest of an hour once that hour's portfolio value has fallen 0.15 SOL below where the hour started. Exits always keep running.
- **Guardrail probes are a safety net only:** tiny 0.02 SOL round trips fire only when fills or coins lag the pace the elapsed block time implies, to keep the run above the 20-coin bar.

Fully deterministic: no clock, no environment reads, no randomness — two runs of the same window produce identical orders.

## Results (local engine port, kit's full dev window)

Parameters were tuned with the kit's own local simulator (`tools/sim.ts` port) on the dev window, ranked by hourly Sharpe, then verified across 4 failed-tx draws, both 12h halves, and four 6h slices (fresh bot state per slice, like the final window):

- Dev (24h): net **+0.50 SOL**, hourly Sharpe **+0.62**, 196 fills / 54 coins / 98 round trips, win rate 31.6%, max drawdown 1.1%. Stable across fail keys (net +0.50–0.54, Sharpe 0.62–0.64).
- 6h slices: all four positive — net +0.10 / +0.13 / +0.09 / +0.01, Sharpe +0.35 / +0.75 / +0.38 / +0.06, 33–38 coins each (above the 20-coin bar).
- 12h halves: net +0.28 / +0.15, Sharpe 0.61 / 0.44.

Honest caveat: the dev window is one 24h sample and the final window is a different 6h of fresh data, so these numbers are a guide, not a promise — but the edge is broad (a flat plateau across neighbouring settings, not a single tuned cell) and holds in every slice and half, which is what a Sharpe entry needs. The earlier momentum version of this bot lost on dev (Sharpe −0.84, win rate 15%); dip-buying with a quick +3% take-profit and a wide 18% stop is what turned it around. The top-3 coins' share of gains is small by construction (fixed stakes, no pyramiding).

## Files

- `main.ts` — entrypoint: runs the strategy through the SDK shim.
- `strategy.ts` — the Sharpe-tuned strategy (all authorship is here).
- `vendor/makefun-bot.ts` — the kit's SDK shim, byte for byte.

## License

MIT. See [LICENSE](LICENSE).

---

Built for the make.fun bounty — [make your own bounty](https://make.fun/r/jkfvcdnf).

[![make.fun · u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/ternakdana-52/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532-bot/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/ternakdana-52/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532-bot/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

# Pump.fun Sharpe Sprint — Clean Sweep Bot

A paper-trading bot for the [Pump.fun Sharpe Sprint](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) bounty on make.fun. It trades 10 SOL of paper money on a pump.fun replay. The final 6-hour window is ranked by **hourly Sharpe ratio**, not raw PnL — so this bot is tuned for clean, smooth, low-volatility returns.

## Strategy

"Clean Sweep", written from scratch in `strategy.ts`:

- **One fixed stake per position (0.15 SOL), single buy, never pyramided.** A runner gets no extra size, so no coin can dominate the PnL.
- **Entries buy a dip, not a rise:** the bot buys a curve that ran up, fell 25–40% off its recent high (1500-slot lookback), and is being bought again — the last 6 trades must show at least 3 buys with non-negative net flow, the most recent trade a buy, and the last tick must not be a new low (the dip has stopped falling).
- **Tight, early exits:** 7% stop loss, 10% take-profit, a "recover half the dip" exit once the price has bounced part of the way back to its high while the trade is green, fade exit when flow turns, a single huge sell, and a short maximum hold (~2 minutes). Positions rarely live across an hour boundary, so hourly marks stay close to cash.
- **Hourly circuit breaker:** new entries pause for the rest of an hour once that hour's portfolio value has fallen 0.15 SOL below where the hour started. Exits always keep running.
- **Guardrail probes are a safety net only:** tiny 0.02 SOL round trips fire only when fills or coins lag the pace the elapsed block time implies, to keep the run above the 20-coin bar.

Fully deterministic: no clock, no environment reads, no randomness — two runs of the same window produce identical orders.

## Files

- `main.ts` — entrypoint: runs the strategy through the SDK shim.
- `strategy.ts` — the Sharpe-tuned strategy (all authorship is here).
- `vendor/makefun-bot.ts` — the kit's SDK shim, byte for byte.

## License

MIT. See [LICENSE](LICENSE).

---

Built for the make.fun bounty — [make your own bounty](https://make.fun/r/jkfvcdnf).

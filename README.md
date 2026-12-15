[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/huttey/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/huttey/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

# Pump.fun 6H Paper Sprint bot

Referral: https://make.fun/r/rsq9xkyh

Selective momentum bot for the `pumpfun-replay/v2` harness, scored by
`net_pnl` on the forward 6h window. Paper money only; no secrets, no
network, no files — the harness hello/batch/slot stream is the only input
and orders are the only output. The grader runs `node /bot/main.ts`;
`vendor/makefun-bot.ts` is the kit SDK copied byte-identical.

Most new pump.fun coins die within minutes, so the bot never buys a fresh
create. A coin must first prove real demand: at least ~250 slots old, 13+
SOL of real reserve, a burst of net buying (2+ SOL, 7+ buys, 5+ distinct
buyers, limited sell share) inside an 8-slot window, and a price near its
high that has run up some but not too far. Entries start small (0.12 SOL)
and add in stages up to 0.9 SOL per coin only while the signal persists,
inside a 4 SOL exposure cap and a 500 bps buy slippage cap. Exits are
mechanical: 20% stop loss, 130% take profit, trailing stop once up 30%,
time/stale stops, instant exit if the creator sells, and a flow-fade exit
when net selling takes over. No new entries in the last ~45 minutes of
the 6h window; everything is sold before the window ends.

## Local test numbers (honest, dev window only)

Tested locally in plain Node with the kit pilot sim port against the kit
dev dataset (24h, sampled universe), in a clean environment. This is not
the grader and not the forward window; the dev score does not forecast
the final result.

- Shipped defaults, entries limited to the first ~5.25h like the final
  window: **+0.364 SOL** net PnL, 3 round trips (1 win), 11 fills,
  max drawdown 0.025. At 2x fees: +0.319 SOL.
- Hold-cash baseline on the same data: 0 SOL. Equal-weight baseline
  shape: -0.019 SOL.
- Robustness check, four separate 6h slices of the dev day (only coins
  created inside each slice): +0.364 / -0.021 / +0.092 / +0.533 SOL.
  Three of four slices positive, but trip counts are small (2-7 per
  slice), so variance is high and one runner carries most of the profit.
- An earlier loose version (45-slot flow window, low reserve floor) lost
  about 2 SOL on the same sim; the shipped selectivity is the fix.

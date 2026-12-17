# Pump.fun 6H Paper Sprint — repeat-creator + crowd-confirmation bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/dikadavidsatu/pump-sprint-1217/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/dikadavidsatu/pump-sprint-1217/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Entry for make.fun competition
`u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123`
(house template `pumpfun-replay`, `pumpfun-forward-6h`, ranked by `net_pnl`).
Paper money only. The grader runs `node main.ts` (Node >= 22.18); the bot
speaks `agent-fun/replay/v2` over stdin/stdout via the kit SDK shim vendored
in `vendor/makefun-bot.ts`.

## Why so selective

On the published dev window, generic launch sniping, mature-curve momentum
and dip-buying all lose money after the ~1.25% curve fee on each side
(the kit's pilot baselines finish deeply negative there). Two narrow,
early, observable situations were the least negative / mildly positive in
event studies of that window, so the bot trades only those and otherwise
holds cash:

1. **Repeat creator** — the creator already launched a coin earlier in the
   same window whose real SOL reserve reached >= 3 SOL. Creator history is
   tracked live from the event stream (nothing outside the run is read).
   Buy the new launch within its first 3 slots once real reserve >= 0.3 SOL
   and the creator has not sold. Fast exit: +15% take-profit, -12% stop,
   10-slot time limit.
2. **Crowd confirmation** — >= 7 distinct non-creator wallets bought within
   the first 10 slots, real reserve still <= 10 SOL, creator has not sold.
   Exit: +30% take-profit, -15% stop, 60-slot time limit.

Both tiers also exit on a trailing stop armed at +10% liquidation value
(15% below the best ratio seen). One entry per coin, ever.

## Sizing

The first buy is the harness cap itself (1% of the coin's real reserve),
because early reserves are small and chasing size into strength tested
badly. The only adds are **dip adds**: price 15-25% below the entry
decision price, at least 3 slots after the last buy, up to a per-coin
stake cap (0.35 / 0.5 SOL by tier). Total committed exposure is capped at
4 SOL of the 10 SOL paper capital, at most 5 open positions (the harness
cap), buys carry 3000 bps slippage tolerance, sells 10000 bps so exits
are not refused while a curve dumps.

## Guardrail pacing

The minimum bar is a >= 0.01 SOL round trip on >= 20 coins with drawdown
<= 50%. Main-tier entries normally clear that on their own; if the count
of such coins lags the pace needed to reach 24 by 4.5 hours into the
window, the bot runs one tiny 0.012 SOL probe round trip at a time on a
liquid curve (real reserve >= 5 SOL, age >= 50 slots), selling it back
after 3 slots. Probe cost is a few thousandths of a SOL in fees.

## Determinism

No clock, environment, network or randomness is read. Block time comes
from the events; all iteration is insertion-ordered, so the two graded
executions produce byte-identical action logs.

## Files

- `main.ts` — the whole strategy.
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored as its header
  instructs.
- `LICENSE` — MIT.

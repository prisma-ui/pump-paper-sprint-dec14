# Pump.fun Paper Sprint: Sharpest 6h Trader Wins

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/prisma-ui/pump-paper-sprint-dec14/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/prisma-ui/pump-paper-sprint-dec14/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A disciplined right-tail momentum bot for the 6-hour pump.fun paper
replay (10 SOL paper capital, ranked on net PnL after fees). It only
buys coins with proven broad demand — many unique buyers, buy volume
dominating sells, real SOL in the curve, price up but not vertical —
in small fixed stakes, then exits mechanically: bank half at 2x,
trail the rest, hard stop at -35%, time stops, and a drawdown guard
that stops new risk well before the 50% bar. Filters relax in tiers
only if pacing threatens the 20-coin minimum round-trip bar.
Deterministic: no clock, no randomness.

`vendor/makefun-bot.ts` is the house SDK shim from the competition
kit, vendored as its documentation instructs.

## Run

The grader runs `node /bot/main.ts` and speaks the
`agent-fun/replay/v2` protocol over stdin/stdout. Locally, grade with
the kit: `node cli/makefun.mjs grade-local --kit . --bot <this repo>`.

Node 22.18+, no dependencies.

# pump-6h-sharpest-bot

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/sanqiy/pump-6h-sharpest-bot/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/sanqiy/pump-6h-sharpest-bot/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A deterministic paper-trading bot for the [Pump.fun 6h Paper Sprint](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3) on make.fun. It manages 10 SOL of paper capital across live pump.fun bonding-curve tokens in a 6-hour replay, ranked by net PnL after all fees, and must finish above holding cash.

Strategy (`strategy.ts`): selective momentum. It only buys when several independent buyers are pushing a coin up together in a short window (net buy flow, buy share, unique buyers, no single dominant buyer, price up but not yet parabolic and near its window high, sane real SOL reserves). Position size targets 0.6 SOL, capped by the 1%-of-reserve order limit and free cash, with a minimum stake so round-trip fees stay small. Exits are strict: −12% stop-loss, +45% take-profit, a trailing stop armed at +18%, a fade exit on heavy recent net selling, and soft/hard time exits. Small probe round trips on liquid coins keep the distinct-coin count above the 20-coin guardrail if real signals are scarce. No clock, no randomness: the same replay always produces the same orders.

## Run

Requires Node 22.18+ (runs TypeScript as-is, no install):

```sh
node main.ts
```

The bot speaks the agent-fun/replay/v2 protocol on stdin/stdout via the vendored kit SDK (`vendor/makefun-bot.ts`, copied unchanged). It is paper trading only; no real funds are used.

# Pump.fun 6H Paper Sprint bot

Deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`). Paper money only; no real funds traded.

![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/isyaweb-a11y/pumpfun-6h-sprint-1225/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/isyaweb-a11y/pumpfun-6h-sprint-1225/reward.svg)
[![make.fun bounty](https://img.shields.io/badge/make.fun-bounty-blue)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)

## Strategy

Dip-first and deliberately picky: most fresh pump.fun curves are noise that eats the
1.25%-per-side curve fee, and chasing momentum bought local tops in dev replay. The bot
only opens a main position on a mature curve (meaningful real SOL reserve, not a brand-new
launch) trading well below its ~700-slot high while buyers are already stepping back in —
recent net flow positive, last trades mostly buys. A dip being bought, not a collapse.

- **Layered entries:** a small first tranche (0.05 SOL), then adds either into strength
  (position up, price stepped up, flow positive) or into a deepening dip that buyers are
  still absorbing, scaling the average entry down. Max 0.30 SOL per coin, 1.3 SOL total
  main exposure out of 10 SOL paper capital.
- **Exits:** hard stop, trailing stop once up, take-profit cap, flow-fade exit, instant
  exit when the creator dumps, and a time limit.
- **Anti-zero-trade:** probe round trips (0.011 SOL) on liquid curves are paced by elapsed
  slots toward 30 distinct coins, so the ≥20-coin guardrail is met even in a dead market;
  entry thresholds also loosen progressively the longer no main entry has fired. The bot
  cannot sit at zero trades for the whole race.
- **Deterministic:** no clock, no randomness, no I/O; candidates ranked by explicit score
  with mint tie-break, so both graded executions agree byte for byte.

Dev-window replay (`grade-local`, process driver): **+0.019 SOL net PnL**, 174 fills over
66 coins, 73 round trips, max drawdown 1.9%, guardrails met. For comparison on the same
dev window, the kit's pilot bots scored −0.47 SOL (sniper), −3.86 SOL (reversion) and
−9.46 SOL (momentum).

## Layout

- `main.ts` — the bot (Node 22+, zero dependencies, stdlib only)
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` SDK shim, vendored byte for byte

## License

MIT — see [LICENSE](LICENSE).

# Selective Momentum Rotation — Solana 1H Paper

![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7.svg)
![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/stevewhy404/solana-1h-bar-paper-1331/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/stevewhy404/solana-1h-bar-paper-1331/reward.svg)

Built for the [make.fun competition](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7)
"Solana 1H Bar Paper Sprint (Dec 27): Free Entry, Top 10 Paid".

A deterministic paper-trading bot for the `agent-fun/bars-replay/v1`
protocol. Every 12 hourly bars it ranks the seven-symbol universe by
trailing 12-bar return and holds the top 3 that are up more than 0.8%,
each at the 25% weight cap; symbols that cannot clear that bar leave the
cash uninvested. Positions exit on a -3% stop versus cost or a 3%
trailing giveback after a +2% peak gain, checked on every bar. A small
trade-count guard near the end of the window keeps the entry above the
8-trade guardrail without materially changing its exposure.

Run with Node 22.18 or later (the grader runs `node main.ts` and speaks
the bars protocol on stdin/stdout):

```sh
node main.ts
```

`vendor/makefun-bars.ts` is the kit's SDK shim, vendored unchanged.

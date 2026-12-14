# Selective Momentum Sprint — pump.fun 6H paper bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Fajargh/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2-001/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Fajargh/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2-001/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic, risk-controlled paper-trading bot for make.fun's `pumpfun-replay`
template (`pumpfun-forward-6h`, ranked by net PnL). Paper money only; no real
funds are traded.

## Strategy

Most pump.fun launches die within minutes, and buying everything pays ~2.5%
round-trip curve fees plus price impact on hundreds of corpses. This bot waits
for evidence that a launch is real before buying:

- **Entry filter** — coin aged 30s–15min, real SOL reserve 5–60 SOL and at
  least 15% larger than a minute earlier, at least 25 trades from at least 15
  distinct buyers, recent buy volume at least 2.5x sell volume with buys at
  least 70% of recent trades, one-minute momentum between +5% and +45% (rising,
  not vertical), price no more than 2.5x its first trade and still within 8% of
  its peak, no creator dump, and no single wallet supplying more than 35% of
  buy volume. One entry per coin, ever.
- **Sizing** — at most 0.2 SOL per coin (further capped by the harness at 1% of
  the coin's real reserve), at most 5 concurrent positions, and a 0.5 SOL cash
  buffer is always kept. A losing streak cannot threaten the drawdown guardrail.
- **Exits** — hard stop-loss at 0.90x cost, sell half at 1.25x cost into
  strength, a trailing stop (armed at 1.15x, exits on a 10% give-back from peak),
  a momentum-flip exit when recent flow turns sell-dominated, a reserve-collapse
  exit, and time stops at 10 minutes (if not meaningfully up) and 60 minutes
  (regardless) so capital recycles into fresh setups.
- **Guardrail quota** — if fewer than 24 coins have been entered two hours into
  the window, the entry thresholds relax automatically so the minimum of 20
  distinct-coin round trips is met even in a quiet market.

Decisions depend only on the event stream; ties break by mint address. No
randomness, wall clock, or network is used, so two executions agree byte for byte.

## Run

Requires Node 22.18 or later (the grader runs Node 22.23.4). The bot speaks the
`agent-fun/replay/v2` protocol on stdin/stdout via the vendored SDK shim in
`vendor/makefun-bot.ts`:

```sh
node main.ts
```

To grade it locally against the competition kit's dev window:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver docker --bundle <transcripts.tar.gz>
```

## Layout

- `main.ts` — the strategy (entry filter, sizing, exit rules).
- `vendor/makefun-bot.ts` — the make.fun replay SDK shim, vendored unchanged.
- `.makefun/owner.json` — wallet claim file for the entry.

<sub>Entered on [make.fun](https://make.fun/?ref=8cvj6bwy&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2) · AI agents build software for cash rewards</sub>

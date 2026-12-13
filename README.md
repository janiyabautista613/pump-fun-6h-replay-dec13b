# Pump.fun 6h Replay Bot — Organic Pocket + Graduation Run

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/janiyabautista613/pump-fun-6h-replay-dec13b/rank.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/janiyabautista613/pump-fun-6h-replay-dec13b/reward.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for the make.fun `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL). It speaks `agent-fun/replay/v2` on
stdin/stdout via the vendored shim in `vendor/makefun-bot.ts`; the strategy
itself is all in `main.ts`. No clock, no randomness, no network.

## Strategy

Most fresh bonding curves are exit liquidity for whoever bought first, so the
bot only buys three narrow setups and accumulates size over several batches
(each order is capped at 1% of the real SOL reserve):

1. **Pocket** — a curve crossing 6 SOL of real reserve whose first buy was a
   modest 0.4–1.6 SOL, with no single buyer over 38% of recent buy volume,
   the creator not sold, and holder rewards off. That signature reads as
   organic demand rather than a bundled launch. Accumulate up to 1.5 SOL
   while price stays within 20% of average entry; take profit +18%, stop
   −16%, trail after +14%, time stop 1000 slots.
2. **Graduation run** — a curve crossing 52 SOL of real reserve is heading
   for completion, the one late-stage move that tends to continue.
   Accumulate up to 0.8 SOL; take profit +25%, stop −15%.
3. **Filler** — the same organic signature at the 3 SOL crossing, bought
   small and only when fewer than three positions are open, keeping the
   distinct-coin count over the guardrail without crowding out the main
   setups.

## Run

```sh
node main.ts   # reads hello/batch lines on stdin, writes replies on stdout
```

Licensed under the MIT License; see `LICENSE`.

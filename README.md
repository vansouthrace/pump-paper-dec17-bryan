# Breadth-Confirmed Flow, Trailing Exit

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/vansouthrace/pump-paper-dec17-bryan/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/vansouthrace/pump-paper-dec17-bryan/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

A pump.fun paper-trading bot for the six-hour replay sprint. It buys only
when a crowd, not a single wallet, is pushing a coin uphill, and it leaves
on a trailing stop instead of a fixed target.

Competition: https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123

## Strategy

Most losing entries in this format die the same two ways: they buy a
brand-new coin that rugs in its first seconds, or they scalp so often that
the roughly 1.25 percent fee on each side eats every win. This bot is built
to refuse both deaths.

- **Maturity first.** A coin must be at least 75 slots old, have 22+ trades,
  and hold at least 10 SOL of real reserves before it can be bought. The
  reserve floor also keeps tickets inside the 100 bps-of-reserve order cap.
- **Breadth over size.** Entry needs 6+ distinct buyers in the last 150
  slots, no single wallet accounting for more than 45 percent of buy
  volume, at least 65 percent buy share, at least 0.8 SOL of net buy flow,
  and buy flow that is not fading (second half of the window at least 90
  percent of the first). One whale cannot fake a crowd, and the whale-share
  cap is what proves the crowd is real rather than one wallet in a trench
  coat.
- **No chasing, no catching knives.** Price must be up 3 to 40 percent over
  the flow window and within 15 percent of its peak. Coins that already
  round-tripped are distribution, not momentum.
- **Small, capped tickets.** 0.08 to 0.22 SOL per entry against 10 SOL of
  paper capital, always clipped to 92 percent of the per-order reserve cap.
  Tickets shrink while the account is underwater.
- **Exits with opinions.** Hard stop at -14 percent, a trailing stop that
  arms after +18 percent, a breakeven guard that closes a trade which was
  up double digits and round-tripped to flat, half banked at +28 percent
  with the rest riding the trail, a flow-reversal exit when sellers take
  over, and time/stale stops so dead money never blocks one of the five
  position seats.
- **Guardrail pacing.** The run must round-trip at least 20 distinct coins.
  The bot tracks elapsed fraction of the window against distinct coins done
  or in play; only when it falls behind pace does it allow smaller filler
  entries under a lower (but still real) flow bar, and only on coins it has
  never touched.
- **Regime brakes.** Two losing exits in a row pause new entries for 300
  slots, a coin that just exited is cooled down for 700 slots, and new risk
  stops entirely if equity falls 16 percent below starting capital, far
  ahead of the 50 percent drawdown guardrail.

Everything is deterministic: decisions read only batch slots, trade events,
fills, and reserves from the harness. No clock, no randomness, no network.

## Run

The grader runs the bot directly; there is no build step and no dependency
to install. Node 22 strips the TypeScript types natively:

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol on stdin/stdout through
the vendored shim in `vendor/makefun-bot.ts`. Diagnostics, if any, go to
stderr; stdout carries protocol replies only.

## Layout

- `main.ts` - the strategy
- `vendor/makefun-bot.ts` - the competition SDK shim, vendored as provided
- `.makefun/owner.json` - payout wallet registration

## License

MIT

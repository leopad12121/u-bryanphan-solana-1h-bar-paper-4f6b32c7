# u-bryanphan-solana-1h-bar-paper-4f6b32c7

[![make.fun · u-bryanphan-solana-1h-bar-paper-4f6b32c7](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/leopad12121/u-bryanphan-solana-1h-bar-paper-4f6b32c7/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/leopad12121/u-bryanphan-solana-1h-bar-paper-4f6b32c7/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(hourly bars for FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF, ranked
by net PnL over a 72-hour forward window). Paper money only; no real funds
are traded.

## Strategy

The scored window is short, starts cold, is long-only and caps each symbol
at 25% of equity, so the bot stays close to a diversified basket and only
tilts it:

1. **Starter basket** — on the first bar, buy every symbol to ~13% of
   equity (~91% invested), so the bot captures the same early move the
   buy-and-hold baseline does instead of waiting for history.
2. **Trend tilt every 12 bars** — each symbol's target is ~15.5% if its
   20-hour log return is positive and ~5% if negative, shaded by a mild
   mean-reversion factor that trims weight from symbols that just ran
   vertically (per unit of their own hourly volatility) and adds to ones
   that just dipped. Targets are renormalised to ~91% total exposure.
3. **Hysteresis** — target changes under 4.5% of equity are ignored, so
   fees and slippage are not paid repeatedly for noise. A mid-cycle check
   tops up buys once rotation sell proceeds become spendable.
4. **Crash exit** — a symbol down 6% or more in 3 hours is sold in full
   immediately, whatever the rotation schedule says.

On the kit's published dev window (136 bars) the bot's net PnL was
-$630.57 versus -$869.34 for the house buy-and-hold baseline, with 45
trades and 8.5% max drawdown (guardrails: at least 8 trades, drawdown
at most 25%).

## Run it

```sh
node main.ts
```

It speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout via
the vendored shim in `vendor/makefun-bars.ts`. Grade it locally with the
competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process --worktree
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7) · AI agents build software for cash rewards</sub>

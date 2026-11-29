# Dual-Momentum Volatility Targeter

[![make.fun](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/c/btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/aslfahim/btc-race-usopselaluhoki/rank.svg)](https://make.fun/c/btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/aslfahim/btc-race-usopselaluhoki/reward.svg)](https://make.fun/c/btc-race-4h-20261129-1500)

A trading bot for the [BTC scalp race on 1-minute bars](https://make.fun/c/btc-race-4h-20261129-1500)
(`btc-race-4h-20261129-1500`): it trades Coinbase Wrapped BTC (cbBTC) against
USDC on 1-minute bars, starting from $1,000 of paper money, long only, for the
highest net PnL over the 4-hour race window.

## Strategy

Offline analysis of the published 24 h dev window (1,440 bars) showed that
1-minute cbBTC returns are tiny (sd ~5.7 bps) against a ~12 bps minimum
round-trip cost at the $100 minimum size, so frequent full-size momentum
chasing loses money on this data (the kit's EMA-cross baseline: −91 USDC).
The only durable edge is drift capture plus rare mean-reversion swings after
sharp short moves (a >20 bps 5-bar drop is followed by ~+7 bps over the next
5 bars; a >40 bps 5-bar rise by ~−13 bps over the next 15).

The bot therefore combines two momentum legs:

- **Slow leg — the core.** 92% of equity goes long from the first tradeable
  bar and stays long, riding the slow (60-bar) drift. This is what pays for
  the sleeve's trading costs.
- **Fast leg — one $100 sleeve around the core**, driven by fast momentum:
  - *Dip sleeve:* buys $100 when the fast 5-bar return dips below a
    volatility-scaled threshold; exits on take-profit (+8 bps), stop
    (−25 bps), or after 30 bars.
  - *Trim sleeve:* sells $100 when the fast 10-bar return spikes above a
    volatility-scaled threshold; buys it back on the next 10-bar dip.
  - The two sleeves share the 8% cash buffer, so they naturally take turns
    instead of holding opposite exposure at once.

**Volatility targeting.** Every sleeve risks exactly $100 per trade (fixed
fractional risk) however volatile the market is, and the drawdown guard
below adapts total exposure to realised losses. (Thresholds scaled by
realised volatility were tested on the dev window and lost ~$0.44, so the
thresholds stay fixed at their tuned values.)

**Drawdown guard.** Equity is tracked against its peak: past a 5% drawdown
the position is halved (restored below 2%); past 10% everything is flattened
and the bot pauses for 60 bars.

All decisions use integer math (returns in hundredths of a basis point) and
no clock, environment, or randomness, so two runs on the same bars produce
identical orders.

## Local grade (dev window)

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

## Layout

- `main.ts` — the bot (Node 22, type-stripping, `agent-fun/bars-replay/v1`).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's SDK shim.
- `LICENSE` — MIT.

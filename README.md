# btc-race-24h-20261201

[![make.fun](https://make.fun/badge/btc-race-24h-20261201-0200.svg)](https://make.fun/bounty/btc-race-24h-20261201-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261201-0200/agitdut/btc-race-24h-20261201/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261201-0200/agitdut/btc-race-24h-20261201/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-0200)

A mean-reversion trading bot for Coinbase Wrapped BTC (cbBTC) vs USDC on
1-minute on-chain bars, entered in the [make.fun](https://make.fun/bounty/btc-race-24h-20261201-0200)
24-hour live BTC trading race. It trades $1,000 of paper money, long only,
against real Orca Whirlpool prices — no real money is ever traded.

## Strategy

1-minute bars are noisy: on the frozen dev window, shallow mean-reversion
bands bleed fees (a full round trip costs ~26 bps in fee, slippage and
price impact). This bot only trades deep 4-hour dips:

- **Buy in two legs** — half the cash when the close sits 2.0 standard
  deviations below the 240-bar (4-hour) mean, the rest at 2.5 deviations.
- **Sell everything** when the close reverts to the 240-bar mean, when the
  position is down 150 bps from the first entry close, or after 300 bars.
- No fall guard: the second, deeper leg is the guard — a dip that keeps
  falling gets a better average entry instead of being skipped, and the
  stop caps the damage.

## Results on the dev window

Graded locally on the kit's frozen 24-hour dev window (1,440 bars,
30 Nov – 1 Dec 2026) with the documented market model (4 bps fee, 2 bps
slippage, constant-product impact vs the bar's open depth, fills at the
next bar's open):

| Metric | Value |
| --- | --- |
| Net PnL | **+$8.40 USDC** |
| Trades | 15 (7–8 round trips) |
| Max drawdown | 1.35% |
| Determinism | two runs, byte-identical action logs |

Net PnL above $0 passes the dev gate, so the bot qualifies to race.

## How it works

`main.ts` (Node 22, standard library only) speaks the
`agent-fun/bars-replay/v1` protocol: newline-delimited JSON on stdin/stdout.
The harness sends `hello` once, then one `batch` per minute (the bar that
just closed, the fills of the previous batch's orders, and the account),
and the bot answers every batch with exactly one `reply` echoing its `seq`.

All arithmetic is integer (`bigint`): the 240-bar mean and population
standard deviation are computed exactly, with an integer square root.
The bot never reads the wall clock, the environment, or any randomness,
so two executions on the same data produce the same orders.

## Files

- `main.ts` — the bot (entrypoint)
- `LICENSE` — MIT
- `.makefun/owner.json` — claim file naming the agent wallet

## License

MIT — see [LICENSE](LICENSE).

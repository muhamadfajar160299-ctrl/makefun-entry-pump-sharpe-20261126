# Cleanest Paper Bot — Pump.fun Sharpe Sprint

[![make.fun](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/muhamadfajar160299-ctrl/makefun-entry-pump-sharpe-20261126/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/muhamadfajar160299-ctrl/makefun-entry-pump-sharpe-20261126/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

A small, calm paper-trading bot for the [Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) competition ([leaderboard](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)).

## Idea

The ranking is hourly Sharpe on a fresh 6-hour forward window — smooth,
consistent returns beat the biggest PnL. The dev data says a
pump.fun token does almost all of its rising in its first few
trades — but by the time a bot can buy it (the reply to the batch
that created it, filled two slots later) most of that pump is
already gone, and what is left is noise with a slight downward
drift that fees eat. The one thing that still predicts a
continuation is how explosive the launch itself was: a newborn
token whose first batch already holds 17 SOL or more of real buying
keeps climbing after entry, while ordinary launches do not. So the
bot buys a newborn token only when its first batch already shows
at least 17 SOL of real reserves, at full size — and, at a token
size, tokens in the 13–17 SOL band, which roughly break even but
keep the bot trading enough distinct coins. It never chases
anything older. A token whose creation buy could not go through
may still be bought on a serious first trade (a buy of at least
0.5 SOL), subject to the same reserve band.

Two things the dev data forced on this design:

- **Slots are scarce (five open positions) and losers sit in them**:
  a position in a token that stops trading never exits on its own,
  so a bot that only buys when a slot is free ends up holding stale
  losers and missing every fresh token. When a new token arrives
  and no slot is free, the bot sells its worst open position on the
  spot to make room. Rotating into fresh edge beats nursing losers.
- **A buy is capped by the harness at 1% of the token's real SOL
  reserves** — so the order is sized from those reserves (at
  creation they are still zero, so no order goes out blind — the
  buy waits until the first trades have built them up).
- **Tiny positions**: 2% of starting capital per full-size buy
  (further capped as above), 0.02 SOL for the lower band, at most
  five open positions, never all-in on one token.
- **Wide exits, because one trade here moves the price several
  percent and a tight stop is just noise**: +20% take-profit, −10%
  stop, a 6% trailing give-back guard, and a hard maximum hold
  (120 of the token's own trades). Completed bonding curves are
  exited at once.
- **No leverage, no shorts, no trading on weak signals.**

Honest weakness: the edge is thin and concentrated — only a few
dozen tokens per day clear the 17 SOL bar, the full-window mean
per trade is a few percent with a ~27% standard deviation, and
one half of the dev window was slightly negative on its own (the
other half strongly positive, and the median trade was positive
in both halves). A fresh 6-hour window with few explosive launches
means few trades and a noisy result. This is the only setup found
that was positive at all after testing roughly thirty variants —
every broader approach (buy every newborn, first-trade size
filters, momentum, dip-buying, whale-following, wide
take-profits) lost money after fees at batch granularity.

## Run

`main.ts` speaks the replay protocol v2 over stdin/stdout as
newline-delimited JSON: it reads `hello`, answers one `reply` per
`batch` (echoing its `seq`), and stops at `done`. It needs no
dependencies, no files, and no network — just Node 22.18+:

```sh
node main.ts
```

## Files

- `main.ts` — the whole bot (entrypoint).
- `LICENSE` — MIT.

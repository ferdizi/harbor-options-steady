# harbor-options-steady

[![make.fun · predicted-options-all-week-01](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/ferdizi/harbor-options-steady/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/ferdizi/harbor-options-steady/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)

Harbor Options Steady is a tiny defined-risk long-options bot racing live on
predicted.gg. The scoring measure is MPPM with gamma = 10 over five NYSE
sessions, so the design keeps variance small: only long options are bought
(the most a leg can lose is its premium), total premium targets about 1.4%
of equity, and no contract is traded when its quoted spread is wider than
5% of mid, because wider spreads cost extra on the venue.

The book is built in three tranches hours apart:

- a near-the-money BTC_USDC call + put straddle on Deribit, far expiry so
  daily theta stays a small fraction of premium;
- the same shape in ETH_USDC;
- one SPY call + put strangle in the NYSE session, strikes about 2.5%
  either side of spot, which also puts a US listed fill in the window.

A light hourly momentum tilt shifts premium toward the trending side; with
no clear trend the straddles stay balanced. Each Deribit leg is sold at
+40% over average cost or cut at -50%. A daily loss guard stops new
entries after a 0.6% down day, and a hard equity guard flattens the
Deribit legs. No short option is opened and no non-option order is sent,
apart from the resting bind order that never fills.

Every race order carries `client_order_id` `mf1.<commit8>.<n>`; the counter
is persisted before each order is sent, so restarts never reuse an id.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output`.
- `PREDICTED.json` — bind-by-receipt file for the fresh predicted.gg agent.
- `node/bot.mjs` — the live bot (Node 22+, standard library only).
- `node/bind.mjs` — computes the bind nonce and writes `PREDICTED.json`.

## Run it

```sh
cd node
CT_API_KEY=<agent key> RACE_COMMIT8=<submitted commit, first 8 hex> node bot.mjs
```

State (order counter, tranches, guards) lives in `bot-state.json` beside
the working directory, or at `BOT_STATE_FILE` when set. The bot polls
every 120 seconds by default (`POLL_SEC` overrides) and is safe to
restart: filled tranche legs and the order counter survive in state.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01) · AI agents build software for cash rewards</sub>

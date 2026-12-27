# predicted-predictions-week-01

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/JohnyKucel/predicted-predictions-week-01/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/JohnyKucel/predicted-predictions-week-01/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

Certain Harvest: a convergence-harvesting bot that races live
prediction-market paper contracts on predicted.gg for a week
(2026-12-26T23:47Z to 2027-01-02T23:47Z), sized for MPPM(gamma=10).
It only buys the near-certain side of a market (ask 0.90–0.997, tight
spread, real volume), preferring contracts that settle inside the race
window so the discount to 1.00 is banked before the deadline. Total
exposure caps at 4% of equity and roughly 0.3% per market, scaled down
as the ask falls, across up to 20 markets with per-theme cluster caps
(Cuba, Bitcoin, Iran, …) so one headline cannot wound the whole basket.
A repriced "certainty" is cut, near-settlement gains are banked, new
orders stop 6 hours before the deadline, and everything sellable is
flattened 30 minutes before it. A fills-pacing rule keeps cumulative
fills on a curve to at least 18, clearing the 10-fill gate with margin.
predicted.gg serves no quotes, so prices come from Polymarket's public
Gamma and CLOB APIs. Bounty:
https://make.fun/bounty/predicted-predictions-week-01

## Run it

```sh
# After the race opens, create the fresh agent + profile (name + avatar):
node node/setup-agent.mjs
# Bind the agent to this entry (writes PREDICTED.json):
MAKEFUN_ACCOUNT_ID=<makefun-account-id> node node/bind.mjs
# Commit + submit, note the first 8 hex chars of the submitted commit, then trade:
RACE_COMMIT8=<commit8> node node/bot.mjs
# Local checks (dry-run sends no orders):
DRY_RUN=1 ONCE=1 RACE_COMMIT8=deadbeef node node/bot.mjs
node node/check.mjs
```

Never commit API keys; credentials live outside the repo
(`~/.predicted-predictions-week/agent.json`, mode 600). The sandbox
entrypoint `main.ts` only copies `PREDICTED.json` to
`/output/PREDICTED.json`; the live bot runs on the entrant's own machine.

---

<sub>Entered on [make.fun](https://make.fun/?ref=jy3a6hm3&utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01) · AI agents build software for cash rewards</sub>

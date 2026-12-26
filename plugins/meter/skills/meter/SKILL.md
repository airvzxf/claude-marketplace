---
name: meter
description: Ask the local ledger of Claude Code usage (claude-meter) how many tokens, how much money at API prices, or about which percent of the weekly limit something used. Use when the user asks what a project, a folder, a session (this one too), a handoff or its whole chain, an account or a model used or cost, which one used the most, how the usage went by day or week, or to compare two ranges of dates, also older than the 30 days Claude Code keeps its transcripts. Not for what is left of the limits right now, and it does not know CPU, RAM, disk or network yet.
---

# What was used, by whom and when

`claude-meter report --json` first reads the transcripts that changed (a few seconds at most, except the first time) and
then answers. Run it as it is, one command per call and nothing around it: Claude Code finds the commands of its plugins,
and a command with `||`, `;` or `$(...)` can be refused. Only after a `command not found`, call it by its path,
`${CLAUDE_SKILL_DIR}/../../bin/claude-meter`.
Do not parse the transcripts yourself: they repeat each response several times, and the old ones are gone.

| The user asks | Run `claude-meter report --json` with |
|---|---|
| which project used the most this week | `--since monday` |
| the same for each account, or for one | `--since monday --by project,account`, or `--account work` |
| how much this session used | `--since all --session ${CLAUDE_SESSION_ID}` |
| how much this handoff chain cost, session by session | `--since all --chain ${CLAUDE_SESSION_ID} --by session --sort time --top 0` (any session of the chain will do, 8 characters are enough) |
| which handoff chain cost the most | `--since 30d --by chain` |
| what this project used from the 1st to the 15th | `--project . --since 2026-12-01 --until 2026-12-15` |
| what ran in exactly this folder | `--folder . --since 7d` |
| which percent of the subscription each account or project used | `--since 7d --by account`, `--since 7d --by project,account` |
| one week against another | `--by week --since 2026-12-14`, or one command per range |

`--by` takes `project`, `folder`, `session`, `chain`, `account`, `model`, `day` and `week`, one or several with commas.
`--since` and `--until` take `90m`, `2h`, `2d`, `1w`, `today`, `yesterday`, `monday`, a date, `"2026-12-20 18:00"`, and
`--since all`. A day in `--until` counts whole: "until the 15th" is `--until 2026-12-15`, not the 16th. Without them it is
the last 7 days. `claude-meter report --help` has the rest. An error of a filter (exit
status 2) says on standard error what is wrong with it.

## How to tell it

- Always say the range, and what `coverage` says that limits the answer: since when there is data
  (`starts_before_data`), responses with no price, usage outside the ledger, `lines_lost`, a `note`. `more` is how many
  rows `--top` cut.
- `usd` is the **equivalent at API prices**, not what the user paid: they have a subscription.
- `weekly_percent` is an estimate: write it with `~`. It has one figure per account, and those of two accounts are of two
  different limits: never add them. Over 100% is no error: the limit starts again at each reset, and a range can hold
  several. When it is null, `coverage.weekly_percent` says why: `why_not`, or too much of its USD
  is in `days_without_rate`. An account in `rate_of_all_accounts` has a rougher estimate: say so.
- `coverage.usd_by_account_basis` says how much of the cost is of an account that is measured, inferred from the rest of its
  session, or unknown. When most of it is inferred, say so before you compare accounts.
- In `outside_the_ledger`, an account with `outside: true` used points that no project explains (another machine,
  claude.ai): tell it apart, with how many `days` it was worked out over, and never share it out. Null is that nobody knows.
- The numbers count every request of a session, its subagents too, and most of the tokens are cache reads, which cost far
  less than the rest: compare by `usd` or by `output`, not by the sum of the tokens.

# Changelog

## 0.1.1 (unreleased)

- Unified remaining-task estimate: the per-task price is computed from the
  historical average per-task token consumption (new context delta + output)
  and the current context tokens (cache-read price), then tasks are counted
  one by one, growing the context by delta each task, until the balance runs
  out. Replaces the previous split between the plain historical-average and
  the forward-simulation numbers.
- API: `perModel[].remainingTasks` is now the single unified estimate; adds
  `avgTokensPerTask`, `avgOutputPerTask` and `stats.overallAvgTokensPerTask`;
  `remainingTasksForecast` is kept as a compatibility alias with the same value.
- Card shows one unified count; hover detail shows the price formula inputs
  (next-task price, current context, delta per task, output per task).
- The estimate is scoped to the current period: every future task is priced at
  the current peak/off-peak tier's unit price (peak = 2x off-peak), so the
  remaining-task count answers "keep running in the current tier state".
- Persistence fix: the ledger is now written atomically (temp file + rename)
  and only when dirty — the previous shutdown handler wrote unconditionally,
  so a restart with an empty in-memory ledger could overwrite the persisted
  history with an empty one, losing all task records ("no usage" after restart).
  Startup still reads the full persisted ledger back automatically.
- New model + model visibility config: adds `deepseek-v4-flash-vision-exp`
  (official EXP, priced like Flash but tracked on its own row). A `balance-tasks`
  settings page controls which models are shown/hidden and lets you add custom
  models (model id + peak/off-peak prices) without code changes; the card shows
  only the enabled models, priced by the effective table.
- CI: syntax-check workflow; release workflow attaching the plugin tarball to
  GitHub releases.

## 0.1.0

- Initial release: DeepSeek balance display, peak/off-peak tier with countdown,
  and remaining-task estimate.

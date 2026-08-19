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
- Peak/off-peak impact on the task count: tasks are spaced `taskMinutesPerTask`
  (default 10 min) apart and priced by the tier at each task's time of day,
  so a long horizon cycles through the daily peak/off-peak schedule instead of
  pricing every task at the tier active when the estimate is viewed.
- CI: syntax-check workflow; release workflow attaching the plugin tarball to
  GitHub releases.

## 0.1.0

- Initial release: DeepSeek balance display, peak/off-peak tier with countdown,
  and remaining-task estimate.

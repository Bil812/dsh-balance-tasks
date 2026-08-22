/**
 * dsh-balance-tasks — host half.
 *
 * 功能：
 *  1. 折叠每次 LLM 调用的 usage（包裹 llm/stream，含子代理/压缩等辅助调用），
 *     按「模型 × 峰谷档位」计入内存账本，并持久化到 $DSH_HOME/storages；
 *  2. 通过 DSH 凭据服务解析 DEEPSEEK_API_KEY，查询官方 /user/balance；
 *  3. 估算「余额还能跑多少个任务」：1 任务 ≈ 1 个会话，
 *     统一口径：每个任务价格 = 平均单次任务消耗的 Tokens（新增上下文 delta + 输出 outAvg，
 *     均取历史平均）× 当前档位单价 + 当前已有的上下文 Tokens（ctx，按缓存命中价重读）；
 *     从当前上下文起逐任务计价（ctx 每次 +delta）直到余额耗尽 → 剩余任务数；
 *     口径为「当前时段」：单价统一取当前峰谷档位，模拟期内不轮换。
 *  4. 暴露 GET /api/balance-tasks 供浏览器端轮询。
 *
 * 与 dsh-conversation-cost / dsh-cost-meter 的计费口径一致：
 *  - usage.inputTokens 已是未命中输入（dsh-llm-deepseek 已 disjoint 化）；
 *  - cacheReadTokens 按命中价、outputTokens（含 reasoning）按输出价；
 *  - 峰谷按调用发生时刻（UTC 小时）判定，2026-08-17 北京时间 00:00 起生效。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { object, array, string, number, boolean } from 'schemastery'

export const name = 'balance-tasks'
export const inject = ['webServer', 'credentials', 'settings']

// —— 官方人民币价格表（元 / 百万 tokens），2026-08-17 起峰谷两档，谷 = 峰半价 ——
// 内置默认模型；用户可在 设置 → 插件 → balance-tasks 里控制显示/隐藏，
// 并可添加自定义模型（配峰谷价格）而无需改代码。
const PRICES = {
  'deepseek-v4-flash': {
    peak:    { miss: 3.0, hit: 0.10, out: 9.0 },
    offpeak: { miss: 1.5, hit: 0.05, out: 4.5 }
  },
  'deepseek-v4-pro': {
    peak:    { miss: 9.0, hit: 0.30, out: 27.0 },
    offpeak: { miss: 4.5, hit: 0.15, out: 13.5 }
  },
  // 官方 EXP（实验）模型：与 Flash 同价，但统计上单列（需分开计算）。
  'deepseek-v4-flash-vision-exp': {
    peak:    { miss: 3.0, hit: 0.10, out: 9.0 },
    offpeak: { miss: 1.5, hit: 0.05, out: 4.5 }
  }
}

// 内置模型的展示顺序（卡片行序）
const BUILTIN_ORDER = ['deepseek-v4-flash', 'deepseek-v4-pro', 'deepseek-v4-flash-vision-exp']

// 峰谷生效时刻：2026-08-17 00:00 北京时间 = 2026-08-16 16:00 UTC
const PEAK_EFF = Date.UTC(2026, 7, 16, 16, 0, 0)
// 峰时段（UTC，含起不含止）：01:00–04:00、06:00–10:00（等价北京时间 9–12、14–18）
const TIER_BOUNDARIES = [1, 4, 6, 10]

function tierFor(ms) {
  if (ms < PEAK_EFF) return 'offpeak'
  const h = new Date(ms).getUTCHours()
  return (h >= 1 && h < 4) || (h >= 6 && h < 10) ? 'peak' : 'offpeak'
}

/** 当前档位 + 距下次切换（毫秒）。 */
function tierStatus(ms) {
  const tier = tierFor(ms)
  const now = new Date(ms)
  const h = now.getUTCHours()
  const m = now.getUTCMinutes()
  const s = now.getUTCSeconds()
  const msIntoDay = (h * 60 + m) * 60000 + s * 1000 + now.getUTCMilliseconds()
  let switchHour = null
  if (tier === 'peak') {
    switchHour = h < 4 ? 4 : 10
  } else {
    // offpeak：下一个边界（01 / 04 / 06 / 10 或次日 01）
    const candidates = TIER_BOUNDARIES.filter((b) => b > h)
    switchHour = candidates.length > 0 ? candidates[0] : 25 // 次日 01:00
  }
  const switchMsIntoDay = switchHour * 3600000
  const switchAtMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) + switchMsIntoDay
  const msLeft = Math.max(0, switchAtMs - ms)
  return { tier, switchAtMs, secondsLeft: Math.floor(msLeft / 1000) }
}

// —— 账本：model → { sessions: Set, peak: buckets, offpeak: buckets } ——
const zero = () => ({ uncached: 0, cacheRead: 0, output: 0 })
function addBuckets(target, add) {
  target.uncached += add.uncached
  target.cacheRead += add.cacheRead
  target.output += add.output
  return target
}

function createLedger() {
  const byModel = new Map() // model -> { sessions: Set, peak: buckets, offpeak: buckets }
  const allSessions = new Set()
  const latestByModel = new Map() // model -> { sessionId, uncached, cacheRead, output, atMs }（最近一次调用，即当前上下文规模）
  let lastActive = null // { sessionId, model, atMs } 最近活跃会话
  let dirty = false

  function account(model, sessionId, usage, atMs) {
    if (typeof model !== 'string' || model.length === 0) return
    let rec = byModel.get(model)
    if (rec === undefined) {
      rec = { sessions: new Set(), peak: zero(), offpeak: zero(), calls: 0 }
      byModel.set(model, rec)
    }
    rec.sessions.add(sessionId)
    rec.calls += 1
    allSessions.add(sessionId)
    const tier = tierFor(atMs)
    addBuckets(rec[tier], {
      uncached: typeof usage.inputTokens === 'number' ? usage.inputTokens : 0,
      cacheRead: typeof usage.cacheReadTokens === 'number' ? usage.cacheReadTokens : 0,
      output: typeof usage.outputTokens === 'number' ? usage.outputTokens : 0
    })
    latestByModel.set(model, {
      sessionId,
      uncached: typeof usage.inputTokens === 'number' ? usage.inputTokens : 0,
      cacheRead: typeof usage.cacheReadTokens === 'number' ? usage.cacheReadTokens : 0,
      output: typeof usage.outputTokens === 'number' ? usage.outputTokens : 0,
      atMs
    })
    lastActive = { sessionId, model, atMs }
    dirty = true
  }

  function latestFor(model) {
    return latestByModel.get(model) ?? null
  }

  /** 跨档位汇总的每模型用量（用于估算上下文增速等）。 */
  function totalsFor(model) {
    const rec = byModel.get(model)
    if (rec === undefined) return null
    return {
      calls: rec.calls,
      uncached: rec.peak.uncached + rec.offpeak.uncached,
      cacheRead: rec.peak.cacheRead + rec.offpeak.cacheRead,
      output: rec.peak.output + rec.offpeak.output
    }
  }

  function snapshot() {
    const perModel = []
    let totalCost = 0
    let totalSessions = 0
    for (const [model, rec] of byModel) {
      const sessions = rec.sessions.size
      if (sessions === 0) continue
      const cost = costOf(model, rec)
      totalCost += cost
      totalSessions += sessions
      perModel.push({
        model,
        sessions,
        avgCostPerTask: cost / sessions,
        known: PRICES[model] !== undefined,
        // 暴露分档桶，供 handler 用「设置价或内置价」重新准确计价
        peak: rec.peak,
        offpeak: rec.offpeak
      })
    }
    return { perModel, totalCost, totalSessions, allSessions: allSessions.size }
  }

  function costOf(model, rec) {
    const row = PRICES[model]
    if (row === undefined) return 0
    let c = 0
    for (const tier of ['peak', 'offpeak']) {
      const b = rec[tier]
      const p = row[tier]
      c += b.uncached / 1e6 * p.miss + b.cacheRead / 1e6 * p.hit + b.output / 1e6 * p.out
    }
    return c
  }

  function toJSON() {
    const out = { totalSessions: allSessions.size, byModel: {}, latestByModel: {} }
    for (const [model, rec] of byModel) {
      out.byModel[model] = {
        sessions: rec.sessions.size,
        calls: rec.calls,
        peak: rec.peak,
        offpeak: rec.offpeak
      }
    }
    for (const [model, latest] of latestByModel) {
      out.latestByModel[model] = {
        sessionId: latest.sessionId,
        uncached: latest.uncached,
        cacheRead: latest.cacheRead,
        output: latest.output,
        atMs: latest.atMs
      }
    }
    return out
  }

  function fromJSON(data) {
    if (data === null || typeof data !== 'object') return
    if (typeof data.totalSessions === 'number') {
      // 只恢复计数（会话 id 集合不跨进程恢复）
      for (let i = 0; i < data.totalSessions; i += 1) allSessions.add('restored-' + i)
    }
    const m = data.byModel
    if (m === null || typeof m !== 'object') return
    for (const model of Object.keys(m)) {
      const rec = m[model]
      if (rec === null || typeof rec !== 'object') continue
      const sessions = typeof rec.sessions === 'number' ? rec.sessions : 0
      const stored = {
        sessions: new Set(),
        calls: typeof rec.calls === 'number' && rec.calls > 0 ? rec.calls : 0,
        peak: zero(),
        offpeak: zero()
      }
      for (let i = 0; i < sessions; i += 1) stored.sessions.add('restored-' + i)
      for (const tier of ['peak', 'offpeak']) {
        const b = rec[tier]
        if (b && typeof b === 'object') {
          stored[tier] = {
            uncached: num(b.uncached),
            cacheRead: num(b.cacheRead),
            output: num(b.output)
          }
        }
      }
      byModel.set(model, stored)
    }
    const lm = data.latestByModel
    if (lm !== null && typeof lm === 'object') {
      for (const model of Object.keys(lm)) {
        const l = lm[model]
        if (l === null || typeof l !== 'object') continue
        latestByModel.set(model, {
          sessionId: typeof l.sessionId === 'string' ? l.sessionId : 'restored',
          uncached: num(l.uncached),
          cacheRead: num(l.cacheRead),
          output: num(l.output),
          atMs: Number(l.atMs) || 0
        })
        if (lastActive === null) lastActive = { sessionId: latestByModel.get(model).sessionId, model, atMs: Number(l.atMs) || 0 }
      }
    }
  }

  return { account, latestFor, totalsFor, lastActive: () => lastActive, snapshot, toJSON, fromJSON, isDirty: () => dirty, clearDirty: () => { dirty = false } }
}

function num(v) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : 0
}

// —— 余额查询（与 dsh-cost-meter 同源：设置段 baseURL + 凭据服务 + 环境变量兜底）——
async function queryBalance(ctx) {
  const settings = ctx.get('settings')
  let baseURL
  let apiKeyEnv
  try {
    const section = settings && typeof settings.get === 'function' ? settings.get('llm-deepseek') : undefined
    baseURL = section && section.baseURL ? String(section.baseURL) : undefined
    apiKeyEnv = section && typeof section.apiKeyEnv === 'string' && section.apiKeyEnv.length > 0 ? section.apiKeyEnv : 'DEEPSEEK_API_KEY'
  } catch {
    apiKeyEnv = 'DEEPSEEK_API_KEY'
  }

  let apiKey = null
  const credentials = ctx.get('credentials')
  if (credentials !== undefined) {
    try {
      const hit = await credentials.resolve(credentialRef(apiKeyEnv))
      if (hit && typeof hit.value === 'string' && hit.value.length > 0) apiKey = hit.value
    } catch { /* 兜底到环境变量 */ }
  }
  if (apiKey === null && typeof process.env[apiKeyEnv] === 'string' && process.env[apiKeyEnv].length > 0) {
    apiKey = process.env[apiKeyEnv]
  }
  if (apiKey === null || apiKey.length === 0) {
    throw new Error(`未配置 API Key（${apiKeyEnv}）：请在 设置 → 模型 填写，或在环境变量中导出`)
  }

  let base = String(baseURL ?? '').trim().replace(/\/+$/, '')
  if (base.length === 0) base = String(process.env.DEEPSEEK_BASE_URL ?? '').trim().replace(/\/+$/, '')
  if (base.length === 0) base = 'https://api.deepseek.com'
  if (/\/v\d+$/i.test(base)) base = base.replace(/\/v\d+$/i, '')
  let host = ''
  try { host = new URL(base).host.toLowerCase() } catch { host = '' }
  if (host !== 'api.deepseek.com') throw new Error(`余额查询仅支持官方端点 api.deepseek.com（当前 baseURL: ${String(baseURL ?? '(默认)')}）`)

  const response = await fetch(`${base}/user/balance`, {
    headers: { authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(15000)
  })
  if (!response.ok) throw new Error(`余额接口返回 HTTP ${response.status}`)
  const data = await response.json()
  const info = Array.isArray(data && data.balance_infos) ? data.balance_infos[0] : undefined
  if (info === undefined) throw new Error('余额接口响应缺少 balance_infos')
  return {
    currency: typeof info.currency === 'string' ? info.currency : '',
    totalBalance: num(info.total_balance),
    grantedBalance: num(info.granted_balance),
    toppedUpBalance: num(info.topped_up_balance)
  }
}

function json(res, code, body) {
  res.statusCode = code
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(body))
}

/**
 * 解析「设置(models) ∪ 内置 PRICES ∪ 账本模型」：
 * - priceOf(model)：有效价格（设置里的峰谷价优先，其次内置 PRICES）；
 * - isShown(model)：是否在卡片显示（设置 show:false 隐藏；内置模型默认显示；有用量/有价格的设置模型显示）；
 * - order：显示顺序（内置顺序在前，其余按配置/账本出现顺序）。
 */
function modelMatrix(settingsVal, ledgerKeys) {
  const cfg = new Map()
  if (Array.isArray(settingsVal?.models)) {
    for (const m of settingsVal.models) {
      if (m && typeof m.model === 'string' && m.model.length > 0) cfg.set(m.model, m)
    }
  }
  const priceOf = (model) => {
    const c = cfg.get(model)
    if (c && c.peak && c.offpeak && (c.peak.miss > 0 || c.peak.hit > 0 || c.peak.out > 0 || c.offpeak.miss > 0 || c.offpeak.hit > 0 || c.offpeak.out > 0)) {
      return {
        peak: { miss: num(c.peak.miss), hit: num(c.peak.hit), out: num(c.peak.out) },
        offpeak: { miss: num(c.offpeak.miss), hit: num(c.offpeak.hit), out: num(c.offpeak.out) }
      }
    }
    return PRICES[model]
  }
  const isShown = (model) => {
    const c = cfg.get(model)
    if (c && c.show === false) return false
    if (PRICES[model] !== undefined) return true
    if (ledgerKeys.has(model)) return true
    return c !== undefined && c.show !== false && priceOf(model) !== undefined
  }
  const rest = []
  for (const k of cfg.keys()) if (!BUILTIN_ORDER.includes(k)) rest.push(k)
  for (const k of ledgerKeys) if (!BUILTIN_ORDER.includes(k) && !cfg.has(k)) rest.push(k)
  const order = [...BUILTIN_ORDER, ...rest]
  return { cfg, priceOf, isShown, order }
}

export function apply(ctx) {
  const ledger = createLedger()
  const storagePath = joinStoragePath('balance-tasks.json')

  // —— 设置命名空间：模型显示/隐藏 + 自定义模型价格 ——
  // allow the harness settings UI to render this; editing also works in
  // $DSH_HOME/settings.yaml under `balance-tasks`. Registration is best-effort
  // (a duplicate registration, e.g. hot-reload, must not kill the plugin).
  try {
    const settingsService = ctx.get('settings')
    if (settingsService && typeof settingsService.register === 'function') {
      settingsService.register('balance-tasks', object({
        models: array(object({
          model: string().required(),
          show: boolean().default(true),
          peak: object({
            miss: number().default(0),
            hit: number().default(0),
            out: number().default(0)
          }),
          offpeak: object({
            miss: number().default(0),
            hit: number().default(0),
            out: number().default(0)
          })
        })).default(BUILTIN_ORDER.map((m) => ({ model: m, show: true }))).description('模型列表：控制卡片显示/隐藏；自定义模型须填峰谷价格（元/M tokens）')
      }))
    }
  } catch (e) {
    ctx.logger?.warn?.(`[balance-tasks] settings 注册失败: ${String(e)}`)
  }

  // 恢复历史聚合（仅计数与桶，不跨进程恢复会话 id）
  try {
    if (fs.existsSync(storagePath)) {
      ledger.fromJSON(JSON.parse(fs.readFileSync(storagePath, 'utf8')))
    }
  } catch { /* 损坏则从空账本开始 */ }

  // 持久化：原子写（临时文件 + 改名），避免写坏；退出时只在有改动时才落盘，
  // 防止空账本覆盖已有历史（重启/热重载瞬间内存为空时不能把好数据冲掉）。
  function persistLedger() {
    const dir = path.dirname(storagePath)
    fs.mkdirSync(dir, { recursive: true })
    const tmp = path.join(dir, `.${path.basename(storagePath)}.tmp`)
    fs.writeFileSync(tmp, JSON.stringify(ledger.toJSON()))
    fs.renameSync(tmp, storagePath)
  }
  // 节流持久化：10s 一次 + 退出前落盘（有改动才写）
  const saveTimer = setInterval(() => {
    try {
      if (ledger.isDirty()) {
        persistLedger()
        ledger.clearDirty()
      }
    } catch { /* 忽略写盘错误 */ }
  }, 10000)
  saveTimer.unref?.()
  ctx.effect(() => {
    clearInterval(saveTimer)
    try {
      if (ledger.isDirty()) persistLedger()
    } catch { /* 忽略 */ }
  }, 'balance-tasks: persist')

  // 包裹 llm/stream 捕获 usage（链尾监听，仅透传）
  ctx.on('llm/stream', (options, next) => {
    const downstream = next()
    return (async function* balanceTasksStream() {
      let usage = null
      try {
        for await (const chunk of downstream) {
          if (chunk !== null && chunk !== undefined && chunk.type === 'usage' && chunk.usage !== undefined) {
            usage = chunk.usage
          }
          yield chunk
        }
      } finally {
        if (usage !== null) {
          try {
            ledger.account(
              options && typeof options.model === 'string' ? options.model : null,
              options && typeof options.sessionId === 'string' ? options.sessionId : 'unknown',
              usage,
              Date.now()
            )
          } catch (e) {
            ctx.logger?.warn?.(`[balance-tasks] 记账失败: ${String(e)}`)
          }
        }
      }
    })()
  })

  // 数据路由：GET /api/balance-tasks[?refresh=1]
  const webServer = ctx.webServer
  if (webServer && typeof webServer.register === 'function') {
    webServer.register({
      kind: 'exact',
      path: '/api/balance-tasks',
      handler: async (req, res) => {
        try {
          const url = new URL(req.url ?? '', 'http://localhost')
          const force = url.searchParams.get('refresh') === '1'
          let balance = null
          let balanceError = null
          try {
            balance = await queryBalance(ctx)
          } catch (e) {
            balanceError = String(e && e.message ? e.message : e)
          }

          const snap = ledger.snapshot()
          const status = tierStatus(Date.now())
          const currency = balance ? balance.currency : ''
          const isCny = currency.toUpperCase() === 'CNY'

          // 模型矩阵：设置(models) ∪ 内置 PRICES ∪ 账本模型，按 show 过滤排序
          const settingsService = ctx.get('settings')
          const settingsVal = settingsService && typeof settingsService.get === 'function' ? settingsService.get('balance-tasks') : undefined
          const snapByModel = new Map(snap.perModel.map((m) => [m.model, m]))
          const matrix = modelMatrix(settingsVal, new Set(snapByModel.keys()))
          const allModels = matrix.order.filter((m) => matrix.isShown(m))
          const tierNow = tierFor(Date.now())
          const perModel = allModels.map((model) => {
            const m = snapByModel.get(model)
            // —— 统一口径（历史平均 × 当前上下文）——
            // 每个任务的价格由两部分算出：
            //   平均单次任务消耗的 Tokens（历史）：delta 新增上下文 + outAvg 输出；
            //   当前已有的上下文 Tokens（实时）：ctx，下一任务起按缓存命中价重读。
            // 价格_i = delta×miss + ctx_i×hit + outAvg×out，ctx 从当前上下文起每次 +delta
            // → 逐任务累加直到余额耗尽 = 剩余任务数（唯一口径，不再分历史/前瞻两套数）。
            let remainingTasks = null
            let avgTokensPerTask = null
            let avgOutputPerTask = null
            let contextTokens = null
            let nextTaskCost = null
            let growthPerTask = null
            const latest = ledger.latestFor(model)
            const totals = ledger.totalsFor(model)
            const row = matrix.priceOf(model)
            // 用有效价格（设置价或内置价）把分档桶重算成每任务平均费用
            let avgCostPerTask = 0
            if (row !== undefined && m !== undefined) {
              let c = 0
              for (const tier of ['peak', 'offpeak']) {
                const b = m[tier]
                const p = row[tier]
                if (b && p) c += b.uncached / 1e6 * p.miss + b.cacheRead / 1e6 * p.hit + b.output / 1e6 * p.out
              }
              avgCostPerTask = c / m.sessions
            }
            if (m !== undefined && m.sessions > 0 && totals !== null) {
              avgTokensPerTask = round6((totals.uncached + totals.cacheRead + totals.output) / m.sessions)
            }
            if (latest !== null && row !== undefined && totals !== null && totals.calls > 0) {
              const p = row[tierNow]
              contextTokens = latest.uncached + latest.cacheRead
              const delta = totals.uncached / totals.calls
              const outAvg = totals.output / totals.calls
              growthPerTask = round6(delta)
              avgOutputPerTask = round6(outAvg)
              // 下一任务价格：平均新增×miss + 当前上下文×hit + 平均输出×out
              nextTaskCost = delta / 1e6 * p.miss
                + contextTokens / 1e6 * p.hit
                + outAvg / 1e6 * p.out
              if (isCny && balance.totalBalance > 0) {
                remainingTasks = simulateRemaining(balance.totalBalance, contextTokens, delta, outAvg, row[tierNow])
              }
            }
            return {
              model,
              sessions: m ? m.sessions : 0,
              avgCostPerTask: row !== undefined ? round6(avgCostPerTask) : 0,
              avgTokensPerTask,
              avgOutputPerTask,
              // 统一口径：当前上下文 + 历史平均 → 逐任务计价 → 剩余任务数
              remainingTasks,
              known: row !== undefined,
              contextTokens,
              nextTaskCost: nextTaskCost === null ? null : round6(nextTaskCost),
              growthPerTask,
              // 兼容旧字段（与统一口径同值）
              remainingTasksForecast: remainingTasks
            }
          })

          // 最近活跃会话（上下文感知估算的基准）
          const active = ledger.lastActive()
          let currentSession = null
          if (active !== null) {
            const latest = ledger.latestFor(active.model)
            currentSession = {
              sessionId: active.sessionId,
              model: active.model,
              contextTokens: latest !== null ? latest.uncached + latest.cacheRead : null
            }
          }

          // 整体统一估算：以最近活跃会话为基准（其当前上下文 + 全局历史平均 + 该模型当前档价）
          let overallRemaining = null
          if (isCny && balance.totalBalance > 0 && active !== null) {
            const latest = ledger.latestFor(active.model)
            const totals = ledger.totalsFor(active.model)
            const row = PRICES[active.model]
            if (latest !== null && totals !== null && totals.calls > 0 && row !== undefined) {
              overallRemaining = simulateRemaining(
                balance.totalBalance,
                latest.uncached + latest.cacheRead,
                totals.uncached / totals.calls,
                totals.output / totals.calls,
                row[tierFor(Date.now())]
              )
            }
          }

          // 全体任务的历史平均 token 用量（口径说明用）
          let overallTokens = 0
          for (const m of snap.perModel) {
            const t = ledger.totalsFor(m.model)
            if (t !== null) overallTokens += t.uncached + t.cacheRead + t.output
          }
          const overallAvgTokensPerTask = snap.totalSessions > 0 ? round6(overallTokens / snap.totalSessions) : null

          json(res, 200, {
            ok: true,
            balance: balance === null ? null : {
              currency,
              totalBalance: balance.totalBalance,
              grantedBalance: balance.grantedBalance,
              toppedUpBalance: balance.toppedUpBalance,
              updatedAt: Date.now()
            },
            balanceError,
            tier: status.tier,
            tierSecondsLeft: status.secondsLeft,
            tierSwitchAt: status.switchAtMs,
            stats: {
              totalSessions: snap.totalSessions,
              totalCost: round6(snap.totalCost),
              overallAvgCostPerTask: snap.totalSessions > 0 ? round6(snap.totalCost / snap.totalSessions) : null,
              overallAvgTokensPerTask,
              overallRemainingTasks: overallRemaining
            },
            currentSession,
            perModel
          })
        } catch (e) {
          json(res, 500, { ok: false, error: String(e && e.message ? e.message : e) })
        }
      }
    })
  }
}

function round6(v) {
  return Math.round(v * 1e6) / 1e6
}

/**
 * 统一模拟：余额 ÷ 逐任务价格 → 剩余任务数。
 * 每个任务的价格 = 平均新增上下文×miss + 当时上下文(缓存)×hit + 平均输出×out，
 * 上下文从当前 ctx0 起每次 +delta（即把「平均单次任务消耗的 Tokens」与
 * 「当前已有的上下文 Tokens」统一进同一个计价公式）。
 *
 * 口径：按「当前时段」计价——单价统一取当前档位（row[tierFor(Date.now())]），
 * 模拟期内不轮换峰谷；剩余任务数即「以当前峰谷状态继续跑」的估计。
 */
function simulateRemaining(balance, ctx0, delta, outAvg, p) {
  let left = balance
  let ctx = ctx0
  let n = 0
  while (n < 200000) {
    const cost = delta / 1e6 * p.miss + ctx / 1e6 * p.hit + outAvg / 1e6 * p.out
    if (cost <= 0 || cost >= left) break
    left -= cost
    n += 1
    ctx += delta
  }
  return n
}

function joinStoragePath(file) {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.length > 0
    ? process.env.DSH_HOME
    : path.join(os.homedir(), '.dsh')
  return path.join(home, 'storages', file)
}

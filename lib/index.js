/**
 * dsh-balance-tasks — host half.
 *
 * 功能：
 *  1. 折叠每次 LLM 调用的 usage（包裹 llm/stream，含子代理/压缩等辅助调用），
 *     按「模型 × 峰谷档位」计入内存账本，并持久化到 $DSH_HOME/storages；
 *  2. 通过 DSH 凭据服务解析 DEEPSEEK_API_KEY，查询官方 /user/balance；
 *  3. 估算「余额还能跑多少个任务」：1 任务 ≈ 1 个会话，
 *     统一口径：每个任务价格 = 平均单次任务消耗的 Tokens（新增上下文 delta + 输出 outAvg，
 *     均取历史平均）× 对应档位单价 + 当前已有的上下文 Tokens（ctx，按缓存命中价重读）；
 *     从当前上下文起逐任务计价（ctx 每次 +delta）直到余额耗尽 → 剩余任务数；
 *     峰谷影响：任务按 TASK_MINUTES 间隔映射到一天内的峰谷时刻，逐任务轮换取价，
 *     短期反映当前档位、长期趋近全天峰谷比例，避免单档计价偏差。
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

export const name = 'balance-tasks'
export const inject = ['webServer', 'credentials', 'settings']

// —— 官方人民币价格表（元 / 百万 tokens），2026-08-17 起峰谷两档，谷 = 峰半价 ——
const PRICES = {
  'deepseek-v4-flash': {
    peak:    { miss: 3.0, hit: 0.10, out: 9.0 },
    offpeak: { miss: 1.5, hit: 0.05, out: 4.5 }
  },
  'deepseek-v4-pro': {
    peak:    { miss: 9.0, hit: 0.30, out: 27.0 },
    offpeak: { miss: 4.5, hit: 0.15, out: 13.5 }
  }
}

// 峰谷生效时刻：2026-08-17 00:00 北京时间 = 2026-08-16 16:00 UTC
const PEAK_EFF = Date.UTC(2026, 7, 16, 16, 0, 0)
// 峰时段（UTC，含起不含止）：01:00–04:00、06:00–10:00（等价北京时间 9–12、14–18）
const TIER_BOUNDARIES = [1, 4, 6, 10]

// 任务平均耗时（分钟）：统一模拟把任务序列映射到一天内的峰谷时刻。
// 账本未记录单任务耗时，取中性默认 10 分钟；长模拟期会按峰谷时刻表轮换计价，
// 使结果不受「查看时恰好处于峰/谷」的单档偏差影响。
const TASK_MINUTES = 10
const TASK_MS = TASK_MINUTES * 60000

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
        known: PRICES[model] !== undefined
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

export function apply(ctx) {
  const ledger = createLedger()
  const storagePath = joinStoragePath('balance-tasks.json')

  // 恢复历史聚合（仅计数与桶，不跨进程恢复会话 id）
  try {
    if (fs.existsSync(storagePath)) {
      ledger.fromJSON(JSON.parse(fs.readFileSync(storagePath, 'utf8')))
    }
  } catch { /* 损坏则从空账本开始 */ }

  // 节流持久化：10s 一次 + 退出前落盘
  const saveTimer = setInterval(() => {
    try {
      if (ledger.isDirty()) {
        fs.mkdirSync(path.dirname(storagePath), { recursive: true })
        fs.writeFileSync(storagePath, JSON.stringify(ledger.toJSON()))
        ledger.clearDirty()
      }
    } catch { /* 忽略写盘错误 */ }
  }, 10000)
  saveTimer.unref?.()
  ctx.effect(() => {
    clearInterval(saveTimer)
    try {
      fs.mkdirSync(path.dirname(storagePath), { recursive: true })
      fs.writeFileSync(storagePath, JSON.stringify(ledger.toJSON()))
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

          // 固定展示已知模型（Flash/Pro），无用量记录的行也返回（sessions=0）
          const snapByModel = new Map(snap.perModel.map((m) => [m.model, m]))
          const allModels = new Set([...Object.keys(PRICES), ...snapByModel.keys()])
          const tierNow = tierFor(Date.now())
          const perModel = [...allModels].map((model) => {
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
            const row = PRICES[model]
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
                remainingTasks = simulateRemaining(balance.totalBalance, contextTokens, delta, outAvg, row, Date.now())
              }
            }
            return {
              model,
              sessions: m ? m.sessions : 0,
              avgCostPerTask: m ? round6(m.avgCostPerTask) : 0,
              avgTokensPerTask,
              avgOutputPerTask,
              // 统一口径：当前上下文 + 历史平均 → 逐任务计价 → 剩余任务数
              remainingTasks,
              known: true,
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
                row,
                Date.now()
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
              overallRemainingTasks: overallRemaining,
              taskMinutesPerTask: TASK_MINUTES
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
 * 峰谷定价对任务数的影响：任务 i 发生在 startMs + i×TASK_MS 时刻，按当天峰谷
 * 时刻表逐任务轮换取价（row[tierFor(t)]）——短期反映当前档位，长期自然趋近
 * 全天峰谷比例（峰 6h/天），避免整个模拟期都按「查看时的档位」单档计价：
 * 谷时查看会高估、峰时查看会低估剩余任务数。
 */
function simulateRemaining(balance, ctx0, delta, outAvg, row, startMs) {
  let left = balance
  let ctx = ctx0
  let n = 0
  let t = startMs
  while (n < 200000) {
    const p = row[tierFor(t)]
    const cost = delta / 1e6 * p.miss + ctx / 1e6 * p.hit + outAvg / 1e6 * p.out
    if (cost <= 0 || cost >= left) break
    left -= cost
    n += 1
    ctx += delta
    t += TASK_MS
  }
  return n
}

function joinStoragePath(file) {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.length > 0
    ? process.env.DSH_HOME
    : path.join(os.homedir(), '.dsh')
  return path.join(home, 'storages', file)
}

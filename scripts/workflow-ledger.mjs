import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// 输入一个 run 目录。按 message.id 去重计 token，按 tool_use.id 计工具调用。
// REFUTED 与 CONFIRMED 只统计 journal result 里显式的 confirmed/refuted 数组。

const REPO_ROOT = resolve(fileURLToPath(new URL('../', import.meta.url)))
const USAGE = `用法：node scripts/workflow-ledger.mjs <run 目录> [--out <路径>]

  --out <路径>  写 JSON 台账。默认写到当前目录的 ledger.json。
                默认路径在仓库内时报错，请用 --out 指定仓库外路径。
  --help        显示本帮助

示例：pnpm ledger <run 目录> --out ../.scratch-audit/<round>/ledger.json`

function insideRepo(file) {
  const rel = relative(REPO_ROOT, file)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function parseJsonLines(file) {
  const lines = readFileSync(file, 'utf8').split(/\r?\n/)
  const items = []
  for (const line of lines) {
    if (!line.trim()) continue
    try {
      items.push(JSON.parse(line))
    } catch {
      // 被 kill 的代理可能留下半行。忽略坏行。
    }
  }
  return items
}

function findRunJson(runDir) {
  const id = basename(resolve(runDir))
  const candidates = [
    resolve(runDir, '..', '..', '..', 'workflows', `${id}.json`),
    resolve(runDir, '..', `${id}.json`),
    resolve(runDir, `${id}.json`),
  ]
  return candidates.find((file) => existsSync(file)) ?? null
}

const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0)
const fmtInt = (value) => num(value).toLocaleString('en-US')
const fmtM = (value) => `${(num(value) / 1e6).toFixed(2)}M`
const fmtMinutes = (ms) => `${(num(ms) / 60000).toFixed(1)} 分钟`
const fmtPct = (value) => `${value >= 0 ? '+' : ''}${value.toFixed(1)}%`

function scanRun(runDir) {
  const entries = readdirSync(runDir).filter((name) => /^agent-.*\.jsonl$/.test(name))
  const seenMessages = new Set()
  const seenTools = new Set()
  const agents = new Map()
  let firstTs = Infinity
  let firstApiTs = Infinity
  let lastTs = -Infinity

  for (const name of entries) {
    const id = name.slice('agent-'.length, -'.jsonl'.length)
    const agent = {
      id,
      input: 0,
      cacheRead: 0,
      cacheCreation: 0,
      output: 0,
      apiCalls: 0,
      toolCalls: 0,
      firstTs: Infinity,
      apiFirstTs: Infinity,
      lastTs: -Infinity,
    }
    const items = parseJsonLines(join(runDir, name))
    for (const item of items) {
      if (item.timestamp) {
        const ts = Date.parse(item.timestamp)
        if (Number.isFinite(ts)) {
          if (ts < agent.firstTs) agent.firstTs = ts
          if (item.type === 'api-request' && ts < agent.apiFirstTs) agent.apiFirstTs = ts
          if (ts > agent.lastTs) agent.lastTs = ts
          if (ts < firstTs) firstTs = ts
          if (item.type === 'api-request' && ts < firstApiTs) firstApiTs = ts
          if (ts > lastTs) lastTs = ts
        }
      }
      if (item.type !== 'assistant' || !item.message) continue
      const message = item.message
      const msgId = message.id ?? `${name}:${item.uuid ?? agent.apiCalls}`
      if (!seenMessages.has(msgId)) {
        seenMessages.add(msgId)
        agent.apiCalls += 1
        const usage = message.usage ?? {}
        const creation = num(usage.cache_creation_input_tokens) || num(usage.cache_creation?.ephemeral_5m_input_tokens) + num(usage.cache_creation?.ephemeral_1h_input_tokens)
        agent.input += num(usage.input_tokens)
        agent.cacheRead += num(usage.cache_read_input_tokens)
        agent.cacheCreation += creation
        agent.output += num(usage.output_tokens)
      }
      if (Array.isArray(message.content)) {
        for (const block of message.content) {
          if (block?.type !== 'tool_use') continue
          const toolId = block.id ?? `${msgId}:${agent.toolCalls}`
          if (seenTools.has(toolId)) continue
          seenTools.add(toolId)
          agent.toolCalls += 1
        }
      }
    }
    agents.set(id, agent)
  }

  const journalFile = join(runDir, 'journal.jsonl')
  const journalPresent = existsSync(journalFile)
  const started = new Map()
  const results = new Map()
  if (journalPresent) {
    for (const item of parseJsonLines(journalFile)) {
      if (item.type === 'started' && item.agentId) {
        started.set(item.agentId, { label: item.label ?? '', phase: item.phase ?? '' })
      } else if (item.type === 'result' && item.agentId) {
        results.set(item.agentId, item.result ?? null)
      }
    }
  }

  const allIds = new Set([...agents.keys(), ...started.keys(), ...(journalPresent ? results.keys() : [])])
  const missing = journalPresent ? [...allIds].filter((id) => !results.has(id)) : []
  const confirmed = []
  const refuted = []
  for (const [id, result] of results) {
    if (!result || typeof result !== 'object' || Array.isArray(result)) continue
    if (Array.isArray(result.confirmed)) confirmed.push([id, result.confirmed.length])
    if (Array.isArray(result.refuted)) refuted.push([id, result.refuted.length])
  }
  return { agents, started, results, journalPresent, missing, confirmed, refuted, firstTs, firstApiTs, lastTs }
}

function printLedger(runDir) {
  const run = scanRun(runDir)
  const runJson = findRunJson(runDir)
  const harness = runJson ? JSON.parse(readFileSync(runJson, 'utf8')) : null
  const agents = [...run.agents.values()]
  const labelOf = (id) => {
    const meta = run.started.get(id) ?? {}
    return meta.label || meta.phase || 'unknown'
  }
  const totals = agents.reduce(
    (sum, agent) => ({
      input: sum.input + agent.input,
      cacheRead: sum.cacheRead + agent.cacheRead,
      cacheCreation: sum.cacheCreation + agent.cacheCreation,
      output: sum.output + agent.output,
      apiCalls: sum.apiCalls + agent.apiCalls,
      toolCalls: sum.toolCalls + agent.toolCalls,
    }),
    { input: 0, cacheRead: 0, cacheCreation: 0, output: 0, apiCalls: 0, toolCalls: 0 },
  )
  const processing = totals.input + totals.cacheRead + totals.cacheCreation + totals.output
  const inputOutput = totals.input + totals.output
  const wallMs = Number.isFinite(run.firstTs) && Number.isFinite(run.lastTs) ? run.lastTs - run.firstTs : 0
  const apiWallMs = Number.isFinite(run.firstApiTs) && Number.isFinite(run.lastTs) ? run.lastTs - run.firstApiTs : 0
  const confirmedTotal = run.confirmed.reduce((sum, [, count]) => sum + count, 0)
  const refutedTotal = run.refuted.reduce((sum, [, count]) => sum + count, 0)

  console.log(`工作流台账：${basename(resolve(runDir))}`)
  console.log(`代理：${agents.length} 个日志，${run.started.size} 个已启动，${run.journalPresent ? `${run.results.size} 个有 result` : 'journal 缺失'}`)
  const missing = []
  if (!run.journalPresent) {
    console.log('无 result 的代理：未知，缺 journal.jsonl')
  } else if (run.missing.length === 0) {
    console.log('无 result 的代理：无')
  } else {
    console.log(`无 result 的代理（${run.missing.length} 个）：`)
    for (const id of run.missing) {
      const agent = run.agents.get(id)
      const label = labelOf(id)
      if (!agent) {
        console.log(`  ${id}  ${label}  没有日志文件`)
        missing.push({ id, label, hasLog: false })
        continue
      }
      const proc = agent.input + agent.cacheRead + agent.cacheCreation + agent.output
      // 每代理墙钟按首条 api-request 到末条记录算，避开排队时的旧时间戳。
      const startTs = Number.isFinite(agent.apiFirstTs) ? agent.apiFirstTs : agent.firstTs
      const elapsed = Number.isFinite(startTs) && Number.isFinite(agent.lastTs) ? agent.lastTs - startTs : 0
      missing.push({ id, label, hasLog: true, apiCalls: agent.apiCalls, toolCalls: agent.toolCalls, processing: proc, output: agent.output, wallMs: elapsed })
      console.log(`  ${id}  ${label}  API ${agent.apiCalls}  工具 ${agent.toolCalls}  总处理 ${fmtM(proc)}  输出 ${fmtInt(agent.output)}  墙钟 ${fmtMinutes(elapsed)}`)
    }
  }
  console.log(`API 调用：${fmtInt(totals.apiCalls)}`)
  console.log(`工具调用：${fmtInt(totals.toolCalls)}`)
  console.log(`input：${fmtInt(totals.input)}`)
  console.log(`cache_read：${fmtInt(totals.cacheRead)}`)
  console.log(`cache_creation：${fmtInt(totals.cacheCreation)}`)
  console.log(`output：${fmtInt(totals.output)}`)
  console.log(`总处理（input + cache_read + cache_creation + output）：${fmtInt(processing)}`)
  console.log(`墙钟：${fmtMinutes(wallMs)}（首条到末条记录，API 活跃 ${fmtMinutes(apiWallMs)}）`)
  let harnessLedger = null
  if (harness) {
    console.log(`harness：totalTokens ${fmtInt(harness.totalTokens)}，agentCount ${fmtInt(harness.agentCount)}，totalToolCalls ${fmtInt(harness.totalToolCalls)}，durationMs ${fmtInt(harness.durationMs)}（${fmtMinutes(harness.durationMs)}）`)
    const tokenDelta = inputOutput - num(harness.totalTokens)
    const tokenPct = num(harness.totalTokens) ? (tokenDelta / num(harness.totalTokens)) * 100 : 0
    console.log(`对比 subagent_tokens：计算 input+output ${fmtInt(inputOutput)}，差 ${fmtInt(tokenDelta)}（${fmtPct(tokenPct)}），总处理是它的 ${(num(harness.totalTokens) ? processing / num(harness.totalTokens) : 0).toFixed(1)} 倍`)
    const toolDelta = totals.toolCalls - num(harness.totalToolCalls)
    if (toolDelta !== 0) console.log(`工具调用对比：计算比 harness 多 ${fmtInt(toolDelta)}`)
    const wallDelta = wallMs - num(harness.durationMs)
    if (Math.abs(wallDelta) > 60000) console.log(`墙钟对比：计算比 harness durationMs ${wallDelta >= 0 ? '多' : '少'} ${fmtMinutes(Math.abs(wallDelta))}`)
    harnessLedger = {
      totalTokens: num(harness.totalTokens),
      agentCount: num(harness.agentCount),
      totalToolCalls: num(harness.totalToolCalls),
      durationMs: num(harness.durationMs),
      computedInputOutput: inputOutput,
      tokenDelta,
      tokenPct,
      processingRatio: num(harness.totalTokens) ? processing / num(harness.totalTokens) : null,
      toolDelta,
      wallDeltaMs: wallDelta,
    }
  } else {
    console.log('harness：未找到 run JSON')
  }
  console.log(`CONFIRMED：${confirmedTotal}`)
  console.log(`REFUTED：${refutedTotal}`)
  const confirmedByAgent = run.confirmed.map(([id, count]) => ({ id, label: labelOf(id), count }))
  const refutedByAgent = run.refuted.map(([id, count]) => {
    const agent = run.agents.get(id)
    const proc = agent ? agent.input + agent.cacheRead + agent.cacheCreation + agent.output : 0
    return { id, label: labelOf(id), count, processing: proc, perRefuted: count > 0 ? proc / count : null }
  })
  let refutedCost = null
  if (refutedByAgent.some((item) => item.count > 0)) {
    console.log('每条 REFUTED 的成本（按代理总处理 / 该代理 REFUTED 数）：')
    let refutedAgentsProcessing = 0
    const costs = []
    for (const item of refutedByAgent) {
      if (item.count === 0) continue
      refutedAgentsProcessing += item.processing
      costs.push(item.perRefuted)
      console.log(`  ${item.id}  ${item.label}  ${item.count} 条  ${fmtM(item.processing)} 总处理  ${fmtM(item.perRefuted)}/条`)
    }
    const minCost = Math.min(...costs)
    const maxCost = Math.max(...costs)
    console.log(`  合计：${refutedTotal} 条，${fmtM(refutedAgentsProcessing)} 总处理，${fmtM(refutedAgentsProcessing / refutedTotal)}/条，范围 ${fmtM(minCost)} 到 ${fmtM(maxCost)}`)
    refutedCost = {
      agentsProcessing: refutedAgentsProcessing,
      perRefuted: refutedAgentsProcessing / refutedTotal,
      minPerRefuted: minCost,
      maxPerRefuted: maxCost,
    }
  }
  if (run.confirmed.length === 0 && run.refuted.length === 0) {
    console.log('（journal result 没有 confirmed/refuted 数组，计数为 0）')
  }
  return {
    run: basename(resolve(runDir)),
    agents: {
      logFiles: agents.length,
      started: run.started.size,
      withResult: run.journalPresent ? run.results.size : null,
      journalPresent: run.journalPresent,
      missing,
    },
    totals: {
      ...totals,
      processing,
      inputOutput,
      wallMs,
      apiWallMs,
    },
    byAgent: agents.map((agent) => ({
      id: agent.id,
      label: labelOf(agent.id),
      apiCalls: agent.apiCalls,
      toolCalls: agent.toolCalls,
      input: agent.input,
      cacheRead: agent.cacheRead,
      cacheCreation: agent.cacheCreation,
      output: agent.output,
      processing: agent.input + agent.cacheRead + agent.cacheCreation + agent.output,
    })),
    harness: harnessLedger,
    confirmed: { total: confirmedTotal, byAgent: confirmedByAgent },
    refuted: { total: refutedTotal, byAgent: refutedByAgent, cost: refutedCost },
  }
}

function parseArgs(argv) {
  const opts = { runDir: null, out: null, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      opts.help = true
    } else if (arg === '--out') {
      const value = argv[(i += 1)]
      if (!value || value.startsWith('--')) throw new Error('--out 需要路径')
      opts.out = value
    } else if (arg.startsWith('-')) {
      throw new Error(`未知参数：${arg}`)
    } else if (opts.runDir === null) {
      opts.runDir = arg
    } else {
      throw new Error(`多余参数：${arg}`)
    }
  }
  return opts
}

function writeLedger(file, ledger) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
}

function main() {
  let opts
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(USAGE)
    console.error(error.message)
    return 2
  }
  if (opts.help) {
    console.log(USAGE)
    return 0
  }
  if (!opts.runDir) {
    console.error(USAGE)
    return 2
  }
  const runDir = resolve(opts.runDir)
  if (!existsSync(runDir) || !statSync(runDir).isDirectory()) {
    console.error(`run 目录不存在：${opts.runDir}`)
    return 2
  }
  const outPath = opts.out ? resolve(opts.out) : resolve('ledger.json')
  if (!opts.out && insideRepo(outPath)) {
    console.error(`默认输出 ${outPath} 在仓库内。请用 --out 指定仓库外的路径。`)
    return 2
  }
  const ledger = printLedger(runDir)
  try {
    writeLedger(outPath, ledger)
  } catch (error) {
    console.error(`写台账失败：${outPath}：${error instanceof Error ? error.message : error}`)
    return 2
  }
  console.log(`已写入：${outPath}`)
  return 0
}

process.exitCode = main()

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isSessionTurnLimit, isRejectedContinuation, writeHandoffHistory, visibleMessages } from './history.js'
import { AGENT_HANDOFF, handoffGoal, continuationMessage, sourceUri } from './agent-handoff.js'

const VERSION = '1.4.1'
const KEY = 'session-handoff'
const ROUTE = '/session-handoff/api'
const MARK = '[会话交接]'
const STATE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
const STATE_MAX_SESSIONS = 500
const DERIVED_NOTES = ['已生成交接文件', '此前已生成交接文件']
const DEFAULT_SETTINGS = {
  enabled: true,
  autoHandoff: true,
  maxRounds: 100,
  preemptiveHandoff: false,
  handoffDir: 'tmp/handoff',
}

function guardHomeDir() {
  return process.env.DSH_PROFILE_DIR ?? process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
}

function settingsFile() {
  return path.join(guardHomeDir(), 'session-handoff.settings.json')
}

function stateFile() {
  return path.join(guardHomeDir(), 'session-handoff.state.json')
}

function clampNumber(value, min, max, fallback) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, parsed))
}

function normalizeSettings(...sources) {
  const merged = Object.assign({}, DEFAULT_SETTINGS, ...sources.filter((source) => source !== null && typeof source === 'object'))
  const handoffDir = typeof merged.handoffDir === 'string' && merged.handoffDir.trim() !== ''
    ? merged.handoffDir.trim()
    : DEFAULT_SETTINGS.handoffDir
  return {
    enabled: merged.enabled !== false,
    autoHandoff: merged.autoHandoff !== false,
    preemptiveHandoff: merged.preemptiveHandoff === true,
    maxRounds: Math.round(clampNumber(merged.maxRounds, 1, 100000, DEFAULT_SETTINGS.maxRounds)),
    handoffDir,
  }
}

function readStoredSettings(logger) {
  try {
    return JSON.parse(fs.readFileSync(settingsFile(), 'utf8'))
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return {}
    logger(`会话交接：读取设置失败（使用默认值）：${describeError(error)}`)
    return {}
  }
}

function writeStoredSettings(settings, logger) {
  const file = settingsFile()
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
    return true
  } catch (error) {
    logger(`会话交接：保存设置失败：${describeError(error)}`)
    return false
  }
}

function describeError(error) {
  return error instanceof Error ? error.message : String(error)
}

function normalizeStoredMeta(meta) {
  return {
    phase: typeof meta.phase === 'string' ? meta.phase : 'idle',
    handoffFile: typeof meta.handoffFile === 'string' ? meta.handoffFile : '',
    newSessionId: typeof meta.newSessionId === 'string' ? meta.newSessionId : '',
    requestId: typeof meta.requestId === 'string' ? meta.requestId : '',
    errorTriggered: meta.errorTriggered === true,
    reason: typeof meta.reason === 'string' ? meta.reason : '',
    // Retain the trigger for diagnostics; every continuation is agent-to-agent.
    trigger: meta.trigger === 'manual' ? 'manual' : 'auto',
    handoffTurn: Number.isFinite(Number(meta.handoffTurn)) ? Number(meta.handoffTurn) : 0,
    note: typeof meta.note === 'string' ? meta.note : '',
    derived: meta.derived === true || DERIVED_NOTES.includes(meta.note),
    updatedAt: Number.isFinite(Number(meta.updatedAt)) ? Number(meta.updatedAt) : 0,
  }
}

// The transfer outlives the turn that starts it and must survive a plugin
// reload, so "already handed off" is kept on disk instead of in memory: a
// stale in-memory phase makes the same session spawn a second continuation.
function readStoredPhases(logger) {
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(stateFile(), 'utf8'))
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return {}
    logger(`会话交接：读取交接状态失败（忽略并重建）：${describeError(error)}`)
    return {}
  }
  const sessions = parsed !== null && typeof parsed === 'object' ? parsed.sessions : undefined
  if (sessions === null || typeof sessions !== 'object') return {}
  const now = Date.now()
  const kept = {}
  const entries = Object.entries(sessions)
    .filter(([, meta]) => meta !== null && typeof meta === 'object' && now - normalizeStoredMeta(meta).updatedAt <= STATE_RETENTION_MS)
    .sort((left, right) => normalizeStoredMeta(right[1]).updatedAt - normalizeStoredMeta(left[1]).updatedAt)
    .slice(0, STATE_MAX_SESSIONS)
  for (const [sessionId, meta] of entries) kept[sessionId] = normalizeStoredMeta(meta)
  return kept
}

function writeStoredPhases(sessions, logger) {
  const file = stateFile()
  const temp = `${file}.${process.pid}.tmp`
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(temp, `${JSON.stringify({ version: 1, sessions }, null, 2)}\n`, 'utf8')
    fs.renameSync(temp, file)
    return true
  } catch (error) {
    logger(`会话交接：保存交接状态失败：${describeError(error)}`)
    try {
      fs.unlinkSync(temp)
    } catch (cleanupError) {
      logger(`会话交接：清理临时状态文件失败：${describeError(cleanupError)}`)
    }
    return false
  }
}

function formatStamp(time) {
  const d = new Date(time)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

function shortId(id) {
  return String(id).replace(/[^a-zA-Z0-9]/g, '').slice(-8)
}

function textOfBlocks(content) {
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const block of content) if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') text += block.text
  return text
}

function userTextMessage(text) {
  return {
    id: globalThis.crypto.randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

// The session's start is its header creation time. Older projection rows and
// test fixtures may lack it, so every reader falls back to the live header.
function sessionStartedAt(session, state) {
  const stored = state === undefined ? Number.NaN : Number(state.startedAt)
  if (Number.isFinite(stored) && stored > 0) return stored
  const live = session === undefined ? Number.NaN : Number(session.header?.createdAt)
  return Number.isFinite(live) && live > 0 ? live : 0
}

// Accumulated run time (milliseconds) of the turns that already ended. Only
// turn spans count: idle wall-clock time between turns is deliberately excluded.
function runMsOf(state) {
  const closed = state === undefined ? Number.NaN : Number(state.runMs)
  return Number.isFinite(closed) && closed > 0 ? closed : 0
}

// Start time of the currently open turn (0 while idle). The client adds
// `now - runStartedAt` on top of `runMs` so the active turn ticks live.
function runStartedAtOf(state) {
  const open = state === undefined || state.openTurn === null || typeof state.openTurn !== 'object'
    ? Number.NaN
    : Number(state.openTurn.startedAt)
  return Number.isFinite(open) && open > 0 ? open : 0
}

// Epoch milliseconds of the most recent `turn/end` (0 before the first one).
function lastTurnEndedAtOf(state) {
  const value = state === undefined ? Number.NaN : Number(state.lastTurnEndedAt)
  return Number.isFinite(value) && value > 0 ? value : 0
}

// Continuation titles append this chain marker to the source session title:
// "原题 第2次交接". Parsing it back lets the next handoff continue the chain
// instead of nesting another suffix.
const HANDOFF_TITLE_PATTERN = /\s*第(\d+)次交接\s*$/
// DSH's default session-title budget (`session-title.maxTitleBytes: 80`). The
// suffix is reserved inside it so a long title cannot truncate the marker and
// strand the chain depth on the next handoff.
const HANDOFF_TITLE_MAX_BYTES = 80

function truncateUtf8(input, maxBytes) {
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) return input
  let used = 0
  let output = ''
  for (const character of input) {
    const bytes = Buffer.byteLength(character, 'utf8')
    if (used + bytes > maxBytes) break
    output += character
    used += bytes
  }
  return output
}

function handoffTitle(baseTitle, depth) {
  const suffix = ` 第${depth}次交接`
  const base = typeof baseTitle === 'string' && baseTitle.trim() !== '' ? baseTitle.trim() : '会话'
  const budget = Math.max(1, HANDOFF_TITLE_MAX_BYTES - Buffer.byteLength(suffix, 'utf8'))
  return `${truncateUtf8(base, budget)}${suffix}`
}

// Read the chain depth out of the current title; a title without the marker
// starts a fresh chain at 第1次交接.
function nextHandoffTitle(currentTitle, fallbackBase) {
  const text = typeof currentTitle === 'string' ? currentTitle.trim() : ''
  const match = HANDOFF_TITLE_PATTERN.exec(text)
  if (match === null) return handoffTitle(text === '' ? fallbackBase : text, 1)
  const depth = Number(match[1])
  const base = text.slice(0, match.index).trim()
  return handoffTitle(
    base === '' ? fallbackBase : base,
    Number.isSafeInteger(depth) && depth > 0 ? depth + 1 : 1,
  )
}

function sendJson(response, status, body) {
  response.statusCode = status
  response.setHeader('content-type', 'application/json; charset=utf-8')
  response.setHeader('cache-control', 'no-store')
  response.end(JSON.stringify(body))
}

async function readJsonBody(request) {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  const raw = Buffer.concat(chunks).toString('utf8')
  if (raw.trim() === '') return {}
  return JSON.parse(raw)
}

export function apply(ctx, config) {
  const logger = (message) => {
    try {
      ctx.logger?.warn?.(message)
    } catch {
      // Logging is owned by the Host; a logger failure must not break the guard.
    }
  }

  const settings = { current: normalizeSettings(config, readStoredSettings(logger)) }
  const storedPhases = readStoredPhases(logger)
  const phases = new Map()
  for (const [sessionId, meta] of Object.entries(storedPhases)) {
    const interrupted = meta.phase === 'transferring'
    phases.set(sessionId, {
      ...meta,
      attempts: 0,
      phase: interrupted ? 'failed' : meta.phase,
      note: interrupted ? (meta.note || '上次交接在插件重载时中断') : meta.note,
    })
  }
  const transfers = new Map()
  const continuations = new Map()
  let registry
  let webServer

  function webOrigin() {
    try {
      return webServer?.getOrigin?.()
    } catch (error) {
      logger(`会话交接：读取服务地址失败：${describeError(error)}`)
      return undefined
    }
  }

  const metaOf = (session) => phases.get(session.id)

  function persist(sessionId, meta) {
    storedPhases[sessionId] = {
      phase: meta.phase ?? 'idle',
      handoffFile: meta.handoffFile ?? '',
      newSessionId: meta.newSessionId ?? '',
      requestId: meta.requestId ?? '',
      errorTriggered: meta.errorTriggered === true,
      reason: meta.reason ?? '',
      trigger: meta.trigger === 'manual' ? 'manual' : 'auto',
      handoffTurn: meta.handoffTurn ?? 0,
      note: meta.note ?? '',
      derived: meta.derived === true,
      updatedAt: Date.now(),
    }
    writeStoredPhases(storedPhases, logger)
  }

  function remember(sessionId, patch) {
    const previous = phases.get(sessionId) ?? { phase: 'idle', attempts: 0 }
    const next = { ...previous, ...patch }
    phases.set(sessionId, next)
    const changed = previous.phase !== next.phase
      || previous.handoffFile !== next.handoffFile
      || previous.newSessionId !== next.newSessionId
      || previous.requestId !== next.requestId
      || previous.errorTriggered !== next.errorTriggered
      || previous.note !== next.note
      || previous.trigger !== next.trigger
      || previous.handoffTurn !== next.handoffTurn
    if (changed) persist(sessionId, next)
    return next
  }

  function sessionCwd(session) {
    try {
      const workingDirectory = ctx.get('workingDirectory')
      if (workingDirectory !== undefined) return workingDirectory.get(session)
    } catch (error) {
      logger(`会话交接：解析会话目录失败：${describeError(error)}`)
    }
    return session.header.cwd ?? process.cwd()
  }

  // The Web sidebar groups Sessions by Workspace membership, not by cwd: a
  // continuation created with `cwd` alone lands in the ungrouped bucket even
  // though it runs in the same directory. Only a Session that is actually
  // accounted by a Workspace inherits it; an ungrouped Session stays ungrouped.
  function workspaceOf(session) {
    try {
      const registry = ctx.get('workspaceRegistry')
      if (registry === undefined || typeof registry.list !== 'function') return undefined
      for (const workspace of registry.list()) {
        if (Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(session.id)) return workspace
      }
    } catch (error) {
      logger(`会话交接：解析会话工作区失败：${describeError(error)}`)
    }
    return undefined
  }

  function handoffFileFor(session) {
    const dir = path.resolve(sessionCwd(session), settings.current.handoffDir)
    return path.join(dir, `${formatStamp(Date.now())}-${shortId(session.id)}.md`)
  }

  function existingHandoff(session) {
    const dir = path.resolve(sessionCwd(session), settings.current.handoffDir)
    const token = shortId(session.id)
    try {
      for (const entry of fs.readdirSync(dir)) {
        if (entry.includes(token) && entry.endsWith('.md') && !entry.endsWith('.history.md')) return path.join(dir, entry)
      }
    } catch (error) {
      if (error === null || typeof error !== 'object' || error.code !== 'ENOENT') logger(`会话交接：扫描交接目录失败：${describeError(error)}`)
    }
    return undefined
  }

  // A continuation session records the source session and its handoff file in
  // the resume prompt, so a session that was handed off before this plugin copy
  // loaded can still be linked back to the conversation that continues it. When
  // one session was handed off more than once, the newest match wins.
  function continuationOf(sessionId, handoffFile) {
    const cacheKey = `${sessionId}\u0000${handoffFile ?? ''}`
    const cached = continuations.get(cacheKey)
    // A miss is cached only briefly: the continuation may still be loading.
    if (cached !== undefined && (cached.sessionId !== '' || Date.now() - cached.at <= 30000)) return cached.sessionId
    const marker = `这是上一会话 ${sessionId} 的交接延续`
    const fileLine = typeof handoffFile === 'string' && handoffFile !== '' ? `交接文件：${handoffFile}` : undefined
    let fallback = ''
    let found = ''
    try {
      const sessions = ctx.get('sessions')
      const list = sessions !== undefined && typeof sessions.list === 'function' ? sessions.list() : []
      for (let index = list.length - 1; index >= 0; index -= 1) {
        const other = list[index]
        if (other.id === sessionId) continue
        const hit = other.snapshotEvents().find((event) => {
          if (event.type !== 'user/message') return false
          const text = textOfBlocks(event.data?.content)
          return text.includes(marker) || (text.startsWith(AGENT_HANDOFF + '\n')
            && text.split('\n').includes('上一会话：' + sessionId))
        })
        if (hit === undefined) continue
        if (fileLine !== undefined && textOfBlocks(hit.data?.content).includes(fileLine)) {
          found = other.id
          break
        }
        if (fallback === '') fallback = other.id
      }
    } catch (error) {
      logger(`会话交接：查找接续会话失败：${describeError(error)}`)
    }
    const result = found !== '' ? found : fallback
    continuations.set(cacheKey, { sessionId: result, at: Date.now() })
    return result
  }

  function turnsOf(session) {
    return registry?.stateOf(session, KEY)?.turns ?? 0
  }

  function reachedLimit(turns) {
    return turns >= settings.current.maxRounds
  }

  // Memory wins; otherwise an expired phase leaves only the durable handoff file,
  // whose presence still proves this session was already handed off. Rows rebuilt
  // from that file are marked derived so a better continuation match can replace
  // the guessed one.
  function metaForSession(session, state) {
    const known = phases.get(session.id)
    if (known !== undefined) {
      if (known.phase === 'transferred' && known.derived === true) {
        const recovered = continuationOf(session.id, known.handoffFile)
        if (recovered !== '' && recovered !== known.newSessionId) return remember(session.id, { newSessionId: recovered })
      }
      return known
    }
    const turns = typeof state?.turns === 'number' ? state.turns : 0
    if (!reachedLimit(turns)) return undefined
    const file = existingHandoff(session)
    if (file === undefined) return undefined
    return remember(session.id, {
      phase: 'transferred',
      handoffFile: file,
      newSessionId: continuationOf(session.id, file),
      reason: `轮次 ${turns}/${settings.current.maxRounds}`,
      note: '已生成交接文件',
      derived: true,
    })
  }

  function handoffInstruction(file, reason, retry, trigger) {
    const lines = [
      trigger === 'manual'
        ? `${MARK} 操作者已请求交接（${reason}），请立刻把任务交接出去，再结束这一轮。`
        : `${MARK} 本会话已达到轮次上限（${reason}），必须立刻把任务交接出去，再结束这一轮。`,
      '',
      '请严格按以下要求执行：',
      `1. 使用 write 工具把交接文件写入这个绝对路径：${file}`,
      '2. 面向接手agent，用紧凑条目写：目标/验收、约束、已完成及验证、关键路径、下一步动作、阻塞/后台进程。只写执行必需信息，不写寒暄或给人类看的说明。',
      '3. 只写这一份文件，不要继续原任务、不要开始新的探索、不要向用户提问。',
      '',
      `写完后只回复一行：交接完成: ${file}`,
    ]
    if (retry) lines.push('', '注意：上一轮没有在指定路径生成交接文件，这次必须先落盘文件再回复。')
    return lines.join('\n')
  }

  function goalOf(session) {
    let objective
    try {
      const agent = ctx.get('agents')?.get(session.id)
      const view = agent && ctx.get('goals')?.get(agent)
      if (view?.goal?.phase !== 'complete') objective = view?.goal?.objective
    } catch (error) {
      logger('会话交接：读取目标失败：' + describeError(error))
    }
    return handoffGoal(visibleMessages(session), objective)
  }

  function resumePrompt(session, file) {
    return continuationMessage(session.id, goalOf(session), file)
  }

  function writeFallbackHandoff(session, file) {
    writeHandoffHistory(session, file, {
      cwd: sessionCwd(session),
      title: sessionTitleOf(session),
      reason: metaOf(session)?.reason ?? '模型未写入交接文件',
      goal: goalOf(session),
    })
  }

  async function sendWhenIdle(agent, message) {
    if (typeof agent.whenIdle === 'function') {
      let timer
      const idle = Promise.resolve(agent.whenIdle()).catch(() => undefined)
      const bounded = new Promise((resolve) => {
        timer = setTimeout(resolve, 60000)
        timer.unref?.()
      })
      await Promise.race([idle, bounded]).finally(() => clearTimeout(timer))
    }
    agent.followup(message)
  }

  function selectedPreset(session) {
    try {
      const selected = ctx.get('sessionProjections')?.stateOf(session, 'agentPreset')
      if (typeof selected === 'string' && selected !== '') return selected
    } catch (error) {
      logger(`会话交接：读取会话预设失败：${describeError(error)}`)
    }
    return session.header.agentPreset
  }

  // The current durable title projection (string | null); empty when the title
  // service has not produced one yet.
  function sessionTitleOf(session) {
    try {
      const title = ctx.get('sessionProjections')?.stateOf(session, 'title')
      return typeof title === 'string' ? title : ''
    } catch (error) {
      logger(`会话交接：读取会话标题失败：${describeError(error)}`)
      return ''
    }
  }

  async function requestHandoff(session, reason, trigger = 'auto') {
    const pending = metaOf(session)
    if (pending?.phase === 'failed' && pending.handoffFile) {
      scheduleTransfer(session, pending)
      return true
    }
    const agent = ctx.get('agents')?.get(session.id)
    if (agent === undefined) {
      logger(`会话交接：会话 ${session.id} 没有 live agent，跳过交接`)
      return false
    }
    const current = metaForSession(session, registry?.stateOf(session, KEY))
    if (current !== undefined && current.phase !== 'reached' && current.phase !== 'failed') {
      logger(`会话交接：会话 ${session.id} 已在交接流程中（${current.phase}），忽略重复请求`)
      return false
    }
    const file = handoffFileFor(session)
    const turns = turnsOf(session)
    remember(session.id, {
      phase: 'awaiting-handoff',
      handoffFile: file,
      handoffAfterTurn: turns,
      attempts: 0,
      reason,
      trigger: trigger === 'manual' ? 'manual' : 'auto',
      handoffTurn: turns,
    })
    try {
      await sendWhenIdle(agent, userTextMessage(handoffInstruction(file, reason, false, trigger)))
    } catch (error) {
      logger(`会话交接：注入交接指令失败：${describeError(error)}`)
      remember(session.id, { phase: 'failed', note: describeError(error) })
      return false
    }
    return true
  }

  async function retryHandoff(session, meta) {
    const agent = ctx.get('agents')?.get(session.id)
    if (agent === undefined) return false
    remember(session.id, { attempts: (meta.attempts ?? 0) + 1 })
    await sendWhenIdle(agent, userTextMessage(handoffInstruction(meta.handoffFile, meta.reason ?? '达到上限', true, meta.trigger)))
    return true
  }

  async function inheritSessionSettings(source, childId) {
    const agents = ctx.get('agents')
    const sourceAgent = agents?.get(source.id)
    const childAgent = agents?.get(childId)
    const child = ctx.get('sessions')?.get(childId)
    const model = sourceAgent?.model?.current?.()
    if (model !== undefined) {
      if (typeof childAgent?.model?.select !== 'function') throw new Error('接续会话模型服务不可用')
      childAgent.model.select({ ...model })
    }
    const permissions = ctx.get('permissionPresets')
    if (permissions !== undefined) {
      if (child === undefined) throw new Error('接续会话权限服务不可用')
      const preset = permissions.current(source)
      if (preset !== 'custom') permissions.set(child, preset)
      else {
        const mode = ctx.get('sandboxPolicy')?.resolve({ session: source })?.mode
        const approval = ctx.get('approval')
        const policy = approval?.overrideOf(source) ?? approval?.config?.policy
        if (!['read-only', 'workspace-write', 'danger-full-access'].includes(mode)
          || !['ask', 'never'].includes(policy)) throw new Error('无法解析原会话的自定义权限')
        // DSH's public durable setting events; identical to its one-line setters.
        child.append('sandbox/mode', { mode })
        child.append('approval/policy', { policy })
      }
    }
    const cwd = sessionCwd(source)
    const directories = ctx.get('workingDirectory')
    if (child !== undefined && directories !== undefined && directories.get(child) !== cwd) {
      if (typeof directories.set !== 'function' || childAgent === undefined) throw new Error('无法继承当前工作目录')
      await directories.set(childAgent, cwd)
    }
  }

  async function createSessionAndContinue(session, meta) {
    const controller = ctx.get('sessionController')
    if (controller === undefined) throw new Error('sessionController 不可用')
    const workspace = workspaceOf(session)
    const createRequest = (target) => ({
      ...(target === undefined ? { cwd: sessionCwd(session) } : { workspaceId: target.id }),
      agentPreset: selectedPreset(session),
    })
    let newSessionId = meta.newSessionId
    if (!newSessionId) {
      let created
      try {
        created = await controller.create(createRequest(workspace))
      } catch (error) {
        if (workspace === undefined || error?.code !== 'workspace/not-found') throw error
        logger('会话交接：原工作区已不存在，按当前目录创建接续会话')
        created = await controller.create(createRequest(undefined))
      }
      newSessionId = created.sessionId
      // Persist before any later operation can fail; retries reuse this identity.
      remember(session.id, { newSessionId })
    }
    await inheritSessionSettings(session, newSessionId)
    const title = nextHandoffTitle(sessionTitleOf(session), '会话 ' + shortId(session.id))
    await controller.rename({ sessionId: newSessionId, title })
    const requestId = metaOf(session)?.requestId || globalThis.crypto.randomUUID()
    remember(session.id, { requestId })
    await controller.prompt({
      requestId,
      sessionId: newSessionId,
      mode: 'queue',
      content: [{ type: 'text', text: resumePrompt(session, meta.handoffFile) }],
    }, new AbortController().signal)
    remember(session.id, { phase: 'transferred', newSessionId, note: '' })
    logger('会话交接：会话 ' + session.id + ' 已交接给 ' + newSessionId)
  }

  function scheduleTransfer(session, meta) {
    if (transfers.has(session.id)) return
    if (metaOf(session)?.phase === 'transferred') return
    remember(session.id, { phase: 'transferring' })
    try {
      if (!fs.existsSync(meta.handoffFile)) writeFallbackHandoff(session, meta.handoffFile)
      // Keep canonical URIs in the file: direct user prompts auto-expand them
      // into session snapshots. Stamp model-written handoffs here as well.
      const source = '上一会话：' + session.id + '\n引用：' + sourceUri(session.id)
      const body = fs.readFileSync(meta.handoffFile, 'utf8')
      if (!body.includes(source)) fs.writeFileSync(meta.handoffFile, source + '\n\n' + body, 'utf8')
    } catch (error) {
      logger(`会话交接：写交接文件失败：${describeError(error)}`)
      remember(session.id, { phase: 'failed', note: describeError(error) })
      return
    }
    const task = createSessionAndContinue(session, meta)
      .catch((error) => {
        logger(`会话交接：创建接续会话失败：${describeError(error)}`)
        remember(session.id, { phase: 'failed', note: describeError(error) })
      })
      .finally(() => transfers.delete(session.id))
    transfers.set(session.id, task)
  }

  function onTurnEnd(session, turn, reason) {
    if (!settings.current.enabled) return
    if (session.header.origin === 'subagent') return

    if (isSessionTurnLimit(reason)) {
      const current = metaOf(session)
      if (current?.phase === 'transferred' || transfers.has(session.id)) return
      if (!settings.current.autoHandoff) {
        remember(session.id, { phase: 'reached', reason: 'session_turn_limit_exceeded' })
        return
      }
      if (isRejectedContinuation(session)) {
        remember(session.id, { phase: 'failed', note: '新会话尚未产生回复就再次被限额拒绝，已停止自动创建；请检查 API 站的会话识别规则。' })
        return
      }
      const meta = remember(session.id, {
        handoffFile: current?.handoffFile || handoffFileFor(session),
        reason: 'API 会话轮数上限 session_turn_limit_exceeded',
        trigger: 'auto', errorTriggered: true, handoffTurn: turn,
      })
      scheduleTransfer(session, meta)
      return
    }

    const meta = metaForSession(session, registry?.stateOf(session, KEY))
    if (meta?.phase === 'awaiting-handoff') {
      if (turn <= (meta.handoffAfterTurn ?? 0)) return
      if (!fs.existsSync(meta.handoffFile) && (meta.attempts ?? 0) < 1) {
        void retryHandoff(session, meta).catch((error) => {
          logger(`会话交接：重试交接失败：${describeError(error)}`)
          remember(session.id, { phase: 'failed', note: describeError(error) })
        })
        return
      }
      scheduleTransfer(session, meta)
      return
    }
    if (meta !== undefined && meta.phase !== 'idle') return
    if (!settings.current.preemptiveHandoff) return

    const turns = turnsOf(session)
    if (!reachedLimit(turns)) return

    const previous = existingHandoff(session)
    if (previous !== undefined) {
      remember(session.id, {
        phase: 'transferred',
        handoffFile: previous,
        newSessionId: continuationOf(session.id, previous),
        note: '此前已生成交接文件',
        derived: true,
      })
      return
    }
    if (!settings.current.autoHandoff) {
      remember(session.id, { phase: 'reached', reason: `轮次 ${turns}/${settings.current.maxRounds}` })
      return
    }
    void requestHandoff(session, `轮次 ${turns}/${settings.current.maxRounds}`, 'auto').catch((error) => {
      logger(`会话交接：请求交接失败：${describeError(error)}`)
      remember(session.id, { phase: 'failed', note: describeError(error) })
    })
  }

  // The session log dispatches `session/event` while its own append is still open;
  // appending from a listener throws, so every decision runs one microtask later.
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/end') return
    const turn = event.data.turn
    queueMicrotask(() => {
      try {
        onTurnEnd(session, turn, event.data.reason)
      } catch (error) {
        logger(`会话交接：轮次处理失败：${describeError(error)}`)
      }
    })
  })

  function mergedView(state) {
    const session = ctx.get('sessions')?.get(state.sessionId)
    const meta = session === undefined ? phases.get(state.sessionId) : metaForSession(session, state)
    return {
      turns: state.turns,
      // Epoch milliseconds of the session's creation, so the status bar can show
      // the start clock without another request.
      startedAt: sessionStartedAt(session, state),
      // Run time of every ended turn, plus the open turn's start for a live tick.
      runMs: runMsOf(state),
      runStartedAt: runStartedAtOf(state),
      lastTurnEndedAt: lastTurnEndedAtOf(state),
      phase: meta?.phase ?? state.phase,
      handoffFile: meta?.handoffFile ?? state.handoffFile,
      newSessionId: meta?.newSessionId ?? state.newSessionId,
      note: meta?.note ?? state.note,
      enabled: settings.current.enabled,
      autoHandoff: settings.current.autoHandoff,
      preemptiveHandoff: settings.current.preemptiveHandoff,
      maxRounds: settings.current.maxRounds,
    }
  }

  const projectionDefinition = {
    key: KEY,
    stateVersion: 3,
    stateSchema: { parse: (value) => value },
    init: (header) => ({
      sessionId: String(header.id),
      turns: 0,
      startedAt: Number.isFinite(header.createdAt) && header.createdAt > 0 ? header.createdAt : 0,
      // Closed-turn run time in ms; `openTurn` is the span still running.
      runMs: 0,
      openTurn: null,
      // Epoch ms of the newest completed turn, shown as the last end time.
      lastTurnEndedAt: 0,
      phase: 'idle',
      handoffFile: '',
      newSessionId: '',
      note: '',
    }),
    apply: (state, event) => {
      if (event.type === 'turn/start') {
        if (event.data.turn === state.turns) return state
        // A turn whose `turn/end` never arrived (crash, abort) has no trustworthy
        // end, so the open span is dropped instead of billed to the next task.
        return {
          ...state,
          turns: event.data.turn,
          openTurn: {
            turn: event.data.turn,
            startedAt: Number.isFinite(event.time) ? event.time : 0,
          },
        }
      }
      if (event.type === 'turn/end') {
        const meta = phases.get(state.sessionId)
        const open = state.openTurn
        const completed = open !== null && open.turn === event.data.turn
        const elapsed = completed && Number.isFinite(event.time) && Number.isFinite(open.startedAt)
          ? Math.max(0, event.time - open.startedAt)
          : 0
        return {
          ...state,
          runMs: completed ? state.runMs + elapsed : state.runMs,
          openTurn: completed ? null : open,
          // Every `turn/end` stamps the last end, even one whose open span was
          // already dropped: the conversation did finish a turn then.
          lastTurnEndedAt: Number.isFinite(event.time) ? event.time : state.lastTurnEndedAt,
          phase: meta?.phase ?? 'idle',
          handoffFile: meta?.handoffFile ?? '',
          newSessionId: meta?.newSessionId ?? '',
          note: meta?.note ?? '',
        }
      }
      return state
    },
    wire: {
      viewSchema: { parse: (value) => value },
      view: (state) => mergedView(state),
    },
  }

  ctx.inject(['sessionProjections'], (projectionCtx) => {
    registry = projectionCtx.sessionProjections
    const disposeRegistration = registry.register(projectionDefinition)
    projectionCtx.effect(() => () => {
      registry = undefined
      disposeRegistration()
    })
  })

  function applySettingsPatch(patch) {
    const next = normalizeSettings(settings.current, patch)
    if (writeStoredSettings(next, logger)) settings.current = next
    return settings.current
  }

  const handler = async (request, response) => {
    try {
      const origin = request.headers.origin
      const site = request.headers['sec-fetch-site']
      if ((typeof origin === 'string' && origin !== '' && origin !== webOrigin()) || (typeof site === 'string' && site !== 'same-origin')) {
        sendJson(response, 403, { error: 'forbidden' })
        return
      }
      if (request.method === 'GET') {
        const url = new URL(request.url ?? ROUTE, 'http://localhost')
        const probe = url.searchParams.get('session')
        if (probe !== null) {
          const session = ctx.get('sessions')?.get(probe)
          if (session === undefined) {
            sendJson(response, 404, { error: '会话不在当前进程中' })
            return
          }
          const state = registry?.stateOf(session, KEY)
          const meta = metaForSession(session, state)
          const guard = state === undefined && meta === undefined
            ? undefined
            : {
                sessionId: probe,
                turns: state?.turns ?? 0,
                // Both views agree with the top-level fields: a legacy state row
                // may carry 0 while the live header still knows the start.
                startedAt: sessionStartedAt(session, state),
                runMs: runMsOf(state),
                runStartedAt: runStartedAtOf(state),
                lastTurnEndedAt: lastTurnEndedAtOf(state),
                phase: meta?.phase ?? state?.phase ?? 'idle',
                handoffFile: meta?.handoffFile ?? state?.handoffFile ?? '',
                newSessionId: meta?.newSessionId ?? state?.newSessionId ?? '',
                note: meta?.note ?? state?.note ?? '',
              }
          sendJson(response, 200, {
            session: probe,
            startedAt: sessionStartedAt(session, state),
            runMs: runMsOf(state),
            runStartedAt: runStartedAtOf(state),
            lastTurnEndedAt: lastTurnEndedAtOf(state),
            guard,
            turns: turnsOf(session),
          })
          return
        }
        sendJson(response, 200, { version: VERSION, settings: settings.current, file: settingsFile(), stateFile: stateFile(), source: import.meta.url })
        return
      }
      if (request.method !== 'POST') {
        sendJson(response, 405, { error: 'method not allowed' })
        return
      }
      const body = await readJsonBody(request)
      if (body.action === 'settings') {
        const patch = {}
        for (const key of ['enabled', 'autoHandoff', 'preemptiveHandoff', 'maxRounds']) if (body[key] !== undefined) patch[key] = body[key]
        sendJson(response, 200, { settings: applySettingsPatch(patch) })
        return
      }
      if (body.action === 'handoff') {
        const session = ctx.get('sessions')?.get(typeof body.sessionId === 'string' ? body.sessionId : '')
        if (session === undefined) {
          sendJson(response, 404, { error: '会话不在当前进程中' })
          return
        }
        const turns = turnsOf(session)
        // Keep the manual trigger in state; the next agent continues the task.
        const started = await requestHandoff(session, `轮次 ${turns}`, 'manual')
        sendJson(response, started ? 200 : 409, started ? { started: true } : { error: '会话已在交接流程中或没有 live agent' })
        return
      }
      sendJson(response, 400, { error: `unknown action: ${String(body.action)}` })
    } catch (error) {
      sendJson(response, 500, { error: describeError(error) })
    }
  }

  ctx.inject(['webServer'], (webCtx) => {
    webServer = webCtx.webServer
    const disposeRoute = webCtx.webServer.register({ kind: 'exact', path: ROUTE, handler })
    webCtx.effect(() => () => {
      webServer = undefined
      disposeRoute()
    })
  })
}

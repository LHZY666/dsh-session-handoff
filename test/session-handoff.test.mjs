import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { expect } from './expect.mjs'

import { apply } from '../index.js'

let tempRoots = []

function makeTempDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `guard-${label}-`))
  tempRoots.push(dir)
  return dir
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 20))

function shortId(id) {
  return String(id).replace(/[^a-zA-Z0-9]/g, '').slice(-8)
}

class TestHost {
  constructor({ home, cwd }) {
    this.home = home
    this.cwd = cwd
    this.sessionsById = new Map()
    this.agents = new Map()
    this.creates = []
    this.createRequests = []
    this.prompts = []
    this.renames = []
    this.logs = []
    this.workspaces = []
    this.createFailure = undefined
    this.renameFailure = undefined
    this.promptFailure = undefined
    this.promptHook = undefined
    this.modelFailure = undefined
    this.permissionFailure = undefined
    this.currentDirectories = new Map()
    this.directoryChanges = []
    this.modelSelections = []
    this.permissionSelections = []
    this.permissionPresetsById = new Map()
    this.sandboxModes = new Map()
    this.approvalPolicies = new Map()
    this.handler = undefined
    this.listeners = {}
    this.disposers = []
    this.projections = new Map()
    const self = this
    this.registry = {
      register: (definition) => {
        self.projections.set(definition.key, definition)
        return () => self.projections.delete(definition.key)
      },
      stateOf: (session, key) => {
        const definition = self.projections.get(key)
        if (definition === undefined) return undefined
        let state = definition.init(session.header, 0)
        for (const event of session.snapshotEvents()) state = definition.apply(state, event)
        return state
      },
    }
    self.projections.set('agentPreset', {
      key: 'agentPreset',
      init: (header) => header.agentPreset ?? null,
      apply: (state, event) => (event.type === 'agent-preset/selected' ? event.data.agentPreset : state),
    })
    self.projections.set('title', {
      key: 'title',
      init: () => null,
      apply: (state, event) => (event.type === 'session/title' ? event.data.title : state),
    })
    this.services = {
      sessions: { get: (id) => self.sessionsById.get(id), list: () => [...self.sessionsById.values()] },
      sessionProjections: this.registry,
      sessionController: {
        create: async (request) => {
          self.createRequests.push(request)
          if (self.createFailure !== undefined && request.workspaceId !== undefined) {
            const error = new Error(self.createFailure.message)
            error.code = self.createFailure.code
            throw error
          }
          const sessionId = `session-cont-${self.creates.length + 1}-0000000000`
          self.creates.push({ ...request, createdId: sessionId })
          const workspace = self.workspaces.find((item) => item.id === request.workspaceId)
          self.makeSession(sessionId, { cwd: workspace?.path ?? request.cwd, agentPreset: request.agentPreset })
          self.makeAgent(sessionId)
          if (workspace !== undefined) workspace.sessionIds.push(sessionId)
          return { sessionId }
        },
        prompt: async (request) => {
          self.prompts.push(request)
          await self.promptHook?.(request)
          if (self.promptFailure !== undefined) throw self.promptFailure
          const session = self.sessionsById.get(request.sessionId)
          self.event(session, 'user/message', { content: request.content })
          return { accepted: true }
        },
        rename: async (request) => {
          if (self.renameFailure !== undefined) throw self.renameFailure
          self.renames.push(request)
          self.event(self.sessionsById.get(request.sessionId), 'session/title', { title: request.title })
          return { title: request.title, seq: 0 }
        },
      },
      workingDirectory: {
        get: (session) => self.currentDirectories.get(session.id) ?? session.header.cwd,
        set: async (agent, cwd) => {
          self.currentDirectories.set(agent.session.id, cwd)
          self.directoryChanges.push({ sessionId: agent.session.id, cwd })
        },
      },
      permissionPresets: {
        current: (session) => self.permissionPresetsById.get(session.id) ?? 'workspace-write',
        set: (session, preset) => {
          if (self.permissionFailure !== undefined) throw self.permissionFailure
          self.permissionPresetsById.set(session.id, preset)
          self.permissionSelections.push({ sessionId: session.id, preset })
        },
      },
      sandboxPolicy: {
        resolve: ({ session }) => ({ mode: self.sandboxModes.get(session.id) ?? 'workspace-write' }),
      },
      approval: {
        config: { policy: 'ask' },
        overrideOf: (session) => self.approvalPolicies.get(session.id),
      },
      workspaceRegistry: {
        list: () => self.workspaces,
        get: (id) => self.workspaces.find((workspace) => workspace.id === id),
      },
      agents: { get: (id) => self.agents.get(id) },
      webServer: {
        register: ({ handler }) => {
          self.handler = handler
          return () => {}
        },
        getOrigin: () => 'http://127.0.0.1:1',
      },
    }
    this.ctx = {
      logger: { warn: (message) => self.logs.push(message) },
      on: (type, callback) => {
        self.listeners[type] = [...(self.listeners[type] ?? []), callback]
      },
      get: (name) => self.services[name],
      effect: (fn) => {
        self.disposers.push(fn())
      },
      inject: (deps, callback) => {
        const child = { ...self.ctx }
        for (const dep of deps) child[dep] = self.services[dep]
        callback(child)
      },
    }
  }

  load(config) {
    // Existing threshold regressions opt in; dedicated tests exercise defaults.
    apply(this.ctx, { preemptiveHandoff: true, ...config })
    return this
  }

  makeSession(id, extra = {}) {
    // An explicit null models a legacy header without a creation time; a
    // missing value takes the fixed default.
    const requested = extra.createdAt
    const createdAt = requested === null
      ? null
      : Number.isFinite(requested) ? requested : 1_700_000_000_000
    const header = { id, cwd: this.cwd, agentPreset: 'standard', origin: undefined, ...extra }
    if (createdAt === null) delete header.createdAt
    else header.createdAt = createdAt
    const host = this
    const session = {
      id,
      header,
      events: [],
      snapshotEvents() {
        return this.events
      },
      append(type, data) {
        return host.event(this, type, data)
      },
    }
    this.sessionsById.set(id, session)
    return session
  }

  makeAgent(sessionId) {
    const host = this
    let selectedModel
    const agent = {
      session: this.sessionsById.get(sessionId),
      model: {
        current: () => selectedModel,
        select: (model) => {
          if (host.modelFailure !== undefined) throw host.modelFailure
          selectedModel = { ...model }
          host.modelSelections.push({ sessionId, model: selectedModel })
        },
      },
      followups: [],
      whenIdle: async () => {},
      followup(message) {
        agent.followups.push(message)
      },
    }
    this.agents.set(sessionId, agent)
    return agent
  }

  // One workspace record shaped like the Host's public Workspace interface:
  // membership is `sessionIds`, and the registry is the only lookup surface.
  makeWorkspace(id, sessionIds = []) {
    const workspace = { id, path: this.cwd, sessionIds }
    this.workspaces.push(workspace)
    return workspace
  }

  emit(session, event) {
    for (const callback of this.listeners['session/event'] ?? []) callback(session, event)
  }

  // `time` mirrors the durable event envelope timestamp the host stamps; the
  // run-time projection folds those spans.
  event(session, type, data, time = Date.now()) {
    const event = { type, seq: session.events.length, time, data }
    session.events.push(event)
    if (type === 'sandbox/mode') this.sandboxModes.set(session.id, data.mode)
    if (type === 'approval/policy') this.approvalPolicies.set(session.id, data.policy)
    this.emit(session, event)
    return event
  }

  async turns(session, from, to) {
    for (let turn = from; turn <= to; turn += 1) {
      this.event(session, 'turn/start', { turn })
      this.event(session, 'user/message', { content: [{ type: 'text', text: `question ${turn}` }] })
      this.event(session, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: `answer ${turn}` }] } })
      this.event(session, 'turn/end', { turn })
      await flush()
    }
  }

  // The plugin's projection view is what the Web client reads; exercise it the
  // way the real registry does (watermark fold then wire view).
  viewOf(session, overrides = {}) {
    const definition = this.projections.get('session-handoff')
    const projected = this.registry.stateOf(session, 'session-handoff')
    return definition.wire.view({ ...projected, ...overrides })
  }

  async send(request) {
    let status = 0
    let payload
    const response = {
      setHeader() {},
      end(value) {
        payload = JSON.parse(String(value))
      },
    }
    Object.defineProperty(response, 'statusCode', { get: () => status, set: (value) => { status = value } })
    await this.handler(request, response)
    return { status, body: payload }
  }

  async post(action, body = {}) {
    const chunks = [Buffer.from(JSON.stringify({ action, ...body }))]
    return this.send({
      method: 'POST',
      url: '/session-handoff/api',
      headers: {},
      async *[Symbol.asyncIterator]() {
        yield* chunks
      },
    })
  }

  get(sessionId) {
    return this.send({
      method: 'GET',
      url: `/session-handoff/api?session=${encodeURIComponent(sessionId)}`,
      headers: {},
    })
  }
}

function instructionFile(followup) {
  const text = followup.content.map((block) => block.text).join('')
  const match = /交接文件写入这个绝对路径：(.+)/.exec(text)
  expect(match).not.toBeNull()
  return match[1].trim()
}

function writeHandoff(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '# handoff\n', 'utf8')
}

// Drive one complete handoff: turns up to the limit, the injected instruction
// turn, the handoff file it asks for, and the transfer turn.
async function handoffOnce(host, session, maxRounds = 10) {
  host.makeAgent(session.id)
  await host.turns(session, 1, maxRounds)
  const followup = host.agents.get(session.id).followups[0]
  const file = instructionFile(followup)
  writeHandoff(file)
  host.event(session, 'turn/start', { turn: maxRounds + 1 })
  host.event(session, 'turn/end', { turn: maxRounds + 1 })
  await flush()
  return file
}

function handoffDirFor(cwd) {
  return path.join(cwd, 'tmp', 'handoff')
}

function handoffFileFor(cwd, sessionId) {
  return path.join(handoffDirFor(cwd), `20261103-000000-${shortId(sessionId)}.md`)
}

function readStateFile(home) {
  return JSON.parse(fs.readFileSync(path.join(home, 'session-handoff.state.json'), 'utf8'))
}

beforeEach(() => {
  tempRoots = []
})

afterEach(() => {
  delete process.env.DSH_PROFILE_DIR
  for (const dir of tempRoots) fs.rmSync(dir, { recursive: true, force: true })
})

function setup(config, { useDefaults = false } = {}) {
  const home = makeTempDir('home')
  const cwd = makeTempDir('cwd')
  process.env.DSH_PROFILE_DIR = home
  const host = new TestHost({ home, cwd })
  if (useDefaults) apply(host.ctx, config)
  else host.load(config)
  return { home, cwd, host }
}

function rejectedTurn(host, session, turn = 1, error = { code: 'session_turn_limit_exceeded', message: 'API session limit reached' }) {
  host.event(session, 'turn/start', { turn })
  return host.event(session, 'turn/end', { turn, reason: { kind: 'error', error } })
}

describe('session handoff', () => {
  test('hands off once and only once when the limit is reached', async () => {
    const { home, cwd, host } = setup({ enabled: true, autoHandoff: true, maxRounds: 10 })
    const session = host.makeSession('session-aaaabbbb-cccc-dddd-eeee-11112222aaaa')
    const agent = host.makeAgent(session.id)

    await host.turns(session, 1, 10)
    expect(agent.followups).toHaveLength(1)
    const file = instructionFile(agent.followups[0])
    expect(file).toContain(cwd)

    writeHandoff(file)
    host.event(session, 'turn/start', { turn: 11 })
    host.event(session, 'user/message', { content: [{ type: 'text', text: '[会话交接] 交接' }] })
    host.event(session, 'assistant/message', { message: { content: [{ type: 'text', text: `交接完成: ${file}` }] } })
    // The Host appends one turn/end per turn; a duplicated observation must not
    // spawn a second continuation.
    host.event(session, 'turn/end', { turn: 11 })
    host.event(session, 'turn/end', { turn: 11 })
    await flush()

    expect(host.creates).toHaveLength(1)
    expect(host.prompts).toHaveLength(1)
    expect(host.prompts[0].sessionId).toBe(host.creates[0].createdId)
    expect(host.viewOf(session).phase).toBe('transferred')

    // An automatic handoff keeps the task moving: the instruction names the
    // limit and the continuation is told to read the file and carry on.
    const instruction = agent.followups[0].content.map((block) => block.text).join('')
    expect(instruction).toContain('已达到轮次上限')
    expect(instruction).toContain('下一步动作')
    const resume = host.prompts[0].content.map((block) => block.text).join('')
    expect(resume).toContain('直接继续执行任务')
    expect(resume).not.toContain('等操作者确认')
    expect(resume).not.toContain('dsh-session:')
    const body = fs.readFileSync(file, 'utf8')
    expect(body).toContain('上一会话：' + session.id)
    expect(body).toContain('引用：dsh-session:')

    // Coming back to the old session later produces further turns; none of them
    // may hand off again.
    await host.turns(session, 12, 13)
    expect(host.creates).toHaveLength(1)

    const stored = readStateFile(home).sessions[session.id]
    expect(stored.phase).toBe('transferred')
    expect(stored.newSessionId).toBe(host.creates[0].createdId)
  })

  test('manual handoff sends a concise task directly to the next agent', async () => {
    const { home, host } = setup({ enabled: true, autoHandoff: true, maxRounds: 10 })
    const session = host.makeSession('session-aaaabbbb-cccc-dddd-eeee-aaaa1111bbbb')
    const agent = host.makeAgent(session.id)

    // The button works well before the limit, so the instruction must not claim
    // the session hit its cap.
    await host.turns(session, 1, 3)
    const requested = await host.post('handoff', { sessionId: session.id })
    expect(requested.status).toBe(200)
    expect(agent.followups).toHaveLength(1)

    const instruction = agent.followups[0].content.map((block) => block.text).join('')
    expect(instruction).toContain('操作者已请求交接')
    expect(instruction).not.toContain('已达到轮次上限')
    // The handoff document stays the only deliverable and must name the next action.
    expect(instruction).toContain('下一步动作')
    expect(instruction).toContain('只回复一行：交接完成')

    const file = instructionFile(agent.followups[0])
    writeHandoff(file)
    host.event(session, 'turn/start', { turn: 4 })
    host.event(session, 'turn/end', { turn: 4 })
    await flush()

    expect(host.creates).toHaveLength(1)
    const resume = host.prompts[0].content.map((block) => block.text).join('')
    expect(resume).toContain('[会话交接/agent]')
    expect(resume).toContain('上一会话：' + session.id)
    expect(resume).toContain('目标：')
    expect(resume).toContain('直接继续执行任务')
    expect(resume).not.toContain('操作者')
    expect(resume).not.toContain('先不要继续')

    // The trigger is durable: a plugin reload must not silently turn this into
    // automatic trigger; both now continue the task without human-facing copy.
    const stored = readStateFile(home).sessions[session.id]
    expect(stored.trigger).toBe('manual')
    expect(stored.handoffTurn).toBe(3)
  })

  test('a reloaded plugin never repeats the handoff (durable state)', async () => {
    const { home, cwd, host } = setup({ enabled: true, autoHandoff: true, maxRounds: 10 })
    const session = host.makeSession('session-aaaabbbb-cccc-dddd-eeee-33334444bbbb')
    const agent = host.makeAgent(session.id)
    await host.turns(session, 1, 10)
    const file = instructionFile(agent.followups[0])
    writeHandoff(file)
    host.event(session, 'turn/start', { turn: 11 })
    host.event(session, 'turn/end', { turn: 11 })
    await flush()
    expect(host.creates).toHaveLength(1)

    // Simulate a plugin reload: same home and live session, fresh in-memory phases.
    const rebooted = new TestHost({ home, cwd }).load({ enabled: true, autoHandoff: true, maxRounds: 10 })
    rebooted.sessionsById.set(session.id, session)
    rebooted.makeAgent(session.id)
    await rebooted.turns(session, 12, 12)
    expect(rebooted.creates).toHaveLength(0)
    expect(rebooted.viewOf(session).phase).toBe('transferred')
    expect(rebooted.viewOf(session).newSessionId).toBe(host.creates[0].createdId)
  })

  test('does not recover a completed handoff from an orphan history archive', async () => {
    const { cwd, host } = setup({ preemptiveHandoff: false, maxRounds: 1 })
    const session = host.makeSession('session-orphan-history-only')
    await host.turns(session, 1, 1)
    const archive = handoffFileFor(cwd, session.id).replace(/[.]md$/, '.history.md')
    writeHandoff(archive)
    const view = host.viewOf(session)
    expect(view.phase).toBe('idle')
    expect(view.handoffFile).toBe('')
  })

  test('recovers the primary handoff when its history archive sorts first', async () => {
    const { cwd, host } = setup({ preemptiveHandoff: false, maxRounds: 1 })
    const session = host.makeSession('session-primary-plus-history')
    await host.turns(session, 1, 1)
    const file = handoffFileFor(cwd, session.id)
    writeHandoff(file.replace(/[.]md$/, '.history.md'))
    writeHandoff(file)
    expect(host.viewOf(session).handoffFile).toBe(file)
  })

  test('recovers a handoff that happened before this plugin copy loaded', async () => {
    const home = makeTempDir('home')
    const cwd = makeTempDir('cwd')
    process.env.DSH_PROFILE_DIR = home
    const host = new TestHost({ home, cwd }).load({ enabled: true, autoHandoff: true, maxRounds: 10 })
    const oldId = 'session-aaaabbbb-cccc-dddd-eeee-55556666cccc'
    const session = host.makeSession(oldId)
    await host.turns(session, 1, 10)
    const file = handoffFileFor(cwd, oldId)
    writeHandoff(file)
    host.event(session, 'turn/start', { turn: 11 })
    host.event(session, 'turn/end', { turn: 11 })

    // No state file on disk and no in-memory phase: only the handoff file and
    // the continuation's resume prompt prove the session was handed off.
    const restarted = new TestHost({ home, cwd }).load({ enabled: true, autoHandoff: true, maxRounds: 10 })
    // An older continuation from a previous, already-replaced handoff must not win
    // over the one whose resume prompt names this handoff file.
    const staleId = 'session-11112222-3333-4444-5555-666677778888aaa1'
    const stale = restarted.makeSession(staleId)
    stale.events.push({ type: 'user/message', data: { content: [{ type: 'text', text: `[会话交接] 这是上一会话 ${oldId} 的交接延续。\n交接文件：${path.join(cwd, 'tmp', 'handoff', 'old.md')}` }] } })
    const continuationId = 'session-99998888-7777-6666-5555-444433332222dddd'
    const continuation = restarted.makeSession(continuationId)
    continuation.events.push({ type: 'user/message', data: { content: [{ type: 'text', text: `[会话交接] 这是上一会话 ${oldId} 的交接延续。\n交接文件：${file}` }] } })
    restarted.sessionsById.set(oldId, session)

    const view = restarted.viewOf(session)
    expect(view.phase).toBe('transferred')
    expect(view.newSessionId).toBe(continuationId)
    restarted.makeAgent(oldId)
    await restarted.turns(session, 12, 12)
    expect(restarted.creates).toHaveLength(0)
    expect(readStateFile(home).sessions[oldId].phase).toBe('transferred')
  })

  test('keeps the selected agent preset for the continuation', async () => {
    const { cwd, host } = setup({ enabled: true, autoHandoff: true, maxRounds: 10 })
    const session = host.makeSession('session-aaaabbbb-cccc-dddd-eeee-77778888eeee')
    host.event(session, 'agent-preset/selected', { agentPreset: 'cordis' })
    const agent = host.makeAgent(session.id)
    await host.turns(session, 1, 10)
    const file = instructionFile(agent.followups[0])
    writeHandoff(file)
    host.event(session, 'turn/start', { turn: 11 })
    host.event(session, 'turn/end', { turn: 11 })
    await flush()
    expect(host.creates).toHaveLength(1)
    expect(host.creates[0].agentPreset).toBe('cordis')
    // An ungrouped session keeps the old behaviour: the continuation starts in
    // the same directory and stays ungrouped.
    expect(host.creates[0].workspaceId).toBeUndefined()
    expect(host.creates[0].cwd).toBe(cwd)
  })

  test('creates the continuation inside the current session workspace', async () => {
    const { host } = setup({ enabled: true, autoHandoff: true, maxRounds: 10 })
    const session = host.makeSession('session-aaaabbbb-cccc-dddd-eeee-123412341234')
    const workspace = host.makeWorkspace('workspace-1', [session.id])
    const agent = host.makeAgent(session.id)
    await host.turns(session, 1, 10)
    const file = instructionFile(agent.followups[0])
    writeHandoff(file)
    host.event(session, 'turn/start', { turn: 11 })
    host.event(session, 'turn/end', { turn: 11 })
    await flush()

    expect(host.creates).toHaveLength(1)
    // workspaceId and cwd are mutually exclusive for session.create; directory
    // inheritance runs through workingDirectory.set after creation.
    expect(host.creates[0].workspaceId).toBe(workspace.id)
    expect(host.creates[0].cwd).toBeUndefined()
    expect(host.prompts[0].sessionId).toBe(host.creates[0].createdId)
  })

  test('falls back to the working directory when the workspace disappears', async () => {
    const { cwd, host } = setup({ enabled: true, autoHandoff: true, maxRounds: 10 })
    const session = host.makeSession('session-aaaabbbb-cccc-dddd-eeee-432143214321')
    host.makeWorkspace('workspace-gone', [session.id])
    // The Host refuses the workspace before creating anything, so the retry is
    // the only Session that exists afterwards.
    host.createFailure = { code: 'workspace/not-found', message: 'workspace "workspace-gone" not found' }
    const agent = host.makeAgent(session.id)
    await host.turns(session, 1, 10)
    const file = instructionFile(agent.followups[0])
    writeHandoff(file)
    host.event(session, 'turn/start', { turn: 11 })
    host.event(session, 'turn/end', { turn: 11 })
    await flush()

    expect(host.creates).toHaveLength(1)
    expect(host.creates[0].workspaceId).toBeUndefined()
    expect(host.creates[0].cwd).toBe(cwd)
    expect(host.prompts).toHaveLength(1)
  })

  test('names the continuation from the source title and chain depth', async () => {
    const { host } = setup({ enabled: true, autoHandoff: true, maxRounds: 10 })
    const session = host.makeSession('session-aaaabbbb-cccc-dddd-eeee-a1b2c3d4e5f6')
    host.event(session, 'session/title', { title: '修复登录问题', messageSeqs: [], source: { kind: 'user' } })

    await handoffOnce(host, session)

    expect(host.renames).toEqual([{ sessionId: host.creates[0].createdId, title: '修复登录问题 第1次交接' }])
  })

  test('continues the handoff chain on the next session', async () => {
    const { host } = setup({ enabled: true, autoHandoff: true, maxRounds: 10 })
    const session = host.makeSession('session-aaaabbbb-cccc-dddd-eeee-b1c2d3e4f5a6')
    host.event(session, 'session/title', { title: '修复登录问题', messageSeqs: [], source: { kind: 'user' } })
    await handoffOnce(host, session)

    // The continuation carries the generated title; its next handoff must strip
    // the marker and advance the depth instead of nesting suffixes.
    const continuation = host.makeSession(host.creates[0].createdId)
    host.event(continuation, 'session/title', {
      title: host.renames[0].title,
      messageSeqs: [],
      source: { kind: 'user' },
    })
    await handoffOnce(host, continuation)

    expect(host.creates).toHaveLength(2)
    expect(host.renames[1]).toEqual({ sessionId: host.creates[1].createdId, title: '修复登录问题 第2次交接' })
  })

  test('falls back to a placeholder base when the source has no title', async () => {
    const { host } = setup({ enabled: true, autoHandoff: true, maxRounds: 10 })
    const session = host.makeSession('session-aaaabbbb-cccc-dddd-eeee-99887766aabb')

    await handoffOnce(host, session)

    expect(host.renames).toHaveLength(1)
    expect(host.renames[0].title).toMatch(/^会话 [A-Za-z0-9]{8} 第1次交接$/)
  })

  test('keeps the chain marker inside the title byte budget', async () => {
    const { host } = setup({ enabled: true, autoHandoff: true, maxRounds: 10 })
    const session = host.makeSession('session-aaaabbbb-cccc-dddd-eeee-ffeeddccbbaa')
    host.event(session, 'session/title', {
      title: '很长的标题'.repeat(30),
      messageSeqs: [],
      source: { kind: 'user' },
    })

    await handoffOnce(host, session)

    const title = host.renames[0].title
    expect(Buffer.byteLength(title, 'utf8')).toBeLessThanOrEqual(80)
    expect(title.endsWith(' 第1次交接')).toBe(true)
  })

  test('keeps a failed naming step retryable before prompting the continuation', async () => {
    const { host } = setup({ enabled: true, autoHandoff: true, maxRounds: 10 })
    const session = host.makeSession('session-aaaabbbb-cccc-dddd-eeee-0f1e2d3c4b5a')
    host.renameFailure = new Error('title service unavailable')

    await handoffOnce(host, session)

    expect(host.logs.some((line) => line.includes('title service unavailable'))).toBe(true)
    expect(host.creates).toHaveLength(1)
    expect(host.prompts).toHaveLength(0)
    expect(host.viewOf(session).phase).toBe('failed')

    host.renameFailure = undefined
    const retry = await host.post('handoff', { sessionId: session.id })
    expect(retry.status).toBe(200)
    await flush()
    expect(host.creates).toHaveLength(1)
    expect(host.renames).toHaveLength(1)
    expect(host.prompts).toHaveLength(1)
    expect(host.viewOf(session).phase).toBe('transferred')
  })

  test('projects the session start time for the status clock', async () => {
    const { host } = setup({ enabled: true, autoHandoff: true, maxRounds: 10 })
    const createdAt = 1_700_000_123_456
    const session = host.makeSession('session-aaaabbbb-cccc-dddd-eeee-aaaabbbbcccc', { createdAt })

    // The projection state owns the start time: its shape change must bump the
    // version, or a cached row written before the field existed would be served
    // as current.
    expect(host.projections.get('session-handoff').stateVersion).toBe(3)
    expect(host.viewOf(session).startedAt).toBe(createdAt)
    await host.turns(session, 1, 2)
    expect(host.viewOf(session).startedAt).toBe(createdAt)
    expect(host.viewOf(session).turns).toBe(2)

    // The read-only probe keeps its existing contract and exposes the same
    // value to every consumer.
    const probe = await host.get(session.id)
    expect(probe.status).toBe(200)
    expect(probe.body.startedAt).toBe(createdAt)
    expect(probe.body.guard.startedAt).toBe(createdAt)
    expect(probe.body.turns).toBe(2)
    expect(probe.body.guard.turns).toBe(2)
    expect(probe.body.guard.phase).toBe('idle')
    expect(probe.body.runMs).toBe(host.viewOf(session).runMs)
    expect(probe.body.guard.runMs).toBe(host.viewOf(session).runMs)
    expect(probe.body.runStartedAt).toBe(0)
    expect(probe.body.guard.runStartedAt).toBe(0)
    expect(probe.body.lastTurnEndedAt).toBe(host.viewOf(session).lastTurnEndedAt)
    expect(probe.body.guard.lastTurnEndedAt).toBe(host.viewOf(session).lastTurnEndedAt)
    expect(probe.body.lastTurnEndedAt).toBeGreaterThan(0)

    // With the session no longer live, only the persisted projection state can
    // answer: this fails if init never stores the creation time.
    host.sessionsById.delete(session.id)
    expect(host.viewOf(session).startedAt).toBe(createdAt)
  })

  test('sums turn run time and ignores idle gaps', () => {
    const { host } = setup({ enabled: true, autoHandoff: true, maxRounds: 50 })
    const session = host.makeSession('session-aaaabbbb-cccc-dddd-eeee-aaaabbbbdddd', { createdAt: 1_700_000_000_000 })
    const base = 1_700_000_000_000

    // The open turn is exposed by its start; only a closed turn contributes.
    host.event(session, 'turn/start', { turn: 1 }, base)
    expect(host.viewOf(session).runMs).toBe(0)
    expect(host.viewOf(session).runStartedAt).toBe(base)
    expect(host.viewOf(session).lastTurnEndedAt).toBe(0)
    host.event(session, 'turn/end', { turn: 1 }, base + 1_500)
    expect(host.viewOf(session).runMs).toBe(1_500)
    expect(host.viewOf(session).runStartedAt).toBe(0)
    expect(host.viewOf(session).lastTurnEndedAt).toBe(base + 1_500)

    // A one-hour idle gap between turns is not billed.
    host.event(session, 'turn/start', { turn: 2 }, base + 3_600_000)
    expect(host.viewOf(session).runMs).toBe(1_500)
    expect(host.viewOf(session).lastTurnEndedAt).toBe(base + 1_500)
    host.event(session, 'turn/end', { turn: 2 }, base + 3_600_000 + 2_500)
    expect(host.viewOf(session).runMs).toBe(4_000)
    expect(host.viewOf(session).lastTurnEndedAt).toBe(base + 3_600_000 + 2_500)

    // A duplicated `turn/end` never counts the same span twice.
    host.event(session, 'turn/end', { turn: 2 }, base + 3_600_000 + 2_500)
    expect(host.viewOf(session).runMs).toBe(4_000)
    expect(host.viewOf(session).lastTurnEndedAt).toBe(base + 3_600_000 + 2_500)

    // A turn that never ended (crash/abort) is dropped instead of being
    // stretched until the next task starts.
    host.event(session, 'turn/start', { turn: 3 }, base + 7_200_000)
    host.event(session, 'turn/start', { turn: 4 }, base + 7_200_000 + 800)
    expect(host.viewOf(session).runMs).toBe(4_000)
    expect(host.viewOf(session).runStartedAt).toBe(base + 7_200_000 + 800)
    expect(host.viewOf(session).lastTurnEndedAt).toBe(base + 3_600_000 + 2_500)
    expect(host.viewOf(session).turns).toBe(4)
  })

  test('reports no start time for a legacy session header', async () => {
    const { host } = setup({ enabled: true, autoHandoff: true, maxRounds: 10 })
    const session = host.makeSession('session-aaaabbbb-cccc-dddd-eeee-ddddeeeeffff', { createdAt: null })

    expect(session.header.createdAt).toBeUndefined()
    expect(host.viewOf(session).startedAt).toBe(0)
    const probe = await host.get(session.id)
    expect(probe.status).toBe(200)
    expect(probe.body.startedAt).toBe(0)
  })

  test('refuses a second handoff request while a transfer is pending', async () => {
    const { host } = setup({ enabled: true, autoHandoff: true, maxRounds: 10 })
    const session = host.makeSession('session-aaaabbbb-cccc-dddd-eeee-99990000ffff')
    const agent = host.makeAgent(session.id)
    await host.turns(session, 1, 5)
    const first = await host.post('handoff', { sessionId: session.id })
    expect(first.status).toBe(200)
    expect(agent.followups).toHaveLength(1)
    const second = await host.post('handoff', { sessionId: session.id })
    expect(second.status).toBe(409)
    expect(agent.followups).toHaveLength(1)
  })
})


describe('API session turn limit handoff', () => {
  test('defaults to 100 rounds and waits for an actual API rejection', async () => {
    const { host } = setup(undefined, { useDefaults: true })
    const settings = await host.send({ method: 'GET', url: '/session-handoff/api', headers: {} })
    expect(settings.body.settings.maxRounds).toBe(100)
    expect(settings.body.settings.preemptiveHandoff).toBe(false)
    const session = host.makeSession('session-default-policy')
    const agent = host.makeAgent(session.id)
    host.event(session, 'turn/start', { turn: 100 })
    host.event(session, 'turn/end', { turn: 100 })
    await flush()
    expect(agent.followups).toHaveLength(0)
    expect(host.creates).toHaveLength(0)
    expect(host.viewOf(session).phase).toBe('idle')
  })

  test('does not preempt at or beyond an explicitly configured MAX threshold', async () => {
    const { host } = setup({ maxRounds: 2, preemptiveHandoff: false })
    const session = host.makeSession('session-threshold-disabled')
    const agent = host.makeAgent(session.id)
    await host.turns(session, 1, 3)
    expect(agent.followups).toHaveLength(0)
    expect(host.creates).toHaveLength(0)
    expect(host.viewOf(session).phase).toBe('idle')
  })

  test('persists the preemptive setting and applies it only when explicitly enabled', async () => {
    const { host } = setup({ maxRounds: 2, preemptiveHandoff: false })
    const session = host.makeSession('session-threshold-opt-in')
    const agent = host.makeAgent(session.id)
    await host.turns(session, 1, 2)
    const patch = await host.post('settings', { preemptiveHandoff: true })
    expect(patch.status).toBe(200)
    expect(patch.body.settings.preemptiveHandoff).toBe(true)
    await host.turns(session, 3, 3)
    expect(agent.followups).toHaveLength(1)
    expect(host.creates).toHaveLength(0)
  })

  test('writes host fallback history and continues immediately without prompting the rejected agent', async () => {
    const { home, cwd, host } = setup({ preemptiveHandoff: false })
    const session = host.makeSession('session-api-error-direct')
    const agent = host.makeAgent(session.id)
    agent.whenIdle = () => { throw new Error('rejected agent must not receive another turn') }
    host.event(session, 'user/message', { content: [{ type: 'text', text: '修复重启后丢失的会话状态' }] })
    host.event(session, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: '已找到状态持久化入口，下一步补恢复流程。' }] } })
    rejectedTurn(host, session, 2)
    await flush()

    expect(agent.followups).toHaveLength(0)
    expect(host.creates).toHaveLength(1)
    expect(host.creates[0].cwd).toBe(cwd)
    expect(host.prompts).toHaveLength(1)
    expect(host.prompts[0].sessionId).toBe(host.creates[0].createdId)
    const view = host.viewOf(session)
    expect(view.phase).toBe('transferred')
    expect(path.isAbsolute(view.handoffFile)).toBe(true)
    const handoff = fs.readFileSync(view.handoffFile, 'utf8')
    const archiveFile = view.handoffFile.replace(/[.]md$/i, '') + '.history.md'
    const archive = fs.readFileSync(archiveFile, 'utf8')
    expect(handoff).toContain('session_turn_limit_exceeded')
    expect(handoff).toContain('修复重启后丢失的会话状态')
    expect(handoff).toContain('下一步补恢复流程')
    expect(handoff).toContain(archiveFile)
    expect(archive).toContain('修复重启后丢失的会话状态')
    const resume = host.prompts[0].content[0].text
    expect(resume).toContain(view.handoffFile)
    expect(resume).toContain('直接继续执行任务')
    expect(resume).not.toContain('等操作者确认')
    const saved = readStateFile(home).sessions[session.id]
    expect(saved.errorTriggered).toBe(true)
    expect(saved.requestId).toBe(host.prompts[0].requestId)
  })

  test('recognizes an exact error token inside a provider HTTP error message', async () => {
    const { host } = setup({ preemptiveHandoff: false })
    const session = host.makeSession('session-message-only-limit')
    host.makeAgent(session.id)
    rejectedTurn(host, session, 1, { message: '400: {"error":{"code":"session_turn_limit_exceeded"}}' })
    await flush()
    expect(host.creates).toHaveLength(1)
    expect(host.viewOf(session).phase).toBe('transferred')
  })

  test('ignores ordinary 400 errors, near matches, and tokens in user or assistant text', async () => {
    const { host } = setup({ preemptiveHandoff: false })
    const session = host.makeSession('session-no-false-positive')
    const agent = host.makeAgent(session.id)
    host.event(session, 'user/message', { content: [{ type: 'text', text: '请解释 session_turn_limit_exceeded' }] })
    host.event(session, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'session_turn_limit_exceeded' }] } })
    host.event(session, 'tool/result', { content: [{ type: 'text', text: 'session_turn_limit_exceeded' }] })
    const reasons = [
      { kind: 'error', error: { code: 'invalid_request_error', message: '400 Bad Request' } },
      { kind: 'error', error: { code: 'session_turn_limit_exceeded_retry', message: 'limit reached' } },
      { kind: 'error', error: { message: 'prefix_session_turn_limit_exceeded suffix' } },
      { kind: 'error', error: { message: 'session_turn_limit_exceeded_suffix' } },
      { kind: 'error', error: { message: 'SESSION_TURN_LIMIT_EXCEEDED' } },
      { kind: 'stop', error: { code: 'session_turn_limit_exceeded' } },
      { kind: 'cancelled', error: { code: 'session_turn_limit_exceeded' } },
      undefined,
    ]
    for (const [index, reason] of reasons.entries()) {
      host.event(session, 'turn/start', { turn: index + 1 })
      host.event(session, 'turn/end', { turn: index + 1, reason })
    }
    await flush()
    expect(host.creates).toHaveLength(0)
    expect(host.prompts).toHaveLength(0)
    expect(agent.followups).toHaveLength(0)
  })

  for (const setting of ['enabled', 'autoHandoff']) {
    test('honors ' + setting + '=false on a genuine session limit error', async () => {
      const { host } = setup({ preemptiveHandoff: false, [setting]: false })
      const session = host.makeSession('session-disabled-' + setting)
      const agent = host.makeAgent(session.id)
      rejectedTurn(host, session)
      await flush()
      expect(host.creates).toHaveLength(0)
      expect(host.prompts).toHaveLength(0)
      expect(agent.followups).toHaveLength(0)
    })
  }

  test('inherits workspace, current directory, selected preset, model, permissions, and title depth', async () => {
    const { cwd, host } = setup({ preemptiveHandoff: false })
    const session = host.makeSession('session-inherit-settings')
    const source = host.makeAgent(session.id)
    const workspace = host.makeWorkspace('workspace-api-limit', [session.id])
    const currentCwd = path.join(cwd, 'nested-project')
    fs.mkdirSync(currentCwd)
    host.currentDirectories.set(session.id, currentCwd)
    host.event(session, 'agent-preset/selected', { agentPreset: 'cordis' })
    host.event(session, 'session/title', { title: '修复状态恢复 第2次交接' })
    const selectedModel = { provider: 'test-provider', model: 'test-model', reasoningEffort: 'high' }
    source.model.select(selectedModel)
    host.permissionPresetsById.set(session.id, 'read-only')
    rejectedTurn(host, session)
    await flush()

    expect(host.creates).toHaveLength(1)
    const created = host.creates[0]
    const child = host.sessionsById.get(created.createdId)
    const childAgent = host.agents.get(created.createdId)
    expect(created.workspaceId).toBe(workspace.id)
    expect(created.cwd).toBeUndefined()
    expect(workspace.sessionIds).toContain(child.id)
    expect(created.agentPreset).toBe('cordis')
    expect(child.header.agentPreset).toBe('cordis')
    expect(host.services.workingDirectory.get(child)).toBe(currentCwd)
    expect(host.directoryChanges).toEqual([{ sessionId: child.id, cwd: currentCwd }])
    expect(childAgent.model.current()).toEqual(selectedModel)
    expect(host.services.permissionPresets.current(child)).toBe('read-only')
    expect(host.renames).toEqual([{ sessionId: child.id, title: '修复状态恢复 第3次交接' }])
    expect(host.prompts[0].sessionId).toBe(child.id)
    expect(source.followups).toHaveLength(0)
  })

  test('inherits custom sandbox and approval overrides through durable session events', async () => {
    const { host } = setup({ preemptiveHandoff: false })
    const session = host.makeSession('session-custom-permission')
    host.makeAgent(session.id)
    host.permissionPresetsById.set(session.id, 'custom')
    host.sandboxModes.set(session.id, 'danger-full-access')
    host.approvalPolicies.set(session.id, 'never')
    rejectedTurn(host, session)
    await flush()
    const child = host.sessionsById.get(host.creates[0].createdId)
    expect(child.events.filter((event) => ['sandbox/mode', 'approval/policy'].includes(event.type))
      .map((event) => ({ type: event.type, data: event.data }))).toEqual([
      { type: 'sandbox/mode', data: { mode: 'danger-full-access' } },
      { type: 'approval/policy', data: { policy: 'never' } },
    ])
    expect(host.sandboxModes.get(child.id)).toBe('danger-full-access')
    expect(host.approvalPolicies.get(child.id)).toBe('never')
    expect(host.permissionSelections).toHaveLength(0)
    expect(host.prompts).toHaveLength(1)
  })

  test('uses the configured approval policy when a custom source has no override', async () => {
    const { host } = setup({ preemptiveHandoff: false })
    const session = host.makeSession('session-custom-config-policy')
    host.makeAgent(session.id)
    host.permissionPresetsById.set(session.id, 'custom')
    host.sandboxModes.set(session.id, 'read-only')
    host.services.approval.config.policy = 'never'
    rejectedTurn(host, session)
    await flush()
    const child = host.sessionsById.get(host.creates[0].createdId)
    expect(host.sandboxModes.get(child.id)).toBe('read-only')
    expect(host.approvalPolicies.get(child.id)).toBe('never')
  })

  test('deduplicates repeated errors while prompting, after success, and after reload', async (t) => {
    const { home, cwd, host } = setup({ preemptiveHandoff: false })
    const session = host.makeSession('session-deduplicate-errors')
    host.makeAgent(session.id)
    let releasePrompt
    host.promptHook = () => new Promise((resolve) => { releasePrompt = resolve })
    t.after(() => releasePrompt?.())
    const event = rejectedTurn(host, session)
    host.emit(session, event)
    await flush()
    host.emit(session, event)
    await flush()
    expect(host.creates).toHaveLength(1)
    expect(host.prompts).toHaveLength(1)
    releasePrompt()
    await flush()
    host.emit(session, event)
    await flush()
    expect(host.creates).toHaveLength(1)
    expect(host.prompts).toHaveLength(1)

    const rebooted = new TestHost({ home, cwd }).load({ preemptiveHandoff: false })
    rebooted.sessionsById.set(session.id, session)
    rebooted.makeAgent(session.id)
    rebooted.emit(session, event)
    await flush()
    expect(rebooted.creates).toHaveLength(0)
    expect(rebooted.prompts).toHaveLength(0)
    expect(rebooted.viewOf(session).phase).toBe('transferred')
  })

  for (const retry of ['error replay', 'manual handoff', 'plugin reload']) {
    test('reuses the continuation and requestId after prompt failure via ' + retry, async () => {
      const { home, cwd, host } = setup({ preemptiveHandoff: false })
      const session = host.makeSession('session-prompt-failure-' + retry.replaceAll(' ', '-'))
      const agent = host.makeAgent(session.id)
      host.promptFailure = new Error('temporary prompt failure')
      const event = rejectedTurn(host, session)
      await flush()
      expect(host.creates).toHaveLength(1)
      expect(host.prompts).toHaveLength(1)
      expect(host.viewOf(session).phase).toBe('failed')
      const first = host.prompts[0]
      const stored = readStateFile(home).sessions[session.id]
      expect(stored.newSessionId).toBe(first.sessionId)
      expect(stored.requestId).toBe(first.requestId)
      expect(first.requestId.length).toBeGreaterThan(0)
      host.promptFailure = undefined
      let active = host
      if (retry === 'plugin reload') {
        active = new TestHost({ home, cwd }).load({ preemptiveHandoff: false })
        active.sessionsById = host.sessionsById
        active.agents = host.agents
        active.emit(session, event)
      } else if (retry === 'manual handoff') {
        expect((await active.post('handoff', { sessionId: session.id })).status).toBe(200)
      } else active.emit(session, event)
      await flush()
      const resumed = active.prompts.at(-1)
      expect(resumed.sessionId).toBe(first.sessionId)
      expect(resumed.requestId).toBe(first.requestId)
      expect(host.creates).toHaveLength(1)
      if (active !== host) expect(active.creates).toHaveLength(0)
      else expect(host.prompts).toHaveLength(2)
      expect(active.viewOf(session).phase).toBe('transferred')
      expect(agent.followups).toHaveLength(0)
    })
  }

  test('does not prompt with partial inherited settings and retries the same child', async () => {
    const { host } = setup({ preemptiveHandoff: false })
    const session = host.makeSession('session-model-inheritance-failure')
    const source = host.makeAgent(session.id)
    const model = { provider: 'test-provider', model: 'test-model' }
    source.model.select(model)
    host.modelFailure = new Error('temporary model selection failure')
    const event = rejectedTurn(host, session)
    await flush()
    expect(host.creates).toHaveLength(1)
    expect(host.prompts).toHaveLength(0)
    expect(host.viewOf(session).phase).toBe('failed')
    host.modelFailure = undefined
    host.emit(session, event)
    await flush()
    expect(host.creates).toHaveLength(1)
    expect(host.agents.get(host.creates[0].createdId).model.current()).toEqual(model)
    expect(host.prompts).toHaveLength(1)
    expect(host.viewOf(session).phase).toBe('transferred')
  })

  test('does not create a continuation until fallback history is fully written', async () => {
    const { cwd, host } = setup({ preemptiveHandoff: false })
    const session = host.makeSession('session-fallback-write-failure')
    const agent = host.makeAgent(session.id)
    const blocked = path.join(cwd, 'tmp')
    fs.writeFileSync(blocked, 'a file blocks the handoff directory', 'utf8')
    const event = rejectedTurn(host, session)
    await flush()
    expect(host.viewOf(session).phase).toBe('failed')
    expect(host.creates).toHaveLength(0)
    expect(host.createRequests).toHaveLength(0)
    expect(host.prompts).toHaveLength(0)
    expect(agent.followups).toHaveLength(0)
    fs.unlinkSync(blocked)
    host.emit(session, event)
    await flush()
    expect(host.creates).toHaveLength(1)
    expect(host.viewOf(session).phase).toBe('transferred')
  })

  test('stops a continuation rejected before its first assistant reply from spawning a loop', async () => {
    const { host } = setup({ preemptiveHandoff: false })
    const session = host.makeSession('session-parent-loop-guard')
    host.makeAgent(session.id)
    rejectedTurn(host, session)
    await flush()
    const child = host.sessionsById.get(host.creates[0].createdId)
    const event = rejectedTurn(host, child)
    await flush()
    host.emit(child, event)
    await flush()
    expect(host.creates).toHaveLength(1)
    expect(host.prompts).toHaveLength(1)
    expect(host.agents.get(child.id).followups).toHaveLength(0)
    expect(host.viewOf(child).phase).toBe('failed')
    expect(host.viewOf(child).note).toContain('再次被限额拒绝')
  })

  test('allows a productive continuation to hand off again with the next title depth', async () => {
    const { host } = setup({ preemptiveHandoff: false })
    const session = host.makeSession('session-productive-chain')
    host.makeAgent(session.id)
    host.event(session, 'session/title', { title: '完成恢复流程' })
    rejectedTurn(host, session)
    await flush()
    const child = host.sessionsById.get(host.creates[0].createdId)
    await host.turns(child, 1, 1)
    rejectedTurn(host, child, 2)
    await flush()
    expect(host.creates).toHaveLength(2)
    expect(host.renames.at(-1).title).toBe('完成恢复流程 第2次交接')
  })

  test('ignores a subagent session limit error', async () => {
    const { host } = setup({ preemptiveHandoff: false })
    const session = host.makeSession('session-subagent-limit', { origin: 'subagent' })
    const agent = host.makeAgent(session.id)
    rejectedTurn(host, session)
    await flush()
    expect(host.creates).toHaveLength(0)
    expect(host.prompts).toHaveLength(0)
    expect(agent.followups).toHaveLength(0)
  })
})

describe('agent-to-agent target and source contract', () => {
  test('passes the live goal and source id to the child, keeping its canonical URI in the file', async () => {
    const { host } = setup({ preemptiveHandoff: false })
    const id = 'session-f2450009-cd39-4e6b-b120-2452e711f9e1'
    const session = host.makeSession(id)
    const agent = host.makeAgent(id)
    host.services.goals = { get: sourceAgent => {
      expect(sourceAgent).toBe(agent)
      return { goal: { phase: 'active', objective: '补齐来源深链接，精简为接手agent任务，完成热更新，继续处理 dsh-session:InNlc3Npb24tcmVsYXRlZCI 中的任务' } }
    } }
    host.event(session, 'user/message', { content: [{ type: 'text', text: '较早的旧目标' }] })
    rejectedTurn(host, session)
    await flush()
    expect(host.prompts).toHaveLength(1)
    const prompt = host.prompts[0].content[0].text
    expect(prompt).toContain('上一会话：' + id)
    expect(prompt).toContain('目标：补齐来源深链接，精简为接手agent任务，完成热更新')
    expect(prompt).toContain('继续处理 session-related 中的任务')
    expect(prompt).not.toContain('dsh-session:')
    const file = host.viewOf(session).handoffFile
    const body = fs.readFileSync(file, 'utf8')
    const uri = body.split('\n').find(line => line.startsWith('引用：')).slice(3)
    expect(JSON.parse(Buffer.from(uri.slice(12), 'base64url').toString('utf8'))).toBe(id)
    expect(body).toContain('目标：补齐来源深链接，精简为接手agent任务，完成热更新')
    expect(body).toContain('继续处理 dsh-session:InNlc3Npb24tcmVsYXRlZCI 中的任务')
  })
})

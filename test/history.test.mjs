import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, test } from 'node:test'
import { expect } from './expect.mjs'
import { isRejectedContinuation, isSessionTurnLimit, visibleMessages, writeHandoffHistory } from '../history.js'

const roots = []
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] })
const assistant = (text) => ({ role: 'assistant', content: [{ type: 'text', text }] })

function handoffSource(source) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-history-'))
  roots.push(root)
  const file = path.join(root, 'nested', 'handoff.md')
  const session = Array.isArray(source)
    ? { id: 'session-history-source', deriveMessages: () => source }
    : source
  writeHandoffHistory(session, file, { cwd: root, title: '恢复工作', reason: 'session_turn_limit_exceeded' })
  return {
    file,
    body: fs.readFileSync(file, 'utf8'),
    archive: fs.readFileSync(file.replace(/[.]md$/i, '') + '.history.md', 'utf8'),
  }
}

describe('session limit error recognition', () => {
  const accepted = [
    { error: { code: 'session_turn_limit_exceeded' } },
    { error: { message: 'session_turn_limit_exceeded' } },
    { error: { message: '400: {"code":"session_turn_limit_exceeded"}' } },
    { error: { message: 'API error (session_turn_limit_exceeded): start a new session' } },
  ]
  for (const [index, reason] of accepted.entries()) {
    test('accepts the exact error code or message token ' + (index + 1), () => {
      expect(isSessionTurnLimit({ kind: 'error', ...reason })).toBe(true)
    })
  }
  const rejected = [
    undefined,
    null,
    { kind: 'error' },
    { kind: 'error', error: { code: 'invalid_request_error', message: '400 Bad Request' } },
    { kind: 'error', error: { code: 'session_turn_limit_exceeded_retry' } },
    { kind: 'error', error: { message: 'prefix_session_turn_limit_exceeded' } },
    { kind: 'error', error: { message: 'session_turn_limit_exceeded_suffix' } },
    { kind: 'error', error: { message: 'asession_turn_limit_exceeded' } },
    { kind: 'error', error: { message: 'session_turn_limit_exceeded1' } },
    { kind: 'error', error: { message: 'SESSION_TURN_LIMIT_EXCEEDED' } },
    { kind: 'stop', error: { code: 'session_turn_limit_exceeded' } },
    { error: { code: 'session_turn_limit_exceeded' } },
  ]
  for (const [index, reason] of rejected.entries()) {
    test('rejects a non-error reason or a non-exact token ' + (index + 1), () => {
      expect(isSessionTurnLimit(reason)).toBe(false)
    })
  }
})

describe('host fallback history', () => {
  test('uses effective messages after compaction or editing rather than the raw event log', () => {
    const effective = [user('用户更新后的目标'), assistant('压缩后的有效进度')]
    const session = {
      deriveMessages: () => effective,
      snapshotEvents() { throw new Error('raw transcript must not be used when effective messages exist') },
    }
    expect(visibleMessages(session)).toEqual(effective)
  })

  test('supports user, assistant, and tool text from legacy session event logs', () => {
    const messages = [user('原始目标'), assistant('当前进度'), { role: 'tool', content: [{ type: 'text', text: '构建已完成' }] }]
    const session = {
      snapshotEvents: () => [
        { type: 'turn/start', data: { turn: 1 } },
        { type: 'user/message', data: { content: messages[0].content } },
        { type: 'assistant/message', data: { message: messages[1] } },
        { type: 'tool/result', data: { result: { content: messages[2].content } } },
        { type: 'turn/end', data: { turn: 1 } },
      ],
    }
    expect(visibleMessages(session)).toEqual(messages)
  })

  test('preserves the original goal, recent directions, and complete visible history', () => {
    const original = '完成状态恢复流程：' + '保留原始要求。'.repeat(1_500)
    const messages = [user(original), assistant('较早的检查结论')]
    for (let step = 1; step <= 8; step += 1) {
      messages.push(user('阶段指示 ' + step), assistant('已完成阶段 ' + step))
    }
    messages.push(user('接下来处理并发恢复'), assistant('已找到并发冲突，下一步增加串行恢复'))
    const { file, body, archive } = handoffSource(messages)
    expect(body).toContain('完成状态恢复流程：')
    expect(body).toContain('接下来处理并发恢复')
    expect(body).toContain('下一步增加串行恢复')
    expect(body).toContain(file.replace(/[.]md$/i, '') + '.history.md')
    expect(archive).toContain(original)
    expect(archive).toContain('较早的检查结论')
    expect(archive).toContain('阶段指示 4')
    expect(body.length < 8000).toBe(true)
  })

  test('writes visible text while excluding hidden thinking and non-text blocks', () => {
    const messages = [user('读取有效文本'), {
      role: 'assistant',
      content: [
        { type: 'text', text: '可见的进度说明' },
        { type: 'thinking', thinking: 'hidden-thinking-marker' },
        { type: 'image', url: 'non-text-image-marker' },
      ],
    }, { role: 'tool', content: '工具的字符串结果' }]
    const { body, archive } = handoffSource(messages)
    expect(body).toContain('可见的进度说明')
    expect(archive).toContain('工具的字符串结果')
    expect(archive).not.toContain('hidden-thinking-marker')
    expect(archive).not.toContain('non-text-image-marker')
    expect(body).toContain('不重复询问')
  })
})

describe('tool context and handoff reference history', () => {
  test('preserves tool names, arguments, both call identifiers, and each result association', () => {
    const editArgs = '{"file_path":"src/workflow.ts","old_string":"pending","new_string":"complete"}'
    const testArgs = { command: 'node --test test/workflow.test.mjs', workdir: '/workspace/project' }
    const messages = [user('修复恢复流程，并验证结果'), {
      role: 'assistant',
      content: [
        { type: 'tool-call', name: 'edit', callId: 'call-edit-17', arguments: editArgs },
        { type: 'tool-call', name: 'pwsh', id: 'call-test-18', arguments: testArgs },
      ],
    }, {
      role: 'tool', toolCallId: 'call-edit-17',
      content: [{ type: 'text', text: 'Updated src/workflow.ts' }],
    }, {
      role: 'tool', toolCallId: 'call-test-18',
      content: [{ type: 'text', text: '4 tests passed; 0 failed' }],
    }]
    const { archive } = handoffSource(messages)
    expect(archive).toContain('[工具调用] edit · callId=call-edit-17')
    expect(archive).toContain(editArgs)
    expect(archive).toContain('[工具调用] pwsh · callId=call-test-18')
    expect(archive).toContain('node --test test/workflow.test.mjs')
    expect(archive).toContain('/workspace/project')
    const sections = archive.split(/^## 消息 /m).slice(1)
    const editResult = sections.find(section => section.includes('Updated src/workflow.ts'))
    const testResult = sections.find(section => section.includes('4 tests passed; 0 failed'))
    expect(editResult).toContain('call-edit-17')
    expect(editResult).not.toContain('call-test-18')
    expect(testResult).toContain('call-test-18')
    expect(testResult).not.toContain('call-edit-17')
  })

  test('keeps visible tool context without exposing thinking mixed into the same message', () => {
    const { body, archive } = handoffSource([user('继续完成修改'), {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'private-plan-marker', signature: 'private-signature-marker' },
        { type: 'text', text: '先核对已有修改，再执行必要检查。' },
        { type: 'tool-call', name: 'read', callId: 'call-visible-read', arguments: '{"file_path":"src/recovery.ts"}' },
        { type: 'image', data: 'nontext-payload-marker' },
      ],
    }, {
      role: 'tool', toolCallId: 'call-visible-read',
      content: [{ type: 'text', text: 'export function recover() { return true }' }],
    }])
    expect(archive).toContain('[工具调用] read · callId=call-visible-read')
    expect(archive).toContain('src/recovery.ts')
    expect(archive).toContain('export function recover() { return true }')
    for (const document of [body, archive]) {
      expect(document).toContain('先核对已有修改，再执行必要检查。')
      expect(document).not.toContain('private-plan-marker')
      expect(document).not.toContain('private-signature-marker')
      expect(document).not.toContain('nontext-payload-marker')
    }
  })

  test('archives real legacy tool result messages and their source call association', () => {
    const session = {
      id: 'session-legacy-tool-message',
      snapshotEvents: () => [
        { type: 'user/message', data: { content: user('检查旧会话事件').content } },
        { type: 'assistant/message', data: { message: {
          role: 'assistant', content: [{
            type: 'tool-call', name: 'read', callId: 'call-legacy-read',
            arguments: '{"file_path":"src/legacy-state.ts"}',
          }],
        } } },
        { type: 'tool/result', data: {
          source: { callId: 'stale-envelope-id' },
          content: [{ type: 'text', text: 'stale-envelope-result' }],
          message: {
            role: 'tool', source: { callId: 'call-legacy-read' }, isError: true,
            content: [{ type: 'text', text: 'legacy source: restorePending = true' }],
          },
        } },
        { type: 'tool/result', data: {
          source: { callId: 'call-older-result' }, isError: false,
          result: { content: [{ type: 'text', text: 'older fallback result' }] },
        } },
      ],
    }
    const { archive } = handoffSource(session)
    expect(archive).toContain('src/legacy-state.ts')
    expect(archive).toContain('legacy source: restorePending = true')
    const result = archive.split(/^## 消息 /m).find(section => section.includes('legacy source: restorePending = true'))
    expect(result).toContain('[工具结果] callId=call-legacy-read · isError=true')
    expect(result).toContain('tool')
    expect(archive).not.toContain('stale-envelope-id')
    expect(archive).not.toContain('stale-envelope-result')
    expect(archive).toContain('[工具结果] callId=call-older-result · isError=false')
    expect(archive).toContain('older fallback result')
  })

  test('keeps the preceding handoff path in the second handoff primary document', () => {
    const previous = handoffSource([user('完成两阶段恢复，并保留已验证的结论'), assistant('已完成第一阶段恢复。')])
    const previousArchive = previous.file.replace(/[.]md$/i, '') + '.history.md'
    const current = handoffSource([
      user('[会话交接] 这是上一会话 session-original 的交接延续。\n交接文件：' + previous.file + '\n完整记录：' + previousArchive),
      assistant('已读取上次交接，目前正在补第二阶段检查。'),
      user('继续执行第二阶段，不要重复第一阶段。'),
    ])
    expect(current.body).toContain(previous.file)
    expect(current.body).toContain(previousArchive)
    expect(current.body).toContain('继续执行第二阶段，不要重复第一阶段。')
    expect(current.archive).toContain(previous.file)
    expect(current.archive).toContain('已读取上次交接，目前正在补第二阶段检查。')
  })
})

describe('rejected continuation loop guard', () => {
  const resume = user('[会话交接] 这是上一会话 session-origin 的交接延续。\n交接文件：handoff.md')

  test('stops an immediately rejected continuation, including one with only tool output', () => {
    expect(isRejectedContinuation({ deriveMessages: () => [resume] })).toBe(true)
    expect(isRejectedContinuation({ deriveMessages: () => [resume, { role: 'tool', content: [] }] })).toBe(true)
    expect(isRejectedContinuation({ deriveMessages: () => [resume, { role: 'assistant', content: [] }] })).toBe(true)
  })

  test('permits a normal session and a continuation that already produced an assistant reply', () => {
    expect(isRejectedContinuation({ deriveMessages: () => [user('正常用户任务')] })).toBe(false)
    expect(isRejectedContinuation({ deriveMessages: () => [resume, assistant('已开始执行下一步')] })).toBe(false)
  })
})

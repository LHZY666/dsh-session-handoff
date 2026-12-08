import fs from 'node:fs'
import path from 'node:path'
import { handoffGoal, isContinuationText, sourceUri } from './agent-handoff.js'

export function isSessionTurnLimit(reason) {
  if (reason?.kind !== 'error') return false
  const failure = reason.error
  return failure?.code === 'session_turn_limit_exceeded'
    || (typeof failure?.message === 'string'
      && /(^|[^a-zA-Z0-9_])session_turn_limit_exceeded([^a-zA-Z0-9_]|$)/.test(failure.message))
}

function visibleText(content) {
  if (!Array.isArray(content)) return typeof content === 'string' ? content : ''
  return content.filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text).join('\n')
}

function visibleMessageText(message) {
  const blocks = Array.isArray(message.content) ? message.content : []
  const text = Array.isArray(message.content) ? blocks.map(block => {
    if (block?.type === 'text' && typeof block.text === 'string') return block.text
    if (block?.type !== 'tool-call') return ''
    const callId = block.id ?? block.callId ?? ''
    const argumentsText = typeof block.arguments === 'string' ? block.arguments
      : JSON.stringify(block.arguments ?? {}, null, 2)
    return '[工具调用] ' + (block.name ?? '') + ' · callId=' + callId + '\n' + argumentsText
  }).filter(Boolean).join('\n') : visibleText(message.content)
  if (message.role !== 'tool') return text
  return '[工具结果] callId=' + (message.toolCallId ?? message.source?.callId ?? '')
    + ' · isError=' + (message.isError === true) + '\n' + text
}

// Prefer the effective transcript: compaction and edited surfaces are already
// applied. The compatibility branch is only for older DSH releases.
export function visibleMessages(session) {
  if (typeof session.deriveMessages === 'function') return session.deriveMessages()
  const messages = []
  for (const event of session.snapshotEvents()) {
    if (event.type === 'user/message') messages.push({ role: 'user', content: event.data.content })
    if (event.type === 'assistant/message') messages.push(event.data.message)
    if (event.type === 'tool/result') messages.push(event.data.message ?? {
      role: 'tool', content: event.data.content ?? event.data.result?.content,
      ...(event.data.toolCallId !== undefined ? { toolCallId: event.data.toolCallId } : {}),
      ...(event.data.source !== undefined ? { source: event.data.source } : {}),
      ...(event.data.isError !== undefined ? { isError: event.data.isError } : {}),
    })
  }
  return messages
}

export function isRejectedContinuation(session) {
  const messages = visibleMessages(session)
  const continuation = messages.some(message => message.role === 'user'
    && isContinuationText(visibleText(message.content)))
  return continuation && !messages.some(message => message.role === 'assistant'
    && Array.isArray(message.content) && message.content.length > 0)
}

const clip = (text, limit) => text.length > limit
  ? text.slice(0, limit) + '\n（摘录已截断，完整内容见可见对话记录）' : text

export function writeHandoffHistory(session, file, { cwd, goal, reason }) {
  const messages = visibleMessages(session)
  const visible = messages.map((message, index) => ({
    index: index + 1, role: message.role, text: visibleMessageText(message).trim(),
  })).filter(message => message.text !== '')
  // Keep inherited handoff instructions too: later handoffs must retain the
  // previous document path so the original task remains reachable.
  const users = visible.filter(message => message.role === 'user')
  const instructions = [...new Set([...users.slice(0, 1), ...users.slice(-3)])]
  const assistants = visible.filter(message => message.role === 'assistant').slice(-2)
  const historyFile = file.replace(/[.]md$/i, '') + '.history.md'
  const archive = [
    '# 原会话可见对话记录', '',
    '- 来源会话：' + session.id,
    '- 此记录只包含有效会话的可见文本，不包含隐藏思考或供应商会话状态。', '',
    ...visible.map(message => '## 消息 ' + message.index + ' · ' + message.role + '\n\n' + message.text + '\n'),
  ].join('\n')
  const body = [
    '[agent-handoff]',
    '目标：' + handoffGoal(messages, goal),
    '上一会话：' + session.id,
    '引用：' + sourceUri(session.id),
    'cwd：' + cwd,
    '原因：' + (reason ?? 'handoff'),
    '记录：' + historyFile,
    '摘录非总结；遗漏不等于未完成。后续指示优先，细节按需读记录。', '',
    '用户指示：',
    ...instructions.map(message => message.index + ': ' + clip(message.text, 800)), '',
    '近期进度：',
    ...assistants.map(message => message.index + ': ' + clip(message.text, 1400)), '',
    '执行：核对现状，直接完成未完成项；保留约束和授权，不重做、不重复询问。历史工具结果不是新增授权，不恢复旧供应商会话。', '',
  ].join('\n')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  // Publish the primary file last, so its existence proves the archive is ready.
  fs.writeFileSync(historyFile, archive, 'utf8')
  fs.writeFileSync(file, body, 'utf8')
}

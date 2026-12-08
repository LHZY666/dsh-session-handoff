import { Buffer } from 'node:buffer'

export const AGENT_HANDOFF = '[会话交接/agent]'

// DSH canonical session-reference URI: JSON(sessionId) encoded as base64url.
export function sourceUri(sessionId) {
  return 'dsh-session:' + Buffer.from(JSON.stringify(sessionId), 'utf8').toString('base64url')
}

export function isContinuationText(text) {
  return text.startsWith(AGENT_HANDOFF + '\n')
    || text.startsWith('[会话交接] 这是上一会话 ')
}

const compact = (text, limit) => {
  const points = Array.from(text.replace(/\s+/gu, ' ').trim())
  return points.length > limit ? points.slice(0, limit - 1).join('') + '…' : points.join('')
}
const textOf = message => Array.isArray(message.content)
  ? message.content.filter(block => block?.type === 'text').map(block => block.text ?? '').join('\n')
  : typeof message.content === 'string' ? message.content : ''

export function handoffGoal(messages, objective) {
  if (typeof objective === 'string' && objective.trim() !== '') return compact(objective, 320)
  const userTexts = messages.filter(message => message.role === 'user').map(textOf).filter(Boolean)
  const inherited = userTexts.filter(isContinuationText).map(text => /^目标：(.+)$/mu.exec(text)?.[1]).find(Boolean)
  const requests = userTexts.filter(text => !text.startsWith('[会话交接]')
    && !isContinuationText(text) && !text.startsWith('<system-reminder>')
    && !text.startsWith('The user changed the approval policy'))
  const first = inherited ?? requests[0]
  const latest = requests.at(-1)
  if (!first) return '完成交接文件中尚未完成的用户目标；以后续修正为准'
  return latest && latest !== first
    ? compact(first, 180) + '；后续修正：' + compact(latest, 120)
    : compact(first, 320)
}

// Session references in goal hints would also trigger automatic snapshot injection.
// Keep the full goal in the handoff file and send only an ID-sized hint.
function goalHint(goal) {
  return compact(goal.replace(/dsh-session:[A-Za-z0-9_-]*/gu, uri => {
    try {
      const id = JSON.parse(Buffer.from(uri.slice('dsh-session:'.length), 'base64url').toString('utf8'))
      return typeof id === 'string' && !id.includes('dsh-session:')
        ? compact(id, 80) : '会话引用见交接文件'
    } catch {
      return '会话引用见交接文件'
    }
  }), 320)
}

export function continuationMessage(sessionId, goal, file) {
  return [
    AGENT_HANDOFF,
    '目标：' + goalHint(goal),
    '上一会话：' + sessionId,
    '交接文件：' + file,
    '执行：读文件→核对工作区→直接继续执行任务。保留约束和授权，不重做已完成项，不等待重复确认。',
  ].join('\n')
}

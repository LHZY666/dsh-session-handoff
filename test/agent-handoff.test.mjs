import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { AGENT_HANDOFF, continuationMessage, handoffGoal, isContinuationText, sourceUri } from '../agent-handoff.js'
const user = text => ({ role: 'user', content: [{ type: 'text', text }] })

describe('concise agent handoff', () => {
  test('sends the actual preceding id without auto-expanding a session snapshot', () => {
    for (const id of ['session-f2450009-cd39-4e6b-b120-2452e711f9e1', 'session-second-source']) {
      const prompt = continuationMessage(id, '完成断线恢复并验证', '/workspace/tmp/handoff/source.md')
      assert.ok(!prompt.includes('dsh-session:'))
      const uri = sourceUri(id)
      assert.match(uri, /^dsh-session:[A-Za-z0-9_-]+$/u)
      assert.equal(JSON.parse(Buffer.from(uri.slice('dsh-session:'.length), 'base64url').toString('utf8')), id)
      assert.ok(prompt.includes('上一会话：' + id))
      assert.ok(prompt.includes('目标：完成断线恢复并验证'))
      assert.ok(prompt.includes('直接继续执行任务'))
      assert.ok(!prompt.includes('操作者'))
      assert.equal(prompt.split('\n').length, 5)
      assert.ok(prompt.length < 360)
    }
  })
  for (const path of ['objective', 'request', 'inherited']) {
    test('keeps goal reference URIs in files only: ' + path, () => {
      const uri = sourceUri('session-user-supplied')
      const task = '继续处理 ' + uri + ' 中的任务'
      const goal = path === 'objective' ? handoffGoal([], task)
        : path === 'request' ? handoffGoal([user(task)])
        : handoffGoal([user(AGENT_HANDOFF + '\n目标：' + task)])
      assert.ok(goal.includes(uri), 'the full goal is preserved for the handoff file')
      const prompt = continuationMessage('session-current', goal, 'handoff.md')
      assert.ok(!prompt.includes('dsh-session:'))
      assert.ok(prompt.includes('session-user-supplied'))
      assert.equal(prompt.split('\n').length, 5)
    })
  }
  test('uses a bounded file hint for malformed or nested references', () => {
    for (const uri of ['dsh-session:broken', 'dsh-session:', sourceUri('dsh-session:nested')]) {
      const prompt = continuationMessage('session-current', '处理 ' + uri, 'handoff.md')
      assert.ok(!prompt.includes('dsh-session:'))
      assert.ok(prompt.includes('会话引用见交接文件'))
    }
  })
  test('canonical URI losslessly encodes opaque Unicode and quotes', () => {
    const id = 'session-中文-"quoted"'
    const uri = sourceUri(id)
    assert.equal(JSON.parse(Buffer.from(uri.slice(12), 'base64url').toString('utf8')), id)
  })
  test('prefers the unfinished persistent goal and bounds its one-line hint', () => {
    const goal = handoffGoal([user('旧任务')], '当前目标：完成恢复\n并验证 ' + '长'.repeat(900))
    assert.ok(goal.startsWith('当前目标：完成恢复 并验证'))
    assert.ok(!goal.includes('\n'))
    assert.equal(Array.from(goal).length, 320)
    assert.ok(goal.endsWith('…'))
  })
  test('keeps an inherited target and labels later task corrections explicitly', () => {
    const inherited = continuationMessage('session-before', '修复崩溃并补测试', 'handoff.md')
    const goal = handoffGoal([user(inherited), user('改为先修复死锁，不改样式')])
    assert.equal(goal, '修复崩溃并补测试；后续修正：改为先修复死锁，不改样式')
    assert.equal(handoffGoal([user('构建插件')]), '构建插件')
  })
  test('recognizes both new agent messages and legacy continuations for loop prevention', () => {
    assert.equal(isContinuationText(continuationMessage('session-old', '继续', 'handoff.md')), true)
    assert.equal(isContinuationText('[会话交接] 这是上一会话 session-old 的交接延续。'), true)
    assert.equal(isContinuationText('[会话交接] 操作者已请求交接'), false)
    assert.equal(isContinuationText('解释 ' + AGENT_HANDOFF), false)
  })
})

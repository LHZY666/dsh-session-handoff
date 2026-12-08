import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { describe, test } from 'node:test'
import { expect } from './expect.mjs'

const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')

// Drive the component registered on the public composer slot. State updates made
// by effects wait until that commit finishes, matching the switch-session race.
function clientHarness(t) {
  const hooks = []
  const requests = []
  const timers = new Map()
  const storage = new Map()
  const opened = []
  const refreshed = []
  let timerId = 0
  let cursor = 0
  let effects = []
  let dirty = false
  let props
  let tree
  let Guard
  let definition
  let frames = []
  const React = {
    createElement: (type, attributes, ...children) => ({ type, props: attributes || {}, children }),
    useState(initial) {
      const index = cursor++
      if (!hooks[index]) hooks[index] = { value: typeof initial === 'function' ? initial() : initial }
      return [hooks[index].value, (value) => {
        const next = typeof value === 'function' ? value(hooks[index].value) : value
        if (!Object.is(next, hooks[index].value)) {
          hooks[index].value = next
          dirty = true
        }
      }]
    },
    useRef(initial) {
      const index = cursor++
      if (!hooks[index]) hooks[index] = { current: initial }
      return hooks[index]
    },
    useEffect(effect, dependencies) {
      const index = cursor++
      const previous = hooks[index]
      const changed = !previous || dependencies.length !== previous.dependencies.length
        || dependencies.some((value, at) => !Object.is(value, previous.dependencies[at]))
      if (!changed) return
      hooks[index] = { dependencies, cleanup: previous?.cleanup }
      effects.push(() => {
        hooks[index].cleanup?.()
        hooks[index].cleanup = effect()
      })
    },
  }
  const setTimeout = (callback) => {
    timers.set(++timerId, callback)
    return timerId
  }
  const clearTimeout = id => timers.delete(id)
  const window = {
    __ModuleLoader__: { load: value => { definition = value } },
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
    },
    setInterval: setTimeout,
    clearInterval: clearTimeout,
  }
  vm.runInNewContext(source, {
    window, console, Date, setTimeout, clearTimeout,
    Node: class {},
    document: { addEventListener() {}, removeEventListener() {} },
    fetch: url => new Promise(resolve => requests.push({ url, resolve })),
  })
  assert.ok(definition, 'client module registered')
  const exported = definition.factory(id => {
    assert.equal(id, 'react', 'client uses only the supplied React kernel')
    return React
  })
  exported.apply({
    slots: {
      inject: (slot, register) => {
        assert.equal(slot, 'conversation.composer.dock')
        register()
      },
      register: (slot, component) => { Guard = component },
    },
    get: key => key === 'uiWorkspace'
      ? { openSession: id => opened.push(id) }
      : key === 'sessions' ? { refreshProjections: id => refreshed.push(id) } : undefined,
  })
  assert.equal(typeof Guard, 'function', 'composer component registered')
  t.after(() => {
    for (const hook of hooks) hook.cleanup?.()
    timers.clear()
  })
  function flush() {
    let renders = 0
    while (dirty) {
      assert.ok(++renders <= 20, 'component settles after effects')
      dirty = false
      cursor = 0
      effects = []
      tree = Guard(props)
      frames.push(tree)
      for (const commit of effects) commit()
    }
  }
  return {
    opened, refreshed, requests,
    get tree() { return tree },
    render(sessionId, guard) {
      frames = []
      props = { sessionId, useProjection: () => guard }
      dirty = true
      flush()
      return frames
    },
    async respond(index, guard) {
      assert.ok(requests[index], 'expected a request before replying')
      requests[index].resolve({ ok: true, json: async () => ({ guard }) })
      await new Promise(setImmediate)
      flush()
    },
    poll() {
      const next = timers.entries().next().value
      assert.ok(next, 'polling remains scheduled')
      timers.delete(next[0])
      void next[1]()
    },
    click(button) {
      assert.ok(button, 'button is visible')
      button.props.onClick()
      flush()
    },
  }
}

function guard(phase, newSessionId = '') {
  return { enabled: true, maxRounds: 100, autoHandoff: true, preemptiveHandoff: false, turns: 7, phase, newSessionId }
}

function nodes(tree) {
  if (!tree || typeof tree !== 'object') return []
  if (Array.isArray(tree)) return tree.flatMap(nodes)
  return [tree, ...tree.children.flatMap(nodes)]
}

function trigger(tree) {
  return nodes(tree).find(node => node.type === 'button' && node.props['aria-label']?.startsWith('会话交接：'))
}

function continuationButton(tree) {
  return nodes(tree).find(node => node.type === 'button' && node.children.includes('打开接续会话'))
}

describe('client continuation navigation', () => {
  test('switching sessions drops the prior live handoff before effects and opens only the new continuation', async t => {
    const client = clientHarness(t)
    client.render('session-A', guard('transferring'))
    expect(client.requests[0].url).toBe('/session-handoff/api?session=session-A')
    await client.respond(0, guard('transferred', 'child-A'))
    expect(client.opened).toEqual(['child-A'])
    expect(client.refreshed).toEqual(['session-A'])

    const frames = client.render('session-B', guard('idle'))
    expect(trigger(frames[0]).props['aria-label']).not.toContain('已交接')
    expect(client.opened).toEqual(['child-A'])
    expect(client.refreshed).toEqual(['session-A'])
    expect(client.requests[1].url).toBe('/session-handoff/api?session=session-B')
    client.click(trigger(client.tree))
    expect(continuationButton(client.tree)).toBeUndefined()

    await client.respond(1, guard('idle'))
    client.poll()
    await client.respond(2, guard('transferred', 'child-B'))
    expect(client.opened).toEqual(['child-A', 'child-B'])
    expect(client.refreshed).toEqual(['session-A', 'session-B'])
    client.render('session-B', guard('transferred', 'child-B'))
    expect(client.opened).toEqual(['child-A', 'child-B'])
  })

  test('late results from a previous session cannot replace the selected session manual continuation', async t => {
    const client = clientHarness(t)
    client.render('session-A', guard('transferring'))
    client.render('session-B', guard('transferred', 'child-B'))
    await client.respond(0, guard('transferred', 'child-A'))
    await client.respond(1, guard('transferred', 'child-B'))
    expect(client.opened).toEqual([])
    expect(client.refreshed).toEqual([])

    client.click(trigger(client.tree))
    client.click(continuationButton(client.tree))
    expect(client.opened).toEqual(['child-B'])
  })
})

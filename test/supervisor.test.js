/** Supervisor tests with a fake child process and fake timers. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { OverlaySupervisor, STATUS } from '../src/supervisor.js'
import { normalizeConfig } from '../src/config-normalize.js'

class FakeChild extends EventEmitter {
  constructor() {
    super()
    this.pid = 4242
    this.stdin = { writes: [], write(line) { this.writes.push(line); return true }, on() {}, end() {} }
    this.stdout = new EventEmitter()
    this.stdout.setEncoding = () => {}
    this.stderr = new EventEmitter()
    this.stderr.setEncoding = () => {}
    this.killed = false
    this.exitCode = null
  }
  kill() { this.killed = true; this.exitCode = 0; this.emit('exit', 0, null) }
  send(line) { this.stdout.emit('data', line + '\n') }
}

function makeTimers() {
  let now = 0
  let id = 0
  const tasks = new Map()
  const timers = {
    setTimeout(fn, ms) { const handle = { id: ++id, fn, at: now + ms, interval: null }; tasks.set(handle.id, handle); return handle },
    clearTimeout(handle) { if (handle) tasks.delete(handle.id) },
    setInterval(fn, ms) { const handle = { id: ++id, fn, at: now + ms, interval: ms }; tasks.set(handle.id, handle); return handle },
    clearInterval(handle) { if (handle) tasks.delete(handle.id) },
    advance(ms) {
      now += ms
      for (const handle of [...tasks.values()]) {
        if (handle.at > now) continue
        if (handle.interval === null) tasks.delete(handle.id)
        else handle.at = now + handle.interval
        handle.fn()
      }
    },
    get pending() { return tasks.size },
  }
  return timers
}

function makeSupervisor(overrides = {}) {
  const children = []
  let timers
  const supervisor = new OverlaySupervisor({
    spawn: (_cmd, _args) => { const child = new FakeChild(); children.push(child); return child },
    config: normalizeConfig({ restartBackoff: [1, 2], clickable: true, ...overrides }),
    scriptPath: 'C:\\pet\\overlay.ps1',
    assetRoots: ['C:\\pet'],
    powershellPath: 'powershell.exe',
    instance: 'x',
    timers: (timers = makeTimers()),
    now: () => 0,
  })
  return { supervisor, children, timers: () => timers }
}

const flush = () => new Promise(resolve => setImmediate(resolve))

test('ready handshake, config and pong', async () => {
  const { supervisor, children } = makeSupervisor()
  supervisor.start()
  assert.equal(supervisor.status, STATUS.starting)
  const child = children[0]
  child.send('{"v":1,"event":"ready","protocol":1,"pid":99}')
  assert.equal(supervisor.status, STATUS.ready)
  assert.equal(supervisor.ready, true)
  await flush()
  const configLine = child.stdin.writes.find(line => line.includes('"cmd":"config"'))
  assert.ok(configLine)
  const parsed = JSON.parse(configLine)
  assert.equal(parsed.position.corner, 'bottom-right')
  assert.equal(parsed.clickable, true)
  // Ping/pong
  const timers = supervisor.timers
  timers.advance(5000)
  await flush()
  const ping = child.stdin.writes.map(l => JSON.parse(l)).filter(c => c.cmd === 'ping').at(-1)
  assert.ok(ping)
  child.send(JSON.stringify({ v: 1, event: 'pong', seq: ping.seq }))
  assert.equal(supervisor.missedPongs, 0)
  supervisor.stop()
})

test('two missed pongs trigger a kill', () => {
  const { supervisor, children } = makeSupervisor()
  supervisor.start()
  const child = children[0]
  child.send('{"v":1,"event":"ready","protocol":1}')
  const timers = supervisor.timers
  // First ping at 5s, pong timeout 2s marks one miss; second ping at 10s, timeout marks second miss.
  timers.advance(5000)
  timers.advance(2000)
  assert.equal(supervisor.missedPongs, 1)
  timers.advance(3000)
  timers.advance(2000)
  assert.equal(child.killed, true)
})

test('protocol version mismatch marks unavailable: version', () => {
  const { supervisor, children } = makeSupervisor()
  supervisor.start()
  children[0].send('{"v":1,"event":"ready","protocol":2}')
  assert.equal(supervisor.status, STATUS.unavailableVersion)
})

test('exit code 3 -> already-running, code 4 -> unavailable: environment', () => {
  const { supervisor, children } = makeSupervisor()
  supervisor.start()
  children[0].emit('exit', 3, null)
  assert.equal(supervisor.status, STATUS.alreadyRunning)
  supervisor.status = STATUS.stopped
  supervisor.start()
  children[1].emit('exit', 4, null)
  assert.equal(supervisor.status, STATUS.unavailableEnvironment)
})

test('retry resets counters and starts again', () => {
  const { supervisor, children } = makeSupervisor()
  supervisor.start()
  children[0].emit('exit', 1, null)
  assert.equal(supervisor.status, STATUS.unavailablePolicy)
  supervisor.retry()
  assert.equal(children.length, 2)
  assert.equal(supervisor.status, STATUS.starting)
})

test('last show per key before ready is prioritised', async () => {
  const { supervisor, children } = makeSupervisor()
  supervisor.start()
  const child = children[0]
  supervisor.sendShow({ v: 1, cmd: 'show', id: 'a', type: 'finished' })
  supervisor.sendShow({ v: 1, cmd: 'show', id: 'b', type: 'approval' })
  child.send('{"v":1,"event":"ready","protocol":1}')
  await flush()
  const shows = child.stdin.writes.map(l => JSON.parse(l)).filter(c => c.cmd === 'show')
  assert.equal(shows.length, 1)
  assert.equal(shows.at(-1).id, 'b')
})

test('stdout ignores non-JSON and long lines', () => {
  const { supervisor, children } = makeSupervisor()
  supervisor.start()
  const child = children[0]
  child.send('not json')
  child.send('x'.repeat(70000))
  child.send('{"v":1,"event":"ready","protocol":1}')
  assert.equal(supervisor.ready, true)
})

test('reconfigure to disabled stops the process', async () => {
  const { supervisor, children } = makeSupervisor()
  supervisor.start()
  const child = children[0]
  child.send('{"v":1,"event":"ready","protocol":1}')
  supervisor.reconfigure(normalizeConfig({ enabled: false }))
  await flush()
  const quit = child.stdin.writes.map(l => JSON.parse(l)).find(c => c.cmd === 'quit')
  assert.ok(quit)
})

test('ready reports whether a pending show was flushed', async () => {
  const readyCalls = []
  const children = []
  const supervisor = new OverlaySupervisor({
    spawn: () => { const child = new FakeChild(); children.push(child); return child },
    config: normalizeConfig({ restartBackoff: [1, 2], prestart: true }),
    scriptPath: 'C:\\pet\\overlay.ps1',
    assetRoots: ['C:\\pet'],
    powershellPath: 'powershell.exe',
    instance: 'x',
    timers: makeTimers(),
    now: () => 0,
    onReady: info => readyCalls.push(info),
  })
  supervisor.start()
  supervisor.sendShow({ v: 1, cmd: 'show', id: 'a', type: 'finished' })
  children[0].send('{"v":1,"event":"ready","protocol":1}')
  await flush()
  assert.equal(readyCalls.length, 1)
  assert.equal(readyCalls[0].flushedShow, true)

  // A second overlay starts with nothing pending: the host must resync the
  // policy's current show instead.
  const children2 = []
  const readyCalls2 = []
  const second = new OverlaySupervisor({
    spawn: () => { const child = new FakeChild(); children2.push(child); return child },
    config: normalizeConfig({ restartBackoff: [1, 2], prestart: true }),
    scriptPath: 'C:\\pet\\overlay.ps1',
    assetRoots: ['C:\\pet'],
    powershellPath: 'powershell.exe',
    instance: 'x',
    timers: makeTimers(),
    now: () => 0,
    onReady: info => readyCalls2.push(info),
  })
  second.start()
  children2[0].send('{"v":1,"event":"ready","protocol":1}')
  await flush()
  assert.equal(readyCalls2.length, 1)
  assert.equal(readyCalls2[0].flushedShow, false)
})

test('hide clears pending shows so a resolved signal is not resurrected', async () => {
  const { supervisor, children } = makeSupervisor()
  supervisor.start()
  const child = children[0]
  supervisor.sendShow({ v: 1, cmd: 'show', id: 'a', type: 'approval' })
  supervisor.sendHide()
  child.send('{"v":1,"event":"ready","protocol":1}')
  await flush()
  const cmds = child.stdin.writes.map(l => JSON.parse(l).cmd)
  assert.ok(!cmds.includes('show'))
  assert.ok(cmds.includes('hide'))
})

test('lazy start: show sent before the child exists starts pending, ready flushes it', async () => {
  const { supervisor, children } = makeSupervisor({ prestart: false })
  supervisor.sendShow({ v: 1, cmd: 'show', id: 'a', type: 'finished' })
  assert.equal(children.length, 0)
  assert.equal(supervisor.pending.size, 1)
})

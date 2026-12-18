/** Central policy test with fake timers. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { NotificationPolicy } from '../src/policy.js'
import { normalizeConfig } from '../src/config-normalize.js'

function makePolicy(overrides = {}, effects = {}) {
  let now = 0
  const config = normalizeConfig({
    suppressWhenFocused: false,
    throttleSeconds: 0,
    queueTtlSeconds: 600,
    dismiss: { mode: 'auto', seconds: 8 },
    ...overrides,
  })
  const calls = { present: [], hide: 0, click: [] }
  const policy = new NotificationPolicy({
    config,
    now: () => now,
    effects: {
      present(entry, reason, opts) { calls.present.push({ entry, reason, opts }) },
      hide() { calls.hide += 1 },
      pickAsset(entry) { return { assetId: null, path: 'placeholder', animation: { kind: 'static' } } },
      click(entry) { calls.click.push(entry) },
      ...effects,
    },
  })
  return { policy, calls, setNow: v => { now = v }, getNow: () => now }
}

const sig = (type, id, extra = {}) => ({
  id,
  type,
  sessionId: extra.sessionId ?? 's1',
  sessionTitle: 'Session',
  turn: extra.turn ?? 1,
  callId: extra.callId,
  approvalId: extra.approvalId,
  refId: extra.callId ?? extra.approvalId ?? null,
  detail: type,
  timestamp: 0,
  key: type === 'approval'
    ? `${extra.sessionId ?? 's1'}:a${extra.approvalId}`
    : type === 'question' || type === 'waiting'
      ? `${extra.sessionId ?? 's1'}:c${extra.callId}`
      : `${extra.sessionId ?? 's1'}:t${extra.turn ?? 1}:${type}`,
})

test('priority: approval > question > error > finished > waiting', () => {
  const { policy, calls } = makePolicy()
  policy.signalUpserted(sig('waiting', 'w', { callId: 'c1' }))
  assert.equal(calls.present[0].entry.type, 'waiting')
  policy.signalUpserted(sig('error', 'e'))
  assert.equal(calls.present.at(-1).entry.type, 'error')
  policy.signalUpserted(sig('approval', 'a', { approvalId: 'ap1' }))
  assert.equal(calls.present.at(-1).entry.type, 'approval')
  policy.signalUpserted({ ...sig('question', 'q', { callId: 'c2' }), key: 's1:c2' })
  // Question is lower than approval and cannot preempt it.
  assert.equal(calls.present.at(-1).entry.type, 'approval')
})

test('queue TTL and maxRepeats/tombstone for non-blocking', () => {
  const { policy, calls, setNow } = makePolicy({ queueTtlSeconds: 10, maxRepeats: 2, dismiss: { mode: 'auto', seconds: 5 }, throttleSeconds: 0 })
  policy.signalUpserted(sig('finished', 'f'))
  assert.equal(calls.present.length, 1)
  // Timeout dismiss -> count 1
  policy.handleOverlayEvent({ event: 'dismissed', id: 'f', reason: 'timeout' })
  setNow(6000)
  policy.tick()
  assert.equal(calls.present.length, 2)
  policy.handleOverlayEvent({ event: 'dismissed', id: 'f', reason: 'timeout' })
  // maxRepeats reached -> tombstone
  assert.equal(policy.snapshot().active.length, 0)
  policy.signalUpserted(sig('finished', 'f2'))
  assert.equal(policy.entries.has('s1:t1:finished'), false)
})

test('blocking signals are not TTL-evicted and do not count against queueMaxLength', () => {
  const { policy } = makePolicy({ queueMaxLength: 2, queueTtlSeconds: 5 })
  for (let i = 0; i < 5; i++) {
    policy.signalUpserted(sig('finished', `f${i}`, { turn: i }))
  }
  for (let i = 0; i < 40; i++) {
    policy.signalUpserted(sig('approval', `a${i}`, { approvalId: `ap${i}` }))
  }
  const active = policy.snapshot().active
  assert.ok(active.filter(e => e.type === 'approval').length >= 30)
})

test('presence suppresses a session and re-show does not consume maxRepeats', () => {
  const { policy, calls, setNow } = makePolicy({ throttleSeconds: 2, dismiss: { mode: 'auto', seconds: 3 }, suppressWhenFocused: true, maxRepeats: 1 })
  policy.signalUpserted(sig('finished', 'f'))
  assert.equal(calls.present.length, 1)
  // Simulate the tab focusing the same session.
  policy.updatePresence({ clientId: 'c1', seq: 1, sessionId: 's1', visible: true, focused: true }, 10)
  assert.equal(policy.current, null)
  // TTL expires -> suppression lifts, re-show respects cadence.
  setNow(10000)
  policy.updatePresence({ clientId: 'c1', seq: 2, sessionId: 's1', visible: false, focused: false }, 10000)
  policy.tick()
  // lastShowStart was 0; cadence 3s; now 10s, so it may show again.
  assert.equal(calls.present.length, 2)
})

test('rotation requires at least two unsuppressed blocking signals and sends reason rotation', () => {
  const { policy, calls, setNow } = makePolicy({ blockingRotateSeconds: 10, suppressWhenFocused: false })
  policy.signalUpserted(sig('approval', 'a1', { approvalId: 'ap1' }))
  assert.equal(calls.present[0].entry.id, 'a1')
  setNow(11000)
  policy.tick()
  // Rotation with only one candidate is a no-op.
  assert.equal(calls.present.length, 1)
  policy.signalUpserted(sig('approval', 'a2', { approvalId: 'ap2' }))
  // a1 is overdue, and a second unsuppressed blocker now exists: rotate.
  assert.equal(calls.present.length, 2)
  assert.equal(calls.present.at(-1).reason, 'rotation')
  assert.equal(calls.present.at(-1).entry.id, 'a2')
  setNow(22000)
  policy.tick()
  assert.equal(calls.present.at(-1).reason, 'rotation')
  assert.equal(calls.present.at(-1).entry.id, 'a1')
})

test('question debounce and downgrade to waiting', () => {
  const { policy, calls, setNow } = makePolicy({ suppressWhenFocused: false })
  policy.signalUpserted(sig('question', 'q', { callId: 'c1' }))
  // question has 300ms debounce
  assert.equal(calls.present.length, 0)
  setNow(301)
  policy.tick()
  assert.equal(calls.present.length, 1)
  policy.signalTypeChanged('s1', 'c1', 'waiting')
  assert.equal(calls.present.at(-1).opts.mode, 'auto')
  assert.equal(calls.present.at(-1).entry.type, 'waiting')
})

test('click rules: waiting hides but stays active; approval click does not resolve', () => {
  const { policy, calls } = makePolicy({ clickAck: true, suppressWhenFocused: false })
  policy.signalUpserted(sig('waiting', 'w', { callId: 'c1' }))
  policy.handleOverlayEvent({ event: 'clicked', id: 'w' })
  assert.equal(calls.click.length, 1)
  policy.handleOverlayEvent({ event: 'dismissed', id: 'w', reason: 'click' })
  assert.ok(policy.entries.has('s1:cc1'))
  policy.signalUpserted(sig('finished', 'f'))
  policy.handleOverlayEvent({ event: 'clicked', id: 'f' })
  policy.handleOverlayEvent({ event: 'dismissed', id: 'f', reason: 'click' })
  assert.equal(policy.entries.has('s1:t1:finished'), false)
})

test('click debounce follows a signal across preemption, not its replacement', () => {
  const { policy, calls, setNow } = makePolicy({ dismiss: { mode: 'auto', seconds: 1 } })
  policy.signalUpserted(sig('finished', 'f'))
  policy.handleOverlayEvent({ event: 'clicked', id: 'f' })
  policy.signalUpserted(sig('approval', 'a', { approvalId: 'ap1' }))
  policy.handleOverlayEvent({ event: 'clicked', id: 'a' })
  setNow(1000)
  policy.signalResolved('s1', { type: 'approval', approvalId: 'ap1' })
  assert.equal(policy.current.entry.id, 'f')
  policy.handleOverlayEvent({ event: 'clicked', id: 'f' })
  assert.deepEqual(calls.click.map(entry => entry.id), ['f', 'a'])
  setNow(1500)
  policy.handleOverlayEvent({ event: 'clicked', id: 'f' })
  assert.deepEqual(calls.click.map(entry => entry.id), ['f', 'a', 'f'])
})

test('preemption returns the current non-blocking signal to the queue', () => {
  const { policy, calls } = makePolicy({ suppressWhenFocused: false })
  policy.signalUpserted(sig('waiting', 'w', { callId: 'c1' }))
  policy.signalUpserted(sig('approval', 'a', { approvalId: 'ap1' }))
  assert.equal(calls.present.at(-1).entry.id, 'a')
  assert.ok(policy.entries.has('s1:cc1'))
  assert.equal(policy.current.entry.id, 'a')
})

test('dismissed(click) never hides a blocking approval or question', () => {
  const { policy, calls } = makePolicy({ suppressWhenFocused: false })
  policy.signalUpserted(sig('approval', 'a', { approvalId: 'ap1' }))
  policy.handleOverlayEvent({ event: 'dismissed', id: 'a', reason: 'click' })
  assert.equal(policy.current?.entry?.id, 'a')
  assert.ok(policy.entries.has('s1:aap1'))
  assert.equal(calls.hide, 0)
  policy.signalUpserted(sig('question', 'q', { callId: 'c1' }))
  policy.handleOverlayEvent({ event: 'dismissed', id: 'q', reason: 'click' })
  assert.ok(policy.entries.has('s1:cc1'))
})

test('blocking re-show cadence uses max(throttle, blockingRotate)', () => {
  const { policy, calls, setNow } = makePolicy({ throttleSeconds: 5, blockingRotateSeconds: 10, suppressWhenFocused: true })
  policy.signalUpserted(sig('approval', 'a', { approvalId: 'ap1' }))
  assert.equal(calls.present.length, 1)
  // Presence suppresses the session: the current show hides, signal stays.
  policy.updatePresence({ clientId: 'c1', seq: 1, sessionId: 's1', visible: true, focused: true }, 0)
  assert.equal(policy.current, null)
  policy.updatePresence({ clientId: 'c1', seq: 2, sessionId: 's1', visible: false, focused: false }, 1000)
  // 1s after lastShowStart: below cadence (10s), no re-show yet.
  policy.tick()
  assert.equal(calls.present.length, 1)
  setNow(10_001)
  policy.tick()
  assert.equal(calls.present.length, 2)
  assert.equal(calls.present.at(-1).entry.id, 'a')
})

test('test show auto-dismisses, rejects while a real show is active and ignores clicks', () => {
  const { policy, calls } = makePolicy({ suppressWhenFocused: false })
  policy.signalUpserted(sig('finished', 'f'))
  assert.equal(policy.testShow('approval').ok, false)
  // Timeout clears the real show.
  policy.handleOverlayEvent({ event: 'dismissed', id: 'f', reason: 'timeout' })
  const test = policy.testShow('approval')
  assert.equal(test.ok, true)
  const last = calls.present.at(-1)
  assert.equal(last.opts.mode, 'auto')
  assert.equal(last.entry.test, true)
  assert.equal(policy.current.test, true)
  policy.handleOverlayEvent({ event: 'clicked', id: test.id })
  assert.equal(calls.click.length, 0)
  // A synthetic show never resolves a real signal.
  policy.handleOverlayEvent({ event: 'dismissed', id: test.id, reason: 'timeout' })
  assert.equal(policy.current, null)
  assert.ok(policy.entries.has('s1:t1:finished'))
})

test('resyncShow resends without consuming a repeat and hides when suppressed', () => {
  const { policy, calls, setNow } = makePolicy({ suppressWhenFocused: true, maxRepeats: 1, throttleSeconds: 0 })
  policy.signalUpserted(sig('finished', 'f'))
  const entry = policy.current.entry
  assert.equal(entry.showCount, 1)
  const before = calls.present.length
  policy.resyncShow()
  assert.equal(calls.present.length, before + 1)
  assert.equal(entry.showCount, 1)
  // Suppressed at the moment of the restart: hide rather than flash.
  policy.updatePresence({ clientId: 'c1', seq: 1, sessionId: 's1', visible: true, focused: true }, 0)
  assert.equal(policy.current, null)
  setNow(1000)
  policy.signalUpserted(sig('waiting', 'w', { callId: 'c2' }))
  policy.handleOverlayEvent({ event: 'dismissed', id: 'w', reason: 'timeout' })
  policy.resyncShow()
  assert.equal(policy.current, null)
})

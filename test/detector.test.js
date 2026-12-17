/** Tests for the attention detector: mapping, resolvers, debounce, downgrade. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AttentionDetector } from '../src/detector.js'

function setup() {
  let now = 1000
  const emitted = []
  const resolved = []
  const typeChanges = []
  const aborted = []
  const detector = new AttentionDetector({
    now: () => now,
    emitSignal: signal => emitted.push(signal),
    resolve: (sessionId, selector, options) => resolved.push({ sessionId, selector, options }),
    updateType: (sessionId, callId, type) => typeChanges.push({ sessionId, callId, type }),
    onAbort: (sessionId, turn) => aborted.push({ sessionId, turn }),
    readTitle: () => 'Сессия',
  })
  const session = { id: 's1' }
  const event = (type, data) => ({ type, data, seq: 1, time: now })
  return { detector, emitted, resolved, typeChanges, aborted, session, event, setNow: v => { now = v } }
}

test('turn/end completed emits finished with turn key', () => {
  const { detector, emitted, session, event } = setup()
  detector.handleSessionEvent(session, event('turn/start', { turn: 1 }))
  detector.handleSessionEvent(session, event('turn/end', { turn: 1, reason: { kind: 'completed' } }))
  assert.equal(emitted.length, 1)
  assert.equal(emitted[0].type, 'finished')
  assert.equal(emitted[0].key, 's1:t1:finished')
  assert.equal(emitted[0].turn, 1)
})

test('turn/start resolves finished and error but not question', () => {
  const { detector, resolved, emitted, session, event } = setup()
  detector.handleSessionEvent(session, event('tool/call', { turn: 1, callId: 'c1', name: 'ask_user_question', arguments: '{}' }))
  detector.handleSessionEvent(session, event('turn/start', { turn: 2 }))
  assert.ok(resolved.some(r => r.selector.type === 'finished'))
  assert.ok(resolved.some(r => r.selector.type === 'error'))
  assert.ok(!resolved.some(r => r.selector.type === 'question'))
  assert.equal(emitted[0].type, 'question')
})

test('approval asked/decided and turn/end resolution', () => {
  const { detector, emitted, resolved, session, event } = setup()
  detector.handleSessionEvent(session, event('turn/start', { turn: 3 }))
  detector.handleSessionEvent(session, event('approval/asked', { id: 'a1', toolName: 'bash' }))
  assert.equal(emitted.at(-1).type, 'approval')
  assert.equal(emitted.at(-1).turn, 3)
  detector.handleSessionEvent(session, event('turn/end', { turn: 3, reason: { kind: 'completed' } }))
  assert.ok(resolved.some(r => r.selector.type === 'approval' && r.selector.approvalId === 'a1'))
})

test('pending result downgrades question to waiting; final result resolves', () => {
  const { detector, typeChanges, resolved, session, event } = setup()
  detector.handleSessionEvent(session, event('tool/call', { turn: 1, callId: 'c1', name: 'ask_user_question', arguments: '{}' }))
  detector.handleSessionEvent(session, event('tool/result', {
    turn: 1,
    message: { toolCallId: 'c1', content: [{ type: 'text', text: '{"pending":true}' }] },
  }))
  assert.deepEqual(typeChanges, [{ sessionId: 's1', callId: 'c1', type: 'waiting' }])
  detector.handleSessionEvent(session, event('tool/result', {
    turn: 1,
    message: { toolCallId: 'c1', content: [{ type: 'text', text: '{"answers":[]}' }] },
  }))
  assert.ok(resolved.some(r => r.selector.callId === 'c1' && r.selector.type === 'question'))
})

test('TOOL_OUTCOME_UNKNOWN downgrades; TOOL_NOT_STARTED resolves', () => {
  const { detector, typeChanges, resolved, session, event } = setup()
  detector.handleSessionEvent(session, event('tool/call', { turn: 1, callId: 'c1', name: 'ask_user_question', arguments: '{}' }))
  detector.handleSessionEvent(session, event('tool/result', { turn: 1, error: { code: 'TOOL_OUTCOME_UNKNOWN' }, message: { toolCallId: 'c1', content: [] } }))
  assert.equal(typeChanges[0].type, 'waiting')
  detector.handleSessionEvent(session, event('tool/call', { turn: 1, callId: 'c2', name: 'ask_user_question', arguments: '{}' }))
  detector.handleSessionEvent(session, event('tool/result', { turn: 1, error: { code: 'TOOL_NOT_STARTED' }, message: { toolCallId: 'c2', content: [] } }))
  assert.ok(resolved.some(r => r.selector.callId === 'c2'))
})

test('user-question-reply resolves and marks settled', () => {
  const { detector, resolved, session, event } = setup()
  detector.handleSessionEvent(session, event('tool/call', { turn: 1, callId: 'c1', name: 'ask_user_question', arguments: '{}' }))
  detector.handleSessionEvent(session, event('user/message', { source: { kind: 'user-question-reply', callId: 'c1' } }))
  assert.ok(resolved.some(r => r.selector.callId === 'c1'))
  // A later replay of the same callId must not create a phantom question.
  detector.handleSessionEvent(session, event('tool/call', { turn: 2, callId: 'c1', name: 'ask_user_question', arguments: '{}' }))
  const emittedCount = detector.stateOf('s1').questionOpen.size
  assert.equal(emittedCount, 0)
})

test('agent/error fallback fires after 1s unless turn/end arrives', async () => {
  const { detector, emitted, session, event, setNow } = setup()
  detector.handleSessionEvent(session, event('turn/start', { turn: 5 }))
  detector.handleAgentError({ agent: { id: 's1', session }, turn: 5, step: 1, error: { message: 'boom' } })
  await new Promise(resolve => setTimeout(resolve, 1050))
  assert.equal(emitted.filter(s => s.type === 'error').length, 1)
  // Now with a turn/end cancellation.
  detector.handleSessionEvent(session, event('turn/start', { turn: 6 }))
  detector.handleAgentError({ agent: { id: 's1', session }, turn: 6, step: 1, error: new Error('boom') })
  detector.handleSessionEvent(session, event('turn/end', { turn: 6, reason: { kind: 'completed' } }))
  await new Promise(resolve => setTimeout(resolve, 1100))
  assert.equal(emitted.filter(s => s.type === 'error').length, 1)
  detector.dispose()
})

test('aborted turn notifies abort and does not emit', () => {
  const { detector, aborted, emitted, session, event } = setup()
  detector.handleSessionEvent(session, event('turn/start', { turn: 2 }))
  detector.handleSessionEvent(session, event('turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } }))
  assert.deepEqual(aborted, [{ sessionId: 's1', turn: 2 }])
  assert.equal(emitted.length, 0)
})

test('PTC dispatch: start emits question, pending downgrades, final resolves', () => {
  const { detector, emitted, typeChanges, resolved, session, event } = setup()
  detector.handleSessionEvent(session, event('turn/start', { turn: 2 }))
  detector.handleSessionEvent(session, event('tool/ptc-dispatch-start', {
    rootCallId: 'r1', parentCallId: 'p1', subCallId: 'sub1', name: 'ask_user_question', arguments: '{}',
  }))
  assert.equal(emitted.at(-1).type, 'question')
  assert.equal(emitted.at(-1).refId, 'sub1')
  detector.handleSessionEvent(session, event('tool/ptc-dispatch', {
    rootCallId: 'r1', parentCallId: 'p1', subCallId: 'sub1', name: 'ask_user_question',
    arguments: '{}', isError: false, content: [{ type: 'text', text: '{"pending":true}' }],
  }))
  assert.deepEqual(typeChanges, [{ sessionId: 's1', callId: 'sub1', type: 'waiting' }])
  detector.handleSessionEvent(session, event('user/message', { source: { kind: 'user-question-reply', callId: 'sub1' } }))
  assert.ok(resolved.some(r => r.selector.callId === 'sub1'))
})

test('adoptQuestion and adoptApproval let live events resolve restored signals', () => {
  const { detector, resolved, session, event } = setup()
  detector.adoptQuestion('s1', 'restored-q', { turn: 4 })
  detector.handleSessionEvent(session, event('tool/result', {
    turn: 4,
    message: { toolCallId: 'restored-q', content: [{ type: 'text', text: '{"answers":[]}' }] },
  }))
  assert.ok(resolved.some(r => r.selector.callId === 'restored-q'))

  detector.adoptApproval('s1', 'restored-a', { turn: 4 })
  detector.handleSessionEvent(session, event('approval/decided', { id: 'restored-a' }))
  assert.ok(resolved.some(r => r.selector.type === 'approval' && r.selector.approvalId === 'restored-a'))
})

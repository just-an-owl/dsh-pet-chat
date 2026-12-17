/** Restore fold tests: legacy questions, timed projection merge, waiting freshness. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  foldPendingQuestions,
  mergePendingQuestions,
  pendingPayloadOf,
  selectRestoreQuestions,
} from '../src/restore.js'

const pendingContent = [{ type: 'text', text: JSON.stringify({ pending: true }) }]
const answerContent = [{ type: 'text', text: JSON.stringify({ answers: [{ id: 'a', label: 'x' }] }) }]

test('legacy ask_user_question call without result stays open', () => {
  const folded = foldPendingQuestions([
    { type: 'turn/start', time: 1000, data: { turn: 1 } },
    { type: 'tool/call', time: 1100, data: { name: 'ask_user_question', callId: 'c1', turn: 1, arguments: '{}' } },
  ])
  assert.equal(folded.length, 1)
  assert.equal(folded[0].callId, 'c1')
  assert.equal(folded[0].state, 'open')
  assert.equal(folded[0].turn, 1)
})

test('pending result downgrades to continued, answer closes', () => {
  const waiting = foldPendingQuestions([
    { type: 'turn/start', time: 1, data: { turn: 1 } },
    { type: 'tool/call', time: 2, data: { name: 'ask_user_question', callId: 'c1', turn: 1 } },
    { type: 'tool/result', time: 3, data: { turn: 1, message: { toolCallId: 'c1', content: pendingContent } } },
  ])
  assert.equal(waiting.length, 1)
  assert.equal(waiting[0].state, 'continued')
  assert.equal(waiting[0].time, 3)

  const answered = foldPendingQuestions([
    { type: 'tool/call', time: 2, data: { name: 'ask_user_question', callId: 'c1', turn: 1 } },
    { type: 'tool/result', time: 3, data: { turn: 1, message: { toolCallId: 'c1', content: answerContent } } },
    { type: 'tool/call', time: 4, data: { name: 'ask_user_question', callId: 'c1', turn: 1 } },
  ])
  assert.equal(answered.length, 0)
})

test('TOOL_OUTCOME_UNKNOWN downgrades, TOOL_NOT_STARTED resolves, user reply closes', () => {
  const unknown = foldPendingQuestions([
    { type: 'tool/call', time: 2, data: { name: 'ask_user_question', callId: 'c1', turn: 1 } },
    { type: 'tool/result', time: 3, data: { turn: 1, message: { toolCallId: 'c1', content: [] }, error: { code: 'TOOL_OUTCOME_UNKNOWN' } } },
  ])
  assert.equal(unknown[0].state, 'continued')

  const notStarted = foldPendingQuestions([
    { type: 'tool/call', time: 2, data: { name: 'ask_user_question', callId: 'c1', turn: 1 } },
    { type: 'tool/result', time: 3, data: { turn: 1, message: { toolCallId: 'c1', content: [] }, error: { code: 'TOOL_NOT_STARTED' } } },
  ])
  assert.equal(notStarted.length, 0)

  const replied = foldPendingQuestions([
    { type: 'tool/call', time: 2, data: { name: 'ask_user_question', callId: 'c1', turn: 1 } },
    { type: 'user/message', time: 3, data: { source: { kind: 'user-question-reply', callId: 'c1' } } },
  ])
  assert.equal(replied.length, 0)
})

test('turn end downgrades an open question (K12 guard)', () => {
  const folded = foldPendingQuestions([
    { type: 'turn/start', time: 1, data: { turn: 1 } },
    { type: 'tool/call', time: 2, data: { name: 'ask_user_question', callId: 'c1', turn: 1 } },
    { type: 'turn/end', time: 3, data: { turn: 1, reason: { kind: 'aborted' } } },
  ])
  assert.equal(folded.length, 1)
  assert.equal(folded[0].state, 'continued')
})

test('PTC sub-call pending enters as continued', () => {
  const folded = foldPendingQuestions([
    { type: 'turn/start', time: 1, data: { turn: 2 } },
    { type: 'tool/ptc-dispatch-start', time: 2, data: { name: 'ask_user_question', subCallId: 's1' } },
    { type: 'tool/ptc-dispatch', time: 3, data: { name: 'ask_user_question', subCallId: 's1', isError: false, content: pendingContent } },
  ])
  assert.equal(folded.length, 1)
  assert.equal(folded[0].state, 'continued')
  assert.equal(folded[0].callId, 's1')
})

test('merge never promotes continued to open and keeps log-only legacy entries', () => {
  const merged = mergePendingQuestions(
    { active: [{ callId: 't1', questions: [], state: 'open' }, { callId: 't2', questions: [], state: 'continued' }] },
    [
      { callId: 't1', state: 'continued', turn: 1, time: 10 },
      { callId: 'legacy', state: 'open', turn: 2, time: 20 },
    ],
  )
  const byId = new Map(merged.map(item => [item.callId, item]))
  assert.equal(byId.get('t1').state, 'continued')
  assert.equal(byId.get('t2').state, 'continued')
  assert.equal(byId.get('legacy').state, 'open')
})

test('selectRestoreQuestions restores all questions, fresh waiting only, restoreMax', () => {
  const now = 10_000_000_000
  const day = 24 * 60 * 60 * 1000
  const selected = selectRestoreQuestions([
    { callId: 'q1', state: 'open', time: now - 10 * day },
    { callId: 'q2', state: 'open', time: now - day },
    { callId: 'w1', state: 'continued', time: now - day - 1 },
    { callId: 'w2', state: 'continued', time: now - 1000 },
    { callId: 'w3', state: 'continued', time: now - 2000 },
  ], { now, restoreMax: 2 })
  assert.deepEqual(selected.questions.map(item => item.callId).sort(), ['q1', 'q2'])
  assert.deepEqual(selected.waiting.map(item => item.callId), ['w2', 'w3'])
})

test('selectRestoreQuestions treats unknown time as fresh, restoreMax 0 drops waiting', () => {
  const now = 1000
  const selected = selectRestoreQuestions([
    { callId: 'w1', state: 'continued', time: 0 },
    { callId: 'w2', state: 'continued', time: 500 },
  ], { now, restoreMax: 1 })
  assert.equal(selected.waiting.length, 1)
  assert.equal(selected.waiting[0].callId, 'w1')

  const none = selectRestoreQuestions([{ callId: 'w1', state: 'continued', time: 500 }], { now, restoreMax: 0 })
  assert.equal(none.waiting.length, 0)
})

test('pendingPayloadOf only matches the pending JSON marker', () => {
  assert.equal(pendingPayloadOf(pendingContent).pending, true)
  assert.equal(pendingPayloadOf(answerContent), undefined)
  assert.equal(pendingPayloadOf([{ type: 'text', text: 'not json' }]), undefined)
})

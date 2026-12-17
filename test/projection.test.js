/** Tests for the desktopPetAttention projection fold. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { applyState, initState, desktopPetAttentionDefinition } from '../src/projection.js'

const ev = (type, data) => ({ type, data })

test('projection tracks open turn and approvals', () => {
  let state = initState()
  state = applyState(state, ev('turn/start', { turn: 1 }))
  state = applyState(state, ev('approval/asked', { id: 'a1', toolName: 'bash' }))
  assert.deepEqual(state.asked, [{ id: 'a1', turn: 1, toolName: 'bash' }])
  state = applyState(state, ev('turn/end', { turn: 1, reason: { kind: 'completed' } }))
  assert.equal(state.openTurn, null)
  assert.equal(state.asked.length, 0)
})

test('projection keeps approvals with unknown turn until turn/end, and orphan GC on turn/start', () => {
  let state = initState()
  state = applyState(state, ev('approval/asked', { id: 'a0', toolName: 'x' }))
  assert.equal(state.asked[0].turn, null)
  state = applyState(state, ev('turn/start', { turn: 2 }))
  state = applyState(state, ev('turn/end', { turn: 2, reason: { kind: 'completed' } }))
  assert.equal(state.asked.length, 0)
  state = applyState(state, ev('turn/start', { turn: 3 }))
  state = applyState(state, ev('approval/asked', { id: 'a5', toolName: 'x' }))
  state = applyState(state, ev('turn/start', { turn: 4 }))
  assert.equal(state.asked.length, 0)
})

test('projection is referentially stable for unrelated events and decided approval', () => {
  let state = initState()
  state = applyState(state, ev('turn/start', { turn: 1 }))
  assert.equal(applyState(state, ev('user/message', {})), state)
  state = applyState(state, ev('approval/asked', { id: 'a1', toolName: 'bash' }))
  state = applyState(state, ev('approval/decided', { id: 'a1', outcome: 'allowed-once' }))
  assert.equal(state.asked.length, 0)
  const schema = desktopPetAttentionDefinition.stateSchema
  assert.deepEqual(schema.parse(state), state)
})

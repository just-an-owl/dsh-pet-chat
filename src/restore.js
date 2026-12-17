/** Activation-time restoration helpers: derive still-answerable questions from the session log. */
import { LIMITS } from './protocol.js'

const ASK_TOOL = 'ask_user_question'

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Return the pending payload of a tool result's content, when it carries one. */
export function pendingPayloadOf(content) {
  if (!Array.isArray(content)) return undefined
  const text = content.find(block => isRecord(block) && block.type === 'text' && typeof block.text === 'string')
  if (text === undefined) return undefined
  try {
    const parsed = JSON.parse(text.text)
    if (isRecord(parsed) && parsed.pending === true) return parsed
  } catch {
    // Non-JSON results are ordinary tool output.
  }
  return undefined
}

/**
 * Fold a session's committed events into the set of answerable questions.
 * This mirrors the installed `userQuestions` semantics but also tracks the
 * blocking (legacy) `ask_user_question` schema, which that projection ignores:
 * only timed calls enter `userQuestions.active`.
 *
 * @param {readonly any[]} events session events in append order
 * @returns {{ callId: string, state: 'open' | 'continued', turn: number | null, time: number }[]}
 */
export function foldPendingQuestions(events) {
  const open = new Map()
  const closed = new Set()
  let currentTurn = null

  const close = (callId) => {
    if (typeof callId !== 'string') return
    open.delete(callId)
    closed.add(callId)
  }

  const markWaiting = (callId, turn, time) => {
    const existing = open.get(callId)
    if (existing === undefined) {
      if (closed.has(callId)) return
      open.set(callId, { callId, state: 'continued', turn: turn ?? null, time })
      return
    }
    // Downgrade-only: a continued question never returns to open.
    if (existing.state === 'open') {
      existing.state = 'continued'
      existing.time = time
      if (turn !== null && turn !== undefined) existing.turn = turn
    }
  }

  for (const event of Array.isArray(events) ? events : []) {
    if (!isRecord(event) || !isRecord(event.data)) continue
    const time = Number.isFinite(event.time) ? event.time : 0
    switch (event.type) {
      case 'turn/start': {
        if (Number.isFinite(event.data.turn)) currentTurn = event.data.turn
        break
      }
      case 'turn/end': {
        const turn = event.data.turn
        // K12 guard at restore time: the turn is over, so an open question
        // whose turn ended can no longer be blocking; it becomes waiting.
        for (const item of open.values()) {
          if (item.state === 'open' && (item.turn === turn || item.turn === null)) {
            item.state = 'continued'
            item.time = time
            if (item.turn === null) item.turn = turn
          }
        }
        if (currentTurn === turn) currentTurn = null
        break
      }
      case 'tool/call': {
        if (event.data.name !== ASK_TOOL) break
        const callId = event.data.callId
        if (typeof callId !== 'string' || closed.has(callId)) break
        const existing = open.get(callId)
        if (existing !== undefined) {
          // A replay while active never promotes a continued question.
          if (Number.isFinite(event.data.turn) && existing.turn === null) existing.turn = event.data.turn
          break
        }
        open.set(callId, {
          callId,
          state: 'open',
          turn: Number.isFinite(event.data.turn) ? event.data.turn : currentTurn,
          time,
        })
        break
      }
      case 'tool/result': {
        const callId = event.data.message?.toolCallId
        if (typeof callId !== 'string' || !open.has(callId)) break
        if (pendingPayloadOf(event.data.message?.content) !== undefined || event.data.error?.code === 'TOOL_OUTCOME_UNKNOWN') {
          markWaiting(callId, event.data.turn, time)
          break
        }
        close(callId)
        break
      }
      case 'tool/ptc-dispatch-start': {
        if (event.data.name !== ASK_TOOL) break
        const callId = event.data.subCallId
        if (typeof callId !== 'string' || closed.has(callId)) break
        if (open.has(callId)) break
        open.set(callId, { callId, state: 'open', turn: currentTurn, time })
        break
      }
      case 'tool/ptc-dispatch': {
        // A PTC sub-call is logged only when it settles; a pending outcome
        // makes the question answerable in the continued state.
        if (event.data.name !== ASK_TOOL || event.data.isError === true) break
        const callId = event.data.subCallId
        if (typeof callId !== 'string') break
        if (pendingPayloadOf(event.data.content) !== undefined) markWaiting(callId, currentTurn, time)
        else if (open.has(callId)) close(callId)
        break
      }
      case 'user/message': {
        const source = event.data.source
        if (source?.kind !== 'user-question-reply' || typeof source.callId !== 'string') break
        close(source.callId)
        break
      }
      default:
        break
    }
  }
  return [...open.values()]
}

/**
 * Merge the projection's authoritative active set with the log-derived fold.
 * The projection decides which timed calls are answerable; the log fold may
 * only downgrade `open` to `continued` (K12: the call's turn already ended),
 * never promote a continued question back to open. Log-only entries cover the
 * blocking (legacy) ask_user_question schema, which the projection ignores.
 */
export function mergePendingQuestions(activeView, folded) {
  const merged = new Map()
  for (const item of Array.isArray(folded) ? folded : []) {
    if (typeof item?.callId !== 'string') continue
    merged.set(item.callId, {
      callId: item.callId,
      state: item.state === 'open' ? 'open' : 'continued',
      turn: Number.isFinite(item.turn) ? item.turn : null,
      time: Number.isFinite(item.time) ? item.time : 0,
    })
  }
  const active = Array.isArray(activeView?.active) ? activeView.active : []
  for (const item of active) {
    if (typeof item?.callId !== 'string') continue
    const previous = merged.get(item.callId)
    const fromProjection = item.state === 'open' ? 'open' : 'continued'
    const state = previous !== undefined && fromProjection === 'open' && previous.state === 'continued'
      ? 'continued'
      : fromProjection
    merged.set(item.callId, {
      callId: item.callId,
      state,
      turn: previous?.turn ?? null,
      time: previous?.time ?? 0,
    })
  }
  return [...merged.values()]
}

/**
 * Choose which pending questions to restore for one session.
 * Questions are always restored; waiting items are limited to fresh entries
 * (age <= 24h) and at most `restoreMax` per session, freshest first.
 */
export function selectRestoreQuestions(pending, { now, restoreMax }) {
  const questions = []
  const waiting = []
  for (const item of pending) {
    if (item.state === 'open') {
      questions.push(item)
    } else if (!Number.isFinite(item.time) || item.time <= 0) {
      // A runtime-active waiting item whose log timestamp is unknown is
      // treated as fresh: the projection itself says it is answerable.
      waiting.push({ ...item, time: now })
    } else if (now - item.time <= LIMITS.restoreWaitingMaxAgeMs) {
      waiting.push(item)
    }
  }
  waiting.sort((a, b) => b.time - a.time || (a.callId < b.callId ? -1 : a.callId > b.callId ? 1 : 0))
  const limit = Number.isFinite(restoreMax) ? Math.max(0, Math.floor(restoreMax)) : 0
  return { questions, waiting: waiting.slice(0, limit) }
}

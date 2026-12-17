/** Attention signal detection: session events → normalized signals and resolvers. */
import {
  LIMITS,
  SIGNAL_DETAILS,
  errorText,
  signalKey,
  truncateGraphemes,
} from './protocol.js'

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

let idCounter = 0
export function nextSignalId() {
  idCounter += 1
  return globalThis.crypto?.randomUUID?.() ?? `pet-${Date.now()}-${idCounter}`
}

/** One normalized attention signal. */
export function makeSignal({
  id = nextSignalId(),
  type,
  sessionId,
  sessionTitle,
  turn,
  callId,
  approvalId,
  detail,
  timestamp = Date.now(),
  refId = null,
}) {
  return {
    id,
    key: signalKey(type, sessionId, { turn, callId, approvalId }),
    type,
    sessionId,
    sessionTitle: truncateGraphemes(sessionTitle ?? ''),
    turn: Number.isFinite(turn) ? turn : null,
    refId: refId ?? callId ?? approvalId ?? null,
    timestamp,
    detail: truncateGraphemes(detail ?? ''),
  }
}

function pendingPayload(content) {
  if (!Array.isArray(content)) return undefined
  const text = content.find(block => isRecord(block) && block.type === 'text')
  if (text === undefined || typeof text.text !== 'string') return undefined
  try {
    const parsed = JSON.parse(text.text)
    if (isRecord(parsed) && parsed.pending === true) return parsed
  } catch {
    // Non-JSON results are ordinary tool failures.
  }
  return undefined
}

/**
 * Detects attention signals and emits normalized additions, updates, and
 * resolver requests. It holds only transient correlation state; the durable
 * source of truth is the session event log.
 */
export class AttentionDetector {
  constructor({ now = () => Date.now(), emitSignal, resolve, updateType, onAbort, readTitle = () => '', log = () => {} }) {
    this.now = now
    this.emitSignal = emitSignal
    this.resolve = resolve
    this.updateType = updateType
    this.onAbort = onAbort
    this.readTitle = readTitle
    this.log = log
    this.sessions = new Map()
    this.errorTimers = new Map()
    this.downgradeTimers = new Map()
  }

  stateOf(sessionId) {
    let state = this.sessions.get(sessionId)
    if (state === undefined) {
      state = {
        openTurn: null,
        turns: new Set(),
        openCalls: new Map(),
        pendingApprovals: new Map(),
        questionOpen: new Map(),
        settled: new Map(),
      }
      this.sessions.set(sessionId, state)
    }
    return state
  }

  /** Remember a closed question and cap the map (24h TTL, 512 per session). */
  markSettled(state, callId) {
    const now = this.now()
    for (const [id, time] of [...state.settled]) {
      if (now - time > LIMITS.settledTtlMs) state.settled.delete(id)
    }
    state.settled.delete(callId)
    state.settled.set(callId, now)
    while (state.settled.size > LIMITS.settledMax) {
      const oldest = state.settled.keys().next().value
      if (oldest === undefined) break
      state.settled.delete(oldest)
    }
  }

  isSettled(state, callId) {
    const time = state.settled.get(callId)
    if (time === undefined) return false
    if (this.now() - time > LIMITS.settledTtlMs) {
      state.settled.delete(callId)
      return false
    }
    return true
  }

  /** Observe one committed live session event. */
  handleSessionEvent(session, event) {
    if (session === undefined || event === undefined) return
    const sessionId = session.id
    const state = this.stateOf(sessionId)
    const title = () => this.readTitle(session)
    switch (event.type) {
      case 'turn/start': {
        const turn = event.data.turn
        state.openTurn = turn
        state.turns.add(turn)
        this.resolve(sessionId, { type: 'finished' })
        this.resolve(sessionId, { type: 'error' })
        this.cancelFallback(sessionId, turn)
        // L1 orphan GC: approvals tied to turns that are no longer open are stale.
        // Approvals with an unknown turn (null) survive until any turn/end (L19).
        for (const [approvalId, info] of [...state.pendingApprovals]) {
          if (info.turn !== null && info.turn !== turn) {
            state.pendingApprovals.delete(approvalId)
            this.resolve(sessionId, { type: 'approval', approvalId })
          }
        }
        break
      }
      case 'turn/end': {
        const turn = event.data.turn
        const kind = event.data.reason?.kind
        if (state.openTurn === turn) state.openTurn = null
        this.cancelFallback(sessionId, turn)
        for (const [approvalId, info] of [...state.pendingApprovals]) {
          if (info.turn === turn || info.turn === null) {
            state.pendingApprovals.delete(approvalId)
            this.resolve(sessionId, { type: 'approval', approvalId })
          }
        }
        if (kind === 'completed' || kind === 'max-tokens') {
          this.resolve(sessionId, { type: 'error' }, { onlyTurn: turn })
          const detail = kind === 'max-tokens' ? 'достигнут лимит вывода' : SIGNAL_DETAILS.finished
          this.emitSignal(makeSignal({
            id: nextSignalId(), type: 'finished', sessionId, sessionTitle: title(), turn,
            detail, timestamp: this.now(),
          }))
        } else if (kind === 'error') {
          this.emitSignal(makeSignal({
            id: nextSignalId(), type: 'error', sessionId, sessionTitle: title(), turn,
            detail: errorText(event.data.reason?.error) || SIGNAL_DETAILS.error,
            timestamp: this.now(),
          }))
        } else {
          this.resolve(sessionId, { type: 'finished' }, { onlyTurn: turn })
          this.resolve(sessionId, { type: 'error' }, { onlyTurn: turn })
        }
        if (kind === 'aborted') this.onAbort(sessionId, turn)
        // K12 guard: a question whose turn ended without a closing result
        // downgrades to waiting after 2s, so a blocking signal cannot stick.
        for (const [callId, info] of [...state.questionOpen]) {
          if (info.turn !== turn) continue
          if (this.isSettled(state, callId)) continue
          const key = `${sessionId}:${callId}`
          if (this.downgradeTimers.has(key)) continue
          const timer = setTimeout(() => {
            this.downgradeTimers.delete(key)
            if (!state.questionOpen.has(callId)) return
            if (this.isSettled(state, callId)) return
            this.updateType(sessionId, callId, 'waiting')
          }, LIMITS.downgradeGuardMs)
          timer.unref?.()
          this.downgradeTimers.set(key, timer)
        }
        break
      }
      case 'tool/call': {
        if (event.data?.name !== 'ask_user_question') break
        const callId = event.data.callId
        state.openCalls.set(callId, { turn: event.data.turn })
        const open = state.questionOpen.get(callId)
        if (open !== undefined) {
          open.turn = event.data.turn
          // A replay while active must not promote waiting back to question.
          break
        }
        if (this.isSettled(state, callId)) break
        state.questionOpen.set(callId, { turn: event.data.turn })
        this.emitSignal(makeSignal({
          id: nextSignalId(),
          type: 'question',
          sessionId,
          sessionTitle: title(),
          turn: event.data.turn,
          callId,
          detail: SIGNAL_DETAILS.question,
          timestamp: this.now(),
        }))
        break
      }
      case 'tool/ptc-dispatch-start': {
        // A nested run_code sub-call starts; an ask_user_question in PTC mode
        // is tracked under its subCallId until its dispatch settles.
        if (event.data?.name !== 'ask_user_question') break
        const callId = event.data.subCallId
        if (typeof callId !== 'string') break
        state.openCalls.set(callId, { turn: state.openTurn })
        if (state.questionOpen.has(callId) || this.isSettled(state, callId)) break
        state.questionOpen.set(callId, { turn: state.openTurn })
        this.emitSignal(makeSignal({
          id: nextSignalId(),
          type: 'question',
          sessionId,
          sessionTitle: title(),
          turn: state.openTurn,
          callId,
          detail: SIGNAL_DETAILS.question,
          timestamp: this.now(),
        }))
        break
      }
      case 'tool/ptc-dispatch': {
        if (event.data?.name !== 'ask_user_question') break
        const callId = event.data.subCallId
        if (typeof callId !== 'string') break
        const info = state.questionOpen.get(callId)
        const known = info !== undefined || state.openCalls.has(callId) || this.isSettled(state, callId)
        if (!known) break
        const errorCode = event.data.error?.code
        const pending = pendingPayload(event.data.content)
        if (errorCode === 'TOOL_OUTCOME_UNKNOWN') {
          if (this.isSettled(state, callId)) {
            state.questionOpen.delete(callId)
            state.openCalls.delete(callId)
            break
          }
          this.clearDowngrade(sessionId, callId)
          state.questionOpen.set(callId, { turn: info?.turn ?? state.openTurn })
          state.openCalls.set(callId, { turn: state.openTurn })
          this.updateType(sessionId, callId, 'waiting')
          break
        }
        if (errorCode === 'TOOL_NOT_STARTED') {
          this.closeQuestion(sessionId, state, callId)
          break
        }
        if (pending !== undefined) {
          if (this.isSettled(state, callId)) {
            state.openCalls.delete(callId)
            break
          }
          this.clearDowngrade(sessionId, callId)
          if (info !== undefined) info.turn = info.turn ?? state.openTurn
          else state.questionOpen.set(callId, { turn: state.openTurn })
          state.openCalls.set(callId, { turn: state.openTurn })
          this.updateType(sessionId, callId, 'waiting')
          break
        }
        this.closeQuestion(sessionId, state, callId)
        break
      }
      case 'tool/result': {
        const callId = event.data.message?.toolCallId
        if (callId === undefined) break
        const info = state.questionOpen.get(callId)
        const known = info !== undefined || state.openCalls.has(callId) || this.isSettled(state, callId)
        if (!known) break
        const errorCode = event.data.error?.code
        const pending = pendingPayload(event.data.message?.content)
        if (errorCode === 'TOOL_OUTCOME_UNKNOWN') {
          if (this.isSettled(state, callId)) {
            state.questionOpen.delete(callId)
            state.openCalls.delete(callId)
            break
          }
          this.clearDowngrade(sessionId, callId)
          state.questionOpen.set(callId, { turn: event.data.turn ?? info?.turn ?? null })
          state.openCalls.set(callId, { turn: event.data.turn ?? null })
          this.updateType(sessionId, callId, 'waiting')
          break
        }
        if (errorCode === 'TOOL_NOT_STARTED') {
          this.closeQuestion(sessionId, state, callId)
          break
        }
        if (pending !== undefined) {
          if (this.isSettled(state, callId)) {
            state.openCalls.delete(callId)
            break
          }
          this.clearDowngrade(sessionId, callId)
          if (info !== undefined) info.turn = event.data.turn ?? info.turn ?? null
          else state.questionOpen.set(callId, { turn: event.data.turn ?? null })
          state.openCalls.set(callId, { turn: event.data.turn ?? null })
          this.updateType(sessionId, callId, 'waiting')
          break
        }
        this.closeQuestion(sessionId, state, callId)
        break
      }
      case 'user/message': {
        const source = event.data?.source
        if (source?.kind !== 'user-question-reply' || source.callId === undefined) break
        this.markSettled(state, source.callId)
        this.clearDowngrade(sessionId, source.callId)
        state.questionOpen.delete(source.callId)
        state.openCalls.delete(source.callId)
        this.resolve(sessionId, { type: 'question', callId: source.callId })
        this.resolve(sessionId, { type: 'waiting', callId: source.callId })
        break
      }
      case 'approval/asked': {
        const approvalId = event.data.id
        state.pendingApprovals.set(approvalId, { turn: state.openTurn })
        this.emitSignal(makeSignal({
          id: nextSignalId(),
          type: 'approval',
          sessionId,
          sessionTitle: title(),
          turn: state.openTurn,
          approvalId,
          detail: event.data.toolName ? `Одобрение: ${event.data.toolName}` : SIGNAL_DETAILS.approval,
          timestamp: this.now(),
        }))
        break
      }
      case 'approval/decided': {
        const approvalId = event.data.id
        state.pendingApprovals.delete(approvalId)
        this.resolve(sessionId, { type: 'approval', approvalId })
        break
      }
      default:
        break
    }
  }

  /**
   * Adopt a question restored from the session log so a live closing
   * tool/result or reply resolves its signal. No signal is emitted here.
   */
  adoptQuestion(sessionId, callId, { turn = null } = {}) {
    if (typeof callId !== 'string') return
    const state = this.stateOf(sessionId)
    if (!state.questionOpen.has(callId)) state.questionOpen.set(callId, { turn })
    if (!state.openCalls.has(callId)) state.openCalls.set(callId, { turn })
  }

  /**
   * Adopt a runtime-confirmed approval restored from the log so a live
   * approval/decided or turn/end resolves its signal.
   */
  adoptApproval(sessionId, approvalId, { turn = null } = {}) {
    if (typeof approvalId !== 'string') return
    const state = this.stateOf(sessionId)
    if (!state.pendingApprovals.has(approvalId)) state.pendingApprovals.set(approvalId, { turn })
  }

  closeQuestion(sessionId, state, callId) {
    this.markSettled(state, callId)
    this.clearDowngrade(sessionId, callId)
    state.questionOpen.delete(callId)
    state.openCalls.delete(callId)
    this.resolve(sessionId, { type: 'question', callId })
    this.resolve(sessionId, { type: 'waiting', callId })
  }

  /** Fallback path for an agent/error that is not followed by turn/end. */
  handleAgentError(payload) {
    if (!isRecord(payload)) return
    const session = payload.agent?.session
    const sessionId = session?.id ?? payload.agent?.id
    const turn = payload.turn
    if (sessionId === undefined || !Number.isFinite(turn)) return
    const key = `${sessionId}:${String(turn)}`
    if (this.errorTimers.has(key)) return
    const timer = setTimeout(() => {
      this.errorTimers.delete(key)
      const state = this.sessions.get(sessionId)
      if (state === undefined || !state.turns.has(turn)) return
      this.emitSignal(makeSignal({
        id: nextSignalId(),
        type: 'error',
        sessionId,
        sessionTitle: this.readTitle(session),
        turn,
        detail: errorText(payload.error) || SIGNAL_DETAILS.error,
        timestamp: this.now(),
      }))
    }, 1000)
    timer.unref?.()
    this.errorTimers.set(key, timer)
  }

  cancelFallback(sessionId, turn) {
    const key = `${sessionId}:${String(turn)}`
    const timer = this.errorTimers.get(key)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.errorTimers.delete(key)
    }
  }

  clearDowngrade(sessionId, callId) {
    const key = `${sessionId}:${callId}`
    const timer = this.downgradeTimers.get(key)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.downgradeTimers.delete(key)
    }
  }

  /** Drop transient state for a disposed session. */
  disposeSession(sessionId) {
    for (const key of [...this.errorTimers.keys()]) {
      if (key.startsWith(`${sessionId}:`)) this.cancelFallback(sessionId, key.slice(sessionId.length + 1))
    }
    for (const key of [...this.downgradeTimers.keys()]) {
      if (key.startsWith(`${sessionId}:`)) this.clearDowngrade(sessionId, key.slice(sessionId.length + 1))
    }
    this.sessions.delete(sessionId)
  }

  dispose() {
    for (const timer of this.errorTimers.values()) clearTimeout(timer)
    this.errorTimers.clear()
    for (const timer of this.downgradeTimers.values()) clearTimeout(timer)
    this.downgradeTimers.clear()
    this.sessions.clear()
  }
}

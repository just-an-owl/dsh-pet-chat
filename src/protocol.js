/** Shared vocabulary for the Desktop Pet host plugin and its tests. */

export const PROTOCOL_VERSION = 1
export const SIGNAL_TYPES = ['finished', 'question', 'approval', 'error', 'waiting']
export const BLOCKING_TYPES = new Set(['approval', 'question'])
export const NON_BLOCKING_TYPES = ['finished', 'error', 'waiting']
export const PRIORITY = {
  approval: 5,
  question: 4,
  error: 3,
  finished: 2,
  waiting: 1,
}

export const LIMITS = {
  assetBytes: 10 * 1024 * 1024,
  imageSide: 4096,
  gifFrames: 300,
  decodePixels: 64 * 1000 * 1000,
  protocolLine: 64 * 1024,
  text: 200,
  stdinQueue: 1000,
  dispatcherQueue: 64,
  activationBuffer: 1024,
  presenceTtlMs: 15_000,
  presenceHeartbeatMs: 5_000,
  readyTimeoutMs: 10_000,
  pingIntervalMs: 5_000,
  pongTimeoutMs: 2_000,
  uiPingIntervalMs: 30_000,
  uiPongTimeoutMs: 30_000,
  quitTimeoutMs: 2_000,
  errorResetMs: 60_000,
  uiHangNoResetMs: 60_000,
  restartsPerHour: 5,
  startupDeadlineMs: 60_000,
  questionDebounceMs: 300,
  downgradeGuardMs: 2_000,
  settledTtlMs: 24 * 60 * 60 * 1000,
  settledMax: 512,
  tombstoneTtlMs: 24 * 60 * 60 * 1000,
  restoreWaitingMaxAgeMs: 24 * 60 * 60 * 1000,
}

export const DEFAULTS = {
  enabled: true,
  prestart: true,
  size: 160,
  corner: 'bottom-right',
  monitor: 'primary',
  margin: 24,
  suppressWhenFocused: true,
  clickable: false,
  dismiss: { mode: 'auto', seconds: 8, overrides: {} },
  throttleSeconds: 15,
  blockingRotateSeconds: 20,
  openUrlTemplate: '',
  maxRepeats: 3,
  queueTtlSeconds: 120,
  queueMaxLength: 32,
  restoreMax: 10,
  starvationSeconds: 30,
  clickAck: true,
  restartBackoff: [1, 2, 4, 8, 16],
  bindings: {},
}

export const SIGNAL_DETAILS = {
  finished: 'Агент закончил ответ',
  question: 'Агент задал вопрос',
  approval: 'Инструмент ждёт разрешения',
  error: 'Ошибка агента',
  waiting: 'Вопрос ждёт ответа',
}

/** Truncate text to at most `max` grapheme clusters. */
export function truncateGraphemes(input, max = LIMITS.text) {
  if (typeof input !== 'string') return ''
  const text = input.replace(/\s+/g, ' ').trim()
  if (text.length === 0) return ''
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    try {
      const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
      let out = ''
      let count = 0
      for (const part of segmenter.segment(text)) {
        if (count >= max) break
        out += part.segment
        count += 1
      }
      return out
    } catch {
      // Fall through to code points.
    }
  }
  return Array.from(text).slice(0, max).join('')
}

/** Turn a reason value into a short safe string. */
export function reasonText(reason) {
  if (reason === null || reason === undefined) return ''
  if (typeof reason === 'string') return truncateGraphemes(reason)
  if (typeof reason === 'object') {
    const parts = []
    if (typeof reason.kind === 'string') parts.push(reason.kind)
    if (reason.message !== undefined) parts.push(String(reason.message))
    else if (reason.error !== undefined) parts.push(errorText(reason.error))
    else if (reason.reason !== undefined) parts.push(reasonText(reason.reason))
    else if (reason.cause !== undefined) parts.push(errorText(reason.cause))
    return truncateGraphemes(parts.join(': '))
  }
  return truncateGraphemes(String(reason))
}

/** Readable text from an arbitrary error value. */
export function errorText(error) {
  if (error === null || error === undefined) return ''
  if (typeof error === 'string') return error
  if (error instanceof Error) return error.message
  if (typeof error === 'object') {
    if (typeof error.message === 'string') return error.message
    if (typeof error.reason === 'string') return error.reason
    try {
      return JSON.stringify(error)
    } catch {
      return String(error)
    }
  }
  return String(error)
}

/** Identity key of one attention signal. */
export function signalKey(type, sessionId, { turn, callId, approvalId } = {}) {
  if (type === 'finished' || type === 'error') return `${sessionId}:t${String(turn)}:${type}`
  if (type === 'question' || type === 'waiting') return `${sessionId}:c${String(callId)}`
  if (type === 'approval') return `${sessionId}:a${String(approvalId)}`
  throw new Error('unknown signal type: ' + String(type))
}

/** Deep clone plain JSON values. */
export function cloneJson(value) {
  if (value === undefined) return undefined
  return JSON.parse(JSON.stringify(value))
}

/** Wait for one macrotask; used by tests and activation ordering. */
export function defer() {
  return new Promise(resolve => setTimeout(resolve, 0))
}

/** Monotonic clock helper used by policy tests. */
export function nowText(timestamp) {
  const d = new Date(timestamp)
  return Number.isNaN(d.getTime()) ? '' : d.toISOString()
}

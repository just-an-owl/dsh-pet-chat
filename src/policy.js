/** Notification policy: dedup, throttling, queue, priorities, repeats, rotation, presence. */
import {
  BLOCKING_TYPES,
  LIMITS,
  PRIORITY,
  SIGNAL_DETAILS,
  signalKey,
} from './protocol.js'
import { dismissRule } from './config-normalize.js'

function isBlocking(entry) {
  return BLOCKING_TYPES.has(entry.type)
}

function priorityOf(type) {
  return PRIORITY[type] ?? 0
}

/**
 * The state machine behind every attention show. The overlay process only
 * renders what this policy tells it to; the policy never talks to the OS.
 */
export class NotificationPolicy {
  constructor({
    config,
    now = () => Date.now(),
    effects,
    log = () => {},
    random = Math.random,
  }) {
    this.now = now
    this.effects = effects
    this.log = log
    this.random = random
    this.config = config
    this.entries = new Map()
    this.tombstones = new Map()
    this.current = null
    this.presence = new Map()
    this.lastClickAt = new Map()
    this.rotateCandidates = 0
    this.pickCounters = new Map()
    this.enabled = config.enabled !== false
  }

  // ---------------------------------------------------------------- helpers

  logLine(...parts) {
    try {
      this.log(parts.join(' '))
    } catch {
      // Logging must never break the policy.
    }
  }

  ruleFor(type) {
    return dismissRule(this.config, type)
  }

  cadenceMs(entry) {
    const rule = this.ruleFor(entry.type)
    const throttle = this.config.throttleSeconds * 1000
    if (rule.mode === 'untilAck') {
      return Math.max(throttle, this.config.blockingRotateSeconds * 1000)
    }
    return Math.max(throttle, rule.seconds * 1000)
  }

  eligibleToShow(entry, now = this.now()) {
    if (this.tombstones.has(entry.key)) return false
    if (this.isSuppressed(entry.sessionId, now)) return false
    if (entry.eligibleAt !== undefined && entry.eligibleAt !== null && now < entry.eligibleAt) return false
    // Blocking signals never expire on a timer: once their suppression or
    // explicit hide window ends they may be shown again. The re-show cadence
    // (L7) is max(throttleSeconds, blockingRotateSeconds); rotation among
    // several visible blocking signals is driven by tickRotation, which owns
    // the "never rotate a lone blocking signal" guard.
    if (BLOCKING_TYPES.has(entry.type)) {
      if (entry.lastShowStart === null || entry.lastShowStart === undefined) return true
      const cadence = Math.max(this.config.throttleSeconds, this.config.blockingRotateSeconds) * 1000
      return now >= entry.lastShowStart + cadence
    }
    if (entry.lastShowStart === null || entry.lastShowStart === undefined) return true
    return now >= entry.lastShowStart + this.cadenceMs(entry)
  }

  isRotationTime(entry, now) {
    if (!(this.config.blockingRotateSeconds > 0)) return false
    if (entry.lastShowStart === null || entry.lastShowStart === undefined) return false
    return now >= entry.lastShowStart + this.config.blockingRotateSeconds * 1000
  }

  isSuppressed(sessionId, now = this.now()) {
    if (!this.config.suppressWhenFocused) return false
    for (const record of this.presence.values()) {
      if (record.sessionId !== sessionId) continue
      if (!record.visible || !record.focused) continue
      if (now - record.updatedAt > LIMITS.presenceTtlMs) continue
      return true
    }
    return false
  }

  /** Whether the session has a live suppressing presence record. */

  purgePresence(now = this.now()) {
    for (const [clientId, record] of [...this.presence]) {
      if (now - record.updatedAt > LIMITS.presenceTtlMs) this.presence.delete(clientId)
    }
  }

  purgeTombstones(now = this.now()) {
    for (const [key, record] of [...this.tombstones]) {
      if (now - record.at > LIMITS.tombstoneTtlMs) this.tombstones.delete(key)
    }
  }

  // ---------------------------------------------------------------- presence

  updatePresence(payload, now = this.now()) {
    if (!payload || typeof payload.clientId !== 'string' || payload.clientId.length === 0) return
    const existing = this.presence.get(payload.clientId)
    const seq = Number.isFinite(payload.seq) ? payload.seq : 0
    if (existing !== undefined && seq <= existing.seq) return
    this.presence.set(payload.clientId, {
      seq,
      sessionId: typeof payload.sessionId === 'string' ? payload.sessionId : null,
      visible: payload.visible === true,
      focused: payload.focused === true,
      updatedAt: now,
    })
    this.purgePresence(now)
    this.tick(now)
  }

  // ---------------------------------------------------------------- signals

  signalUpserted(signal, { restored = false } = {}) {
    if (!this.enabled) return
    const now = this.now()
    this.purgeTombstones(now)
    const existing = this.entries.get(signal.key)
    if (existing !== undefined) {
      existing.detail = signal.detail ?? existing.detail
      existing.sessionTitle = signal.sessionTitle ?? existing.sessionTitle
      if (!restored && existing.lastShowStart === null) existing.timestamp = signal.timestamp ?? existing.timestamp
      this.tick(now)
      return
    }
    if (this.tombstones.has(signal.key) && !BLOCKING_TYPES.has(signal.type)) {
      this.logLine('dedup by tombstone', signal.key)
      return
    }
    // Non-blocking queue cap. Blocking signals live outside queueMaxLength.
    if (!BLOCKING_TYPES.has(signal.type)) {
      const queued = [...this.entries.values()].filter(e => !isBlocking(e) && e !== this.current?.entry)
      if (queued.length >= this.config.queueMaxLength) {
        const victim = this.pickEvictionVictim(queued)
        if (victim === undefined || priorityOf(signal.type) < priorityOf(victim.type)) {
          this.logLine('queue full, signal rejected', signal.key)
          return
        }
        this.entries.delete(victim.key)
        this.logLine('queue full, evicted', victim.key)
      }
    }
    const entry = {
      id: signal.id,
      key: signal.key,
      type: signal.type,
      sessionId: signal.sessionId,
      sessionTitle: signal.sessionTitle ?? '',
      turn: signal.turn ?? null,
      refId: signal.refId ?? null,
      timestamp: signal.timestamp ?? now,
      detail: signal.detail ?? '',
      enqueuedAt: now,
      eligibleAt: restored
        ? null
        : signal.type === 'question' ? now + LIMITS.questionDebounceMs : null,
      lastShowStart: null,
      showCount: 0,
      tombstone: false,
      asset: null,
      restored: restored === true,
    }
    this.entries.set(entry.key, entry)
    this.tick(now)
  }

  pickEvictionVictim(queued) {
    let best
    for (const entry of queued) {
      if (best === undefined) { best = entry; continue }
      const p = priorityOf(entry.type)
      const bp = priorityOf(best.type)
      if (p < bp || (p === bp && entry.enqueuedAt < best.enqueuedAt)) best = entry
    }
    return best
  }

  findEntries(sessionId, selector) {
    const result = []
    for (const entry of this.entries.values()) {
      if (entry.sessionId !== sessionId) continue
      if (selector(entry)) result.push(entry)
    }
    return result
  }

  removeEntry(entry, reason = 'resolved') {
    if (!this.entries.has(entry.key)) return
    if (this.current?.entry === entry) {
      this.current = null
      this.effects.hide()
    }
    this.entries.delete(entry.key)
    this.logLine('signal removed', entry.key, reason)
  }

  removeTombstoneFor(entryOrKey, type, sessionId, turn, callId, approvalId) {
    let key = typeof entryOrKey === 'string' ? entryOrKey : entryOrKey?.key
    if (key === undefined) {
      if (type === 'approval') key = signalKey('approval', sessionId, { approvalId })
      else if (type === 'question' || type === 'waiting') key = signalKey('question', sessionId, { callId })
      else if (type === 'finished' || type === 'error') key = signalKey(type, sessionId, { turn })
    }
    if (key !== undefined) this.tombstones.delete(key)
    if (type === 'finished' || type === 'error' || type === undefined) {
      for (const [tkey, record] of [...this.tombstones]) {
        if (type !== undefined && record.type !== type) continue
        if (turn !== undefined && record.turn !== undefined && record.turn !== turn) continue
        if (record.sessionId === sessionId) this.tombstones.delete(tkey)
      }
    }
    if ((type === 'question' || type === 'waiting' || type === undefined) && callId !== undefined) {
      for (const [tkey, record] of [...this.tombstones]) {
        if (record.sessionId === sessionId && record.callId === callId) this.tombstones.delete(tkey)
      }
      this.tombstones.delete(signalKey('question', sessionId, { callId }))
    }
  }

  signalResolved(sessionId, { type, turn, callId, approvalId } = {}) {
    const matched = []
    for (const entry of this.entries.values()) {
      if (entry.sessionId !== sessionId) continue
      let hit = false
      if ((type === 'question' || type === 'waiting') && callId !== undefined) {
        hit = (entry.type === 'question' || entry.type === 'waiting') && entry.refId === callId
      } else if (type === 'approval' && approvalId !== undefined) {
        hit = entry.type === 'approval' && entry.refId === approvalId
      } else if (type === 'finished' || type === 'error') {
        hit = entry.type === type && (turn === undefined || entry.turn === turn)
      } else if (type === undefined) {
        hit = true
      }
      if (hit) matched.push(entry)
    }
    for (const entry of matched) {
      this.removeTombstoneFor(entry, entry.type, sessionId, entry.turn, entry.type === 'question' || entry.type === 'waiting' ? entry.refId : undefined, entry.type === 'approval' ? entry.refId : undefined)
      this.removeEntry(entry)
    }
    this.removeTombstoneFor(undefined, type, sessionId, turn, callId, approvalId)
    if (type === 'finished' || type === 'error') {
      // Session-wide turn/start resolution has no turn; leave only exact keys else.
    }
    this.tick(this.now())
  }

  signalTypeChanged(sessionId, callId, newType) {
    const entry = this.entries.get(signalKey('question', sessionId, { callId }))
    if (entry === undefined) {
      this.logLine('type change for unknown signal', sessionId, callId, newType)
      return
    }
    if (newType === 'waiting' && entry.type === 'question') {
      entry.type = 'waiting'
      entry.showCount = 0
      entry.eligibleAt = null
      entry.asset = null
      if (this.current?.entry === entry) {
        const now = this.now()
        const rule = this.ruleFor(entry.type)
        entry.lastShowStart = now
        this.current = {
          entry,
          showStart: now,
          reason: 'preempt',
          mode: rule.mode,
          seconds: rule.seconds,
          counted: false,
        }
        this.effects.present(entry, 'preempt', { mode: rule.mode, seconds: rule.seconds })
      }
      this.tick(this.now())
      return
    }
    if (newType === 'waiting' && entry.type === 'waiting') {
      entry.eligibleAt = null
      return
    }
    // Waiting must not be promoted to question (downgrade-only).
    this.logLine('type change ignored', entry.type, '->', newType)
  }

  abort(sessionId, turn) {
    for (const entry of [...this.entries.values()]) {
      if (entry.sessionId !== sessionId) continue
      if (!(entry.type === 'finished' || entry.type === 'error' || entry.type === 'waiting')) continue
      if (entry.turn !== turn) continue
      if (this.current?.entry === entry) {
        this.hideCurrent('hidden', { count: false })
        // The currently shown non-blocking signal returns to the queue and
        // stays active until its TTL or the next resolver.
        continue
      }
      this.entries.delete(entry.key)
      this.logLine('aborted queue signal removed', entry.key)
    }
    this.tick(this.now())
  }

  sessionDisposed(sessionId) {
    for (const entry of [...this.entries.values()]) {
      if (entry.sessionId === sessionId) this.removeEntry(entry, 'session-disposed')
    }
    for (const [key, record] of [...this.tombstones]) {
      if (record.sessionId === sessionId) this.tombstones.delete(key)
    }
    for (const [clientId, record] of [...this.presence]) {
      if (record.sessionId === sessionId) this.presence.delete(clientId)
    }
    this.tick(this.now())
  }

  // ---------------------------------------------------------------- selection

  visibleBlocking(now = this.now()) {
    const list = []
    for (const entry of this.entries.values()) {
      if (!BLOCKING_TYPES.has(entry.type)) continue
      if (this.tombstones.has(entry.key)) continue
      if (entry.eligibleAt !== null && entry.eligibleAt !== undefined && now < entry.eligibleAt) continue
      if (this.isSuppressed(entry.sessionId, now)) continue
      list.push(entry)
    }
    return list
  }

  pickBlocking(candidates) {
    let best
    for (const entry of candidates) {
      if (best === undefined) { best = entry; continue }
      const a = entry.lastShowStart ?? -Infinity
      const b = best.lastShowStart ?? -Infinity
      if (a < b || (a === b && entry.enqueuedAt < best.enqueuedAt)) best = entry
    }
    return best
  }

  nonBlockingCandidates(now = this.now()) {
    return [...this.entries.values()].filter(entry =>
      !BLOCKING_TYPES.has(entry.type)
      && this.tombstones.has(entry.key) === false
      && this.isSuppressed(entry.sessionId, now) === false
      && (entry.eligibleAt === null || entry.eligibleAt === undefined || now >= entry.eligibleAt),
    )
  }

  pickNonBlocking(candidates, now = this.now()) {
    const starving = this.config.starvationSeconds > 0
      ? candidates.filter(e => now - e.enqueuedAt >= this.config.starvationSeconds * 1000)
      : []
    if (starving.length > 0) {
      starving.sort((a, b) => a.enqueuedAt - b.enqueuedAt)
      return starving[0]
    }
    let best
    for (const entry of candidates) {
      if (best === undefined) { best = entry; continue }
      const p = priorityOf(entry.type)
      const bp = priorityOf(best.type)
      if (p > bp || (p === bp && entry.enqueuedAt < best.enqueuedAt)) best = entry
    }
    return best
  }

  pickNext(now = this.now(), { exclude } = {}) {
    const blocking = this.visibleBlocking(now).filter(e => e !== exclude && this.eligibleToShow(e, now))
    const nonBlocking = this.nonBlockingCandidates(now).filter(e => e !== exclude && this.eligibleToShow(e, now))
    const b = this.pickBlocking(blocking)
    const n = this.pickNonBlocking(nonBlocking, now)
    if (b === undefined) return n
    if (n === undefined) return b
    // "Between the sets — the type priority."
    if (priorityOf(b.type) !== priorityOf(n.type)) {
      return priorityOf(b.type) > priorityOf(n.type) ? b : n
    }
    return b
  }

  // ---------------------------------------------------------------- showing

  present(entry, reason = 'preempt') {
    const now = this.now()
    const rule = this.ruleFor(entry.type)
    const previous = this.current
    if (previous !== null && previous.test !== true && previous.entry !== undefined) {
      // Preemption of a non-blocking show within its dismiss window does not
      // consume a repeat; in untilAck an interrupted show never counts.
      const wasBlocking = BLOCKING_TYPES.has(previous.entry.type)
      const shownFor = now - previous.showStart
      const untouched = wasBlocking || shownFor < (previous.seconds ?? 0) * 1000
      if (untouched && !previous.counted) {
        previous.entry.showCount = Math.max(0, previous.entry.showCount - 1)
      }
      previous.counted = true
    }
    entry.lastShowStart = now
    entry.eligibleAt = null
    entry.showCount += 1
    if (entry.asset === null) {
      entry.asset = this.effects.pickAsset(entry)
    }
    this.current = {
      entry,
      showStart: now,
      reason,
      mode: rule.mode,
      seconds: rule.seconds,
      counted: false,
    }
    this.effects.present(entry, reason, { mode: rule.mode, seconds: rule.seconds, asset: entry.asset })
  }

  hideCurrent(reason, { count = true } = {}) {
    const current = this.current
    if (current === null) return
    const entry = current.entry
    if (current.test !== true && entry !== undefined) {
      if (count) {
        current.counted = true
      } else if (current.counted) {
        current.counted = false
        entry.showCount = Math.max(0, entry.showCount - 1)
      } else if (reason === 'replaced' || reason === 'rotated' || reason === 'suppressed') {
        entry.showCount = Math.max(0, entry.showCount - 1)
      }
    }
    this.current = null
    this.effects.hide()
  }

  onTimeout(entry, current, now) {
    if (entry !== undefined) {
      // The show already counted when it started.
      current.counted = true
      if (entry.showCount >= this.config.maxRepeats) {
        this.entries.delete(entry.key)
        this.tombstones.set(entry.key, {
          type: entry.type,
          sessionId: entry.sessionId,
          turn: entry.turn,
          callId: entry.type === 'question' || entry.type === 'waiting' ? entry.refId : undefined,
          at: now,
        })
        this.logLine('maxRepeats exhausted, tombstone', entry.key)
      }
    }
    this.current = null
  }

  // ---------------------------------------------------------------- overlay events

  handleOverlayEvent(event) {
    if (!event || typeof event !== 'object') return
    const now = this.now()
    if (event.event === 'clicked') {
      const current = this.current
      if (current === null || current.entry === undefined || current.entry.id !== event.id) return
      if (current.test === true) return
      const last = this.lastClickAt.get(event.id)
      if (last !== undefined && now - last < 1500) return
      this.lastClickAt.set(event.id, now)
      this.effects.click(current.entry)
      return
    }
    if (event.event === 'dismissed') {
      const current = this.current
      if (current === null) return
      if (current.test === true) {
        if (current.id === event.id) this.current = null
        return
      }
      const entry = current.entry
      if (entry === undefined || entry.id !== event.id) return
      const reason = event.reason
      if (reason === 'timeout') {
        this.onTimeout(entry, current, now)
      } else if (reason === 'click') {
        // The overlay only sends dismissed(click) after a successful open,
        // and never for blocking types (approval/question) in untilAck. As a
        // second line of defence a blocking signal is never hidden by a click:
        // it must be resolved (or hidden explicitly from the panel).
        if (BLOCKING_TYPES.has(entry.type)) return
        this.current = null
        if ((entry.type === 'finished' || entry.type === 'error') && this.config.clickAck) {
          this.signalResolved(entry.sessionId, { type: entry.type, turn: entry.turn })
        }
      } else if (reason === 'hidden') {
        this.current = null
        if (!current.counted && entry.showCount > 0 && current.reason === 'suppressed') {
          entry.showCount = Math.max(0, entry.showCount - 1)
        }
      } else if (reason === 'quit') {
        this.current = null
      } else if (reason === 'replaced' || reason === 'rotated') {
        // The host already switched current when it sent the replacing show.
        if (this.current?.entry === entry) {
          this.current = null
          entry.showCount = Math.max(0, entry.showCount - 1)
        }
      }
      this.tick(now)
    }
  }

  // ---------------------------------------------------------------- panel actions

  hideFor(signalId, minutes) {
    const entry = [...this.entries.values()].find(e => e.id === signalId)
    if (entry === undefined) return false
    const until = this.now() + Math.max(1, minutes) * 60_000
    entry.eligibleAt = until
    if (this.current?.entry === entry) {
      this.hideCurrent('hidden', { count: false })
    }
    return true
  }

  clearSignal(signalId) {
    const entry = [...this.entries.values()].find(e => e.id === signalId)
    if (entry === undefined) return false
    this.removeTombstoneFor(entry, entry.type, entry.sessionId, entry.turn,
      entry.type === 'question' || entry.type === 'waiting' ? entry.refId : undefined,
      entry.type === 'approval' ? entry.refId : undefined)
    this.removeEntry(entry, 'manual')
    this.tick(this.now())
    return true
  }

  clearAll() {
    if (this.current !== null) {
      this.current = null
      this.effects.hide()
    }
    this.entries.clear()
    this.tombstones.clear()
    this.lastClickAt.clear()
  }

  testShow(type) {
    if (this.current !== null) return { ok: false, error: 'real show active' }
    const now = this.now()
    const id = `test-${now}-${Math.floor(this.random() * 1e9)}`
    const entry = {
      id,
      key: `test:${id}`,
      type,
      sessionId: 'test-session',
      sessionTitle: 'Проверка',
      turn: null,
      refId: null,
      timestamp: now,
      detail: SIGNAL_DETAILS[type] ?? '',
      enqueuedAt: now,
      eligibleAt: null,
      lastShowStart: now,
      showCount: 0,
      tombstone: false,
      asset: null,
      restored: false,
      test: true,
    }
    entry.asset = this.effects.pickAsset(entry)
    this.current = {
      test: true,
      id,
      entry,
      showStart: now,
      reason: 'preempt',
      // A synthetic test show is never blocking: it auto-dismisses even for
      // approval/question types, otherwise no resolver would ever hide it.
      mode: 'auto',
      seconds: this.config.dismiss.seconds,
      counted: false,
    }
    this.effects.present(entry, 'preempt', {
      mode: 'auto',
      seconds: this.config.dismiss.seconds,
      asset: entry.asset,
    })
    return { ok: true, id }
  }

  /** Re-send the current show after the overlay process restarted. */
  resyncShow() {
    const current = this.current
    if (current === null) return
    const entry = current.entry
    if (entry === undefined) return
    if (current.test !== true && this.isSuppressed(entry.sessionId)) {
      // The overlay restarted while the signal is suppressed: it must stay
      // hidden rather than flashing over the visible session.
      this.hideCurrent('hidden', { count: false })
      return
    }
    const rule = this.ruleFor(entry.type)
    const opts = {
      mode: current.mode ?? rule.mode,
      seconds: current.seconds ?? rule.seconds,
      reason: current.reason === 'rotation' ? 'rotation' : 'preempt',
      asset: entry.asset,
    }
    if (typeof this.effects.resend === 'function') {
      // The host resends the already-counted show: no showCount change.
      this.effects.resend(entry, opts)
    } else {
      // A transport resend: the policy already counted this show, so neither
      // showCount nor the current show changes here.
      this.effects.present(entry, opts.reason, { mode: opts.mode, seconds: opts.seconds, asset: entry.asset })
    }
  }

  /** Hide a synthetic test show without touching any real signal. */
  hideTest() {
    const current = this.current
    if (current === null || current.test !== true) return false
    this.current = null
    this.effects.hide()
    return true
  }

  assetRemoved(assetId) {
    for (const entry of this.entries.values()) {
      if (entry.asset?.assetId === assetId) entry.asset = null
    }
    if (this.current?.entry?.asset?.assetId === assetId) {
      this.hideCurrent('hidden', { count: false })
      this.current = null
      this.tick(this.now())
    }
  }

  // ---------------------------------------------------------------- tick

  tick(now = this.now()) {
    this.purgePresence(now)
    this.purgeTombstones(now)
    // Queue TTL for non-blocking entries (from first enqueue, never moved).
    for (const entry of [...this.entries.values()]) {
      if (BLOCKING_TYPES.has(entry.type)) continue
      if (now - entry.enqueuedAt > this.config.queueTtlSeconds * 1000) {
        this.removeEntry(entry, 'ttl')
      }
    }
    // Presence suppression of the current show.
    const current = this.current
    if (current !== null && current.test !== true && current.entry !== undefined) {
      if (this.isSuppressed(current.entry.sessionId, now)) {
        this.hideCurrent('suppressed', { count: false })
      }
    } else if (current !== null && current.test === true) {
      // A test show has no real session; it is unaffected by presence.
    }
    this.tickRotation(now)
    this.ensureShow(now)
  }

  tickRotation(now) {
    const current = this.current
    if (current === null || current.test === true || current.entry === undefined) return
    const entry = current.entry
    if (!BLOCKING_TYPES.has(entry.type)) return
    if (!(this.config.blockingRotateSeconds > 0)) return
    const blocking = this.visibleBlocking(now).filter(e => this.isSuppressed(e.sessionId, now) === false)
    if (blocking.length < 2) return
    if (now - current.showStart < this.config.blockingRotateSeconds * 1000) return
    const next = this.pickBlocking(blocking.filter(e => e !== entry))
    if (next === undefined || next === entry) return
    // Rotation does not wait for throttle and is not a resolver.
    this.present(next, 'rotation')
  }

  ensureShow(now) {
    const current = this.current
    if (current !== null) {
      const currentEntry = current.entry
      if (currentEntry === undefined) return
      const candidate = this.pickNext(now, { exclude: currentEntry })
      if (candidate === undefined) return
      const currentBlocking = BLOCKING_TYPES.has(currentEntry.type)
      const candidateBlocking = BLOCKING_TYPES.has(candidate.type)
      if (priorityOf(candidate.type) <= priorityOf(currentEntry.type)) return
      if (currentBlocking && candidateBlocking) {
        // Blocking-to-blocking preemption is allowed only by strictly higher
        // priority; rotation handles the rest.
      }
      this.present(candidate, 'preempt')
      return
    }
    if (this.current !== null && this.current.test === true) return
    let next = this.pickNext(now)
    if (next === undefined) return
    // Non-blocking signals currently not eligible due to cadence can wait;
    // pickNext filters them.
    this.present(next, 'preempt')
  }

  setConfig(config) {
    const previousEnabled = this.enabled
    this.config = config
    this.enabled = config.enabled !== false
    if (!this.enabled) {
      this.clearAll()
      return
    }
    if (!previousEnabled && this.enabled) {
      this.tick(this.now())
    }
    this.tick(this.now())
  }

  snapshot() {
    const active = [...this.entries.values()].map(entry => ({
      id: entry.id,
      key: entry.key,
      type: entry.type,
      sessionId: entry.sessionId,
      sessionTitle: entry.sessionTitle,
      turn: entry.turn,
      detail: entry.detail,
      ageMs: Math.max(0, this.now() - entry.enqueuedAt),
      showCount: entry.showCount,
      blocked: BLOCKING_TYPES.has(entry.type),
      shown: this.current?.entry === entry,
      suppressed: this.isSuppressed(entry.sessionId),
    }))
    return {
      active,
      current: this.current === null ? null : {
        id: this.current.entry?.id ?? this.current.id,
        type: this.current.entry?.type,
        test: this.current.test === true,
      },
    }
  }
}

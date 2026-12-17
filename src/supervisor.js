/** Overlay process supervisor: launch, JSONL protocol, watchdog, backoff, status. */
import { spawn as nodeSpawn } from 'node:child_process'
import { LIMITS, PROTOCOL_VERSION } from './protocol.js'
import { normalizeConfig } from './config-normalize.js'

const STATUS = {
  stopped: 'stopped',
  starting: 'starting',
  ready: 'ready',
  alreadyRunning: 'already-running',
  unavailablePolicy: 'unavailable: policy',
  unavailableEnvironment: 'unavailable: environment',
  unavailableVersion: 'unavailable: version',
  unavailableFailures: 'unavailable: failures',
}

/** Build the overlay show command from a signal and its resolved asset. */
export function makeShowCommand({ signal, assetPath, animation, position, dismiss, clickable, reason }) {
  return {
    v: PROTOCOL_VERSION,
    cmd: 'show',
    id: signal.id,
    type: signal.type,
    sessionId: signal.sessionId,
    sessionTitle: signal.sessionTitle ?? '',
    detail: signal.detail ?? '',
    assetPath,
    animation: animation ?? { kind: 'static' },
    position,
    dismiss,
    clickable: clickable === true,
    reason: reason === 'rotation' ? 'rotation' : 'preempt',
  }
}

export class OverlaySupervisor {
  constructor({
    spawn = nodeSpawn,
    config,
    scriptPath,
    assetRoots,
    powershellPath,
    instance,
    log = () => {},
    onStatus = () => {},
    onEvent = () => {},
    onCrash = () => {},
    onReady = () => {},
    now = () => Date.now(),
    timers = { setTimeout, clearTimeout, setInterval, clearInterval },
    env = process.env,
    cwd,
  }) {
    this.spawn = spawn
    this.config = normalizeConfig(config)
    this.scriptPath = scriptPath
    this.assetRoots = assetRoots ?? []
    this.powershellPath = powershellPath
    this.instance = instance
    this.log = log
    this.onStatus = onStatus
    this.onEvent = onEvent
    this.onCrash = onCrash
    this.onReady = onReady
    this.now = now
    this.timers = timers
    this.env = env
    this.cwd = cwd
    this.status = STATUS.stopped
    this.statusError = null
    this.protocol = null
    this.pid = null
    this.ready = false
    this.stopping = false
    this.desired = true
    this.pending = new Map() // key → command
    this.writeQueue = []
    this.writeScheduled = false
    this.seq = 0
    this.uiSeq = 0
    this.pingTimer = null
    this.uiTimer = null
    this.readyTimer = null
    this.awaitingPong = null
    this.missedPongs = 0
    this.awaitingUiPong = null
    this.uiHang = false
    this.startedAt = null
    this.failures = 0
    this.restartIndex = 0
    this.restartHistory = []
    this.restartTimer = null
    this.stderrWindow = []
    this.stderrDropped = 0
    this.stdoutBuffer = ''
    this.lastConfig = null
    this.lastShow = null
    this.manualRetry = false
    this.unavailableReason = null
    this.child = null
  }

  get isRunning() {
    return this.child !== null
  }

  setStatus(status, error = null) {
    if (this.status !== status || this.statusError !== error) {
      this.status = status
      this.statusError = error
      try {
        this.onStatus(status, error)
      } catch (err) {
        this.log('[desktop-pet] status listener failed: ' + String(err))
      }
    }
  }

  buildArgs() {
    const args = [
      '-NoProfile',
      '-STA',
      '-ExecutionPolicy', 'Bypass',
      '-File', this.scriptPath,
      '-ParentPid', String(process.pid),
      '-Instance', this.instance,
      '-AssetRoots', JSON.stringify(this.assetRoots),
    ]
    return args
  }

  /** Start the overlay process (idempotent while running). */
  start() {
    if (!this.config.enabled) return
    if (this.child !== null) return
    if (this.status.startsWith('unavailable')) return
    if (this.restartTimer !== null) return
    this.desired = true
    this.stopping = false
    this.ready = false
    this.protocol = null
    this.pid = null
    this.stdoutBuffer = ''
    this.missedPongs = 0
    this.awaitingUiPong = null
    this.uiHang = false
    this.startedAt = this.now()
    this.setStatus(STATUS.starting)
    let child
    try {
      child = this.spawn(this.powershellPath, this.buildArgs(), {
        windowsHide: true,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: this.env,
        cwd: this.cwd,
      })
    } catch (error) {
      this.log('[desktop-pet] overlay spawn failed: ' + String(error))
      this.handleFailure({ reason: 'spawn', error })
      return
    }
    this.child = child
    this.pid = child.pid ?? null
    if (child.stdout) {
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', chunk => this.feedStdout(chunk))
      child.stdout.on('error', error => this.log('[desktop-pet] overlay stdout error: ' + String(error)))
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', chunk => this.feedStderr(chunk))
      child.stderr.on('error', () => {})
    }
    child.on('error', error => {
      if (this.child === child) this.child = null
      this.log('[desktop-pet] overlay process error: ' + String(error))
      this.handleFailure({ reason: 'spawn', error })
    })
    child.on('exit', (code, signal) => {
      if (this.child !== child) return
      this.child = null
      this.onExit(code, signal)
    })
    child.on('close', () => {})
    // Ready timeout: 10s.
    this.readyTimer = this.timers.setTimeout(() => {
      this.readyTimer = null
      if (this.child !== null && !this.ready) {
        this.log('[desktop-pet] overlay did not send ready in time')
        this.killChild('ready-timeout')
      }
    }, LIMITS.readyTimeoutMs)
    this.readyTimer?.unref?.()
  }

  /** Build a timer handle without relying on Node's numeric Timeout. */
  makeTimer(kind, fn, ms) {
    return kind === 'interval'
      ? this.timers.setInterval(fn, ms)
      : this.timers.setTimeout(fn, ms)
  }

  feedStdout(chunk) {
    this.stdoutBuffer += chunk
    if (this.stdoutBuffer.length > LIMITS.protocolLine * 8 && !this.stdoutBuffer.includes('\n')) {
      // A hostile or broken writer without newlines.
      this.log('[desktop-pet] overlay stdout line too long; discarding buffer')
      this.stdoutBuffer = ''
      return
    }
    let index
    while ((index = this.stdoutBuffer.indexOf('\n')) !== -1) {
      let line = this.stdoutBuffer.slice(0, index)
      this.stdoutBuffer = this.stdoutBuffer.slice(index + 1)
      if (line.endsWith('\r')) line = line.slice(0, -1)
      if (line.length > LIMITS.protocolLine) {
        this.log('[desktop-pet] overlay line exceeds 64 KiB; discarded')
        continue
      }
      if (line.trim() === '') continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        this.log('[desktop-pet] overlay sent a non-JSON line')
        continue
      }
      this.handleMessage(message)
    }
  }

  feedStderr(chunk) {
    const now = this.now()
    this.stderrWindow = this.stderrWindow.filter(t => now - t < 1000)
    for (const line of String(chunk).split(/\r?\n/)) {
      if (line.trim() === '') continue
      if (this.stderrWindow.length >= 20) {
        this.stderrDropped += 1
        continue
      }
      this.stderrWindow.push(now)
      this.log('[desktop-pet overlay] ' + line.slice(0, 2000))
    }
    if (this.stderrDropped > 0 && this.stderrWindow.length < 20) {
      this.log(`[desktop-pet overlay] stderr lines dropped: ${this.stderrDropped}`)
      this.stderrDropped = 0
    }
  }

  handleMessage(message) {
    if (message === null || typeof message !== 'object') return
    const kind = message.event
    if (kind === 'ready') {
      if (this.readyTimer !== null) {
        this.timers.clearTimeout(this.readyTimer)
        this.readyTimer = null
      }
      if (message.protocol !== PROTOCOL_VERSION) {
        this.log('[desktop-pet] overlay protocol mismatch: ' + String(message.protocol))
        this.setStatus(STATUS.unavailableVersion, 'unsupported protocol version')
        this.stopping = true
        this.killChild('version')
        return
      }
      this.ready = true
      this.protocol = message.protocol
      this.pid = typeof message.pid === 'number' ? message.pid : this.pid
      this.protocol = message.protocol
      this.setStatus(STATUS.ready)
      this.startHeartbeats()
      this.sendConfig(this.config)
      const flushedShow = this.flushPending()
      try {
        this.onEvent({ event: 'ready', protocol: message.protocol, pid: this.pid })
      } catch {}
      try {
        this.onReady({ flushedShow })
      } catch {}
      return
    }
    if (kind === 'pong') {
      if (this.awaitingPong !== null && message.seq === this.awaitingPong.seq) {
        this.timers.clearTimeout(this.awaitingPong.timer)
        this.awaitingPong = null
        this.missedPongs = 0
      }
      return
    }
    if (kind === 'uiPong') {
      if (this.awaitingUiPong !== null && message.seq === this.awaitingUiPong.seq) {
        this.timers.clearTimeout(this.awaitingUiPong.timer)
        this.awaitingUiPong = null
      }
      return
    }
    if (kind === 'clicked' || kind === 'dismissed' || kind === 'error') {
      if (kind === 'error') {
        this.log(`[desktop-pet] overlay error ${String(message.code)}: ${String(message.message ?? '')}`)
        if (message.code === 'UI_STALLED') this.uiHang = true
      }
      try {
        this.onEvent(message)
      } catch (error) {
        this.log('[desktop-pet] event listener failed: ' + String(error))
      }
      return
    }
    if (kind === undefined && typeof message.cmd === 'string') {
      // A command sent back to the host is ignored.
      return
    }
    this.log('[desktop-pet] unknown overlay message event: ' + String(kind))
  }

  // ------------------------------------------------------------ protocol out

  send(command) {
    if (command.cmd === 'hide') {
      // A hide never sits behind a queued show: clear pending shows so a
      // resolved signal cannot be resurrected by a later flush.
      for (const [key, item] of [...this.pending]) {
        if (item.cmd === 'show') this.pending.delete(key)
      }
    }
    if (this.child === null) {
      this.queuePending(command)
      return
    }
    // Show/config are deferred until ready: the overlay has no window yet and
    // only the final state matters (last-per-key + priority).
    if (!this.ready && (command.cmd === 'show' || command.cmd === 'config')) {
      this.queuePending(command)
      return
    }
    this.enqueueWrite(JSON.stringify(command), typeof command.cmd === 'string' ? command.cmd : '')
  }

  enqueueWrite(line, kind = '') {
    if (this.child === null) return
    if (this.writeQueue.length >= LIMITS.stdinQueue) {
      // Coalescing: drop the oldest config/show, never hide/quit.
      const dropIndex = this.writeQueue.findIndex(item => item.kind === 'config' || item.kind === 'show')
      if (dropIndex !== -1) {
        this.writeQueue.splice(dropIndex, 1)
      } else {
        this.log('[desktop-pet] stdin queue full; dropping new command')
        return
      }
    }
    this.writeQueue.push({ line, kind })
    this.scheduleWrite()
  }

  scheduleWrite() {
    if (this.writeScheduled) return
    this.writeScheduled = true
    queueMicrotask(() => {
      this.writeScheduled = false
      while (this.writeQueue.length > 0 && this.child !== null) {
        const item = this.writeQueue.shift()
        try {
          this.child.stdin.write(item.line + '\n')
        } catch (error) {
          this.log('[desktop-pet] stdin write failed: ' + String(error))
          this.killChild('stdin-error')
          return
        }
      }
    })
  }

  queuePending(command) {
    if (command.cmd === 'show') {
      // Last signal per key before ready, with blocking signals not dropped.
      this.pending.set(command.id ?? `show:${this.pending.size}`, command)
    } else if (command.cmd === 'config') {
      this.pending.set('config', command)
    } else if (command.cmd === 'hide') {
      // A hide supersedes every show queued before it: sending a stale show
      // after the hide would resurrect a resolved signal.
      for (const [key, item] of [...this.pending]) {
        if (item.cmd === 'show') this.pending.delete(key)
      }
      this.pending.set('hide', command)
    } else if (command.cmd === 'quit') {
      this.pending.set('quit', command)
    }
  }

  /**
   * Send the pending commands once the overlay is ready.
   * @returns whether a show was sent (the caller must not resend it).
   */
  flushPending() {
    if (this.pending.size === 0) return false
    const items = [...this.pending.values()]
    // Pick the best pending signal by priority.
    const showPriority = { approval: 5, question: 4, error: 3, finished: 2, waiting: 1 }
    const shows = items.filter(i => i.cmd === 'show')
    const others = items.filter(i => i.cmd !== 'show' && i.cmd !== 'config')
    this.pending.clear()
    for (const item of others) this.send(item)
    if (shows.length > 0) {
      shows.sort((a, b) => (showPriority[b.type] ?? 0) - (showPriority[a.type] ?? 0))
      const top = shows[0]
      this.send(top)
      this.lastShow = top
      return true
    }
    return false
  }

  sendConfig(config) {
    this.lastConfig = config
    this.send({
      v: PROTOCOL_VERSION,
      cmd: 'config',
      position: {
        corner: config.corner,
        monitor: config.monitor,
        margin: config.margin,
        size: config.size,
      },
      clickable: config.clickable === true,
    })
  }

  sendShow(command) {
    this.lastShow = command
    this.send(command)
  }

  sendHide() {
    this.send({ v: PROTOCOL_VERSION, cmd: 'hide' })
  }

  sendQuit() {
    this.send({ v: PROTOCOL_VERSION, cmd: 'quit' })
  }

  sendOpenUrl(id, url) {
    this.send({ v: PROTOCOL_VERSION, cmd: 'openUrl', id, url })
  }

  // ------------------------------------------------------------ watchdog

  startHeartbeats() {
    this.stopHeartbeats()
    this.pingTimer = this.timers.setInterval(() => {
      if (this.child === null) return
      this.seq += 1
      const seq = this.seq
      this.send({ v: PROTOCOL_VERSION, cmd: 'ping', seq })
      if (this.awaitingPong !== null) return
      const timer = this.timers.setTimeout(() => {
        if (this.awaitingPong !== null && this.awaitingPong.seq === seq) {
          this.awaitingPong = null
          this.missedPongs += 1
          if (this.missedPongs >= 2) {
            this.log('[desktop-pet] overlay missed two pongs; restarting')
            this.killChild('pong-timeout')
          }
        }
      }, LIMITS.pongTimeoutMs)
      timer?.unref?.()
      this.awaitingPong = { seq, timer }
    }, LIMITS.pingIntervalMs)
    this.pingTimer?.unref?.()
    this.uiTimer = this.timers.setInterval(() => {
      if (this.child === null) return
      this.uiSeq += 1
      const seq = this.uiSeq
      this.send({ v: PROTOCOL_VERSION, cmd: 'uiPing', seq })
      if (this.awaitingUiPong !== null) return
      const timer = this.timers.setTimeout(() => {
        if (this.awaitingUiPong !== null && this.awaitingUiPong.seq === seq) {
          this.awaitingUiPong = null
          this.log('[desktop-pet] overlay UI is unresponsive')
          this.uiHang = true
          this.killChild('ui-hang')
        }
      }, LIMITS.uiPongTimeoutMs)
      timer?.unref?.()
      this.awaitingUiPong = { seq, timer }
    }, LIMITS.uiPingIntervalMs)
    this.uiTimer?.unref?.()
  }

  stopHeartbeats() {
    if (this.pingTimer !== null) {
      this.timers.clearInterval(this.pingTimer)
      this.pingTimer = null
    }
    if (this.uiTimer !== null) {
      this.timers.clearInterval(this.uiTimer)
      this.uiTimer = null
    }
    if (this.awaitingPong !== null) {
      this.timers.clearTimeout(this.awaitingPong.timer)
      this.awaitingPong = null
    }
    if (this.awaitingUiPong !== null) {
      this.timers.clearTimeout(this.awaitingUiPong.timer)
      this.awaitingUiPong = null
    }
  }

  killChild(reason) {
    const child = this.child
    if (child === null) return
    this.log('[desktop-pet] killing overlay: ' + reason)
    try {
      child.kill()
    } catch (error) {
      this.log('[desktop-pet] kill failed: ' + String(error))
    }
    // A stale process that ignores kill() shouldn't hold the slot forever;
    // the exit handler clears the child reference.
  }

  // ------------------------------------------------------------ lifecycle

  handleFailure({ reason, error }) {
    this.stopHeartbeats()
    this.ready = false
    this.child = null
    if (this.stopping) return
    try {
      this.onCrash({ reason, error })
    } catch {}
    this.scheduleRestart(reason)
  }

  onExit(code, signal) {
    this.stopHeartbeats()
    if (this.readyTimer !== null) {
      this.timers.clearTimeout(this.readyTimer)
      this.readyTimer = null
    }
    const wasReady = this.ready
    this.ready = false
    if (this.stopping) {
      this.stopping = false
      if (this.status !== STATUS.unavailablePolicy && this.status !== STATUS.unavailableEnvironment
        && this.status !== STATUS.unavailableVersion) {
        this.setStatus(STATUS.stopped)
      }
      return
    }
    if (code === 3) {
      this.setStatus(STATUS.alreadyRunning, 'another overlay instance is running')
      return
    }
    if (code === 4) {
      this.setStatus(STATUS.unavailableEnvironment, 'overlay environment check failed')
      return
    }
    if (!wasReady && code === 1) {
      this.setStatus(STATUS.unavailablePolicy, 'PowerShell could not start the overlay script (policy or environment)')
      return
    }
    if (this.uiHang || code === 2) {
      this.uiHang = false
      this.scheduleRestart('ui-hang', { noReset: true })
      return
    }
    this.scheduleRestart(`exit-${String(code ?? signal ?? 'unknown')}`)
  }

  scheduleRestart(reason, { noReset = false } = {}) {
    if (this.stopping || !this.config.enabled) return
    const now = this.now()
    // Hourly cap applies to every restart cause.
    this.restartHistory = this.restartHistory.filter(t => now - t < 60 * 60 * 1000)
    if (this.restartHistory.length >= LIMITS.restartsPerHour) {
      this.setStatus(STATUS.unavailableFailures, 'more than 5 restarts in an hour')
      return
    }
    // Reset the consecutive counter after a stable run, except UI hangs.
    if (!noReset && this.startedAt !== null && now - this.startedAt >= LIMITS.errorResetMs) {
      this.failures = 0
    }
    this.failures += 1
    const maxAttempts = this.config.restartBackoff.length
    if (this.failures > maxAttempts) {
      this.setStatus(STATUS.unavailableFailures, 'restart attempts exhausted')
      return
    }
    const delayIndex = Math.min(Math.max(0, this.failures - 1), maxAttempts - 1)
    const delaySeconds = this.config.restartBackoff[delayIndex] ?? 1
    this.log(`[desktop-pet] schedule restart after ${delaySeconds}s (${reason})`)
    this.restartHistory.push(now)
    this.restartTimer = this.timers.setTimeout(() => {
      this.restartTimer = null
      this.start()
    }, delaySeconds * 1000)
    this.restartTimer?.unref?.()
  }

  /** Re-apply configuration and restart if the overlay is unavailable. */
  reconfigure(config) {
    this.config = normalizeConfig(config)
    if (!this.config.enabled) {
      this.stop()
      return
    }
    if (this.status.startsWith('unavailable')) {
      this.resetCounters()
      this.start()
      return
    }
    if (this.child !== null && this.ready) this.sendConfig(this.config)
    else if (this.child === null && this.config.prestart) this.start()
  }

  resetCounters() {
    this.failures = 0
    this.restartHistory = []
    this.unavailableReason = null
    if (this.restartTimer !== null) {
      this.timers.clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
  }

  /** Explicit "Retry" button: reset failures and the hourly cap. */
  retry() {
    this.resetCounters()
    if (this.child !== null) return
    this.setStatus(STATUS.stopped)
    this.start()
  }

  stop() {
    this.desired = false
    this.stopping = true
    this.stopHeartbeats()
    this.pending.clear()
    if (this.restartTimer !== null) {
      this.timers.clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    if (this.child === null) {
      this.setStatus(STATUS.stopped)
      return
    }
    this.sendQuit()
    const child = this.child
    const timer = this.timers.setTimeout(() => {
      if (this.child === child) this.killChild('quit-timeout')
    }, LIMITS.quitTimeoutMs)
    timer?.unref?.()
    const cleanup = () => {
      this.timers.clearTimeout(timer)
      if (this.child === child) this.child = null
      this.setStatus(STATUS.stopped)
    }
    child.once('exit', cleanup)
  }

  /** For tests: simulate an exit. */
  simulateExit(code) {
    const child = this.child
    this.child = null
    this.onExit(code, null)
    return child
  }
}

export { STATUS }

/** Host plugin entry for Desktop Pet. */
import { createHash } from 'node:crypto'
import { existsSync, openAsBlob } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import z from '@deepseek-ai/schemastery'
import {
  BLOCKING_TYPES,
  DEFAULTS,
  LIMITS,
  PROTOCOL_VERSION,
  SIGNAL_DETAILS,
  SIGNAL_TYPES,
  signalKey,
  truncateGraphemes,
  cloneJson,
} from './src/protocol.js'
import {
  normalizeConfig,
  snapshotConfig,
  createUrlValidator,
  sessionUrl,
  validateUrlTemplate,
  validateConfig,
} from './src/config.js'
import { AttentionDetector, makeSignal } from './src/detector.js'
import {
  foldPendingQuestions,
  mergePendingQuestions,
  selectRestoreQuestions,
} from './src/restore.js'
import { NotificationPolicy } from './src/policy.js'
import { OverlaySupervisor, makeShowCommand } from './src/supervisor.js'
import { AssetStore, AssetError } from './src/assets.js'
import { desktopPetAttentionDefinition } from './src/projection.js'
import { buildRoutes, validateBindings } from './src/routes.js'
import { HostConfigSchema } from './src/host-config.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const packageRoot = __dirname
const overlayScript = join(packageRoot, 'overlay', 'overlay.ps1')
const placeholder = join(packageRoot, 'overlay', 'placeholder.png')

export const name = 'desktop-pet'
export const inject = []
export const Config = HostConfigSchema

function isWindows() {
  return process.platform === 'win32'
}

function normalizeInstance(dshHome) {
  let path = resolve(dshHome)
  path = path.replace(/[\\/]+$/, '')
  path = path.replace(/\\/g, '/').toLowerCase()
  return createHash('sha256').update(path).digest('hex').slice(0, 16)
}

function powershellPath() {
  const root = process.env.SystemRoot || 'C:\\Windows'
  return join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

export async function apply(ctx, configArg) {
  let config = snapshotConfig(configArg ?? ctx.fiber?.effectiveConfig ?? {})
  if (!isWindows()) {
    ctx.logger?.warn?.('[desktop-pet] overlay is Windows-only; plugin stays idle')
    return
  }
  const dshHome = process.env.DSH_HOME || join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh')
  const assetDir = join(dshHome, 'desktop-pet', 'assets')
  const instance = normalizeInstance(dshHome)
  const assetStore = new AssetStore({
    dir: assetDir,
    placeholderPath: placeholder,
    log: message => ctx.logger?.info?.(message),
  })
  await assetStore.load()

  const state = {
    objs: null,
    overlay: null,
    policy: null,
    detector: null,
    projectionHandle: null,
    presence: new Map(),
    pickCounters: new Map(),
    pickCache: new Map(),
    endpoints: null,
    activationBuffer: [],
    activationSnapshot: null,
    activationReady: false,
    questionActive: new Map(),
    pendingDisposers: [],
    lastError: null,
    lastEventAt: null,
    templateStatus: { state: 'empty', host: '' },
    tickTimer: null,
    restoredSignals: [],
  }

  const buildEffects = () => ({
    present: (entry, reason, opts) => {
      if (state.overlay === null) return
      // Lazy start: with prestart=false the overlay starts on the first signal
      // (or "Показать тест"). During activation the snapshot applies first and
      // the overlay is started after restoration; an unavailable overlay is
      // retried only by an explicit action, never silently by every signal.
      if (state.activationReady && config.enabled && state.overlay.child === null
        && state.overlay.status === 'stopped') {
        state.overlay.start()
      }
      const asset = opts.asset ?? state.policy.effects.pickAsset(entry)
      const command = makeShowCommand({
        signal: entry,
        assetPath: asset.path,
        animation: asset.animation,
        position: {
          corner: config.corner,
          monitor: config.monitor,
          margin: config.margin,
          size: config.size,
        },
        dismiss: { mode: opts.mode, seconds: opts.seconds },
        clickable: config.clickable,
        reason,
      })
      state.overlay.sendShow(command)
      if (opts.mode === 'auto') {
        // The overlay owns the timer and replies dismissed(timeout).
      }
    },
    hide: () => state.overlay?.sendHide(),
    pickAsset: (entry) => {
      const resolved = assetStore.resolveForShow(
        entry.type,
        config.bindings,
        state.pickCounters,
        Math.random,
        state.pickCache,
        entry.id,
      )
      return resolved
    },
    click: (entry) => {
      const url = buildOpenUrl(entry.sessionId)
      if (url === '') return
      state.overlay?.sendOpenUrl(entry.id, url)
    },
  })

  const base = ctx.get?.('webServer')?.getOrigin?.() ?? `http://127.0.0.1:${ctx.get?.('webServer')?.port ?? 3080}`

  /** Trusted host authorities from the invocation (--trusted-host), if present. */
  const trustedHosts = () => {
    try {
      const value = ctx.get?.('webStartup')?.trustedHosts
      return Array.isArray(value) ? value.filter(entry => typeof entry === 'string') : []
    } catch {
      return []
    }
  }
  const trustedAuthoritySet = () => {
    const set = new Set()
    for (const entry of trustedHosts()) {
      const value = entry.trim().toLowerCase()
      if (value !== '') set.add(value)
      try {
        const url = new URL(`http://${value}`)
        set.add(url.host.toLowerCase())
        set.add(url.hostname.toLowerCase())
      } catch {
        // A bare hostname is already in the set.
      }
    }
    return set
  }
  /**
   * Classify a template host: local/listener, explicit --trusted-host, a host
   * explicitly confirmed by the user for this exact template, or untrusted.
   */
  const templateTrust = (template) => {
    if (typeof template !== 'string' || template.trim() === '') return { state: 'empty', host: '' }
    let url
    try {
      url = new URL(template.trim().replace(/\{sessionId\}/g, 'session'))
    } catch {
      return { state: 'invalid', host: '' }
    }
    const hostname = url.hostname.toLowerCase()
    const host = url.host.toLowerCase()
    let baseHostname = ''
    try { baseHostname = new URL(base).hostname.toLowerCase() } catch {}
    const localNames = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])
    if (localNames.has(hostname) || (baseHostname !== '' && hostname === baseHostname)) {
      return { state: 'local', host: hostname }
    }
    const trusted = trustedAuthoritySet()
    if (trusted.has(host) || trusted.has(hostname)) return { state: 'trusted', host: hostname }
    if (config.openUrlTemplateConfirmedHost === template.trim()) return { state: 'confirmed', host: hostname }
    return { state: 'unconfirmed', host: hostname }
  }

  /** Re-validate the saved template at activation (design L-безопасность 2). */
  const refreshTemplateStatus = () => {
    const trust = templateTrust(config.openUrlTemplate)
    state.templateStatus = trust
    if (trust.state === 'unconfirmed' && config.openUrlTemplateConfirmedHost !== '') {
      ctx.logger?.warn?.(`[desktop-pet] openUrl template host ${trust.host} is no longer trusted in this invocation`)
    }
    return trust
  }
  refreshTemplateStatus()

  const urlValidator = createUrlValidator(trustedHosts(), (() => {
    try { return new URL(base).host } catch { return undefined }
  })())

  /** Return a host predicate when the saved template names a public host. */
  const templateHostAllowed = (template) => {
    if (typeof template !== 'string' || template.trim() === '') return undefined
    try {
      const probe = template.replace(/\{sessionId\}/g, 'session')
      const url = new URL(probe)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
      const hostname = url.hostname.toLowerCase()
      const trusted = trustedAuthoritySet()
      const allowed = trusted.has(url.host.toLowerCase()) || trusted.has(hostname)
        || config.openUrlTemplateConfirmedHost === template.trim()
      return (host) => allowed && (host === hostname || host === url.host.toLowerCase())
    } catch {
      return undefined
    }
  }

  const buildOpenUrl = (sessionId) => {
    const template = config.openUrlTemplate
    const raw = sessionUrl(template, sessionId, base)
    if (raw === '') return ''
    // The configured template may name a public host behind a reverse proxy;
    // that host is accepted only after an explicit confirmation was recorded
    // for the exact template string (the config marker below). Without the
    // marker the listener origin and local names are required.
    const confirmedHost = templateHostAllowed(template)
    const checked = urlValidator(raw, { allowAnyPort: true, allowHost: (hostname, host) => confirmedHost(hostname, host) })
    if (!checked.ok) {
      ctx.logger?.warn?.(`[desktop-pet] openUrl rejected: ${checked.error}`)
      return ''
    }
    return checked.url.toString()
  }

  const policy = new NotificationPolicy({
    config,
    effects: buildEffects(),
    log: message => ctx.logger?.info?.(`[desktop-pet] ${message}`),
  })
  state.policy = policy

  const supervisor = new OverlaySupervisor({
    config,
    scriptPath: overlayScript,
    assetRoots: [assetStore.dir, packageRoot],
    powershellPath: powershellPath(),
    instance,
    log: message => ctx.logger?.info?.(message),
    onStatus: (status, error) => {
      state.lastError = error
      ctx.logger?.info?.(`[desktop-pet] overlay status: ${status}${error ? ' (' + error + ')' : ''}`)
    },
    onEvent: event => {
      state.lastEventAt = Date.now()
      policy.handleOverlayEvent(event)
    },
    onReady: ({ flushedShow } = {}) => {
      // The supervisor already sent the best pending show (if any). Otherwise
      // resend the policy's current show, which survives an overlay restart.
      if (flushedShow !== true) policy.resyncShow()
    },
    onCrash: () => {},
  })
  state.overlay = supervisor

  const detector = new AttentionDetector({
    emitSignal: signal => handleSignal(signal),
    resolve: (sessionId, selector) => bufferResolver(() => {
      if (selector.callId !== undefined) state.questionActive.delete(`${sessionId}:${selector.callId}`)
      policy.signalResolved(sessionId, selector)
    }),
    updateType: (sessionId, callId, type) => bufferResolver(() => policy.signalTypeChanged(sessionId, callId, type)),
    onAbort: (sessionId, turn) => bufferResolver(() => policy.abort(sessionId, turn)),
    readTitle: session => {
      try {
        return ctx.get?.('sessionTitle')?.get?.(session)?.title ?? ''
      } catch {
        return ''
      }
    },
    log: message => ctx.logger?.info?.(`[desktop-pet] ${message}`),
  })
  state.detector = detector

  const handleSignal = (signal, { restored = false } = {}) => {
    state.lastEventAt = Date.now()
    if (!config.enabled) return
    if (restored) {
      // The snapshot is applied first and the buffered live events on top;
      // holding restored signals until restoration ends preserves that order
      // and avoids presenting a signal that a buffered resolver already closed.
      state.restoredSignals.push(signal)
    } else if (state.activationReady) {
      policy.signalUpserted(signal)
    } else {
      bufferSignal(signal)
    }
  }

  const bufferSignal = (signal, restored = false) => {
    const buffer = state.activationBuffer
    const item = { kind: 'signal', signal, restored }
    const index = buffer.findIndex(entry => entry.kind === 'signal' && entry.signal.key === signal.key)
    if (index !== -1) {
      // Live newer signal for the same key wins, keeping its chronological
      // position relative to buffered resolvers.
      buffer[index] = item
    } else {
      buffer.push(item)
    }
    if (buffer.length > LIMITS.activationBuffer) {
      // Evict only signal events; resolver events are tiny and must survive.
      const drop = buffer.findIndex(entry => entry.kind === 'signal')
      if (drop !== -1) buffer.splice(drop, 1)
      else buffer.shift()
    }
  }

  const bufferResolver = (fn) => {
    if (state.activationReady) fn()
    else state.activationBuffer.push({ kind: 'resolver', fn })
  }

  // ------------------------------------------------------------- event wiring

  const disposers = []
  const onSessionEvent = (session, event) => {
    if (!config.enabled) return
    detector.handleSessionEvent(session, event)
  }
  const onSessionDisposed = (session) => {
    detector.disposeSession(session.id)
    policy.sessionDisposed(session.id)
    for (const [key, info] of state.questionActive) {
      if (info.sessionId === session.id) state.questionActive.delete(key)
    }
  }
  const onAgentError = (payload) => {
    if (!config.enabled) return
    detector.handleAgentError(payload)
  }
  disposers.push(ctx.on('session/event', onSessionEvent, { global: true }))
  disposers.push(ctx.on('session/disposed', onSessionDisposed, { global: true }))
  disposers.push(ctx.on('agent/error', onAgentError, { global: true }))

  // ------------------------------------------------------------- restoration

  const titleOf = (session) => {
    try { return ctx.get?.('sessionTitle')?.get?.(session)?.title ?? '' } catch { return '' }
  }

  const restore = async () => {
    // Subscribe first, then snapshot, then apply the live buffer on top.
    // The projection is registered before reading so stateOf is available.
    try {
      const projections = ctx.get?.('sessionProjections')
      if (projections !== undefined) {
        const registration = await projections.register(desktopPetAttentionDefinition)
        state.projectionHandle = registration
        if (projections.onChanged !== undefined) {
          disposers.push(projections.onChanged((session, key, value) => {
            if (key !== 'userQuestions') return
            try {
              const active = new Map((value?.active ?? []).map(item => [item.callId, item.state]))
              for (const [scopeKey, info] of state.questionActive) {
                if (info.sessionId !== session.id) continue
                const stateView = active.get(info.callId)
                if (stateView === undefined) {
                  // The projection no longer treats the call as active: the
                  // question/waiting is settled.
                  state.questionActive.delete(scopeKey)
                  bufferResolver(() => policy.signalResolved(session.id, { type: info.type, callId: info.callId }))
                  continue
                }
                // Downgrade-only: open → continued turns question into waiting.
                if (info.type === 'question' && stateView !== 'open') {
                  info.type = 'waiting'
                  bufferResolver(() => policy.signalTypeChanged(session.id, info.callId, 'waiting'))
                }
              }
            } catch {}
          }))
        }
      }
    } catch (error) {
      ctx.logger?.warn?.('[desktop-pet] projection registration failed: ' + String(error))
    }
    let sessions = []
    try {
      sessions = ctx.get?.('sessions')?.list?.() ?? []
    } catch {
      sessions = []
    }
    const now = Date.now()
    for (const session of sessions) {
      try {
        await restoreSession(session, now)
      } catch (error) {
        ctx.logger?.warn?.('[desktop-pet] session restore failed: ' + String(error))
      }
    }
    // Apply the snapshot first, then the buffered live events on top.
    for (const signal of state.restoredSignals) {
      try { policy.signalUpserted(signal, { restored: true }) }
      catch (error) { ctx.logger?.warn?.('[desktop-pet] restored signal apply failed: ' + String(error)) }
    }
    state.restoredSignals = []
    state.activationReady = true
    const buffered = state.activationBuffer
    state.activationBuffer = []
    for (const item of buffered) {
      try {
        if (item.kind === 'resolver') item.fn()
        else handleSignal(item.signal, { restored: item.restored === true })
      } catch (error) {
        ctx.logger?.warn?.('[desktop-pet] buffer apply failed: ' + String(error))
      }
    }
    state.activationReady = true
  }

  const restoreSession = async (session, now) => {
    const projections = ctx.get?.('sessionProjections')
    let userQuestionsView = null
    try {
      if (projections !== undefined) {
        const snapshot = projections.snapshot(session, ['userQuestions'])
        userQuestionsView = snapshot?.values?.userQuestions ?? null
      }
    } catch {
      userQuestionsView = null
    }
    // The installed userQuestions projection tracks only the timed schema.
    // The shipped presets use the blocking schema, so questions are derived
    // from the committed session log as well; the projection wins for state.
    let folded = []
    try {
      if (typeof session.snapshotEvents === 'function') {
        folded = foldPendingQuestions(session.snapshotEvents())
      }
    } catch {
      folded = []
    }
    const pending = mergePendingQuestions(userQuestionsView, folded)
    const selected = selectRestoreQuestions(pending, { now, restoreMax: config.restoreMax })
    const title = titleOf(session)
    const restoreOne = (item, type) => {
      const signal = makeSignal({
        type,
        sessionId: session.id,
        sessionTitle: title,
        turn: item.turn ?? null,
        callId: item.callId,
        detail: SIGNAL_DETAILS[type],
        timestamp: now,
      })
      handleSignal(signal, { restored: true })
      detector.adoptQuestion(session.id, item.callId, { turn: item.turn ?? null })
      state.questionActive.set(`${session.id}:${item.callId}`, { sessionId: session.id, callId: item.callId, type })
    }
    for (const item of selected.questions) restoreOne(item, 'question')
    for (const item of selected.waiting) restoreOne(item, 'waiting')
    // L2 gate: an approval is process-local and recovery never re-emits a
    // request. It is restored as blocking only when the live runtime confirms
    // the pending request — a live agent from agents.list() with an open turn.
    // A projection entry for a dead/absent agent is an orphan and is logged
    // only; showing an unanswerable approval would be a false alarm.
    try {
      const attention = state.projectionHandle?.stateOf?.(session)
      const asked = attention && Array.isArray(attention.asked) ? attention.asked : []
      if (asked.length > 0) {
        let liveStatus = null
        try {
          const agent = ctx.get?.('agents')?.get?.(session.id)
          if (agent !== undefined) liveStatus = agent.status ?? 'present'
        } catch {}
        const runtimeOpen = liveStatus === 'running' && attention.openTurn !== null
        if (runtimeOpen) {
          let approvalsRestored = 0
          for (const item of asked) {
            if (item.turn !== null && item.turn !== attention.openTurn) continue
            const detail = item.toolName ? `Одобрение: ${item.toolName}` : SIGNAL_DETAILS.approval
            handleSignal(makeSignal({
              type: 'approval',
              sessionId: session.id,
              sessionTitle: title,
              turn: attention.openTurn,
              approvalId: item.id,
              detail,
              timestamp: now,
            }), { restored: true })
            detector.adoptApproval(session.id, item.id, { turn: attention.openTurn })
            approvalsRestored += 1
          }
          if (approvalsRestored > 0) {
            ctx.logger?.info?.(`[desktop-pet] restored ${approvalsRestored} pending approval(s) in ${session.id} (runtime-confirmed)`)
          }
        } else {
          ctx.logger?.info?.(`[desktop-pet] ${asked.length} orphaned approval(s) in ${session.id} not restored (runtime pending cannot be confirmed)`)
        }
      }
    } catch {
      // Ignore projection read failures.
    }
  }

  // ------------------------------------------------------------- lifecycle

  const startIfNeeded = () => {
    if (!config.enabled) return
    if (config.prestart) supervisor.start()
  }

  const applyConfig = (next) => {
    const normalized = snapshotConfig(next)
    const previous = config
    config = normalized
    refreshTemplateStatus()
    state.overlay.reconfigure(normalized)
    policy.setConfig(normalized)
    if (!previous.enabled && normalized.enabled) {
      if (normalized.prestart) supervisor.start()
      // Trigger a tick so any pending signals show.
      policy.tick()
    }
    if (previous.enabled && !normalized.enabled) {
      supervisor.stop()
      state.pickCache.clear()
    }
    if (previous.enabled && normalized.enabled) {
      // Config change resets the overlay backoff counters and retries.
      if (state.overlay.status.startsWith('unavailable')) state.overlay.retry()
    }
  }

  const onVolatile = (paths) => {
    // Route the whole config through the same validation as persistence.
    try {
      const effective = ctx.fiber?.effectiveConfig
      applyConfig(snapshotConfig(effective !== undefined ? effective : config))
    } catch (error) {
      ctx.logger?.warn?.('[desktop-pet] live config update rejected: ' + String(error))
    }
  }
  disposers.push(ctx.on('loader/volatile-update', onVolatile))

  // ------------------------------------------------------------- host service

  const assetView = () => {
    const { assets, names } = assetStore.snapshot()
    for (const id in assets) {
      assets[id].name = names[id] ?? ''
      assets[id].url = `/api/desktop-pet/asset?id=${id}`
    }
    return { assets, bindings: cloneJson(config.bindings), mimeTypes: ['image/png', 'image/jpeg', 'image/gif'] }
  }

  const host = {
    stateView: () => ({
      status: supervisor.status,
      error: state.lastError,
      config: cloneJson(config),
      signals: policy.snapshot(),
      overlay: {
        pid: supervisor.pid,
        ready: supervisor.ready,
        restarts: supervisor.restartHistory.length,
      },
      protocolVersion: PROTOCOL_VERSION,
      assetCount: Object.keys(assetStore.assets).length,
      testActive: policy.current?.test === true,
      templateStatus: state.templateStatus,
    }),
    configView: () => cloneJson(config),
    assetView,
    async uploadAsset(bytes, name) {
      const result = await assetStore.storeBytes(bytes, name)
      return {
        ...result,
        ...assetView(),
      }
    },
    async deleteAsset(id) {
      const bound = Object.values(config.bindings ?? {}).some(binding =>
        Array.isArray(binding?.assets) && binding.assets.includes(id))
      if (bound) throw new AssetError('ассет используется в привязке; сначала снимите привязку', 'bound')
      await assetStore.remove(id, () => false)
      policy.assetRemoved(id)
      for (const [signalId, pick] of [...state.pickCache]) {
        if (pick?.assetId === id) state.pickCache.delete(signalId)
      }
    },
    async openAsset(id) {
      const asset = assetStore.assets[id]
      if (asset === undefined) return undefined
      try {
        // File-backed: HEAD only needs metadata, GET reads as the response drains.
        return await openAsBlob(assetStore.assetPath(id), { type: asset.mime })
      } catch {
        return undefined
      }
    },
    async updateConfig(next) {
      const normalized = normalizeConfig(next)
      validateBindings(normalized, assetStore.assets)
      const editor = ctx.get?.('configEditor')
      const entry = ctx.fiber?.entry
      if (entry === undefined || editor === undefined) throw new Error('Configuration cannot be saved in this profile')
      await editor.edit(entry, current => {
        const merged = { ...current, ...cloneJson(normalized) }
        return merged
      })
      // Also apply live in case Loader treats fields as volatile.
      applyConfig(normalized)
    },
    presence(payload) {
      const now = Date.now()
      const existing = state.presence.get(payload.clientId)
      if (existing !== undefined && payload.seq <= existing.seq) return
      state.presence.set(payload.clientId, { ...payload, updatedAt: now })
      for (const [id, record] of [...state.presence]) {
        if (now - record.updatedAt > LIMITS.presenceTtlMs) state.presence.delete(id)
      }
      policy.updatePresence(payload, now)
    },
    testShow(type) {
      if (!config.enabled) return { ok: false, error: 'плагин выключен' }
      if (supervisor.status !== 'ready' && supervisor.status !== 'starting') {
        supervisor.start()
      }
      return policy.testShow(type)
    },
    hideSignal(id, minutes) {
      return policy.hideFor(id, minutes)
    },
    clearSignal(id) {
      return policy.clearSignal(id)
    },
    retryOverlay() {
      supervisor.retry()
    },
    wake() {
      policy.tick()
    },
  }
  state.endpoints = host

  // ------------------------------------------------------------- routes

  const routes = buildRoutes(host)
  /**
   * Register every exact route once. Exact Fetch routes are keyed by path
   * alone, so one path is registered with all of its methods and its real
   * body mode; registering a path twice throws and aborts activation.
   */
  const routeRegistration = { active: false }
  const registerRoutes = (connectionService) => {
    if (routeRegistration.active) return
    if (connectionService === undefined || connectionService === null) return
    if (typeof connectionService.fetch?.register !== 'function') return
    routeRegistration.active = true
    const guard = (request) => {
      const rejection = connectionService.requestRejection?.(request)
      if (rejection !== undefined) return jsonForbidden(rejection)
      return null
    }
    for (const spec of routes.specs) {
      const handler = routes.exact[spec.path]
      try {
        disposers.push(connectionService.fetch.register({
          path: spec.path,
          methods: spec.methods,
          requestBody: spec.requestBody,
          fetch: async (request) => {
            const blocked = guard(request)
            if (blocked !== null) return blocked
            return handler(request)
          },
        }))
      } catch (error) {
        ctx.logger?.warn?.(`[desktop-pet] route registration failed for ${spec.path}: ${String(error)}`)
      }
    }
  }
  // Connection may activate after this plugin: wait for it instead of latching
  // its absence at apply time. Registration belongs to this injected child, so
  // it is removed when Connection unloads and restored if it comes back.
  const connectionInjectable = typeof ctx.inject === 'function'
  if (connectionInjectable) {
    ctx.inject(['connection'], (injected) => {
      const connectionService = injected.get?.('connection') ?? injected.connection
      registerRoutes(connectionService)
      injected.effect(() => () => {
        routeRegistration.active = false
      }, 'desktop-pet: route registration state')
    })
  } else {
    registerRoutes(ctx.get?.('connection'))
  }

  // ------------------------------------------------------------- activation

  await restore()
  // Reset restoreMax + waiting freshness: implementation above uses live
  // active state which is already bounded to real pending calls.

  if (config.enabled && config.prestart) supervisor.start()
  policy.tick()
  // Cadence, rotation, queue TTL and presence expiry progress without new
  // events; one host timer drives the policy.
  const tickTimer = setInterval(() => {
    try { policy.tick() } catch (error) { ctx.logger?.warn?.('[desktop-pet] tick failed: ' + String(error)) }
  }, 1000)
  tickTimer.unref?.()
  state.tickTimer = tickTimer

  const cleanup = async () => {
    if (state.tickTimer !== null) {
      clearInterval(state.tickTimer)
      state.tickTimer = null
    }
    for (const dispose of disposers) {
      try { await dispose() } catch {}
    }
    try { await state.projectionHandle?.dispose?.() } catch {}
    detector.dispose()
    supervisor.stop()
    state.presence.clear()
  }
  ctx.effect(() => () => cleanup(), 'desktop-pet: lifecycle')
}

function jsonForbidden(status) {
  return new Response(JSON.stringify({ ok: false, error: status === 401 ? 'unauthorized' : 'forbidden' }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

export default { name, inject, Config, apply }

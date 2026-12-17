/** Pure cross-field validation and effective-rule helpers (no schema imports). */
import { BLOCKING_TYPES, SIGNAL_TYPES, truncateGraphemes } from './protocol.js'

const PICK = ['random', 'cycle']
const ANIMATION_KINDS = ['static', 'gif', 'sprite'],
  DISMISS_MODES = ['auto', 'untilAck'],
  CORNERS = ['bottom-right', 'bottom-left', 'top-right', 'top-left']

function fail(message) {
  throw new Error(message)
}

/** Fill defaults and validate cross-field rules for an already schema-parsed config. */
export function normalizeConfig(input) {
  const raw = input === undefined || input === null ? {} : input
  const dismissRaw = raw.dismiss ?? {}
  const dismiss = {
    mode: dismissRaw.mode ?? 'auto',
    seconds: dismissRaw.seconds ?? 8,
    overrides: dismissRaw.overrides ?? {},
  }
  const c = {
    enabled: raw.enabled ?? true,
    prestart: raw.prestart ?? true,
    size: raw.size ?? 160,
    corner: raw.corner ?? 'bottom-right',
    monitor: raw.monitor ?? 'primary',
    margin: raw.margin ?? 24,
    suppressWhenFocused: raw.suppressWhenFocused ?? true,
    clickable: raw.clickable ?? false,
    dismiss,
    throttleSeconds: raw.throttleSeconds ?? 15,
    blockingRotateSeconds: raw.blockingRotateSeconds ?? 20,
    openUrlTemplate: raw.openUrlTemplate ?? '',
    maxRepeats: raw.maxRepeats ?? 3,
    queueTtlSeconds: raw.queueTtlSeconds ?? 120,
    queueMaxLength: raw.queueMaxLength ?? 32,
    restoreMax: raw.restoreMax ?? 10,
    starvationSeconds: raw.starvationSeconds ?? 30,
    clickAck: raw.clickAck ?? true,
    restartBackoff: raw.restartBackoff ?? [1, 2, 4, 8, 16],
    bindings: raw.bindings ?? {},
    openUrlTemplateConfirmedHost: typeof raw.openUrlTemplateConfirmedHost === 'string'
      ? raw.openUrlTemplateConfirmedHost
      : '',
  }
  if (!Array.isArray(c.restartBackoff) || c.restartBackoff.length === 0) fail('restartBackoff must not be empty')
  if (c.restartBackoff.length > 5) fail('restartBackoff may contain at most 5 delays')
  if (c.restartBackoff.some(v => typeof v !== 'number' || !Number.isFinite(v) || v < 1 || v > 60)) {
    fail('restartBackoff delays must be numbers between 1 and 60')
  }
  if (!CORNERS.includes(c.corner)) fail(`invalid corner: ${c.corner}`)
  if (typeof c.monitor !== 'string' || c.monitor.trim() === '') fail('monitor must not be empty')
  if (!DISMISS_MODES.includes(dismiss.mode)) fail(`invalid dismiss.mode: ${dismiss.mode}`)
  if (!Number.isFinite(c.size) || c.size < 32 || c.size > 512) fail('size is out of range')
  if (!Number.isFinite(c.margin) || c.margin < 0 || c.margin > 256) fail('margin is out of range')
  if (!Number.isFinite(dismiss.seconds) || dismiss.seconds < 1 || dismiss.seconds > 300) fail('dismiss.seconds is out of range')
  for (const [type, override] of Object.entries(dismiss.overrides ?? {})) {
    if (!SIGNAL_TYPES.includes(type)) fail(`dismiss overrides: unknown signal type ${JSON.stringify(type)}`)
    if (override === null || override === undefined) continue
    if (override.mode !== undefined && !DISMISS_MODES.includes(override.mode)) {
      fail(`dismiss overrides.${type}.mode is invalid`)
    }
    if (BLOCKING_TYPES.has(type) && override.mode !== undefined && override.mode !== 'untilAck') {
      fail(`${type} cannot use dismiss mode ${override.mode}`)
    }
    if (override.seconds !== undefined && (override.seconds < 1 || override.seconds > 300)) {
      fail(`dismiss overrides.${type}.seconds is out of range`)
    }
  }
  if (c.openUrlTemplate !== '') validateUrlTemplate(c.openUrlTemplate)
  const bindings = {}
  for (const [type, binding] of Object.entries(c.bindings ?? {})) {
    if (!SIGNAL_TYPES.includes(type)) fail(`bindings: unknown signal type ${JSON.stringify(type)}`)
    if (binding === null || binding === undefined) continue
    const animation = binding.animation ?? { kind: 'static' }
    if (!ANIMATION_KINDS.includes(animation.kind)) fail(`bindings.${type}.animation.kind is invalid`)
    if (animation.kind === 'sprite') {
      if (!Number.isInteger(animation.frameWidth) || !Number.isInteger(animation.frameHeight)
        || !Number.isInteger(animation.frameCount) || typeof animation.fps !== 'number') {
        fail(`bindings.${type}.animation needs frameWidth, frameHeight, frameCount and fps`)
      }
      if (animation.fps < 1 || animation.fps > 60) fail(`bindings.${type}.animation.fps is out of range`)
    }
    bindings[type] = {
      assets: Array.isArray(binding.assets) ? [...binding.assets] : [],
      pick: PICK.includes(binding.pick ?? 'random') ? (binding.pick ?? 'random') : fail(`bindings.${type}.pick is invalid`),
      animation: animation.kind === 'sprite'
        ? {
            kind: 'sprite',
            frameWidth: animation.frameWidth,
            frameHeight: animation.frameHeight,
            frameCount: animation.frameCount,
            fps: animation.fps,
          }
        : { kind: animation.kind },
    }
  }
  return { ...c, bindings }
}

/** Effective dismiss rule for one signal type. */
export function dismissRule(config, type) {
  if (BLOCKING_TYPES.has(type)) return { mode: 'untilAck', seconds: config.dismiss.seconds }
  const override = config.dismiss.overrides?.[type]
  const mode = override?.mode ?? config.dismiss.mode
  const seconds = override?.seconds ?? config.dismiss.seconds
  return { mode, seconds }
}

/** Validate an openUrl template and return the canonical form. */
export function validateUrlTemplate(template, { allowEmptyHost = true } = {}) {
  if (typeof template !== 'string') fail('openUrlTemplate must be a string')
  const trimmed = template.trim()
  if (trimmed === '') return ''
  const withSession = trimmed.replace(/\{sessionId\}/g, 'test-session')
  for (const ch of withSession) {
    const code = ch.codePointAt(0)
    if (code < 0x20 || code === 0x7f) fail('openUrlTemplate contains control characters')
    if (ch === '"' || ch === "'" || ch === '`' || ch === '<' || ch === '>') {
      fail('openUrlTemplate contains forbidden characters')
    }
  }
  let url
  try {
    url = new URL(withSession)
  } catch {
    fail('openUrlTemplate is not a valid URL template')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') fail('openUrlTemplate must use http or https')
  if (url.username !== '' || url.password !== '') fail('openUrlTemplate must not contain userinfo')
  if (!allowEmptyHost && url.hostname === '') fail('openUrlTemplate must contain a host')
  return trimmed
}

/** Build the browser URL for a session from a template or DSH root. */
export function sessionUrl(template, sessionId, baseOrigin) {
  const source = template && template.trim() !== '' ? template.trim() : baseOrigin
  if (!source) return ''
  if (source.includes('{sessionId}')) {
    return source.replace(/\{sessionId\}/g, encodeURIComponent(sessionId))
  }
  // Without an explicit template the click opens the DSH Web root (K15).
  if (!template || template.trim() === '') return source.endsWith('/') ? source : `${source}`
  return source
}

/** Validate a host authority list for openUrl; returns a validator. */
export function createUrlValidator(trustedHosts, listenerAuthority, protocol = 'http:') {
  const entries = new Set()
  const addEntry = (entry) => {
    const value = String(entry).trim().toLowerCase()
    if (value === '') return
    entries.add(value)
    try {
      const url = new URL(`${protocol}//${value}`)
      entries.add(url.host.toLowerCase())
      entries.add(url.hostname.toLowerCase())
    } catch {
      // A bare hostname without port is valid enough for the set.
    }
  }
  for (const entry of trustedHosts ?? []) addEntry(entry)
  addEntry(listenerAuthority)

  /** Scheme, userinfo, whitespace and control-character checks. */
  const structural = (candidate) => {
    let url
    try {
      url = new URL(candidate)
    } catch {
      return { ok: false, error: 'invalid URL' }
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, error: 'URL scheme is not allowed' }
    if (url.username !== '' || url.password !== '') return { ok: false, error: 'URL userinfo is not allowed' }
    if (/[\u0000-\u001f\u007f"'<>`\s]/.test(candidate)) return { ok: false, error: 'URL contains forbidden characters' }
    return { ok: true, url }
  }

  const validate = (candidate, { allowAnyPort = false, allowHost = undefined } = {}) => {
    const checked = structural(candidate)
    if (!checked.ok) return checked
    const url = checked.url
    const host = url.host.toLowerCase()
    const hostname = url.hostname.toLowerCase()
    const allowed = typeof allowHost === 'function' && allowHost(hostname, host)
    if (allowed || entries.has(host) || (allowAnyPort && entries.has(hostname))) {
      return { ok: true, url }
    }
    return { ok: false, error: 'URL host is not in the trusted hosts list' }
  }
  validate.allow = addEntry
  validate.structural = structural
  return validate
}

/** Keep a session title within the protocol limit. */
export function cleanTitle(title) {
  return truncateGraphemes(title ?? '')
}

export { PICK, ANIMATION_KINDS, CORNERS, DISMISS_MODES }

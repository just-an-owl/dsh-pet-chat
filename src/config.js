/** Desktop Pet configuration schema (Schemastery) and runtime option helpers. */
import z from '@deepseek-ai/schemastery'
import { DEFAULTS, SIGNAL_TYPES } from './protocol.js'
import {
  normalizeConfig,
  dismissRule,
  validateUrlTemplate,
  sessionUrl,
  createUrlValidator,
  cleanTitle,
} from './config-normalize.js'

export {
  normalizeConfig,
  dismissRule,
  validateUrlTemplate,
  sessionUrl,
  createUrlValidator,
  cleanTitle,
}

/**
 * Volatile-aware snapshot of a plugin Config value. Every top-level field is
 * declared `.volatile()`, so callers read `.get()`; plain objects are accepted
 * too, which keeps tests and the composition layer simple.
 */
export function snapshotConfig(config) {
  if (config === null || config === undefined) return normalizeConfig({})
  const read = (value) => (value !== null && typeof value === 'object' && typeof value.get === 'function'
    ? value.get()
    : value)
  const out = {}
  for (const key of Object.keys(config)) out[key] = read(config[key])
  return normalizeConfig(out)
}

const numberField = (min, max, def) => z.number().min(min).max(max).default(def)

const animationSchema = z.dict(z.any()).default({ kind: 'static' })

const bindingSchema = z.object({
  assets: z.array(z.string()).default([]),
  pick: z.string().default('random'),
  animation: animationSchema,
})

export const RawConfig = z.object({
  enabled: z.boolean().default(DEFAULTS.enabled),
  prestart: z.boolean().default(DEFAULTS.prestart),
  size: numberField(32, 512, DEFAULTS.size),
  corner: z.string().default(DEFAULTS.corner),
  monitor: z.string().default(DEFAULTS.monitor),
  margin: numberField(0, 256, DEFAULTS.margin),
  suppressWhenFocused: z.boolean().default(DEFAULTS.suppressWhenFocused),
  clickable: z.boolean().default(DEFAULTS.clickable),
  dismiss: z.object({
    mode: z.string().default(DEFAULTS.dismiss.mode),
    seconds: numberField(1, 300, DEFAULTS.dismiss.seconds),
    overrides: z.dict(z.any()).default({}),
  }).default(DEFAULTS.dismiss),
  throttleSeconds: numberField(0, 600, DEFAULTS.throttleSeconds),
  blockingRotateSeconds: numberField(0, 300, DEFAULTS.blockingRotateSeconds),
  openUrlTemplate: z.string().default(DEFAULTS.openUrlTemplate),
  maxRepeats: numberField(1, 10, DEFAULTS.maxRepeats),
  queueTtlSeconds: numberField(5, 600, DEFAULTS.queueTtlSeconds),
  queueMaxLength: numberField(1, 128, DEFAULTS.queueMaxLength),
  restoreMax: numberField(0, 100, DEFAULTS.restoreMax),
  starvationSeconds: numberField(0, 300, DEFAULTS.starvationSeconds),
  clickAck: z.boolean().default(DEFAULTS.clickAck),
  restartBackoff: z.array(z.number().min(1).max(60)).default(DEFAULTS.restartBackoff),
  bindings: z.dict(bindingSchema).default({}),
  openUrlTemplateConfirmedHost: z.string().default(''),
})

/** The Loader-visible Config: every top-level field is volatile. */
export const Config = z.object({
  enabled: z.boolean().default(DEFAULTS.enabled).volatile(),
  prestart: z.boolean().default(DEFAULTS.prestart).volatile(),
  size: numberField(32, 512, DEFAULTS.size).volatile(),
  corner: z.string().default(DEFAULTS.corner).volatile(),
  monitor: z.string().default(DEFAULTS.monitor).volatile(),
  margin: numberField(0, 256, DEFAULTS.margin).volatile(),
  suppressWhenFocused: z.boolean().default(DEFAULTS.suppressWhenFocused).volatile(),
  clickable: z.boolean().default(DEFAULTS.clickable).volatile(),
  dismiss: z.object({
    mode: z.string().default(DEFAULTS.dismiss.mode),
    seconds: numberField(1, 300, DEFAULTS.dismiss.seconds),
    overrides: z.dict(z.any()).default({}),
  }).default(DEFAULTS.dismiss).volatile(),
  throttleSeconds: numberField(0, 600, DEFAULTS.throttleSeconds).volatile(),
  blockingRotateSeconds: numberField(0, 300, DEFAULTS.blockingRotateSeconds).volatile(),
  openUrlTemplate: z.string().default(DEFAULTS.openUrlTemplate).volatile(),
  maxRepeats: numberField(1, 10, DEFAULTS.maxRepeats).volatile(),
  queueTtlSeconds: numberField(5, 600, DEFAULTS.queueTtlSeconds).volatile(),
  queueMaxLength: numberField(1, 128, DEFAULTS.queueMaxLength).volatile(),
  restoreMax: numberField(0, 100, DEFAULTS.restoreMax).volatile(),
  starvationSeconds: numberField(0, 300, DEFAULTS.starvationSeconds).volatile(),
  clickAck: z.boolean().default(DEFAULTS.clickAck).volatile(),
  restartBackoff: z.array(z.number().min(1).max(60)).default(DEFAULTS.restartBackoff).volatile(),
  bindings: z.dict(bindingSchema).default({}).volatile(),
  openUrlTemplateConfirmedHost: z.string().default('').volatile(),
})

/** Validate a raw config with the schema, then cross-field validation. */
export function validateConfig(value) {
  return normalizeConfig(RawConfig(value === undefined ? {} : value))
}

export { SIGNAL_TYPES }

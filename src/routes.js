/** Browser-facing API routes for /api/desktop-pet. */
import { LIMITS, SIGNAL_TYPES, BLOCKING_TYPES, PROTOCOL_VERSION } from './protocol.js'
import { createUrlValidator, sessionUrl, validateUrlTemplate } from './config-normalize.js'
import { AssetError, ASSET_HEADER, ASSET_HEADER_VALUE, parseMultipartUpload, validateBinding } from './assets.js'

const API_ROOT = '/api/desktop-pet'
const NO_CACHE = 'no-store'

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': NO_CACHE,
      'x-content-type-options': 'nosniff',
      ...headers,
    },
  })
}

function errorResponse(error, status) {
  const message = error instanceof Error ? error.message : String(error)
  return json({ ok: false, error: message }, status)
}

function hasWriteHeader(request) {
  return request.headers.get(ASSET_HEADER) === ASSET_HEADER_VALUE
}

function mutableGuard(request) {
  if (request.method !== 'GET' && request.method !== 'HEAD' && !hasWriteHeader(request)) {
    return json({ ok: false, error: 'forbidden: missing x-desktop-pet header' }, 403)
  }
  return null
}

/**
 * Build the HTTP route handlers. `host` is the DesktopPetHost service.
 * @returns {{ exact: Record<string, (request: Request) => Promise<Response>>, specs: {path: string, methods: string[], requestBody: 'buffered'|'streaming'}[], prefix404: (request: Request) => Promise<Response> }}
 */
export function buildRoutes(host) {
  const exact = {}

  exact['/api/desktop-pet/state'] = async (request) => {
    if (request.method !== 'GET') return json({ ok: false, error: 'method not allowed' }, 405)
    return json({ ok: true, ...host.stateView() })
  }

  exact['/api/desktop-pet/config'] = async (request) => {
    if (request.method === 'GET') return json({ ok: true, config: host.configView() })
    if (request.method !== 'POST') return json({ ok: false, error: 'method not allowed' }, 405)
    const guard = mutableGuard(request)
    if (guard !== null) return guard
    let body
    try {
      body = await request.json()
    } catch {
      return json({ ok: false, error: 'invalid JSON body' }, 400)
    }
    try {
      let next = body?.config ?? body
      if (next && typeof next === 'object') {
        const template = typeof next.openUrlTemplate === 'string' ? next.openUrlTemplate.trim() : ''
        // The marker is a server-side record of an explicit confirmation of
        // the exact template text. A draft marker is never trusted: the panel
        // re-sends templateHostConfirmed=true for a previously saved marker.
        // A changed or cleared template drops the confirmation.
        const confirmed = body && typeof body === 'object' && body.templateHostConfirmed === true
        next = { ...next, openUrlTemplateConfirmedHost: confirmed && template !== '' ? template : '' }
      }
      await host.updateConfig(next)
      return json({ ok: true, config: host.configView() })
    } catch (error) {
      return errorResponse(error, 400)
    }
  }

  exact['/api/desktop-pet/assets'] = async (request) => {
    if (request.method !== 'GET') return json({ ok: false, error: 'method not allowed' }, 405)
    return json({ ok: true, ...host.assetView() })
  }

  // Multipart upload lives on its own POST-only path: the Connection bridge in
  // DSH 0.2.2-rc.5 selects the body mode by path and applies a route's single
  // `requestBody` to every method it lists. A streaming POST sharing a path
  // with the buffered GET list makes the bridge attach a body to GET, which
  // `Request` rejects (400 before the handler runs).
  exact['/api/desktop-pet/assets/upload'] = async (request) => {
    if (request.method !== 'POST') return json({ ok: false, error: 'method not allowed' }, 405)
    const guard = mutableGuard(request)
    if (guard !== null) return guard
    try {
      const upload = await parseMultipartUpload(request, { maxBytes: LIMITS.assetBytes })
      return json({ ok: true, ...(await host.uploadAsset(upload.bytes, upload.name)) })
    } catch (error) {
      if (error instanceof AssetError) {
        const status = error.kind === 'size' ? 413 : error.kind === 'bad-request' ? 400 : 400
        return errorResponse(error, status)
      }
      return errorResponse(error, 500)
    }
  }

  exact['/api/desktop-pet/assets/delete'] = async (request) => {
    if (request.method !== 'POST') return json({ ok: false, error: 'method not allowed' }, 405)
    const guard = mutableGuard(request)
    if (guard !== null) return guard
    let body
    try { body = await request.json() } catch { return json({ ok: false, error: 'invalid JSON body' }, 400) }
    try {
      await host.deleteAsset(body?.id)
      return json({ ok: true, ...host.assetView() })
    } catch (error) {
      if (error instanceof AssetError) return errorResponse(error, error.kind === 'not-found' ? 404 : 409)
      return errorResponse(error, 400)
    }
  }

  exact['/api/desktop-pet/presence'] = async (request) => {
    if (request.method !== 'POST') return json({ ok: false, error: 'method not allowed' }, 405)
    const guard = mutableGuard(request)
    if (guard !== null) return guard
    let body
    try { body = await request.json() } catch { return json({ ok: false, error: 'invalid JSON body' }, 400) }
    if (!body || typeof body.clientId !== 'string' || typeof body.sessionId !== 'string') {
      return json({ ok: false, error: 'invalid presence payload' }, 400)
    }
    host.presence({
      clientId: body.clientId.slice(0, 200),
      seq: Number.isFinite(body.seq) ? body.seq : 0,
      sessionId: body.sessionId.slice(0, 400),
      visible: body.visible === true,
      focused: body.focused === true,
    })
    return json({ ok: true })
  }

  exact['/api/desktop-pet/test'] = async (request) => {
    if (request.method !== 'POST') return json({ ok: false, error: 'method not allowed' }, 405)
    const guard = mutableGuard(request)
    if (guard !== null) return guard
    let body = {}
    try { body = await request.json() } catch { return json({ ok: false, error: 'invalid JSON body' }, 400) }
    const type = SIGNAL_TYPES.includes(body?.type) ? body.type : 'finished'
    const result = host.testShow(type)
    if (!result.ok) return json({ ok: false, error: result.error }, 409)
    return json({ ok: true, id: result.id })
  }

  exact['/api/desktop-pet/signals/hide'] = async (request) => {
    if (request.method !== 'POST') return json({ ok: false, error: 'method not allowed' }, 405)
    const guard = mutableGuard(request)
    if (guard !== null) return guard
    let body
    try { body = await request.json() } catch { return json({ ok: false, error: 'invalid JSON body' }, 400) }
    const minutes = Number.isFinite(body?.minutes) ? Math.max(1, Math.min(1440, body.minutes)) : 10
    const ok = host.hideSignal(body?.id, minutes)
    return json({ ok, error: ok ? undefined : 'signal not found' }, ok ? 200 : 404)
  }

  exact['/api/desktop-pet/signals/clear'] = async (request) => {
    if (request.method !== 'POST') return json({ ok: false, error: 'method not allowed' }, 405)
    const guard = mutableGuard(request)
    if (guard !== null) return guard
    let body
    try { body = await request.json() } catch { return json({ ok: false, error: 'invalid JSON body' }, 400) }
    const ok = host.clearSignal(body?.id)
    return json({ ok, error: ok ? undefined : 'signal not found' }, ok ? 200 : 404)
  }

  exact['/api/desktop-pet/retry'] = async (request) => {
    if (request.method !== 'POST') return json({ ok: false, error: 'method not allowed' }, 405)
    const guard = mutableGuard(request)
    if (guard !== null) return guard
    host.retryOverlay()
    return json({ ok: true, ...host.stateView() })
  }

  exact['/api/desktop-pet/asset'] = async (request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return json({ ok: false, error: 'method not allowed' }, 405)
    const fetchSite = request.headers.get('sec-fetch-site')
    // Hotlink protection: only same-origin/no-site navigations, or the panel's
    // own request carrying the header (browsers without Fetch Metadata).
    const sameSite = fetchSite === 'same-origin' || fetchSite === 'none'
    if (!sameSite && !hasWriteHeader(request)) {
      return json({ ok: false, error: 'forbidden: cross-site asset request' }, 403)
    }
    const id = new URL(request.url).searchParams.get('id') ?? ''
    if (!/^[a-f0-9]{64}$/.test(id)) return json({ ok: false, error: 'asset not found' }, 404)
    const asset = host.getAssetBytes(id)
    if (asset === undefined) return json({ ok: false, error: 'asset not found' }, 404)
    const headers = {
      'content-type': asset.mime,
      'cache-control': 'private, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    }
    if (request.method === 'HEAD') return new Response(null, { status: 200, headers })
    return new Response(asset.bytes, { status: 200, headers })
  }

  const prefix = async (request) => {
    return json({ ok: false, error: 'unknown desktop-pet route' }, 404)
  }

  /**
   * One registration per exact path. Exact Fetch routes are keyed only by
   * path, so a path must be registered once with all of its methods.
   */
  const specs = [
    { path: '/api/desktop-pet/state', methods: ['GET'], requestBody: 'buffered' },
    { path: '/api/desktop-pet/config', methods: ['GET', 'POST'], requestBody: 'buffered' },
    { path: '/api/desktop-pet/assets', methods: ['GET'], requestBody: 'buffered' },
    { path: '/api/desktop-pet/assets/upload', methods: ['POST'], requestBody: 'streaming' },
    { path: '/api/desktop-pet/assets/delete', methods: ['POST'], requestBody: 'buffered' },
    { path: '/api/desktop-pet/presence', methods: ['POST'], requestBody: 'buffered' },
    { path: '/api/desktop-pet/test', methods: ['POST'], requestBody: 'buffered' },
    { path: '/api/desktop-pet/signals/hide', methods: ['POST'], requestBody: 'buffered' },
    { path: '/api/desktop-pet/signals/clear', methods: ['POST'], requestBody: 'buffered' },
    { path: '/api/desktop-pet/retry', methods: ['POST'], requestBody: 'buffered' },
    { path: '/api/desktop-pet/asset', methods: ['GET', 'HEAD'], requestBody: 'buffered' },
  ]
  for (const spec of specs) {
    if (typeof exact[spec.path] !== 'function') throw new Error(`desktop-pet route missing: ${spec.path}`)
  }

  return { exact, specs, prefix, API_ROOT }
}

/** Validate a binding update before persisting config. */
export function validateBindings(config, assets) {
  for (const [type, binding] of Object.entries(config.bindings ?? {})) {
    if (binding === undefined || binding === null) continue
    const error = validateBinding(type, binding, assets)
    if (error !== null) throw new Error(error)
  }
}

export { createUrlValidator, sessionUrl, validateUrlTemplate, BLOCKING_TYPES, PROTOCOL_VERSION }

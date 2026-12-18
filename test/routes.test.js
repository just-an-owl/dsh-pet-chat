/** Route tests: trust guard, marker semantics, hotlink protection, test show rejection. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildRoutes } from '../src/routes.js'

function fakeHost(overrides = {}) {
  const calls = { configs: [], test: [] }
  const host = {
    stateView: () => ({ status: 'stopped', config: {}, signals: { active: [], current: null } }),
    configView: () => ({ openUrlTemplate: 'https://app.example/s/{sessionId}' }),
    assetView: () => ({ assets: {}, bindings: {}, mimeTypes: [] }),
    async uploadAsset() { return {} },
    async deleteAsset() {},
    openAsset() { return undefined },
    async updateConfig(next) { calls.configs.push(next) },
    presence() {},
    testShow(type) { calls.test.push(type); return { ok: true, id: 'test-1' } },
    hideSignal() { return true },
    clearSignal() { return true },
    retryOverlay() {},
    wake() {},
    ...overrides,
  }
  return { host, calls }
}

function post(path, body, headers = { 'content-type': 'application/json', 'x-desktop-pet': '1' }) {
  return new Request(`http://127.0.0.1:3080${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
}

test('config POST stores the confirmation marker for the trimmed template', async () => {
  const { host, calls } = fakeHost()
  const routes = buildRoutes(host)
  const res = await routes.exact['/api/desktop-pet/config'](post('/api/desktop-pet/config', {
    config: { openUrlTemplate: '  https://app.example/s/{sessionId}  ', openUrlTemplateConfirmedHost: 'https://evil.example' },
    templateHostConfirmed: true,
  }))
  assert.equal(res.status, 200)
  const saved = calls.configs[0]
  assert.equal(saved.openUrlTemplate, '  https://app.example/s/{sessionId}  ')
  assert.equal(saved.openUrlTemplateConfirmedHost, 'https://app.example/s/{sessionId}')
})

test('config POST without confirmation drops the marker', async () => {
  const { host, calls } = fakeHost()
  const routes = buildRoutes(host)
  const res = await routes.exact['/api/desktop-pet/config'](post('/api/desktop-pet/config', {
    config: { openUrlTemplate: 'https://app.example/s/{sessionId}', openUrlTemplateConfirmedHost: 'https://app.example/s/{sessionId}' },
  }))
  assert.equal(res.status, 200)
  assert.equal(calls.configs[0].openUrlTemplateConfirmedHost, '')
})

test('config POST never trusts a draft marker without explicit confirmation', async () => {
  const { host, calls } = fakeHost()
  const routes = buildRoutes(host)
  const res = await routes.exact['/api/desktop-pet/config'](post('/api/desktop-pet/config', {
    config: { openUrlTemplate: 'https://app.example/s/{sessionId}', openUrlTemplateConfirmedHost: 'https://app.example/s/{sessionId}' },
  }))
  assert.equal(res.status, 200)
  assert.equal(calls.configs[0].openUrlTemplateConfirmedHost, '')
})

test('config POST records confirmation for the trimmed template', async () => {
  const { host, calls } = fakeHost()
  const routes = buildRoutes(host)
  const res = await routes.exact['/api/desktop-pet/config'](post('/api/desktop-pet/config', {
    config: { openUrlTemplate: 'https://app.example/s/{sessionId}' },
    templateHostConfirmed: true,
  }))
  assert.equal(res.status, 200)
  assert.equal(calls.configs[0].openUrlTemplateConfirmedHost, 'https://app.example/s/{sessionId}')
})

test('mutating routes reject requests without the panel header', async () => {
  const { host } = fakeHost()
  const routes = buildRoutes(host)
  for (const [path, body] of [
    ['/api/desktop-pet/config', { config: {} }],
    ['/api/desktop-pet/assets/delete', { id: 'x' }],
    ['/api/desktop-pet/presence', { clientId: 'c', seq: 1, sessionId: '', visible: true, focused: true }],
    ['/api/desktop-pet/test', { type: 'finished' }],
    ['/api/desktop-pet/signals/hide', { id: 'x', minutes: 5 }],
    ['/api/desktop-pet/signals/clear', { id: 'x' }],
    ['/api/desktop-pet/retry', {}],
  ]) {
    const request = new Request(`http://127.0.0.1:3080${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const response = await routes.exact[path](request)
    assert.equal(response.status, 403, path)
  }
})

test('asset GET rejects cross-site hotlinks and requires nosniff/immutable headers', async () => {
  const id = 'a'.repeat(64)
  const { host } = fakeHost({
    openAsset: async () => new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }),
  })
  const routes = buildRoutes(host)
  const cross = await routes.exact['/api/desktop-pet/asset'](new Request(`http://127.0.0.1:3080/api/desktop-pet/asset?id=${id}`, {
    headers: { 'sec-fetch-site': 'cross-site' },
  }))
  assert.equal(cross.status, 403)

  const missing = await routes.exact['/api/desktop-pet/asset'](new Request(`http://127.0.0.1:3080/api/desktop-pet/asset?id=${id}`, {
    headers: { 'sec-fetch-site': 'same-origin' },
  }))
  assert.equal(missing.status, 200)
  assert.equal(missing.headers.get('cache-control'), 'private, max-age=31536000, immutable')
  assert.equal(missing.headers.get('x-content-type-options'), 'nosniff')
  assert.deepEqual(await missing.bytes(), new Uint8Array([1, 2, 3]))

  const head = await routes.exact['/api/desktop-pet/asset'](new Request(`http://127.0.0.1:3080/api/desktop-pet/asset?id=${id}`, {
    method: 'HEAD', headers: { 'sec-fetch-site': 'same-origin' },
  }))
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-type'), 'image/png')
  assert.equal(head.body, null)

  const oldBrowser = await routes.exact['/api/desktop-pet/asset'](new Request(`http://127.0.0.1:3080/api/desktop-pet/asset?id=${id}`, {
    headers: { 'x-desktop-pet': '1' },
  }))
  assert.equal(oldBrowser.status, 200)

  const noHeader = await routes.exact['/api/desktop-pet/asset'](new Request(`http://127.0.0.1:3080/api/desktop-pet/asset?id=${id}`))
  assert.equal(noHeader.status, 403)
})

test('test show endpoint rejects while a real show is active', async () => {
  const { host } = fakeHost({ testShow: (type) => ({ ok: false, error: 'real show active' }) })
  const routes = buildRoutes(host)
  const res = await routes.exact['/api/desktop-pet/test'](post('/api/desktop-pet/test', { type: 'finished' }))
  assert.equal(res.status, 409)
})

test('presence validates its payload', async () => {
  const { host } = fakeHost()
  const routes = buildRoutes(host)
  const res = await routes.exact['/api/desktop-pet/presence'](post('/api/desktop-pet/presence', { clientId: 'c' }))
  assert.equal(res.status, 400)
})

test('routes expose one spec per exact path and no duplicate asset path', () => {
  const { host } = fakeHost()
  const routes = buildRoutes(host)
  const paths = routes.specs.map(spec => spec.path)
  assert.equal(new Set(paths).size, paths.length)
  assert.ok(paths.includes('/api/desktop-pet/asset'))
  for (const spec of routes.specs) assert.equal(typeof routes.exact[spec.path], 'function')
})

test('a path with GET/HEAD never declares a streaming request body (0.2.2-rc.5 bridge)', () => {
  // DSH 0.2.2-rc.5 http-bridge applies the route's single requestBody mode to
  // every method in the route: a GET on a streaming route gets a stream body
  // and `new Request(GET, { body })` throws, producing an opaque 400.
  const { host } = fakeHost()
  const routes = buildRoutes(host)
  for (const spec of routes.specs) {
    if (spec.methods.includes('GET') || spec.methods.includes('HEAD')) {
      assert.equal(spec.requestBody, 'buffered', spec.path)
    }
    if (spec.requestBody === 'streaming') {
      assert.deepEqual(spec.methods, ['POST'], spec.path)
    }
  }
  const upload = routes.specs.find(spec => spec.path === '/api/desktop-pet/assets/upload')
  assert.ok(upload)
  assert.deepEqual(upload.methods, ['POST'])
  assert.equal(upload.requestBody, 'streaming')
  const list = routes.specs.find(spec => spec.path === '/api/desktop-pet/assets')
  assert.deepEqual(list.methods, ['GET'])
  assert.equal(list.requestBody, 'buffered')
})

test('asset list GET is served and asset upload POST is a separate route', async () => {
  const { host } = fakeHost()
  const routes = buildRoutes(host)
  const list = await routes.exact['/api/desktop-pet/assets'](new Request('http://127.0.0.1:3080/api/desktop-pet/assets'))
  assert.equal(list.status, 200)
  const wrong = await routes.exact['/api/desktop-pet/assets'](new Request('http://127.0.0.1:3080/api/desktop-pet/assets', { method: 'POST' }))
  assert.equal(wrong.status, 405)
  const uploadWrong = await routes.exact['/api/desktop-pet/assets/upload'](new Request('http://127.0.0.1:3080/api/desktop-pet/assets/upload'))
  assert.equal(uploadWrong.status, 405)
})

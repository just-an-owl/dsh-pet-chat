/** Tests for asset validation and multipart streaming upload. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { detectImage, validateImage, parseMultipartUpload, AssetStore, AssetError } from '../src/assets.js'

function pngBytes(width = 1, height = 1, extraChunk = null) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(25)
  ihdr.writeUInt32BE(13, 0)
  ihdr.write('IHDR', 4)
  ihdr.writeUInt32BE(width, 8)
  ihdr.writeUInt32BE(height, 12)
  ihdr[16] = 8
  ihdr[17] = 6
  const parts = [signature, ihdr]
  if (extraChunk !== null) {
    const chunk = Buffer.alloc(12 + extraChunk.data.length)
    chunk.writeUInt32BE(extraChunk.data.length, 0)
    chunk.write(extraChunk.type, 4)
    extraChunk.data.copy(chunk, 8)
    parts.push(chunk)
  }
  const iend = Buffer.alloc(12)
  iend.writeUInt32BE(0, 0)
  iend.write('IEND', 4)
  parts.push(iend)
  return Buffer.concat(parts)
}

function gifBytes(width = 1, height = 1, frames = 1) {
  const header = Buffer.alloc(13)
  header.write('GIF89a', 0)
  header.writeUInt16LE(width, 6)
  header.writeUInt16LE(height, 8)
  header[10] = 0
  const parts = [header]
  for (let i = 0; i < frames; i++) {
    const descriptor = Buffer.alloc(10)
    descriptor[0] = 0x2c
    descriptor.writeUInt16LE(0, 1)
    descriptor.writeUInt16LE(0, 3)
    descriptor.writeUInt16LE(width, 5)
    descriptor.writeUInt16LE(height, 7)
    parts.push(descriptor, Buffer.from([2, 2, 0x4c, 0x01, 0]))
  }
  parts.push(Buffer.from([0x3b]))
  return Buffer.concat(parts)
}

test('detectImage recognises PNG, GIF and rejects APNG', () => {
  assert.equal(detectImage(pngBytes()).kind, 'png')
  assert.equal(detectImage(gifBytes()).kind, 'gif')
  const apng = pngBytes(1, 1, { type: 'acTL', data: Buffer.alloc(8) })
  assert.equal(detectImage(apng).kind, 'apng')
  assert.equal(validateImage(apng).ok, false)
})

test('gif frame count and decode budget', () => {
  assert.equal(detectImage(gifBytes(10, 10, 3)).frames, 3)
  const many = gifBytes(1, 1, 301)
  assert.equal(validateImage(many).ok, false)
  const big = gifBytes(4000, 4000, 5)
  assert.equal(validateImage(big).ok, false)
})

test('multipart parser reads file and enforces size limit', async () => {
  const boundary = '----test'
  const png = pngBytes()
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="name"\r\n\r\nhello\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: image/png\r\n\r\n`),
    png,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ])
  const request = new Request('http://localhost/x', {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body,
  })
  const parsed = await parseMultipartUpload(request)
  assert.equal(parsed.name, 'a.png')
  assert.deepEqual(parsed.bytes, png)
  const small = new Request('http://localhost/x', {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body: Buffer.alloc(2 * 1024 * 1024),
  })
  await assert.rejects(() => parseMultipartUpload(small, { maxBytes: 1024 }), AssetError)
})

test('AssetStore dedupes by hash and GC removes orphans', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pet-assets-'))
  try {
    const store = new AssetStore({ dir, placeholderPath: join(dir, 'placeholder.png') })
    await store.load()
    const png = pngBytes(2, 2)
    const first = await store.storeBytes(png, 'first.png')
    assert.equal(first.duplicate, false)
    const second = await store.storeBytes(png, 'second.png')
    assert.equal(second.duplicate, true)
    assert.equal(second.asset.id, first.asset.id)
    assert.equal(store.names[first.asset.id], 'first.png')
    await writeFile(join(dir, `${'a'.repeat(64)}.png`), png)
    const reloaded = new AssetStore({ dir, placeholderPath: join(dir, 'placeholder.png') })
    await reloaded.load()
    const repeat = await reloaded.storeBytes(png, 'renamed.png')
    assert.equal(repeat.duplicate, true)
    const other = await reloaded.storeBytes(pngBytes(3, 2), 'first.png')
    assert.notEqual(other.asset.id, first.asset.id)
    const snapshot = reloaded.snapshot()
    assert.equal(snapshot.names[first.asset.id], 'first.png')
    assert.equal(snapshot.names[other.asset.id], 'first.png')
    assert.deepEqual(Object.keys(snapshot.assets).sort(), [first.asset.id, other.asset.id].sort())
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

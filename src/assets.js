/** Asset store: validation, content-addressed files, index, GC, streaming multipart. */
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { join, extname, resolve, dirname, relative, sep } from 'node:path'
import { LIMITS } from './protocol.js'

export const ASSET_HEADER = 'x-desktop-pet'
export const ASSET_HEADER_VALUE = '1'
export const DEFAULT_MIME_TYPES = ['image/png', 'image/jpeg', 'image/gif']

const INDEX_SCHEMA_VERSION = 1

/** Identify an image by magic bytes; returns null for unsupported or APNG files. */
export function detectImage(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4) return null
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    // PNG signature must be complete to reject garbage early.
    if (bytes.length < 24) return null
    if (bytes[0x0c] !== 0x49 || bytes[0x0d] !== 0x48 || bytes[0x0e] !== 0x44 || bytes[0x0f] !== 0x52) return null
    const width = readU32BE(bytes, 16)
    const height = readU32BE(bytes, 20)
    if (width === 0 || height === 0) return null
    if (hasPngChunk(bytes, 'acTL')) return { kind: 'apng', width, height, reason: 'APNG не поддерживается' }
    return { kind: 'png', mime: 'image/png', width, height, frames: 1 }
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    const dims = jpegDimensions(bytes)
    if (dims === null) return null
    return { kind: 'jpeg', mime: 'image/jpeg', width: dims.width, height: dims.height, frames: 1 }
  }
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    const gif = gifInfo(bytes)
    if (gif === null) return null
    return { kind: 'gif', mime: 'image/gif', ...gif }
  }
  return null
}

function readU32BE(bytes, offset) {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0
}

function readU16LE(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8)
}

function hasPngChunk(bytes, type) {
  let offset = 8
  while (offset + 12 <= bytes.length) {
    const length = readU32BE(bytes, offset)
    const chunkType = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7])
    if (chunkType === type) return true
    if (chunkType === 'IEND') return false
    offset += 12 + length
    if (!Number.isSafeInteger(offset) || offset <= 0) return false
  }
  return false
}

function jpegDimensions(bytes) {
  let offset = 2
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1
      continue
    }
    const marker = bytes[offset + 1]
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      offset += 2
      continue
    }
    const segmentLength = (bytes[offset + 2] << 8) | bytes[offset + 3]
    if (segmentLength < 2) return null
    const isSOF = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isSOF) {
      const height = (bytes[offset + 5] << 8) | bytes[offset + 6]
      const width = (bytes[offset + 7] << 8) | bytes[offset + 8]
      if (width === 0 || height === 0) return null
      return { width, height }
    }
    offset += 2 + segmentLength
  }
  return null
}

function skipGifSubBlocks(bytes, offset) {
  while (offset < bytes.length) {
    const size = bytes[offset]
    offset += 1
    if (size === 0) return offset
    offset += size
  }
  return -1
}

function gifInfo(bytes) {
  if (bytes.length < 13) return null
  const version = String.fromCharCode(bytes[3], bytes[4], bytes[5])
  if (version !== '87a' && version !== '89a') return null
  const width = readU16LE(bytes, 6)
  const height = readU16LE(bytes, 8)
  if (width === 0 || height === 0) return null
  const packed = bytes[10]
  let offset = 13
  if ((packed & 0x80) !== 0) offset += 3 * (1 << ((packed & 0x07) + 1))
  let frames = 0
  while (offset < bytes.length) {
    const block = bytes[offset]
    offset += 1
    if (block === 0x3b) break
    if (block === 0x2c) {
      if (offset + 9 > bytes.length) return null
      frames += 1
      const localPacked = bytes[offset + 8]
      offset += 9
      if ((localPacked & 0x80) !== 0) offset += 3 * (1 << ((localPacked & 0x07) + 1))
      offset += 1 // LZW minimum code size
      offset = skipGifSubBlocks(bytes, offset)
      if (offset < 0) return null
    } else if (block === 0x21) {
      offset += 1 // label
      offset = skipGifSubBlocks(bytes, offset)
      if (offset < 0) return null
    } else {
      return null
    }
  }
  return { width, height, frames }
}

/** Validate decoded limits; returns an error message or null. */
export function validateImage(bytes) {
  const info = detectImage(bytes)
  if (info === null) return { ok: false, error: 'файл не является поддерживаемым PNG/JPEG/GIF' }
  if (info.kind === 'apng') return { ok: false, error: 'APNG не поддерживается', info }
  if (info.width > LIMITS.imageSide || info.height > LIMITS.imageSide) {
    return { ok: false, error: `размер изображения больше ${LIMITS.imageSide}×${LIMITS.imageSide}`, info }
  }
  if (bytes.length > LIMITS.assetBytes) return { ok: false, error: 'файл больше 10 МиБ', info }
  if (info.kind === 'gif') {
    if (info.frames > LIMITS.gifFrames) return { ok: false, error: `кадров GIF больше ${LIMITS.gifFrames}`, info }
    const pixels = info.frames * info.width * info.height
    if (pixels > LIMITS.decodePixels) return { ok: false, error: 'бюджет декода GIF превышен', info }
  } else {
    if (info.width * info.height > LIMITS.decodePixels) return { ok: false, error: 'бюджет декода изображения превышен', info }
  }
  return { ok: true, info }
}

/** Validate a binding against an asset entry. */
export function validateBinding(type, binding, assets) {
  if (binding === undefined || binding === null) return null
  if (binding.animation?.kind === 'gif') {
    if (binding.assets.length === 0) return null
    for (const id of binding.assets) {
      const asset = assets[id]
      if (asset === undefined) return `asset ${id} is not in the inventory`
      if (asset.kind !== 'gif') return `binding ${type}: gif animation requires a GIF asset (${id})`
    }
  }
  if (binding.animation?.kind === 'sprite') {
    if (binding.assets.length === 0) return null
    for (const id of binding.assets) {
      const asset = assets[id]
      if (asset === undefined) return `asset ${id} is not in the inventory`
      if (asset.kind === 'gif') return `binding ${type}: sprite animation requires a static asset (${id})`
      if (binding.animation.frameWidth * binding.animation.frameCount > asset.width) {
        return `binding ${type}: frameWidth × frameCount exceeds image width`
      }
      if (binding.animation.frameHeight > asset.height) return `binding ${type}: frameHeight exceeds image height`
      if (binding.animation.fps < 1 || binding.animation.fps > 60) return `binding ${type}: fps must be 1..60`
    }
  }
  if (binding.animation?.kind === 'static') {
    for (const id of binding.assets) {
      if (assets[id] === undefined) return `asset ${id} is not in the inventory`
    }
  }
  return null
}

export class AssetStore {
  constructor({ dir, placeholderPath, log = () => {} }) {
    this.dir = dir
    this.placeholderPath = placeholderPath
    this.log = log
    this.assets = {}
    this.names = {}
    this.queue = Promise.resolve()
    this.loaded = false
  }

  indexPath() {
    return join(this.dir, 'index.json')
  }

  assetPath(id) {
    const asset = this.assets[id]
    if (asset === undefined) return undefined
    return join(this.dir, asset.file)
  }

  async load() {
    await mkdir(this.dir, { recursive: true })
    let parsed
    try {
      parsed = JSON.parse(await readFile(this.indexPath(), 'utf8'))
    } catch (error) {
      if (error && error.code !== 'ENOENT') this.log('[desktop-pet] asset index unreadable; rebuilding')
      parsed = null
    }
    this.assets = {}
    this.names = {}
    if (parsed && parsed.schemaVersion === INDEX_SCHEMA_VERSION && parsed.assets && typeof parsed.assets === 'object') {
      for (const [id, asset] of Object.entries(parsed.assets)) {
        if (!/^[a-f0-9]{64}$/.test(id) || typeof asset?.file !== 'string') continue
        this.assets[id] = asset
        const name = parsed.names?.[id] ?? asset.name
        if (typeof name === 'string') this.names[id] = name
      }
    }
    await this.gc()
    this.loaded = true
    return this
  }

  async gc() {
    await this.gcTemp()
    let entries
    try {
      entries = await readdir(this.dir, { withFileTypes: true })
    } catch {
      return
    }
    const referenced = new Set(Object.values(this.assets).map(asset => asset.file))
    const referencedNames = new Set(Object.values(this.names))
    for (const entry of entries) {
      if (!entry.isFile()) continue
      if (entry.name === 'index.json') continue
      if (referenced.has(entry.name) || referencedNames.has(entry.name)) continue
      if (entry.name.startsWith('upload-') && entry.name.endsWith('.tmp')) {
        await safeUnlink(join(this.dir, entry.name))
        continue
      }
      if (/^[a-f0-9]{64}\.(png|jpg|jpeg|gif)$/.test(entry.name)) {
        await safeUnlink(join(this.dir, entry.name))
      }
    }
  }

  async gcTemp() {
    let entries
    try {
      entries = await readdir(this.dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.startsWith('upload-') && (entry.name.endsWith('.tmp') || entry.name.endsWith('.part'))) {
        await safeUnlink(join(this.dir, entry.name))
      }
    }
  }

  /** Enqueue a serialized mutation. */
  mutate(task) {
    const run = this.queue.then(task, task)
    this.queue = run.catch(() => undefined)
    return run
  }

  /** Current snapshot for readers. */
  snapshot() {
    const assets = {}
    for (const [id, asset] of Object.entries(this.assets)) {
      assets[id] = { ...asset }
    }
    const bindings = {}
    for (const [id, name] of Object.entries(this.names)) bindings[id] = name
    return { assets, names: bindings }
  }

  async writeIndex() {
    const payload = JSON.stringify({
      schemaVersion: INDEX_SCHEMA_VERSION,
      assets: this.assets,
      names: this.names,
    }, null, 2) + '\n'
    const tmp = join(this.dir, `index-${randomBytes(6).toString('hex')}.tmp`)
    await writeFile(tmp, payload, 'utf8')
    await renameWithRetry(tmp, this.indexPath())
  }

  /** Remove a temporary file and retry rename on Windows file locks. */
  async commitFile(tmp, target) {
    await renameWithRetry(tmp, target)
  }

  /** Store uploaded bytes; returns asset metadata plus duplicate flag. */
  async storeBytes(bytes, declaredName = '') {
    return this.mutate(async () => {
      if (!this.loaded) await this.load()
      const validation = validateImage(bytes)
      if (!validation.ok) throw new AssetError(validation.error, validation.info?.kind === 'apng' ? 'apng' : 'validation')
      const info = validation.info
      if (bytes.length > LIMITS.assetBytes) throw new AssetError('файл больше 10 МиБ', 'size')
      const id = createHash('sha256').update(bytes).digest('hex')
      const ext = info.kind === 'png' ? 'png' : info.kind === 'jpeg' ? 'jpg' : 'gif'
      const file = `${id}.${ext}`
      const existing = this.assets[id]
      if (existing !== undefined) {
        return { asset: { ...existing }, duplicate: true }
      }
      const tmp = join(this.dir, `upload-${randomBytes(6).toString('hex')}.tmp`)
      await writeFile(tmp, bytes)
      try {
        await moveWithRetry(tmp, join(this.dir, file))
      } catch (error) {
        await safeUnlink(tmp)
        throw error
      }
      const asset = {
        id,
        file,
        mime: info.mime,
        kind: info.kind,
        width: info.width,
        height: info.height,
        frames: info.frames,
        bytes: bytes.length,
        uploadedAt: Date.now(),
      }
      this.assets[id] = asset
      if (typeof declaredName === 'string' && declaredName.trim() !== '') {
        this.names[id] = declaredName.slice(0, 200)
      }
      try {
        await this.writeIndex()
      } catch (error) {
        delete this.assets[id]
        delete this.names[id]
        await safeUnlink(join(this.dir, file))
        throw error
      }
      return { asset: { ...asset }, duplicate: false }
    })
  }

  /** Remove an asset when no binding references it. */
  async remove(id, isBound) {
    return this.mutate(async () => {
      if (!this.loaded) await this.load()
      const asset = this.assets[id]
      if (asset === undefined) throw new AssetError('ассет не найден', 'not-found')
      if (isBound(id)) throw new AssetError('ассет используется в привязке; сначала снимите привязку', 'bound')
      const name = this.names[id]
      delete this.assets[id]
      delete this.names[id]
      try {
        await this.writeIndex()
      } catch (error) {
        this.assets[id] = asset
        if (name !== undefined) this.names[id] = name
        throw error
      }
      await unlinkWithRetry(join(this.dir, asset.file))
      return true
    })
  }

  /** Resolve one signal type's asset to a host path and animation. */
  resolveForShow(type, bindings, pickCounters, random, pickCache, signalId) {
    const binding = bindings?.[type]
    if (binding === undefined || binding.assets.length === 0) {
      return { assetId: null, path: this.placeholderPath, animation: { kind: 'static' }, type }
    }
    const existing = pickCache?.get(signalId)
    if (existing !== undefined) return existing
    let id
    if (binding.pick === 'cycle') {
      const counter = pickCounters.get(type) ?? 0
      id = binding.assets[counter % binding.assets.length]
      pickCounters.set(type, counter + 1)
    } else {
      id = binding.assets[Math.floor(random() * binding.assets.length) % binding.assets.length]
    }
    const asset = this.assets[id]
    if (asset === undefined) {
      return { assetId: null, path: this.placeholderPath, animation: { kind: 'static' }, type }
    }
    const path = join(this.dir, asset.file)
    return { assetId: id, path, animation: binding.animation ?? { kind: 'static' }, type }
  }

  /** Read bytes for one asset. */
  async read(id) {
    const asset = this.assets[id]
    if (asset === undefined) return undefined
    return readFile(join(this.dir, asset.file))
  }
}

export class AssetError extends Error {
  constructor(message, kind = 'validation') {
    super(message)
    this.name = 'AssetError'
    this.kind = kind
  }
}

export async function renameWithRetry(tmp, target, attempts = 3) {
  let lastError
  for (let i = 0; i < attempts; i++) {
    try {
      await rename(tmp, target)
      return
    } catch (error) {
      lastError = error
      if (error.code !== 'EBUSY' && error.code !== 'EPERM' && error.code !== 'EEXIST') break
      await new Promise(resolve => setTimeout(resolve, 50 * (i + 1)))
    }
  }
  throw lastError
}

async function moveWithRetry(tmp, target) {
  try {
    await renameWithRetry(tmp, target)
  } catch (error) {
    if (error.code === 'EXDEV') {
      await writeFile(target, await readFile(tmp))
      await safeUnlink(tmp)
      return
    }
    throw error
  }
}

export async function unlinkWithRetry(path, attempts = 3) {
  let lastError
  for (let i = 0; i < attempts; i++) {
    try {
      await unlink(path)
      return
    } catch (error) {
      if (error.code === 'ENOENT') return
      lastError = error
      if (error.code !== 'EBUSY' && error.code !== 'EPERM') break
      await new Promise(resolve => setTimeout(resolve, 50 * (i + 1)))
    }
  }
  throw lastError
}

async function safeUnlink(path) {
  try {
    await unlink(path)
  } catch {
    // The caller only cleans temporary or orphan files.
  }
}

/** Minimal streaming multipart/form-data parser with a hard total size cap. */
export async function parseMultipartUpload(request, { maxBytes = LIMITS.assetBytes, fieldName = 'file' } = {}) {
  const contentType = request.headers.get('content-type') ?? ''
  const match = /^multipart\/form-data\s*;\s*boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType)
  if (!match) throw new AssetError('ожидается multipart/form-data', 'bad-request')
  const boundary = (match[1] ?? match[2]).trim()
  if (boundary.length === 0 || boundary.length > 70) throw new AssetError('некорректная граница multipart', 'bad-request')
  const reader = request.body?.getReader()
  if (reader === undefined) throw new AssetError('пустое тело запроса', 'bad-request')
  const delimiter = Buffer.from(`--${boundary}`)
  const headerEndMarker = Buffer.from('\r\n\r\n')
  let buffer = Buffer.alloc(0)
  let state = 'preamble'
  let fileChunks = []
  let fileSize = 0
  let fileName = ''
  let received = 0
  const hardCap = maxBytes + 1024 * 1024

  const ingest = (chunk) => {
    received += chunk.length
    if (received > hardCap) throw new AssetError('файл больше 10 МиБ', 'size')
    buffer = buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffer, Buffer.from(chunk)])
  }

  const drain = () => {
    for (;;) {
      if (state === 'preamble') {
        const index = buffer.indexOf(delimiter)
        if (index === -1) {
          if (buffer.length > delimiter.length + 2) buffer = buffer.subarray(buffer.length - delimiter.length - 2)
          return false
        }
        buffer = buffer.subarray(index + delimiter.length)
        if (buffer.length < 2) return false
        if (buffer[0] === 0x2d && buffer[1] === 0x2d) {
          state = 'done'
          return true
        }
        if (buffer[0] === 0x0d && buffer[1] === 0x0a) {
          buffer = buffer.subarray(2)
          state = 'headers'
          continue
        }
        // Partial delimiter at the end of the buffer.
        return false
      }
      if (state === 'headers') {
        const index = buffer.indexOf(headerEndMarker)
        if (index === -1) return false
        const headers = buffer.subarray(0, index).toString('utf8')
        buffer = buffer.subarray(index + 4)
        const disposition = /content-disposition:[^\r\n]*/i.exec(headers)?.[0] ?? ''
        const nameMatch = /name="([^"]*)"/i.exec(disposition)
        const filenameMatch = /filename="([^"]*)"/i.exec(disposition)
        const field = nameMatch?.[1] ?? ''
        if (field === fieldName) {
          fileName = filenameMatch?.[1] ?? ''
          fileChunks = []
          fileSize = 0
          state = 'body'
        } else {
          state = 'skip-body'
        }
        continue
      }
      if (state === 'body' || state === 'skip-body') {
        const marker = Buffer.from(`\r\n--${boundary}`)
        const index = buffer.indexOf(marker)
        if (index === -1) {
          // Keep the tail that could still be part of the boundary marker.
          const keep = marker.length - 1
          if (buffer.length > keep) {
            const safe = buffer.subarray(0, buffer.length - keep)
            if (state === 'body') {
              fileSize += safe.length
              if (fileSize > maxBytes) throw new AssetError('файл больше 10 МиБ', 'size')
              fileChunks.push(Buffer.from(safe))
            }
            buffer = buffer.subarray(buffer.length - keep)
          }
          return false
        }
        const part = buffer.subarray(0, index)
        if (state === 'body') {
          fileSize += part.length
          if (fileSize > maxBytes) throw new AssetError('файл больше 10 МиБ', 'size')
          fileChunks.push(Buffer.from(part))
        }
        buffer = buffer.subarray(index + marker.length)
        if (buffer.length < 2) {
          state = 'between'
          return false
        }
        if (buffer[0] === 0x2d && buffer[1] === 0x2d) {
          state = 'done'
          return true
        }
        if (buffer[0] === 0x0d && buffer[1] === 0x0a) {
          buffer = buffer.subarray(2)
          state = 'headers'
          continue
        }
        state = 'headers'
        continue
      }
      if (state === 'between') {
        if (buffer.length < 2) return false
        if (buffer[0] === 0x2d && buffer[1] === 0x2d) {
          state = 'done'
          return true
        }
        if (buffer[0] === 0x0d && buffer[1] === 0x0a) {
          buffer = buffer.subarray(2)
          state = 'headers'
          continue
        }
        state = 'headers'
        continue
      }
      if (state === 'done') return true
      return false
    }
  }

  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (value !== undefined) {
        ingest(value)
        if (drain()) break
      }
    }
  } finally {
    try { await reader.cancel() } catch {}
  }
  if (state !== 'done') {
    // A client that closes right after the last boundary is accepted; a
    // missing closing boundary is not.
    if (state === 'body' || state === 'headers') {
      throw new AssetError('некорректный multipart-запрос', 'bad-request')
    }
  }
  if (fileChunks.length === 0) throw new AssetError('поле file не найдено в форме', 'bad-request')
  const bytes = Buffer.concat(fileChunks)
  if (bytes.length === 0) throw new AssetError('пустой файл', 'validation')
  return { bytes, name: fileName }
}

export { INDEX_SCHEMA_VERSION }

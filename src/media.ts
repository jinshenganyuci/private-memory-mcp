import { createHash, randomUUID } from 'node:crypto'
import { types } from 'node:util'
import sharp from 'sharp'
import { MAX_FILE, Problem, type Attachment } from './contract.js'

const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex')
const IMAGE_PIXELS = 50_000_000
const IMAGE_JOBS = 2
const IMAGE_QUEUE_LIMIT = 10
const IMAGE_QUEUE_BYTES = 80 * 1024 * 1024
const imageSettings = {
  thumbnail: { edge: 320, quality: 82, maxBytes: 128 * 1024, fallbackEdge: 240 },
  preview: { edge: 1440, quality: 85, maxBytes: 768 * 1024, fallbackEdge: 1024 },
} as const
let activeImages = 0
let queuedImageBytes = 0
const imageQueue: Array<{ size: number, resume: () => void }> = []

function acquireImageSlot(size: number): Promise<void> | undefined {
  if (activeImages < IMAGE_JOBS) {
    activeImages++
    return
  }
  if (imageQueue.length >= IMAGE_QUEUE_LIMIT || queuedImageBytes + size > IMAGE_QUEUE_BYTES) {
    throw new Problem(503, '图片处理队列已满，请稍后重试')
  }
  queuedImageBytes += size
  return new Promise<void>(resume => imageQueue.push({ size, resume }))
}

function releaseImageSlot() {
  const next = imageQueue.shift()
  if (next) {
    // Pass the occupied slot to the oldest waiter before admitting new work.
    queuedImageBytes -= next.size
    next.resume()
  } else activeImages--
}

function canPreview(mime: string, bytes: Buffer): boolean {
  // Only pass these raster formats to the decoder, even if the content's declared MIME is wrong.
  switch (mime) {
    case 'image/png': return bytes.subarray(0, 8).equals(PNG_SIGNATURE)
    case 'image/jpeg': return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
    case 'image/gif': return /^GIF8[79]a$/u.test(bytes.toString('latin1', 0, 6))
    case 'image/webp': return bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP'
    default: return false
  }
}

export async function renderImage(
  file: { meta: Attachment, bytes: Buffer }, variant: 'thumbnail' | 'preview' | 'original',
  encoding: 'webp' | 'jpeg' = 'webp',
): Promise<{ bytes: Buffer, mime: string }> {
  if (variant === 'original') return { bytes: file.bytes, mime: file.meta.mime }
  if (file.bytes.length > MAX_FILE || !canPreview(file.meta.mime, file.bytes)) {
    throw new Problem(422, '此附件无法生成图片预览，可以取回原文件')
  }
  const waiting = acquireImageSlot(file.bytes.length)
  if (waiting) await waiting
  try {
    const { edge, quality, maxBytes, fallbackEdge } = imageSettings[variant]
    const encode = (longEdge: number, q: number) => {
      const output = sharp(file.bytes, {
        limitInputPixels: IMAGE_PIXELS, pages: 1, failOn: 'warning', sequentialRead: true,
      }).autoOrient()
        .resize({ width: longEdge, height: longEdge, fit: 'inside', withoutEnlargement: true })
        .timeout({ seconds: 8 })
      // The native WeChat adapter treats a WebP reply as a document.
      return encoding === 'jpeg'
        ? output.flatten({ background: '#ffffff' }).jpeg({ quality: q }).toBuffer()
        : output.webp({ quality: q, alphaQuality: 85, effort: 3 }).toBuffer()
    }
    let bytes = await encode(edge, quality)
    if (bytes.length > maxBytes) bytes = await encode(fallbackEdge, 70)
    if (bytes.length > maxBytes) throw new Problem(422, '此图片无法在预览大小限制内显示，可以取回原文件')
    return { bytes, mime: 'image/' + encoding }
  } catch (error) {
    if (error instanceof Problem) throw error
    throw new Problem(422, '图片损坏、不受支持或超出处理限制，可以取回原文件')
  } finally {
    releaseImageSlot()
  }
}

type InlineFile = { name: string, base64: string }
type UploadRef = { upload_id: string }
type UploadReceipt = UploadRef & { name: string, size: number, sha256: string }
type Staged = { name: string, bytes: Buffer, expiresAt: number, busy: boolean }
const defaultLimits = { ttlMs: 10 * 60_000, capacityBytes: 64 * 1024 * 1024, capacityFiles: 48 }
type UploadLimits = typeof defaultLimits

function checkName(name: string) {
  if (name.length > 240 || !name.trim() || name === '.' || name === '..' || /[\/\\\p{Cc}\p{Surrogate}]/u.test(name)) {
    throw new Problem(400, '附件文件名不能包含路径或控制字符，长度不得超过 240 字符')
  }
}

export class Uploads {
  readonly #staged = new Map<string, Staged>()
  readonly #limits: UploadLimits
  readonly #timer: NodeJS.Timeout
  #bytes = 0
  #closed = false

  constructor(overrides: Partial<UploadLimits> = {}) {
    this.#limits = { ...defaultLimits, ...overrides }
    for (const key of Object.keys(defaultLimits) as Array<keyof UploadLimits>) {
      const value = this.#limits[key]
      if (!Number.isSafeInteger(value) || value < 1 || value > defaultLimits[key]) throw new RangeError('无效的上传暂存限制')
    }
    this.#timer = setInterval(() => this.#expire(), Math.min(30_000, this.#limits.ttlMs)).unref()
  }

  #drop(id: string) {
    const file = this.#staged.get(id)
    if (!file) return
    this.#staged.delete(id)
    this.#bytes -= file.bytes.length
    file.bytes.fill(0)
  }

  #expire(now = Date.now()) {
    for (const [id, file] of this.#staged) if (file.expiresAt <= now) this.#drop(id)
  }

  #ensureOpen() {
    if (this.#closed) throw new Problem(503, '上传暂存已关闭')
  }

  stage(name: string, bytes: Buffer): UploadReceipt {
    this.#ensureOpen()
    checkName(name)
    if (!bytes.length) throw new Problem(400, '附件不能为空')
    if (bytes.length > MAX_FILE) throw new Problem(413, '附件不能超过 24 MiB')
    const now = Date.now()
    this.#expire(now)
    if (this.#bytes + bytes.length > this.#limits.capacityBytes || this.#staged.size >= this.#limits.capacityFiles) {
      throw new Problem(503, '上传暂存已满，请先保存已有附件或稍后重试')
    }
    const id = randomUUID(), copy = Buffer.from(bytes)
    const sha256 = createHash('sha256').update(copy).digest('hex')
    this.#staged.set(id, { name, bytes: copy, expiresAt: now + this.#limits.ttlMs, busy: false })
    this.#bytes += copy.length
    return { upload_id: id, name, size: copy.length, sha256 }
  }

  withFiles<T>(files: Array<InlineFile | UploadRef>, operation: (resolved: InlineFile[]) => T): T {
    this.#ensureOpen()
    if (files.length > 12) throw new Problem(400, '每条记录最多保存 12 个附件')
    this.#expire()
    const selected = new Map<string, Staged>()
    let total = 0
    for (const file of files) {
      if ('upload_id' in file) {
        if (selected.has(file.upload_id)) throw new Problem(400, '同一上传附件不能在同一条记录中重复使用')
        const staged = this.#staged.get(file.upload_id)
        if (!staged) throw new Problem(404, '上传附件不存在、已过期或已保存，请重新上传')
        if (staged.busy) throw new Problem(409, '这项上传正在保存，请稍后查看结果')
        selected.set(file.upload_id, staged)
        total += staged.bytes.length
      } else {
        // The Store checks canonical Base64 and includes any already attached files in its final limit.
        total += Buffer.byteLength(file.base64, 'base64')
      }
      if (total > MAX_FILE) throw new Problem(413, '每条记录最多保存 24 MiB 附件')
    }
    for (const staged of selected.values()) staged.busy = true
    const finish = (success: boolean) => {
      for (const [id, staged] of selected) {
        if (success) this.#drop(id)
        else staged.busy = false
      }
    }
    try {
      const resolved = files.map(file => {
        if (!('upload_id' in file)) return file
        const staged = selected.get(file.upload_id)!
        return { name: staged.name, base64: staged.bytes.toString('base64') }
      })
      const result = operation(resolved)
      if (types.isPromise(result)) void result.then(() => finish(true), () => finish(false))
      else finish(true)
      return result
    } catch (error) {
      finish(false)
      throw error
    }
  }

  close(): void {
    this.#closed = true
    clearInterval(this.#timer)
    for (const id of this.#staged.keys()) this.#drop(id)
  }
}

import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import sharp from 'sharp'
import { MAX_FILE } from '../src/contract.js'
import { renderImage, Uploads } from '../src/media.js'

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const file = (bytes: Buffer, mime: string) => ({ bytes, meta: {
  id: randomUUID(), name: '原始附件', mime, size: bytes.length, sha256: sha(bytes),
} })

test('较大的图片生成有界预览和缩略图，原图字节保持不变', async () => {
  const raw = randomBytes(1600 * 900 * 3)
  const png = await sharp(raw, { raw: { width: 1600, height: 900, channels: 3 } }).png().toBuffer()
  assert.ok(png.length > 1024 * 1024)
  const source = file(png, 'image/png')
  const [thumb, preview, original] = await Promise.all([
    renderImage(source, 'thumbnail'), renderImage(source, 'preview'), renderImage(source, 'original'),
  ])
  assert.equal(thumb.mime, 'image/webp')
  assert.equal(preview.mime, 'image/webp')
  for (const [image, edge, maxSize] of [[thumb, 320, 128 * 1024], [preview, 1440, 768 * 1024]] as const) {
    const meta = await sharp(image.bytes).metadata()
    assert.equal(meta.format, 'webp')
    assert.ok(meta.width && meta.height)
    assert.ok(meta.width <= edge && meta.height <= edge)
    assert.ok(Math.abs(meta.width / meta.height - 16 / 9) < 0.02)
    assert.ok(image.bytes.length <= maxSize)
  }
  assert.equal(original.mime, 'image/png')
  assert.deepEqual(original.bytes, png)
  assert.equal(source.meta.sha256, sha(original.bytes))
})

test('生成图应用 EXIF 方向，保留透明度，不放大小图', async () => {
  const jpeg = await sharp({ create: { width: 120, height: 60, channels: 3, background: 'red' } })
    .jpeg().withMetadata({ orientation: 6 }).toBuffer()
  const preview = await renderImage(file(jpeg, 'image/jpeg'), 'preview')
  const rotated = await sharp(preview.bytes).metadata()
  assert.equal(rotated.width, 60)
  assert.equal(rotated.height, 120)
  assert.equal(rotated.orientation, undefined)

  const png = await sharp({ create: {
    width: 9, height: 5, channels: 4, background: { r: 100, g: 0, b: 20, alpha: 0.25 },
  } }).png().toBuffer()
  const thumb = await renderImage(file(png, 'image/png'), 'thumbnail')
  const transparent = await sharp(thumb.bytes).metadata()
  assert.equal(transparent.width, 9)
  assert.equal(transparent.height, 5)
  assert.equal(transparent.hasAlpha, true)
})

test('支持 GIF 和 WebP，同时拒绝损坏的图片和伪装成图片的非图片文件', async () => {
  const create = { width: 8, height: 6, channels: 3 as const, background: 'red' }
  const gif = await sharp({ create }).gif().toBuffer()
  const webp = await sharp({ create }).webp().toBuffer()
  for (const input of [file(gif, 'image/gif'), file(webp, 'image/webp')]) {
    const image = await renderImage(input, 'preview')
    const output = await sharp(image.bytes).metadata()
    assert.equal(output.width, 8)
    assert.equal(output.height, 6)
  }
  await assert.rejects(renderImage(file(Buffer.from([0xff, 0xd8, 0xff, 0x00]), 'image/jpeg'), 'preview'), { status: 422 })
  const text = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')
  await assert.rejects(renderImage(file(text, 'image/png'), 'thumbnail'), { status: 422 })
  assert.deepEqual(await renderImage(file(text, 'application/octet-stream'), 'original'), { bytes: text, mime: 'application/octet-stream' })
})

test('两路图片处理之外可再排队十张，队列满时返回可重试错误', async () => {
  const bytes = await sharp({ create: { width: 64, height: 64, channels: 3, background: 'blue' } }).png().toBuffer()
  const input = file(bytes, 'image/png')
  const accepted = Array.from({ length: 12 }, () => renderImage(input, 'thumbnail'))
  const overflow = assert.rejects(renderImage(input, 'preview'), { status: 503 })
  const [results] = await Promise.all([Promise.all(accepted), overflow])
  assert.equal(results.length, 12)
  assert.ok(results.every(result => result.mime === 'image/webp'))
  assert.equal((await renderImage(input, 'preview')).mime, 'image/webp')
})

test('排队图片原始字节以 80 MiB 为限，解码失败后仍继续处理', async () => {
  const bytes = await sharp({ create: { width: 32, height: 32, channels: 3, background: 'red' } }).png().toBuffer()
  const input = file(bytes, 'image/png')
  const brokenJpeg = (size: number) => {
    const bytes = Buffer.alloc(size)
    bytes.set([0xff, 0xd8, 0xff])
    return file(bytes, 'image/jpeg')
  }
  const large = brokenJpeg(24 * 1024 * 1024), boundary = brokenJpeg(8 * 1024 * 1024)
  const running = [renderImage(input, 'thumbnail'), renderImage(input, 'thumbnail')]
  const queued = [large, large, large, boundary].map(item => assert.rejects(renderImage(item, 'preview'), { status: 422 }))
  const overflow = assert.rejects(renderImage(input, 'preview'), { status: 503 })
  await Promise.all([...running, ...queued, overflow])
  assert.equal((await renderImage(input, 'preview')).mime, 'image/webp')
})

test('暂存保存任意原件和摘要，失败时保留，成功后只能消费一次', t => {
  const uploads = new Uploads()
  t.after(() => uploads.close())
  const payload = Buffer.from([0x00, 0x80, 0xff, 0x27])
  const receipt = uploads.stage('原始记录.bin', payload)
  assert.deepEqual(receipt, { upload_id: receipt.upload_id, name: '原始记录.bin', size: 4, sha256: sha(payload) })
  const ref = { upload_id: receipt.upload_id }
  const inline = { name: '文本.txt', base64: 'QQ==' }
  const resolved = [{ name: receipt.name, base64: payload.toString('base64') }, inline]
  payload.fill(0)
  assert.throws(() => uploads.withFiles([ref, ref], () => assert.fail()), { status: 400 })
  assert.throws(() => uploads.withFiles([ref, { upload_id: randomUUID() }], () => assert.fail()), { status: 404 })
  assert.throws(() => uploads.withFiles([ref, inline], files => {
    assert.deepEqual(files, resolved)
    assert.throws(() => uploads.withFiles([ref], () => assert.fail()), { status: 409 })
    throw new Error('保存失败')
  }), /保存失败/u)
  assert.deepEqual(uploads.withFiles([ref, inline], files => files), resolved)
  assert.throws(() => uploads.withFiles([ref], () => assert.fail()), { status: 404 })
})

test('等待异步保存结果，拒绝并行使用并在异步失败后释放', async t => {
  const uploads = new Uploads()
  t.after(() => uploads.close())
  const ref = { upload_id: uploads.stage('照片.jpg', Buffer.from('test')).upload_id }
  let rejectSave!: (error: Error) => void
  const pending = uploads.withFiles([ref], () => new Promise<void>((_resolve, reject) => { rejectSave = reject }))
  assert.throws(() => uploads.withFiles([ref], () => assert.fail()), { status: 409 })
  rejectSave(new Error('fixture failure'))
  await assert.rejects(pending, /fixture failure/u)
  assert.equal(await uploads.withFiles([ref], async () => 'ok'), 'ok')
  assert.throws(() => uploads.withFiles([ref], () => assert.fail()), { status: 404 })
})

test('暂存校验文件名、大小、容量和过期时间', t => {
  t.mock.timers.enable({ apis: ['Date'] })
  const uploads = new Uploads({ ttlMs: 1000, capacityBytes: 7, capacityFiles: 2 })
  t.after(() => uploads.close())
  const one = Buffer.from('a')
  const invalidNames = ['', ' ', '.', '..', '../file', 'a'.repeat(241), ...[0, 10, 92].map(code => 'a' + String.fromCharCode(code) + 'b')]
  for (const name of invalidNames) assert.throws(() => uploads.stage(name, one), { status: 400 })
  assert.throws(() => uploads.stage('empty.bin', Buffer.alloc(0)), { status: 400 })
  assert.throws(() => uploads.stage('huge.bin', Buffer.alloc(MAX_FILE + 1)), { status: 413 })
  const first = { upload_id: uploads.stage('one.bin', one).upload_id }
  assert.throws(() => uploads.stage('large.bin', Buffer.alloc(7)), { status: 503 })
  const second = { upload_id: uploads.stage('two.bin', Buffer.alloc(3)).upload_id }
  assert.throws(() => uploads.stage('three.bin', one), { status: 503 })
  assert.throws(() => uploads.withFiles(Array.from({ length: 13 }, () => first), () => assert.fail()), { status: 400 })
  t.mock.timers.tick(1001)
  assert.throws(() => uploads.withFiles([first], () => assert.fail()), { status: 404 })
  assert.throws(() => uploads.withFiles([second], () => assert.fail()), { status: 404 })
  const fresh = { upload_id: uploads.stage('fresh.bin', Buffer.alloc(7)).upload_id }
  uploads.close()
  assert.throws(() => uploads.withFiles([fresh], () => assert.fail()), { status: 503 })
  assert.throws(() => uploads.stage('after-close.bin', one), { status: 503 })
})

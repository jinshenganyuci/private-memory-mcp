import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import sharp from 'sharp'
import { createApp } from '../src/app.js'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nJ8AAAAASUVORK5CYII=', 'base64')
const host = 'private-memory-mcp.test:18849'

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'private-memory-mcp-tests-'))
  const token = randomBytes(32).toString('hex')
  const authorization = 'Bearer ' + token
  const app = createApp({
    data: join(directory, 'data'), backups: join(directory, 'backups'), key: randomBytes(32), hosts: [host],
    tokenHash: createHash('sha256').update(token).digest('hex'),
  })
  t.after(async () => {
    try { await app.close() } finally { rmSync(directory, { recursive: true, force: true }) }
  })
  let sequence = 0
  function request(method: string, params?: Record<string, unknown>, notification = false) {
    return app.inject({
      method: 'POST', url: '/mcp',
      headers: { host, authorization, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      payload: { jsonrpc: '2.0', ...(notification ? {} : { id: ++sequence }), method, ...(params ? { params } : {}) },
    })
  }
  async function call(name: string, args: Record<string, unknown>) {
    const response = await request('tools/call', { name, arguments: args })
    assert.equal(response.statusCode, 200)
    const json = response.json()
    assert.equal(json.error, undefined, JSON.stringify(json.error))
    return json.result
  }
  return { app, authorization, call, request }
}

function toolStatus(result: { isError?: boolean, content: { text: string }[] }) {
  assert.equal(result.isError, true)
  return JSON.parse(result.content[0].text).status
}

test('MCP initializes without a session ID, describes explicit requests and exposes compatible tool names', async t => {
  const { app, authorization, request } = fixture(t)
  const initialize = await request('initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'private-memory-test', version: '1.0.0' },
  })
  assert.equal(initialize.statusCode, 200, initialize.body)
  assert.equal(initialize.headers['mcp-session-id'], undefined)
  assert.equal(initialize.json().result.serverInfo.name, 'private-memory-mcp')
  const instructions = initialize.json().result.instructions
  assert.match(instructions, /用户明确要求/u)
  assert.match(instructions, /不自动.*闲聊/u)
  assert.match(instructions, /代码.*账号.*原样/u)
  assert.equal((await request('notifications/initialized', undefined, true)).statusCode, 202)
  const listed = await request('tools/list')
  assert.equal(listed.statusCode, 200, listed.body)
  const tools = listed.json().result.tools
  assert.deepEqual(tools.map((x: {name: string}) => x.name).sort(), [
    'get_memory', 'get_memory_attachment', 'list_memory_versions', 'pin_memory', 'purge_memory', 'remember',
    'restore_memory', 'restore_memory_version', 'search_memory', 'trash_memory', 'update_memory',
  ])
  for (const tool of tools) {
    assert.equal(tool.inputSchema?.properties?.user_instruction, undefined, tool.name)
    assert.equal(tool.inputSchema?.required?.includes('user_instruction') ?? false, false, tool.name)
  }
  assert.equal((await app.inject({ method: 'GET', url: '/mcp', headers: { host, authorization } })).statusCode, 405)
  assert.equal((await app.inject({ method: 'DELETE', url: '/mcp', headers: { host, authorization } })).statusCode, 405)
})

test('MCP write tools accept omitted quotes and legacy conversational phrases', async t => {
  const { call } = fixture(t)
  const body = '  user=copy-exact\t\r\n密码:  示例🧪 +/==   \r\n'
  const entry = { title: '虚构订阅临时账号', kind: 'account', body, tags: ['示例'] }
  // Legacy clients may still echo a natural-language request. New clients send only typed tool arguments.
  for (const [index, phrase] of ['你把他记到我的个人知识库', '记一下', '给我记进去', '帮我存起来'].entries()) {
    const created = await call('remember', { ...entry, title: '自然语言回归 ' + index, user_instruction: phrase })
    assert.equal(created.isError, undefined, phrase)
    const edited = await call('update_memory', {
      id: created.structuredContent.id, version: created.structuredContent.version,
      changes: { body: '新正文' }, user_instruction: '改一下',
    })
    assert.equal(edited.isError, undefined, '改一下')
    const deleted = await call('trash_memory', { id: edited.structuredContent.id, version: edited.structuredContent.version, user_instruction: '删了' })
    assert.ok(deleted.structuredContent.deletedAt, '删了')
  }
  assert.equal((await call('search_memory', {})).structuredContent.total, 0)
  const saved = await call('remember', { ...entry, files: [{ name: '示例原图.png', base64: png.toString('base64') }] })
  const { id, version } = saved.structuredContent
  assert.equal(saved.structuredContent.body, undefined)
  assert.equal(saved.structuredContent.user_instruction, undefined)
  const search = await call('search_memory', { q: '虚构订阅', kind: 'account' })
  assert.equal(search.structuredContent.items[0].id, id)
  assert.equal(search.structuredContent.tags, undefined)
  assert.equal(search.structuredContent.items[0].preview, '')
  const original = (await call('get_memory', { id })).structuredContent
  assert.equal(original.body, body)
  assert.equal(original.files.length, 1)
  assert.equal(original.user_instruction, undefined)

  const edited = await call('update_memory', { id, version, changes: { title: '整理后的账号标题' } })
  assert.equal(edited.isError, undefined, JSON.stringify(edited))
  const current = (await call('get_memory', { id })).structuredContent
  assert.equal(current.body, body)
  assert.equal(current.title, '整理后的账号标题')
  assert.deepEqual(current.tags, original.tags)
  assert.deepEqual(current.files, original.files)
  const conflict = await call('update_memory', { id, version, changes: { title: '冲突的标题' } })
  assert.equal(toolStatus(conflict), 409)
  const wrongAttachment = await call('update_memory', {
    id, version: current.version, changes: { remove_file_ids: [randomUUID()] },
  })
  assert.equal(toolStatus(wrongAttachment), 400)
})

test('MCP preserves chunked originals and manages pinning, trash, restoration and purge', async t => {
  const { call } = fixture(t)
  let { id, version } = (await call('remember', {
    title: '原始测试图片', kind: 'image', body: '', files: [{ name: '测试.png', base64: png.toString('base64') }],
  })).structuredContent
  const memory = (await call('get_memory', { id })).structuredContent
  const file = memory.files[0]
  assert.equal(file.sha256, createHash('sha256').update(png).digest('hex'))
  const args = { id, file_id: file.id }
  const first = JSON.parse((await call('get_memory_attachment', { ...args, limit: 12 })).content[0].text)
  const last = JSON.parse((await call('get_memory_attachment', { ...args, offset: first.next_offset })).content[0].text)
  assert.equal(last.next_offset, null)
  assert.equal(first.file.sha256, file.sha256)
  assert.deepEqual(Buffer.concat([Buffer.from(first.base64, 'base64'), Buffer.from(last.base64, 'base64')]), png)
  const image = await call('get_memory_attachment', { ...args, format: 'image' })
  assert.equal(image.content[1].type, 'image')
  assert.equal(image.content[1].mimeType, 'image/png')
  assert.equal(image.content[1].data, png.toString('base64'))
  assert.equal(toolStatus(await call('get_memory_attachment', { ...args, offset: png.length + 1 })), 416)
  assert.equal(toolStatus(await call('get_memory_attachment', { ...args, format: 'image', limit: 12 })), 400)

  const pinned = await call('pin_memory', { id, version, pinned: true })
  assert.equal(pinned.structuredContent.pinned, true)
  version = pinned.structuredContent.version
  const unpinned = await call('pin_memory', { id, version, pinned: false, user_instruction: '别让它在最上面了' })
  assert.equal(unpinned.structuredContent.pinned, false)
  version = unpinned.structuredContent.version

  const deleted = await call('trash_memory', { id, version })
  assert.ok(deleted.structuredContent.deletedAt)
  version = deleted.structuredContent.version
  assert.equal((await call('search_memory', {})).structuredContent.total, 0)
  assert.equal((await call('search_memory', { trash: true })).structuredContent.items[0].id, id)

  const restored = await call('restore_memory', { id, version, user_instruction: '放回去吧' })
  assert.equal(restored.structuredContent.deletedAt, null)
  version = restored.structuredContent.version
  assert.equal(toolStatus(await call('purge_memory', { id, version })), 409)
  const trashAgain = await call('trash_memory', { id, version })
  version = trashAgain.structuredContent.version
  assert.equal((await call('purge_memory', { id, version })).structuredContent.ok, true)
  assert.equal(toolStatus(await call('get_memory', { id })), 404)
  assert.equal(toolStatus(await call('list_memory_versions', { id })), 404)
})

test('MCP lists and reads past versions, and restoring appends a new version with historical attachment bytes', async t => {
  const { call } = fixture(t)
  const body = '  function fixture () {\r\n\treturn "精确原文"\r\n}\r\n'
  const saved = await call('remember', {
    title: '历史版本样例', kind: 'code', body,
    files: [{ name: '测试附件.png', base64: png.toString('base64') }],
  })
  const { id, version: oldVersion } = saved.structuredContent
  const first = (await call('get_memory', { id })).structuredContent
  const fileId = first.files[0].id
  assert.deepEqual((await call('list_memory_versions', { id })).structuredContent, { items: [], total: 0 })
  const edited = (await call('update_memory', {
    id, version: oldVersion, changes: { body: '编辑后的正文', remove_file_ids: [fileId] },
  })).structuredContent
  assert.equal(edited.version, oldVersion + 1)
  const latest = (await call('update_memory', { id, version: edited.version, changes: { title: '第二次编辑' } })).structuredContent
  const list = (await call('list_memory_versions', { id, limit: 1, offset: 1 })).structuredContent
  assert.equal(list.total, 2)
  assert.equal(list.items.length, 1)
  assert.equal(list.items[0].version, oldVersion)
  assert.equal(list.items[0].body, undefined)
  assert.deepEqual((await call('get_memory', { id, version: oldVersion })).structuredContent, first)
  assert.equal(toolStatus(await call('get_memory', { id, version: latest.version + 1 })), 404)
  const args = { id, file_id: fileId }
  assert.equal(toolStatus(await call('get_memory_attachment', args)), 404)
  const original = await call('get_memory_attachment', { ...args, version: oldVersion, format: 'image', variant: 'original' })
  assert.deepEqual(Buffer.from(original.content[1].data, 'base64'), png)

  assert.equal(toolStatus(await call('restore_memory_version', { id, version: edited.version, target_version: oldVersion })), 409)
  const restored = (await call('restore_memory_version', { id, version: latest.version, target_version: oldVersion })).structuredContent
  assert.equal(restored.version, latest.version + 1)
  assert.equal(restored.body, undefined)
  const current = (await call('get_memory', { id })).structuredContent
  assert.equal(current.body, body)
  assert.equal(current.title, first.title)
  assert.deepEqual(current.files, first.files)
  assert.equal((await call('list_memory_versions', { id })).structuredContent.items[0].version, latest.version)
})

test('large original thumbnails and previews use standard MCP image content', async t => {
  const { app, authorization, call } = fixture(t)
  const width = 1550, height = 760
  const bytes = await sharp(randomBytes(width * height * 3), { raw: { width, height, channels: 3 } }).png().toBuffer()
  assert.ok(bytes.length > 1024 * 1024)
  const upload = await app.inject({
    method: 'POST', url: '/mcp/uploads?name=' + encodeURIComponent('大图样例.png'),
    headers: { host, authorization, 'content-type': 'application/octet-stream' }, payload: bytes,
  })
  assert.ok(upload.statusCode === 200 || upload.statusCode === 201, upload.body)
  const { upload_id } = upload.json()
  const saved = (await call('remember', { title: '大图样例', kind: 'image', body: '', files: [{ upload_id }] })).structuredContent
  const current = (await call('get_memory', { id: saved.id })).structuredContent
  const { id: fileId, sha256, size } = current.files[0]
  assert.equal(size, bytes.length)
  assert.equal(sha256, createHash('sha256').update(bytes).digest('hex'))
  const args = { id: saved.id, file_id: fileId, format: 'image' }
  for (const [variant, maxEdge] of [[undefined, 1440], ['preview', 1440], ['thumbnail', 320]] as const) {
    const image = await call('get_memory_attachment', variant ? { ...args, variant } : args)
    assert.equal(image.isError, undefined)
    assert.equal(image.content[0].type, 'text')
    assert.equal(image.content[1].type, 'image')
    assert.equal(image.content[1].mimeType, 'image/jpeg')
    const resized = await sharp(Buffer.from(image.content[1].data, 'base64')).metadata()
    assert.ok(Math.max(resized.width, resized.height) <= maxEdge)
    assert.ok(Math.max(resized.width, resized.height) > maxEdge / 2)
  }
})

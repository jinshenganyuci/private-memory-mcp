import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import Fastify from 'fastify'
import { registerMcp } from '../src/mcp.js'
import { Store } from '../src/store.js'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nJ8AAAAASUVORK5CYII=', 'base64')

async function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'private-memory-mcp-tests-'))
  const store = new Store(directory, randomBytes(32))
  const app = Fastify()
  registerMcp(app, store)
  t.after(async () => {
    await app.close()
    store.close()
    rmSync(directory, { recursive: true, force: true })
  })
  let sequence = 0
  function request(method: string, params?: Record<string, unknown>, notification = false) {
    return app.inject({
      method: 'POST', url: '/mcp',
      headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      payload: { jsonrpc: '2.0', ...(notification ? {} : { id: ++sequence }), method, ...(params ? { params } : {}) },
    })
  }
  async function call(name: string, args: Record<string, unknown>) {
    const response = await request('tools/call', { name, arguments: args })
    assert.equal(response.statusCode, 200, response.body)
    const json = response.json()
    assert.equal(json.error, undefined, response.body)
    return json.result
  }
  return { app, call, request, store }
}

test('MCP Streamable HTTP initializes, lists tools, and omits a session identifier', async t => {
  const { app, request } = await fixture(t)
  const initialize = await request('initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'private-memory-test', version: '1.0.0' },
  })
  assert.equal(initialize.statusCode, 200, initialize.body)
  assert.equal(initialize.headers['mcp-session-id'], undefined)
  assert.equal(initialize.json().result.serverInfo.name, 'private-memory-mcp')
  assert.match(initialize.json().result.instructions, /不自动归档/u)
  assert.equal((await request('notifications/initialized', undefined, true)).statusCode, 202)
  const listed = await request('tools/list')
  assert.equal(listed.statusCode, 200, listed.body)
  assert.deepEqual(listed.json().result.tools.map((x: {name: string}) => x.name).sort(), [
    'get_memory', 'get_memory_attachment', 'pin_memory', 'purge_memory', 'remember', 'restore_memory', 'search_memory', 'trash_memory', 'update_memory',
  ])
  assert.equal((await app.inject({ method: 'GET', url: '/mcp' })).statusCode, 405)
  assert.equal((await app.inject({ method: 'DELETE', url: '/mcp' })).statusCode, 405)
})

test('MCP refuses absent and negative intent, preserves exact account content and patch defaults', async t => {
  const { store, call } = await fixture(t)
  const body = '  user=copy-exact\t\r\n密码:  示例🧪 +/==   \r\n'
  const entry = { title: '虚构订阅临时账号', kind: 'account', body, tags: ['示例'] }
  assert.equal((await call('remember', entry)).isError, true)
  for (const quote of ['我没有要求保存', '请不要记住这个账号', '我没说记住', '记住了吗', '他说记住密码', '你记住的有哪些？', '如果我说记住', '请记住，但不要保存', '记住是什么意思', 'if I say remember', "please don’t remember this"]) {
    assert.equal((await call('remember', { ...entry, user_instruction: quote })).isError, true, quote)
  }
  assert.equal(store.search({}).total, 0)

  const saved = await call('remember', {
    ...entry,
    files: [{ name: '示例原图.png', base64: png.toString('base64') }],
    user_instruction: '请记住这个账号',
  })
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

  const rejected = await call('update_memory', { id, version, changes: { body: '截断后的内容' }, user_instruction: '请整理这条资料' })
  assert.equal(rejected.isError, true)
  const edited = await call('update_memory', { id, version, changes: { title: '整理后的账号标题' }, user_instruction: '请修改这条记忆的标题' })
  assert.equal(edited.isError, undefined, JSON.stringify(edited))
  const current = (await call('get_memory', { id })).structuredContent
  assert.equal(current.body, body)
  assert.equal(current.title, '整理后的账号标题')
  assert.deepEqual(current.tags, original.tags)
  assert.deepEqual(current.files, original.files)
  const conflict = await call('update_memory', { id, version, changes: { title: '冲突的标题' }, user_instruction: '请修改标题' })
  assert.equal(JSON.parse(conflict.content[0].text).status, 409)
  const wrongAttachment = await call('update_memory', {
    id, version: current.version, changes: { remove_file_ids: [randomUUID()] }, user_instruction: '移除附件',
  })
  assert.equal(wrongAttachment.isError, true)
})

test('MCP returns verified attachment bytes and manages pinning, trash, restoration and explicit purge', async t => {
  const { call } = await fixture(t)
  let { id, version } = (await call('remember', {
    title: '原始测试图片', kind: 'image', body: '', files: [{ name: '测试.png', base64: png.toString('base64') }], user_instruction: '请记住这张图',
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
  const range = await call('get_memory_attachment', { ...args, offset: png.length + 1 })
  assert.equal(JSON.parse(range.content[0].text).status, 416)

  const pinned = await call('pin_memory', { id, version, pinned: true, user_instruction: '请置顶这条记忆' })
  assert.equal(pinned.structuredContent.pinned, true)
  version = pinned.structuredContent.version
  assert.equal((await call('pin_memory', { id, version, pinned: true, user_instruction: '取消置顶' })).isError, true)
  const unpinned = await call('pin_memory', { id, version, pinned: false, user_instruction: '取消置顶' })
  assert.equal(unpinned.structuredContent.pinned, false)
  version = unpinned.structuredContent.version

  const deleted = await call('trash_memory', { id, version, user_instruction: '将这条记忆放入回收站' })
  assert.ok(deleted.structuredContent.deletedAt)
  version = deleted.structuredContent.version
  assert.equal((await call('search_memory', {})).structuredContent.total, 0)
  assert.equal((await call('search_memory', { trash: true })).structuredContent.items[0].id, id)
  assert.equal((await call('purge_memory', { id, version, user_instruction: '删除这条记忆' })).isError, true)

  const restored = await call('restore_memory', { id, version, user_instruction: '恢复这条记忆' })
  assert.equal(restored.structuredContent.deletedAt, null)
  version = restored.structuredContent.version
  assert.equal((await call('purge_memory', { id, version, user_instruction: '永久删除这条记忆' })).isError, true)
  const trashAgain = await call('trash_memory', { id, version, user_instruction: '忘记这条资料' })
  version = trashAgain.structuredContent.version
  assert.equal((await call('purge_memory', { id, version, user_instruction: '永久删除这条记忆' })).structuredContent.ok, true)
  assert.equal((await call('get_memory', { id })).isError, true)
})

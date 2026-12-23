import assert from 'node:assert/strict'
import { createHash, randomBytes, scryptSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import sharp from 'sharp'
import { createApp } from '../src/app.js'
import type { Entry } from '../src/contract.js'
import { Store } from '../src/store.js'

const host = 'private-memory.test:18849'
const origin = 'http://' + host
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nJ8AAAAASUVORK5CYII=', 'base64')
const fileName = '合成原图 1.png'
const originalBody = '  id=fixture_account\t\r\n  password=synthetic+24/== 🧪  \r\n\r\n'
const entryInput = {
  title: '  虚构账号  ', kind: 'account', body: originalBody, tags: ['演示'], pinned: false,
  files: [{ name: fileName, base64: png.toString('base64') }],
}

function fixture(t: TestContext, webPassword?: string) {
  const root = mkdtempSync(join(tmpdir(), 'private-memory-app-test-'))
  const key = randomBytes(32)
  const token = randomBytes(32).toString('hex')
  const tokenHash = createHash('sha256').update(token).digest('hex')
  const salt = randomBytes(16)
  const webHash = webPassword === undefined ? undefined : 'scrypt-v1:' + salt.toString('hex') + ':' +
    scryptSync(webPassword, salt, 32, { N:32768, r:8, p:3, maxmem:64*1024*1024 }).toString('hex')
  const assets = join(root, 'public')
  const data = join(root, 'data')
  const backups = join(root, 'backups')
  mkdirSync(join(assets, 'assets'), { recursive: true })
  writeFileSync(join(assets, 'index.html'), '<!doctype html><title>Private test vault</title>')
  writeFileSync(join(assets, 'assets', 'main.js'), 'export const ready = true')
  writeFileSync(join(root, 'private-fixture.js'), 'export const privateFixture = "fixture-not-public"')
  mkdirSync(join(root, 'secrets'))
  writeFileSync(join(root, 'secrets', 'vault.key'), 'synthetic-fixture-not-public')
  const app = createApp({ assets, data, backups, key, tokenHash, webHash, hosts: [host] })
  t.after(async () => {
    try { await app.close() } finally { rmSync(root, { recursive: true, force: true }) }
  })
  const authorization = 'Bearer ' + token
  const baseHeaders = { host, origin }
  async function login(previousCookie?: string) {
    const res = await app.inject({
      method: 'POST', url: '/api/login', headers: { ...baseHeaders, ...(previousCookie ? { cookie: previousCookie } : {}) }, payload: { token: webPassword ?? token },
    })
    assert.equal(res.statusCode, 200, res.body)
    const setCookie = res.headers['set-cookie']
    assert.equal(typeof setCookie, 'string')
    const raw = String(setCookie)
    assert.match(raw, /^__Host-pmemory_v1=[a-f0-9]{64}; /)
    for (const attribute of ['Secure', 'HttpOnly', 'SameSite=Strict', 'Path=/', 'Max-Age=43200']) assert.ok(raw.split('; ').includes(attribute), attribute)
    assert.doesNotMatch(raw, /\bDomain=/i)
    assert.equal(res.headers['cache-control'], 'no-store')
    return raw.split(';', 1)[0]
  }
  let sequence = 0
  function mcp(method: string, params?: Record<string, unknown>, extras: Record<string, string> = {}, notification = false) {
    return app.inject({
      method: 'POST', url: '/mcp', headers: { host, accept: 'application/json, text/event-stream', 'content-type': 'application/json', ...extras },
      payload: { jsonrpc: '2.0', ...(notification ? {} : { id: ++sequence }), method, ...(params ? { params } : {}) },
    })
  }
  return { app, root, key, token, authorization, baseHeaders, login, mcp }
}

test('独立 WebUI 密码与 MCP 令牌不能互换', async t => {
  const webPassword = ' synthetic-网页密码 '
  const { app, token, authorization, baseHeaders, login, mcp } = fixture(t, webPassword)
  const rejected = await app.inject({ method: 'POST', url: '/api/login', headers: baseHeaders, payload: { token } })
  assert.equal(rejected.statusCode, 401)
  assert.equal(rejected.headers['set-cookie'], undefined)
  const cookie = await login()
  assert.equal((await app.inject({ method: 'GET', url: '/api/session', headers: { host, cookie } })).statusCode, 200)
  const params = { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'app-inject', version: '1' } }
  assert.equal((await mcp('initialize', params, { authorization: 'Bearer ' + webPassword })).statusCode, 401)
  assert.equal((await mcp('initialize', params, { authorization })).statusCode, 200)
})

test('无效的 WebUI 密码摘要会阻止应用启动', () => {
  for (const webHash of ['', '0'.repeat(64), 'g'.repeat(64)]) {
    assert.throws(() => createApp({ data: '', backups: '', key: randomBytes(32), tokenHash: '0'.repeat(64), webHash, hosts: [host] }), /WebUI 密码摘要格式不正确/)
  }
})

test('网页限制 Host 与 Origin，发放安全 Cookie 并撤销旧会话及退出会话', async t => {
  const { app, token, authorization, baseHeaders, login } = fixture(t)
  assert.equal((await app.inject({ method: 'GET', url: '/health', headers: { host } })).statusCode, 204)
  assert.equal((await app.inject({ method: 'GET', url: '/', headers: { host: 'wrong.test:18849' } })).statusCode, 403)
  for (const suppliedOrigin of [undefined, 'null', 'http://wrong.test:18849', 'https://' + host]) {
    const response = await app.inject({
      method: 'POST', url: '/api/login', headers: { host, ...(suppliedOrigin ? { origin: suppliedOrigin } : {}) }, payload: { token },
    })
    assert.equal(response.statusCode, 403)
    assert.equal(response.headers['set-cookie'], undefined)
  }
  const rejected = await app.inject({ method: 'POST', url: '/api/login', headers: baseHeaders, payload: { token: 'incorrect-fixture-token' } })
  assert.equal(rejected.statusCode, 401)
  assert.equal(rejected.headers['set-cookie'], undefined)
  assert.equal((await app.inject({ method: 'GET', url: '/api/session', headers: { host, authorization } })).statusCode, 401)
  const cookie = await login()
  const session = (cookie: string) => app.inject({ method: 'GET', url: '/api/session', headers: { host, cookie } })
  assert.equal((await session(cookie)).statusCode, 200)
  assert.equal((await session(cookie.replace(/.$/, cookie.endsWith('a') ? 'b' : 'a'))).statusCode, 401)
  const newCookie = await login(cookie)
  assert.notEqual(newCookie, cookie)
  assert.equal((await session(cookie)).statusCode, 401)
  assert.equal((await session(newCookie)).statusCode, 200)
  assert.equal((await app.inject({ method: 'POST', url: '/api/logout', headers: { host, cookie: newCookie }, payload: {} })).statusCode, 403)
  assert.equal((await session(newCookie)).statusCode, 200)
  const logout = await app.inject({ method: 'POST', url: '/api/logout', headers: { ...baseHeaders, cookie: newCookie }, payload: {} })
  assert.equal(logout.statusCode, 200, logout.body)
  assert.match(String(logout.headers['set-cookie']), /^__Host-pmemory_v1=; .*Max-Age=0$/)
  assert.equal((await session(newCookie)).statusCode, 401)
})

test('MCP 独立校验 Bearer，握手与列举工具可用，拒绝 Web 会话及不受信任来源', async t => {
  const { app, authorization, login, mcp } = fixture(t)
  const cookie = await login()
  const initParams = { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'app-inject', version: '1' } }
  const rejectedCredentials: Record<string, string>[] = [{}, { cookie }, { authorization: 'Bearer wrong-fixture-token' }]
  for (const headers of rejectedCredentials) {
    const rejected = await mcp('initialize', initParams, headers)
    assert.equal(rejected.statusCode, 401)
    assert.match(String(rejected.headers['www-authenticate']), /^Bearer\b/)
  }
  assert.equal((await mcp('initialize', initParams, { authorization, host: 'wrong.test:18849' })).statusCode, 403)
  assert.equal((await mcp('initialize', initParams, { authorization, origin: 'http://unrelated.test:18849' })).statusCode, 403)
  const initialized = await mcp('initialize', initParams, { authorization })
  assert.equal(initialized.statusCode, 200, initialized.body)
  assert.equal(initialized.json().result.serverInfo.name, 'private-memory-mcp')
  const version = initialized.json().result.protocolVersion
  const clientHeaders = { authorization, 'mcp-protocol-version': version }
  assert.equal((await mcp('notifications/initialized', undefined, clientHeaders, true)).statusCode, 202)
  const tools = await mcp('tools/list', {}, clientHeaders)
  assert.equal(tools.statusCode, 200, tools.body)
  const names: string[] = tools.json().result.tools.map((tool: { name: string }) => tool.name)
  for (const name of ['remember', 'search_memory', 'get_memory_attachment']) assert.ok(names.includes(name), name)
  assert.equal((await app.inject({ method: 'GET', url: '/mcp', headers: { host, authorization } })).statusCode, 405)
  assert.equal((await app.inject({ method: 'GET', url: '/mcp', headers: { host, cookie } })).statusCode, 401)
})

test('网页与 MCP 共享原文，版本竞争只有一次成功，附件及备份需网页鉴权', async t => {
  const { app, root, key, authorization, baseHeaders, login, mcp } = fixture(t)
  const cookie = await login()
  const browser = { ...baseHeaders, cookie }
  const created = await app.inject({ method: 'POST', url: '/api/entries', headers: browser, payload: entryInput })
  assert.equal(created.statusCode, 200, created.body)
  const saved: Entry = created.json()
  assert.equal(saved.title, entryInput.title)
  assert.equal(saved.body, originalBody)
  assert.equal(saved.files[0].sha256, createHash('sha256').update(png).digest('hex'))
  const url = '/api/entries/' + saved.id
  const attachment = url + '/files/' + saved.files[0].id
  for (const headers of [{ host }, { host, authorization }]) {
    assert.equal((await app.inject({ method: 'GET', url, headers })).statusCode, 401)
    const rejected = await app.inject({ method: 'GET', url: attachment, headers })
    assert.equal(rejected.statusCode, 401)
    assert.equal(rejected.rawPayload.includes(png), false)
    assert.equal(rejected.headers['cache-control'], 'no-store')
  }
  const original = await app.inject({ method: 'GET', url: attachment, headers: { host, cookie } })
  assert.equal(original.statusCode, 200, original.body)
  assert.deepEqual(original.rawPayload, png)
  assert.equal(original.headers['content-type'], 'image/png')
  assert.equal(original.headers['content-disposition'], "inline; filename*=UTF-8''" + encodeURIComponent(fileName))
  const download = await app.inject({ method: 'GET', url: attachment + '?download=1', headers: { host, cookie } })
  assert.equal(download.statusCode, 200, download.body)
  assert.equal(download.headers['content-type'], 'application/octet-stream')
  assert.match(String(download.headers['content-disposition']), /^attachment;/)
  assert.deepEqual(download.rawPayload, png)
  const mcpRead = await mcp('tools/call', { name: 'get_memory', arguments: { id: saved.id } }, { authorization })
  assert.equal(mcpRead.statusCode, 200, mcpRead.body)
  assert.equal(mcpRead.json().result.structuredContent.body, originalBody)

  const edit = (title: string) => app.inject({
    method: 'POST', url, headers: browser,
    payload: { ...entryInput, title, files: [{ id: saved.files[0].id }], version: saved.version },
  })
  const edits = await Promise.all([edit('修改标题 A'), edit('修改标题 B')])
  assert.deepEqual(edits.map(res => res.statusCode).sort(), [200, 409])
  const winner: Entry = edits.find(res => res.statusCode === 200)!.json()
  assert.equal(winner.version, saved.version + 1)
  assert.equal(winner.body, originalBody)
  assert.deepEqual(winner.files, saved.files)
  const loaded = await app.inject({ method: 'GET', url, headers: browser })
  assert.deepEqual(loaded.json(), winner)
  assert.equal((await app.inject({ method: 'POST', url: '/api/backup', headers: { ...baseHeaders, authorization }, payload: {} })).statusCode, 401)
  const backup = await app.inject({ method: 'POST', url: '/api/backup', headers: browser, payload: {} })
  assert.equal(backup.statusCode, 200, backup.body)
  assert.match(String(backup.headers['content-disposition']), /^attachment; filename="private-memory-\d{4}-\d{2}-\d{2}\.sqlite"$/)
  assert.equal(backup.headers['cache-control'], 'no-store')
  assert.equal(backup.rawPayload.includes(Buffer.from('fixture_account')), false)
  assert.equal(backup.rawPayload.includes(png), false)
  const restoredDir = join(root, 'restored')
  mkdirSync(restoredDir, { mode: 0o700 })
  writeFileSync(join(restoredDir, 'vault.sqlite'), backup.rawPayload, { mode: 0o600 })
  const restored = new Store(restoredDir, key)
  try {
    assert.deepEqual(restored.get(saved.id), winner)
    assert.deepEqual(restored.file(saved.id, saved.files[0].id).bytes, png)
  } finally { restored.close() }
})

test('静态网页仅提供构建资源，私有文件无法通过静态路由下载', async t => {
  const { app, baseHeaders, login } = fixture(t)
  const frontend = await app.inject({ method: 'GET', url: '/', headers: { host } })
  assert.equal(frontend.statusCode, 200, frontend.body)
  assert.match(frontend.headers['content-type'] ?? '', /^text\/html/)
  assert.match(String(frontend.headers['content-security-policy']), /frame-ancestors 'none'/)
  assert.equal(frontend.headers['x-content-type-options'], 'nosniff')
  assert.equal(frontend.headers['cache-control'], 'no-store')
  assert.equal((await app.inject({ method: 'GET', url: '/assets/main.js', headers: { host } })).statusCode, 200)
  const cookie = await login()
  const backup = await app.inject({ method: 'POST', url: '/api/backup', headers: { ...baseHeaders, cookie }, payload: {} })
  assert.equal(backup.statusCode, 200, backup.body)
  const backupName = /^attachment; filename="([^"]+)"$/.exec(String(backup.headers['content-disposition']))?.[1]
  assert.ok(backupName)
  for (const path of ['/private-fixture.js', '/data/vault.sqlite', '/secrets/vault.key', '/backups/' + backupName]) {
    const response = await app.inject({ method: 'GET', url: path, headers: { host, cookie } })
    assert.equal(response.statusCode, 404, path)
    assert.doesNotMatch(response.body, /fixture-not-public|SQLite format/)
  }
})

test('二进制上传和下载独立校验 Bearer；保存成功才消费附件回执', async t => {
  const { app, authorization, baseHeaders, login, mcp } = fixture(t)
  const cookie = await login()
  const width = 900, height = 650
  const large = await sharp(randomBytes(width * height * 3), { raw: { width, height, channels: 3 } }).png().toBuffer()
  assert.ok(large.length > 1024 * 1024)
  const name = '大图样例 +1.png'
  const sha256 = createHash('sha256').update(large).digest('hex')
  function stage(headers: Record<string, string>, fileName = name, payload = large) {
    return app.inject({
      method: 'POST', url: '/mcp/uploads?name=' + encodeURIComponent(fileName),
      headers: { host, 'content-type': 'application/octet-stream', ...headers }, payload,
    })
  }
  for (const headers of [{}, { cookie }, { authorization: 'Bearer wrong-fixture-token' }] as Record<string, string>[]) {
    assert.equal((await stage(headers, name, png)).statusCode, 401)
  }
  assert.equal((await stage({ authorization, host: 'elsewhere.test' }, name, png)).statusCode, 403)
  assert.equal((await stage({ authorization, origin: 'http://elsewhere.test' }, name, png)).statusCode, 403)
  assert.equal((await stage({ authorization }, '../bad.png', png)).statusCode, 400)
  const upload = await stage({ authorization })
  assert.ok(upload.statusCode === 200 || upload.statusCode === 201, upload.body)
  const { upload_id, ...metadata } = upload.json()
  assert.match(upload_id, /^[a-f0-9-]{36}$/iu)
  assert.deepEqual(metadata, { name, size: large.length, sha256 })
  assert.equal(upload.headers['cache-control'], 'no-store')

  async function call(tool: string, args: Record<string, unknown>) {
    const response = await mcp('tools/call', { name: tool, arguments: args }, { authorization })
    assert.equal(response.statusCode, 200)
    return response.json().result
  }
  const draft = { title: '云盘订阅续费验收', kind: 'image', body: '合成图片验收', files: [{ upload_id }] }
  const saved = (await call('remember', draft)).structuredContent
  assert.ok(saved.id)
  assert.equal((await call('remember', draft)).isError, true)
  const search = (await call('search_memory', { q: '帮我找一下之前记过的网盘续订' })).structuredContent
  assert.equal(search.items[0].id, saved.id)
  const current: Entry = (await call('get_memory', { id: saved.id })).structuredContent
  const [largeFile] = current.files
  assert.equal(largeFile.name, name)
  assert.equal(largeFile.size, large.length)
  assert.equal(largeFile.sha256, sha256)
  const rawUrl = '/mcp/entries/' + saved.id + '/files/' + largeFile.id
  const download = (path: string, headers: Record<string, string>) => app.inject({ method: 'GET', url: path, headers: { host, ...headers } })
  for (const headers of [{}, { cookie }, { authorization: 'Bearer wrong-fixture-token' }] as Record<string, string>[]) {
    const blocked = await download(rawUrl + '?variant=original', headers)
    assert.equal(blocked.statusCode, 401)
    assert.notDeepEqual(blocked.rawPayload, large)
  }
  const raw = await download(rawUrl + '?variant=original', { authorization })
  assert.equal(raw.statusCode, 200)
  assert.equal(raw.headers['cache-control'], 'no-store')
  assert.deepEqual(raw.rawPayload, large)

  const extraUpload = await stage({ authorization }, '后加附件.png', png)
  assert.ok(extraUpload.statusCode === 200 || extraUpload.statusCode === 201, extraUpload.body)
  const extra = { upload_id: extraUpload.json().upload_id }
  const changes = { remove_file_ids: [largeFile.id], add_files: [extra] }
  const stale = await call('update_memory', { id: saved.id, version: current.version + 1, changes })
  assert.equal(stale.isError, true)
  assert.equal(JSON.parse(stale.content[0].text).status, 409)
  const edited = (await call('update_memory', { id: saved.id, version: current.version, changes })).structuredContent
  assert.equal(edited.version, current.version + 1)
  assert.equal((await call('update_memory', { id: saved.id, version: edited.version, changes: { add_files: [extra] } })).isError, true)
  assert.equal((await download(rawUrl + '?variant=original', { authorization })).statusCode, 404)
  const historic = await download(rawUrl + '?variant=original&version=' + current.version, { authorization })
  assert.equal(historic.statusCode, 200)
  assert.deepEqual(historic.rawPayload, large)
  const webUrl = '/api/entries/' + saved.id + '/files/' + largeFile.id + '?version=' + current.version
  assert.equal((await download(webUrl, { authorization })).statusCode, 401)
  const thumbnail = await download(webUrl + '&variant=thumbnail', { cookie })
  assert.equal(thumbnail.statusCode, 200)
  assert.equal(thumbnail.headers['content-type'], 'image/webp')
  assert.ok((await sharp(thumbnail.rawPayload).metadata()).width <= 320)
  const webOriginal = await download(webUrl + '&variant=original&download=1', { cookie, ...baseHeaders })
  assert.equal(webOriginal.statusCode, 200)
  assert.match(String(webOriginal.headers['content-disposition']), /^attachment;/u)
  assert.deepEqual(webOriginal.rawPayload, large)
})

test('网页版历史只向当前会话显示，恢复检查并发版本并生成新版本', async t => {
  const { app, authorization, baseHeaders, login } = fixture(t)
  const cookie = await login()
  const headers = { ...baseHeaders, cookie }
  const created = await app.inject({ method: 'POST', url: '/api/entries', headers, payload: entryInput })
  assert.equal(created.statusCode, 200, created.body)
  const saved: Entry = created.json()
  const entryUrl = '/api/entries/' + saved.id
  const historyUrl = entryUrl + '/history'
  const revisionUrl = historyUrl + '/' + saved.version
  for (const url of [historyUrl, revisionUrl]) {
    for (const noSession of [{ host }, { host, authorization }]) {
      assert.equal((await app.inject({ method: 'GET', url, headers: noSession })).statusCode, 401)
    }
  }
  const empty = await app.inject({ method: 'GET', url: historyUrl, headers })
  assert.equal(empty.statusCode, 200)
  assert.deepEqual(empty.json(), { items: [], total: 0 })
  const edit = await app.inject({
    method: 'POST', url: entryUrl, headers, payload: { ...entryInput, title: '新版', body: '新版正文', files: [], version: saved.version },
  })
  assert.equal(edit.statusCode, 200, edit.body)
  const current: Entry = edit.json()
  const list = await app.inject({ method: 'GET', url: historyUrl + '?offset=0&limit=1', headers })
  assert.equal(list.statusCode, 200, list.body)
  assert.equal(list.json().total, 1)
  assert.equal(list.json().items[0].version, saved.version)
  assert.equal(list.json().items[0].body, undefined)
  const past = await app.inject({ method: 'GET', url: revisionUrl, headers })
  assert.equal(past.statusCode, 200)
  assert.deepEqual(past.json(), saved)
  const restore = (version: number, requestHeaders: Record<string, string>) => app.inject({
    method: 'POST', url: revisionUrl + '/restore', headers: requestHeaders, payload: { version },
  })
  assert.equal((await restore(current.version, { host, cookie })).statusCode, 403)
  assert.equal((await restore(current.version, { ...baseHeaders, authorization })).statusCode, 401)
  assert.equal((await restore(saved.version, headers)).statusCode, 409)
  const restored = await restore(current.version, headers)
  assert.equal(restored.statusCode, 200, restored.body)
  const newVersion: Entry = restored.json()
  assert.equal(newVersion.version, current.version + 1)
  assert.equal(newVersion.title, saved.title)
  assert.equal(newVersion.body, originalBody)
  assert.deepEqual(newVersion.files, saved.files)
  const last = await app.inject({ method: 'GET', url: historyUrl + '/' + current.version, headers })
  assert.equal(last.statusCode, 200)
  assert.deepEqual(last.json(), current)
})

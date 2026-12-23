import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backup } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { MAX_FILE, type Draft } from '../src/contract.js'
import { SemanticSearch } from '../src/search.js'
import { Store } from '../src/store.js'

const example = (overrides: Partial<Draft> = {}): Draft => ({
  title: 'GIT 私有笔记', kind: 'note', body: '用于仓库分支管理', tags: ['开发'], pinned: false, files: [], ...overrides
})
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jHxsAAAAASUVORK5CYII=', 'base64')
const image = { name: '原图 🌿.png', base64: png.toString('base64') }

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'private-memory-test-'))
  const key = randomBytes(32)
  const store = new Store(root, key)
  t.after(() => {
    store.close()
    rmSync(root, { recursive: true, force: true })
  })
  return { root, key, store }
}

test('正文、账号、附件原样保留，数据库和备份不含这些明文', async t => {
  const { root, store, key } = fixture(t)
  const code = '  \tconst raw = "e\u0301\u0000\\\\"; \r\n\treturn raw\r\n\r\n'
  const exact = store.create(example({ title: '  示例代码  ', kind: 'code', body: code, files: [image] }))
  const login = 'ExamplePassword~PrivateFixture-2026!'
  const attachmentMarker = 'ExactBinaryPayload/PrivateFixture#50981'
  const account = store.create(example({
    title: 'AccountAliasPrivateFixture-3982', kind: 'account', tags: ['AccountTagPrivateFixture-2192'], body: '  ' + login + '\r\n',
    files: [{ name: 'AccountFilenamePrivateFixture-8901.html', base64: Buffer.from(attachmentMarker).toString('base64') }]
  }))
  assert.equal(store.get(exact.id).title, '  示例代码  ')
  assert.equal(store.get(exact.id).body, code)
  assert.equal(store.get(account.id).body, '  ' + login + '\r\n')
  assert.equal(store.search({ kind: 'account' }).items[0].preview, '')
  assert.equal(store.search({ q: login }).items[0].id, account.id)
  const saved = store.file(exact.id, exact.files[0].id)
  assert.equal(saved.meta.name, image.name)
  assert.equal(saved.meta.mime, 'image/png')
  assert.equal(saved.meta.sha256, createHash('sha256').update(png).digest('hex'))
  assert.deepEqual(saved.bytes, png)
  assert.equal(store.file(account.id, account.files[0].id).meta.mime, 'application/octet-stream')

  const rollback = join(root, 'snapshot')
  mkdirSync(rollback, { mode: 0o700 })
  const snapshot = join(rollback, 'vault.sqlite')
  await backup(store.db, snapshot)
  for (const path of [join(root, 'vault.sqlite'), snapshot]) {
    const raw = readFileSync(path)
    for (const str of [login, attachmentMarker, account.title, account.tags[0], account.files[0].name]) {
      assert.equal(raw.includes(Buffer.from(str)), false)
    }
    assert.equal(raw.includes(png), false)
  }
  assert.throws(() => new Store(rollback, randomBytes(32)), /库加密密钥/)
  const restored = new Store(rollback, key)
  try {
    assert.deepEqual(restored.get(account.id), account)
    assert.deepEqual(restored.file(exact.id, exact.files[0].id).bytes, png)
  } finally { restored.close() }
})

test('中文和混合大小写检索，分页，分类与置顶统计', t => {
  const { store } = fixture(t)
  const note = store.create(example())
  const doc = store.create(example({ title: '中文图片', kind: 'image', body: '如何备份 Git 私有资料', tags: ['开发', '开发'], files: [image], pinned: true }))
  store.create(example({ kind: 'subscription', title: '订阅', tags: ['消费'] }))
  const result = store.search({ q: 'ＧＩＴ 私有', tag: '开发', limit: 1 })
  assert.equal(result.total, 2)
  assert.deepEqual(result.items.map(item => item.id), [doc.id])
  assert.equal(result.counts.all, 3)
  assert.equal(result.counts.image, 1)
  assert.equal(result.counts.pinned, 1)
  assert.deepEqual(result.tags, [{ name: '开发', count: 2 }, { name: '消费', count: 1 }])
  assert.deepEqual(store.search({ q: 'ＧＩＴ 私有', tag: '开发', limit: 1, offset: 1 }).items.map(item => item.id), [note.id])
  assert.deepEqual(store.search({ q: '原图', kind: 'image' }).items.map(item => item.id), [doc.id])
  assert.equal(store.search({ q: '私有 未命中' }).total, 0)
  assert.equal(store.search({ pinned: true }).total, 1)
})

test('版本拒绝过期改动，回收恢复，彻底删除移除附件', t => {
  const { store } = fixture(t)
  const original = store.create(example({ files: [image] }))
  const fileId = original.files[0].id
  const pinned = store.pin(original.id, original.version, true)
  assert.equal(pinned.version, 2)
  assert.throws(() => store.update(original.id, original.version, example()), { status: 409 })
  assert.throws(() => store.purge(original.id, pinned.version), { status: 409 })
  const edited = store.update(original.id, pinned.version, example({ body: '  exact update\r\n', pinned: true, files: [{ id: fileId }] }))
  assert.equal(edited.version, 3)
  assert.deepEqual(store.file(original.id, fileId).bytes, png)
  const trashed = store.trash(edited.id, edited.version)
  assert.equal(store.search({}).total, 0)
  assert.equal(store.search({}).counts.trash, 1)
  assert.equal(store.search({ trash: true }).items[0].id, original.id)
  assert.throws(() => store.update(trashed.id, trashed.version, example()), { status: 409 })
  const restored = store.restore(trashed.id, trashed.version)
  assert.equal(restored.body, '  exact update\r\n')
  assert.equal(store.search({}).total, 1)
  const retrash = store.trash(restored.id, restored.version)
  store.purge(retrash.id, retrash.version)
  assert.equal(store.search({ trash: true }).total, 0)
  assert.throws(() => store.get(original.id), { status: 404 })
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM files').get()?.n, 0)
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM entry_history').get()?.n, 0)
})

test('附件范围与编码验证，失败回滚整个写入', t => {
  const { store } = fixture(t)
  const original = store.create(example({ files: [image] }))
  for (const base64 of ['AB==', 'AA\n=', 'AAAA====', '_A==']) {
    assert.throws(() => store.create(example({ files: [image, { name: 'fixture', base64 }] })), { status: 400 })
  }
  assert.throws(() => store.create(example({ files: [{ ...image, name: '../image.png' }] })), { status: 400 })
  assert.throws(() => store.create(example({ files: [{ ...image, name: 'a\nb.jpg' }] })), { status: 400 })
  assert.throws(() => store.create(example({ files: [{ id: original.files[0].id }] })), { status: 400 })
  assert.throws(() => store.create(example({ files: Array.from({ length: 13 }, () => image) })), { status: 400 })
  const drafts = [{ name: 'large-1.bin', base64: Buffer.alloc(MAX_FILE - 1, 90).toString('base64') }, { name: 'large-2.bin', base64: 'AAE=' }]
  assert.throws(() => store.create(example({ files: drafts })), { status: 413 })
  assert.throws(() => store.update(original.id, original.version, example({ files: drafts })), { status: 413 })
  assert.equal(store.search({}).total, 1)
  assert.deepEqual(store.get(original.id), original)
  assert.deepEqual(store.history(original.id), { items: [], total: 0 })
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM files').get()?.n, 1)
  const edited = store.update(original.id, original.version, example({ files: [{ name: 'fake.jpg', base64: 'PHN2Zy8+' }] }))
  assert.throws(() => store.file(original.id, original.files[0].id), { status: 404 })
  assert.deepEqual(store.file(original.id, original.files[0].id, original.version).bytes, png)
  assert.equal(store.file(edited.id, edited.files[0].id).meta.mime, 'application/octet-stream')
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM files').get()?.n, 2)
})


test('可选语义召回与本地结果合并，过滤私人字段，等待时不返回已改变的资料', async t => {
  const root = mkdtempSync(join(tmpdir(), 'private-memory-hybrid-'))
  const requests: string[][] = []
  const search = new SemanticSearch({
    enabled: true, baseUrl: 'https://embedding.invalid/v1', model: 'fixture',
    transport: async (_url, request) => {
      requests.push(request.input)
      return { data: request.input.map((_, index) => ({ index, embedding: [1, 0] })) }
    },
  })
  const store = new Store(root, randomBytes(32), search)
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }) })
  const recipe = store.create(example({ title: '番茄炒蛋', body: '私密正文', tags: ['厨房'] }))
  store.create(example({ kind: 'account', title: '账户测试', body: '只支持本地查询' }))
  assert.equal((await store.lookup({ q: '本地查询', kind: 'account' })).total, 1)
  assert.equal(requests.length, 0)
  assert.equal(store.search({ q: '晚餐吃啥' }).total, 0)
  assert.equal((await store.lookup({ q: '晚餐吃啥' })).items[0].id, recipe.id)
  assert.deepEqual(requests, [['晚餐吃啥', '番茄炒蛋\n厨房']])
  const pending = store.lookup({ q: '晚餐吃啥' })
  store.update(recipe.id, recipe.version, example({ title: '火星探测' }))
  assert.equal((await pending).total, 0)
})

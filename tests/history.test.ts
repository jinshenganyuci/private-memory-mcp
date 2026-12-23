import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { type Draft } from '../src/contract.js'
import { Store } from '../src/store.js'

const oldMarker = 'PreviousEncryptedBodyFixture~8356'
const oldBody = '  ' + oldMarker + '\r\n\t'
const oldBytes = Buffer.from('PreviousEncryptedFileFixture#4934\0\r\n')
const oldFile = { name: '历史附件.bin', base64: oldBytes.toString('base64') }
const newBytes = Buffer.from('New attachment')
const newFile = { name: '新附件.bin', base64: newBytes.toString('base64') }
const draft = (overrides: Partial<Draft> = {}): Draft => ({
  title: '以前的标题', kind: 'account', body: oldBody, tags: ['原内容'], pinned: false, files: [oldFile], ...overrides
})

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'private-memory-history-'))
  const key = randomBytes(32)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, key, path: join(root, 'vault.sqlite') }
}

test('历史按新到旧分页，从历史恢复原文和附件并产生新版本', async t => {
  const { root, key, path } = fixture(t)
  const store = new Store(root, key)
  try {
    const old = store.create(draft())
    const edited = store.update(old.id, old.version, draft({ title: '新标题', kind: 'code', body: 'changed', tags: [], files: [newFile] }))
    const current = store.pin(old.id, edited.version, true)
    assert.deepEqual(store.pin(old.id, current.version, true), current)
    assert.deepEqual(store.history(old.id).items.map(item => item.version), [edited.version, old.version])
    assert.deepEqual(store.history(old.id, 1, 1), {
      total: 2, items: [{ version: old.version, updatedAt: old.updatedAt, kind: old.kind, title: old.title, deletedAt: null, pinned: false }]
    })
    assert.deepEqual(store.revision(old.id, old.version), old)
    assert.deepEqual(store.revision(old.id, current.version), current)
    assert.throws(() => store.restoreVersion(old.id, edited.version, old.version), { status: 409 })
    assert.throws(() => store.restoreVersion(old.id, current.version, current.version + 1), { status: 404 })
    assert.throws(() => store.file(old.id, old.files[0].id), { status: 404 })

    const snapshotRoot = join(root, 'snapshot')
    mkdirSync(snapshotRoot, { mode: 0o700 })
    const snapshotPath = join(snapshotRoot, 'vault.sqlite')
    await backup(store.db, snapshotPath)
    for (const database of [path, snapshotPath]) {
      const raw = readFileSync(database)
      assert.equal(raw.includes(Buffer.from(oldMarker)), false)
      assert.equal(raw.includes(oldBytes), false)
      assert.equal(raw.includes(Buffer.from(oldFile.name)), false)
    }
    const restored = new Store(snapshotRoot, key)
    try {
      assert.deepEqual(restored.revision(old.id, old.version), old)
      assert.deepEqual(restored.file(old.id, old.files[0].id, old.version).bytes, oldBytes)
      assert.equal(restored.history(old.id).total, 2)
    } finally { restored.close() }

    const reverted = store.restoreVersion(old.id, current.version, old.version)
    assert.equal(reverted.version, current.version + 1)
    assert.deepEqual({ ...reverted, version: old.version, updatedAt: old.updatedAt }, old)
    assert.deepEqual(store.file(old.id, old.files[0].id).bytes, oldBytes)
    assert.deepEqual(store.revision(old.id, current.version), current)
    assert.deepEqual(store.file(old.id, edited.files[0].id, edited.version).bytes, newBytes)
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM files').get()?.n, 2)

    const trashed = store.trash(old.id, reverted.version)
    assert.throws(() => store.restoreVersion(old.id, trashed.version, old.version), { status: 409 })
    const untrashed = store.restore(old.id, trashed.version)
    const fromTrashedVersion = store.restoreVersion(old.id, untrashed.version, trashed.version)
    assert.equal(fromTrashedVersion.deletedAt, null)
    assert.equal(fromTrashedVersion.version, untrashed.version + 1)
    const forPurge = store.trash(old.id, fromTrashedVersion.version)
    store.purge(old.id, forPurge.version)
    assert.throws(() => store.history(old.id), { status: 404 })
    assert.throws(() => store.file(old.id, old.files[0].id, old.version), { status: 404 })
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM entry_history').get()?.n, 0)
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM files').get()?.n, 0)
  } finally { store.close() }
})

test('v1 库在校验密钥后迁移，从已有当前版本开始记录历史', t => {
  const { root, key, path } = fixture(t)
  const legacy = new Store(root, key)
  const initial = legacy.create(draft())
  const latest = legacy.pin(initial.id, initial.version, true)
  // Existing ciphertext and the v1 table layouts are unchanged. Remove the v2 table to reproduce v1.
  legacy.db.exec('DROP TABLE entry_history; PRAGMA user_version=1;')
  legacy.close()

  assert.throws(() => new Store(root, randomBytes(32)), /库加密密钥/)
  const before = new DatabaseSync(path, { readOnly: true })
  try {
    assert.equal(before.prepare('PRAGMA user_version').get()?.user_version, 1)
    assert.equal(before.prepare("SELECT name FROM sqlite_schema WHERE name='entry_history'").get(), undefined)
  } finally { before.close() }

  const migrated = new Store(root, key)
  try {
    assert.equal(migrated.db.prepare('PRAGMA user_version').get()?.user_version, 2)
    assert.deepEqual(migrated.get(latest.id), latest)
    assert.deepEqual(migrated.file(latest.id, latest.files[0].id).bytes, oldBytes)
    assert.deepEqual(migrated.history(latest.id), { items: [], total: 0 })
    assert.throws(() => migrated.revision(latest.id, initial.version), { status: 404 })
    const edit = migrated.update(latest.id, latest.version, draft({ files: [], body: 'after migration' }))
    assert.equal(edit.version, latest.version + 1)
    assert.deepEqual(migrated.revision(latest.id, latest.version), latest)
    assert.throws(() => migrated.revision(latest.id, initial.version), { status: 404 })
    assert.deepEqual(migrated.file(latest.id, latest.files[0].id, latest.version).bytes, oldBytes)
  } finally { migrated.close() }
})

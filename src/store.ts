import { constants, closeSync, fstatSync, mkdirSync, openSync } from 'node:fs'
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { MAX_FILE, Problem, type Attachment, type Draft, type Entry, type Query, type Result } from './contract.js'
import { prepareLocalSearch, SemanticSearch } from './search.js'

const APP_ID = 0x50564c54
const SCHEMA = 2
const KEY_PROBE = 'private-memory-vault/1'
const MAX_ENCODED_FILE = 4 * Math.ceil(MAX_FILE / 3)
const IV_BYTES = 12, TAG_BYTES = 16
const ENVELOPE_VERSION = 1
const utf8 = (str: string) => Buffer.from(str, 'utf8')
const entryContext = (id: string) => 'entry:' + id
const fileContext = (entryId: string, fileId: string) => 'file:' + entryId + ':' + fileId
const historyContext = (entryId: string, seq: number) => 'history:' + entryId + ':' + seq
type CipherRow = { id: string, sealed: Uint8Array }
type HistoryRow = { seq: number, sealed: Uint8Array }
type RevisionSummary = Pick<Entry, 'version' | 'updatedAt' | 'kind' | 'title' | 'deletedAt' | 'pinned'>
const HISTORY_SCHEMA =
  'CREATE TABLE entry_history (entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,' +
  ' seq INTEGER NOT NULL CHECK(seq>0), sealed BLOB NOT NULL, PRIMARY KEY(entry_id,seq)) STRICT, WITHOUT ROWID;'

function openPrivateFile(path: string) {
  const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
  try { if (!fstatSync(fd).isFile()) throw new Error('数据库路径必须是普通文件') }
  finally { closeSync(fd) }
}

function detectMime(bytes: Buffer): string {
  if (bytes.length >= 8 && bytes.readBigUInt64BE(0) === 0x89504e470d0a1a0an) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  const prefix = bytes.subarray(0, 6).toString('latin1')
  if (prefix === 'GIF87a' || prefix === 'GIF89a') return 'image/gif'
  if (bytes.length >= 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  return 'application/octet-stream'
}

function decodeOriginal(name: string, base64: string, remaining: number): Buffer {
  if (!name.trim() || name === '.' || name === '..' || /[\/\\\p{Cc}\p{Surrogate}]/u.test(name)) {
    throw new Problem(400, '附件文件名不能包含路径或控制字符')
  }
  if (base64.length < 4 || base64.length > MAX_ENCODED_FILE || base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    throw new Problem(400, '附件内容须为标准 Base64')
  }
  const pad = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  if (base64.length / 4 * 3 - pad > remaining) throw new Problem(413, '每条记录最多保存 24 MiB 附件')
  const bytes = Buffer.from(base64, 'base64')
  if (bytes.toString('base64') !== base64) throw new Problem(400, '附件内容须为标准 Base64')
  return bytes
}

export class Store {
  public readonly db: DatabaseSync
  readonly #key: Buffer
  #writes = 0

  constructor(root: string, key: Buffer, private readonly semantic = new SemanticSearch()) {
    if (key.length !== 32) throw new Error('库加密密钥须为 32 字节')
    this.#key = Buffer.from(key)
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const path = join(root, 'vault.sqlite')
    openPrivateFile(path)
    this.db = new DatabaseSync(path)
    try {
      this.db.exec('PRAGMA busy_timeout=3000; PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL;')
      this.#transaction(() => {
        const appId = this.db.prepare('PRAGMA application_id').get()?.application_id
        const version = this.db.prepare('PRAGMA user_version').get()?.user_version
        if (appId === 0 && version === 0 && !this.db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
          this.db.exec(
            'CREATE TABLE vault_key (id INTEGER PRIMARY KEY CHECK(id=1), sealed BLOB NOT NULL) STRICT;' +
            'CREATE TABLE entries (id TEXT PRIMARY KEY, sealed BLOB NOT NULL) STRICT, WITHOUT ROWID;' +
            'CREATE TABLE files (entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE, id TEXT NOT NULL, sealed BLOB NOT NULL,' +
            ' PRIMARY KEY(entry_id,id)) STRICT, WITHOUT ROWID;' +
            HISTORY_SCHEMA +
            'PRAGMA application_id=' + APP_ID + '; PRAGMA user_version=' + SCHEMA
          )
          this.db.prepare('INSERT INTO vault_key(id,sealed) VALUES(1,?)').run(this.#seal('key-probe', utf8(KEY_PROBE)))
          return
        }
        if (appId !== APP_ID || (version !== 1 && version !== SCHEMA)) throw new Error('数据库类型或版本不匹配')
        try {
          const row = this.db.prepare('SELECT sealed FROM vault_key WHERE id=1').get()
          if (!(row?.sealed instanceof Uint8Array) || this.#unseal('key-probe', row.sealed).toString('utf8') !== KEY_PROBE) {
            throw new Error('Invalid key probe')
          }
        } catch {
          throw new Error('无法验证库加密密钥，请核对密钥和数据库')
        }
        if (version === 1) this.db.exec(HISTORY_SCHEMA + 'PRAGMA user_version=' + SCHEMA)
      })
    } catch (error) {
      this.db.close()
      this.#key.fill(0)
      throw error
    }
  }

  #seal(context: string, bytes: Buffer): Buffer {
    const iv = randomBytes(IV_BYTES)
    const cipher = createCipheriv('aes-256-gcm', this.#key, iv, { authTagLength: TAG_BYTES })
    cipher.setAAD(utf8(context))
    const ciphertext = cipher.update(bytes), last = cipher.final(), tag = cipher.getAuthTag()
    return Buffer.concat([Buffer.from([ENVELOPE_VERSION]), iv, tag, ciphertext, last])
  }

  #unseal(context: string, bytes: Uint8Array): Buffer {
    const overhead = 1 + IV_BYTES + TAG_BYTES
    if (bytes.length < overhead || bytes[0] !== ENVELOPE_VERSION) throw new Error('无效的加密记录')
    const decipher = createDecipheriv('aes-256-gcm', this.#key, bytes.subarray(1, 1 + IV_BYTES), { authTagLength: TAG_BYTES })
    decipher.setAAD(utf8(context))
    decipher.setAuthTag(bytes.subarray(1 + IV_BYTES, overhead))
    return Buffer.concat([decipher.update(bytes.subarray(overhead)), decipher.final()])
  }

  #transaction<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = run()
      this.db.exec('COMMIT')
      this.#writes++
      return result
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch { /* SQLite may already have rolled back on a database error. */ }
      throw error
    }
  }

  #read(row: CipherRow): Entry {
    return JSON.parse(this.#unseal(entryContext(row.id), row.sealed).toString('utf8')) as Entry
  }

  #encrypted(entry: Entry): Buffer {
    return this.#seal(entryContext(entry.id), utf8(JSON.stringify(entry)))
  }

  #readHistory(id: string, row: HistoryRow): Entry {
    return JSON.parse(this.#unseal(historyContext(id, row.seq), row.sealed).toString('utf8')) as Entry
  }

  #historyLength(id: string): number {
    return Number(this.db.prepare('SELECT COALESCE(max(seq), 0) AS n FROM entry_history WHERE entry_id=?').get(id)?.n)
  }

  #revision(current: Entry, version: number): Entry {
    if (version === current.version) return current
    // Every intervening revision was archived, starting with the first edit after migration.
    const seq = this.#historyLength(current.id) - (current.version - version - 1)
    const row = this.db.prepare('SELECT seq,sealed FROM entry_history WHERE entry_id=? AND seq=?').get(current.id, seq) as HistoryRow | undefined
    if (!row) throw new Problem(404, '没有找到这个版本')
    const entry = this.#readHistory(current.id, row)
    if (entry.version !== version) throw new Error('历史版本不一致')
    return entry
  }

  get(id: string): Entry {
    const row = this.db.prepare('SELECT id,sealed FROM entries WHERE id=?').get(id) as CipherRow | undefined
    if (!row) throw new Problem(404, '没有找到这条记录')
    return this.#read(row)
  }

  history(id: string, limit = 20, offset = 0): { items: RevisionSummary[], total: number } {
    this.get(id)
    const rows = this.db.prepare('SELECT seq,sealed FROM entry_history WHERE entry_id=? ORDER BY seq DESC LIMIT ? OFFSET ?').all(id, limit, offset) as HistoryRow[]
    const items = rows.map(row => {
      const { version, updatedAt, kind, title, deletedAt, pinned } = this.#readHistory(id, row)
      return { version, updatedAt, kind, title, deletedAt, pinned }
    })
    return { items, total: this.#historyLength(id) }
  }

  revision(id: string, version: number): Entry {
    return this.#revision(this.get(id), version)
  }

  #checked(id: string, version: number): Entry {
    const entry = this.get(id)
    if (entry.version !== version) throw new Problem(409, '这条记录已更新，请重新打开后再操作')
    return entry
  }

  #requireActive(entry: Entry) {
    if (entry.deletedAt) throw new Problem(409, '请先从回收站恢复记录')
  }

  #saveFiles(entryId: string, input: Draft['files'], original: Attachment[]): Attachment[] {
    if (input.length > 12) throw new Problem(400, '每条记录最多保存 12 个附件')
    const known = new Map(original.map(meta => [meta.id, meta]))
    const set = new Set<string>()
    const saved: Attachment[] = []
    let total = 0
    for (const file of input) {
      let meta: Attachment
      if ('id' in file) {
        const current = known.get(file.id)
        if (!current || set.has(file.id)) throw new Problem(400, '找不到该附件，或附件编号重复')
        meta = current
      } else {
        const bytes = decodeOriginal(file.name, file.base64, MAX_FILE - total)
        meta = { id: randomUUID(), name: file.name, mime: detectMime(bytes), size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
        this.db.prepare('INSERT INTO files(entry_id,id,sealed) VALUES(?,?,?)').run(entryId, meta.id, this.#seal(fileContext(entryId, meta.id), bytes))
      }
      total += meta.size
      if (total > MAX_FILE) throw new Problem(413, '每条记录最多保存 24 MiB 附件')
      set.add(meta.id)
      saved.push(meta)
    }
    // Removed files remain available through the previous revision. Purging the entry removes all its blobs.
    return saved
  }

  create(draft: Draft): Entry {
    return this.#transaction(() => {
      const id = randomUUID(), now = new Date().toISOString()
      const entry: Entry = { ...draft, id, version: 1, createdAt: now, updatedAt: now, deletedAt: null, files: [] }
      this.db.prepare('INSERT INTO entries(id,sealed) VALUES(?,?)').run(id, this.#encrypted(entry))
      entry.files = this.#saveFiles(id, draft.files, [])
      if (entry.files.length) this.#write(entry)
      return entry
    })
  }

  #write(entry: Entry): Entry {
    this.db.prepare('UPDATE entries SET sealed=? WHERE id=?').run(this.#encrypted(entry), entry.id)
    return entry
  }

  #replace(previous: Entry, next: Entry): Entry {
    const seq = this.#historyLength(previous.id) + 1
    this.db.prepare('INSERT INTO entry_history(entry_id,seq,sealed) VALUES(?,?,?)').run(
      previous.id, seq, this.#seal(historyContext(previous.id, seq), utf8(JSON.stringify(previous)))
    )
    return this.#write(next)
  }

  update(id: string, version: number, draft: Draft): Entry {
    return this.#transaction(() => {
      const previous = this.#checked(id, version)
      this.#requireActive(previous)
      const files = this.#saveFiles(id, draft.files, previous.files)
      return this.#replace(previous, { ...previous, ...draft, files, version: version + 1, updatedAt: new Date().toISOString() })
    })
  }

  pin(id: string, version: number, pinned: boolean): Entry {
    return this.#transaction(() => {
      const previous = this.#checked(id, version)
      this.#requireActive(previous)
      if (previous.pinned === pinned) return previous
      return this.#replace(previous, { ...previous, pinned, version: version + 1, updatedAt: new Date().toISOString() })
    })
  }

  trash(id: string, version: number): Entry {
    return this.#transaction(() => {
      const previous = this.#checked(id, version)
      this.#requireActive(previous)
      const now = new Date().toISOString()
      return this.#replace(previous, { ...previous, deletedAt: now, version: version + 1, updatedAt: now })
    })
  }

  restore(id: string, version: number): Entry {
    return this.#transaction(() => {
      const previous = this.#checked(id, version)
      if (!previous.deletedAt) throw new Problem(409, '这条记录已经在资料库中')
      return this.#replace(previous, { ...previous, deletedAt: null, version: version + 1, updatedAt: new Date().toISOString() })
    })
  }

  restoreVersion(id: string, expected: number, target: number): Entry {
    return this.#transaction(() => {
      const current = this.#checked(id, expected)
      this.#requireActive(current)
      if (target === expected) return current
      const revision = this.#revision(current, target)
      return this.#replace(current, {
        ...revision, version: expected + 1, updatedAt: new Date().toISOString(), deletedAt: current.deletedAt
      })
    })
  }

  purge(id: string, version: number): void {
    this.#transaction(() => {
      if (!this.#checked(id, version).deletedAt) throw new Problem(409, '只可彻底删除回收站中的记录')
      this.db.prepare('DELETE FROM entries WHERE id=?').run(id)
    })
  }

  file(id: string, fileId: string, version?: number): { meta: Attachment, bytes: Buffer } {
    const entry = version === undefined ? this.get(id) : this.revision(id, version)
    const meta = entry.files.find(file => file.id === fileId)
    if (!meta) throw new Problem(404, '没有找到该记录的附件')
    const row = this.db.prepare('SELECT sealed FROM files WHERE entry_id=? AND id=?').get(id, fileId)
    if (!(row?.sealed instanceof Uint8Array)) throw new Error('附件数据缺失')
    return { meta, bytes: this.#unseal(fileContext(id, fileId), row.sealed) }
  }

  async lookup(query: Query): Promise<Result> {
    const q = query.q?.trim()
    if (!q || !this.semantic.enabled || query.trash || query.kind === 'account' || query.kind === 'subscription') {
      return this.search(query)
    }
    const generation = this.#writes
    const candidates: Entry[] = []
    const local = this.#scan(query, new Map(), candidates)
    const scores = await this.semantic.scores(q, candidates)
    // An entry may change or be purged while waiting for the embedding provider.
    if (!scores.size && this.#writes === generation) return local
    const byRevision = new Map(candidates.map(item => [item.id, item.version]))
    return this.#scan(query, scores, undefined, byRevision)
  }

  search(query: Query): Result { return this.#scan(query) }

  #scan(query: Query, semantic = new Map<string, number>(), candidates?: Entry[], versions?: Map<string, number>): Result {
    const rank = query.q?.trim() ? prepareLocalSearch(query.q) : undefined
    const scores = new Map<string, number>()
    const counts: Result['counts'] = { all: 0, pinned: 0, trash: 0, note: 0, image: 0, code: 0, account: 0, subscription: 0, other: 0 }
    const tags = new Map<string, number>()
    const items: Result['items'] = []
    for (const row of this.db.prepare('SELECT id,sealed FROM entries').iterate() as Iterable<CipherRow>) {
      const record = this.#read(row)
      const { body, ...entry } = record
      if (entry.deletedAt) counts.trash++
      else {
        counts.all++
        counts[entry.kind]++
        if (entry.pinned) counts.pinned++
        for (const tag of new Set(entry.tags)) tags.set(tag, (tags.get(tag) ?? 0) + 1)
      }
      if (Boolean(entry.deletedAt) !== (query.trash ?? false)
        || (query.kind !== undefined && query.kind !== entry.kind)
        || (query.tag !== undefined && !entry.tags.includes(query.tag))
        || (query.pinned !== undefined && query.pinned !== entry.pinned)) continue
      if (rank) {
        if (candidates && entry.kind !== 'account' && entry.kind !== 'subscription') candidates.push({ ...entry, files: [], body: '' })
        const score = Math.max(rank(record), versions?.get(entry.id) === entry.version ? semantic.get(entry.id) ?? 0 : 0)
        if (score === 0) continue
        scores.set(entry.id, score)
      }
      const preview = entry.kind === 'account' || entry.kind === 'subscription' ? '' : body.slice(0, 140).replace(/[\uD800-\uDBFF]$/u, '')
      items.push({ ...entry, preview })
    }
    items.sort((a, b) => Number(b.pinned) - Number(a.pinned) || (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0) || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
    const offset = query.offset ?? 0
    return {
      items: items.slice(offset, offset + (query.limit ?? 40)), total: items.length, counts,
      tags: [...tags].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-CN'))
    }
  }

  close() {
    this.db.close()
    this.#key.fill(0)
  }
}

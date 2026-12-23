import { createHash } from 'node:crypto'
import type { Entry } from './contract.js'

const normalize = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[‐‑‒–—−]/gu, '-').replace(/\s+/gu, ' ').trim()
const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' })
const ignoredWords = new Set([
  '的', '跟', '与', '和', '及', '我', '你', '它', '他', '她', '用', '上', '下', '了', '吗', '呢', '个', '这', '那',
  '一下', '以前', '之前', '刚才', '原来', '上次', '关于', '有没有', '哪个', '什么', '哪里', '怎么', '帮我',
  '给我', '这个', '那个', '记过', '存过', '记录', '内容', '信息', '写的', '记的', '存的', '存过的',
  'the', 'a', 'an', 'my', 'me', 'for', 'and', 'of', 'about', 'find', 'show', 'please', 'saved', 'before',
])
const wordGroups = [
  ['账号', '账户', '帐号', '帳號', '賬號', 'account'],
  ['登录', '登陆', '登入', '登錄', 'login'],
  ['密码', '密碼', '口令', 'password', 'passphrase'],
  ['会员', '會員', '订阅', '訂閱', 'subscription', 'membership'],
  ['续费', '续订', '續費', '續訂', 'renewal', 'renew'],
  ['退订', '退訂', '取消订阅', '取消訂閱', 'unsubscribe'],
  ['照片', '相片', '图片', '圖片', '图像', '圖像', 'photo', 'image', 'picture'],
  ['截屏', '截图', '截圖', '屏幕截图', '螢幕擷取', 'screenshot'],
  ['邮箱', '郵箱', '邮件地址', '电子邮件', 'email', 'e-mail'],
  ['源代码', '源码', '源碼', '代码', '代碼', 'source code', 'code'],
  ['笔记', '筆記', '备忘', '備忘', 'memo', 'note'],
  ['网盘', '網盤', '云盘', '雲盤', 'cloud drive'],
  ['无线网络', '無線網絡', '无线网', 'wifi', 'wi-fi'],
  ['配置', '设置', '設定', 'configuration', 'settings'],
  ['订单', '訂單', '单号', '單號', 'order number'],
]
const aliases = new Map(wordGroups.flatMap(group => group.map(word => [word, group] as const)))
const aliasPattern = new RegExp([...aliases.keys()].filter(word => /^\p{Script=Han}+$/u.test(word))
  .sort((a, b) => b.length - a.length).join('|'), 'gu')
const kindWords: Record<Entry['kind'], string> = {
  note: '笔记 note', image: '图片 image', code: '代码 code', account: '账号 account',
  subscription: '订阅 subscription', other: '其他 other',
}

function keywordPhrase(query: string) {
  const requestLead = /^(?:请你?|麻烦你?|能不能|可以|帮我|给我|替我|我想|一下|把(?=之前|上次|刚才|我|这|那)|找回|找(?:找|一下|出来)?|查(?:找|查|询|一下)?|搜(?:索|一下|一搜)?|看看|看一下|翻出|翻一下|检索|(?:show|find|search(?: for)?)(?: me)?\b)[\s，,、:：]*/iu
  const contextLead = /^(?:(?:我的?|之前|以前|上次|刚才|昨天)(?:存|保存|记|记录|写)?(?:过)?(?:的)?|(?:存|保存|记|记录|写)过的|(?:saved|about)\b)[\s，,、:：]*/iu
  const end = /(?:[？?!！。.]|在哪(?:里|儿)?(?:了)?|放哪(?:里|儿)?了|(?:的)?那(?:条|个)(?:记录|笔记|资料)?|(?:吗|呢|吧))+$/u
  let text = query
  for (let i = 0; i < 8; i++) {
    const next = text.replace(requestLead, '').replace(contextLead, '')
    if (next === text) break
    text = next
  }
  return text.replace(end, '').trim() || query
}

function units(value: string) {
  const found = new Set<string>()
  const add = (part: string) => {
    if (part.length > 1 && !ignoredWords.has(part) && found.size < 24) found.add(part)
  }
  const han = (text: string) => {
    for (const item of segmenter.segment(text)) if (item.isWordLike) add(item.segment)
  }
  for (const match of value.matchAll(/\p{Script=Han}+|[a-z0-9][a-z0-9_+.#@:/-]*/gu)) {
    const piece = match[0]
    if (!/^\p{Script=Han}/u.test(piece)) {
      add(piece.replace(/[./:-]+$/gu, ''))
      continue
    }
    let from = 0
    for (const synonym of piece.matchAll(aliasPattern)) {
      han(piece.slice(from, synonym.index))
      add(synonym[0])
      from = synonym.index + synonym[0].length
    }
    han(piece.slice(from))
  }
  return [...found]
}

function matches(text: string, term: string) {
  if (/^[a-z0-9][a-z0-9_+.#@:/-]*$/u.test(term) && term.length < 3) {
    const left = text.indexOf(term)
    if (left < 0) return false
    // Two Latin letters often appear inside unrelated words. Preserve short identifiers as whole tokens.
    for (let at = left; at >= 0; at = text.indexOf(term, at + 1)) {
      if (!/[a-z0-9]/u.test(text.charAt(at - 1)) && !/[a-z0-9]/u.test(text.charAt(at + term.length))) return true
    }
    return false
  }
  return text.includes(term)
}

export function prepareLocalSearch(query: string): (entry: Entry) => number {
  const raw = normalize(query)
  if (!raw) return () => 0
  const phrase = keywordPhrase(raw)
  const words = units(phrase)
  const phrases = raw === phrase ? [raw] : [raw, phrase]
  return entry => {
    const title = normalize(entry.title)
    const metadata = entry.tags.concat(entry.files.map(file => file.name)).map(normalize)
    if (phrases.some(value => value === title)) return 150
    if (phrases.some(value => matches(title, value))) return 120
    if (phrases.some(value => metadata.some(text => matches(text, value)))) return 100
    const body = normalize(entry.body)
    const kind = kindWords[entry.kind]
    const exactBody = phrases.some(value => matches(body, value)) ? 86 : 0
    const kindMatch = phrases.some(value => matches(kind, value)) ? 48 : 0

    let hits = 0, weight = 0, fuzzy = 0
    for (const word of words) {
      const strength = (value: string) => matches(title, value) ? 5 : metadata.some(text => matches(text, value)) ? 4
        : matches(body, value) ? 2 : matches(kind, value) ? 1 : 0
      let score = strength(word)
      for (const alias of aliases.get(word) ?? []) if (alias !== word) score = Math.max(score, strength(alias) * 0.8)
      if (score > 0) { hits++; weight += score; continue }

      // If segmentation keeps a longer Chinese expression together, several overlapping pieces can still match.
      if (/^\p{Script=Han}{4,}$/u.test(word)) {
        const chars = [...word]
        const pairs = new Set(chars.slice(0, -1).map((c, i) => c + chars[i + 1]))
        const pairMatches = [...pairs].filter(part => !ignoredWords.has(part) && strength(part) >= 2).length
        if (pairMatches >= 2 && pairMatches / pairs.size >= 0.6) fuzzy++
      }
    }
    let score = Math.max(exactBody, kindMatch)
    if (hits > 0 && hits === words.length) score = Math.max(score, 63 + (weight / hits) * 5)
    else if (hits >= 2 && hits / words.length >= 0.6) score = Math.max(score, 26 + (weight / hits) * 4)
    else if (fuzzy && (words.length === 1 || (hits > 0 && (hits + fuzzy) / words.length >= 0.6))) score = Math.max(score, 18 + Math.min(fuzzy + hits, 5))
    return score
  }
}

export function localScore(query: string, entry: Entry): number {
  return prepareLocalSearch(query)(entry)
}

const MAX_DOCUMENTS = 128
const MAX_CACHE = 256
const MAX_BATCH = 16
const MAX_VECTOR_SIZE = 4096
const MAX_RESPONSE = 4 * 1024 * 1024
const BACKOFF_MS = 15_000
const DEFAULT_TIMEOUT = 950
// This skips recognizable account lookups, access secrets and contact details. It is not a classifier for all private text.
const sensitive = /(?:账号|账户|帐号|帳號|密码|密碼|口令|通行码|密钥|金鑰|私钥|私鑰|助记词|验证码|身份证|郵箱|邮箱|手机号码|手机号|电话号码|微信号|联系人|家庭住址|登录|登入|\b(?:password|passphrase|token|secret|credentials?|cookie|authorization|bearer|ssh|api[ _-]?key|private[ _-]?key|username|login|ssid)\b|-----BEGIN |\b[a-z0-9+_.-]+@[a-z0-9.-]+\.[a-z]{2,}\b|https?:\/\/|www\.|\b(?:\d{1,3}\.){3}\d{1,3}\b|(?:[0-9a-f]{0,4}:){2,}[0-9a-f]{0,4}\b|(?:\d[\s()-]?){7,}|[a-z0-9_+/=-]{24,})/iu
const publicText = (value: string) => value.trim() && !sensitive.test(normalize(value)) ? value.trim() : ''
const cacheKey = (value: string) => createHash('sha256').update(value).digest('hex')

type Transport = (endpoint: URL, request: { model: string, input: string[] }, key: string, signal: AbortSignal) => Promise<unknown>
export type SemanticOptions = {
  enabled?: boolean
  baseUrl?: string
  model?: string
  apiKey?: string
  allowHttp?: boolean
  minSimilarity?: number
  timeoutMs?: number
  transport?: Transport
}

function fromEnv(env = process.env): SemanticOptions {
  return {
    enabled: env.PRIVATE_MEMORY_EMBEDDING_ENABLED === 'true',
    baseUrl: env.PRIVATE_MEMORY_EMBEDDING_BASE_URL,
    model: env.PRIVATE_MEMORY_EMBEDDING_MODEL,
    apiKey: env.PRIVATE_MEMORY_EMBEDDING_API_KEY,
    allowHttp: env.PRIVATE_MEMORY_EMBEDDING_ALLOW_HTTP === 'true',
    minSimilarity: Number(env.PRIVATE_MEMORY_EMBEDDING_MIN_SIMILARITY),
  }
}

function embeddingEndpoint(value: string, allowHttp: boolean) {
  if (value.length > 512 || !/^https?:\/\//iu.test(value)) return null
  try {
    const endpoint = new URL(value)
    if (!endpoint.hostname || endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
        (endpoint.protocol !== 'https:' && !(allowHttp && endpoint.protocol === 'http:'))) return null
    const path = endpoint.pathname.replace(/\/+$/u, '')
    endpoint.pathname = path.endsWith('/embeddings') ? path : path + '/embeddings'
    return endpoint
  } catch { return null }
}

async function fetchEmbeddings(endpoint: URL, request: Parameters<Transport>[1], key: string, signal: AbortSignal) {
  const headers = new Headers({ 'Content-Type': 'application/json', Accept: 'application/json' })
  if (key) headers.set('Authorization', 'Bearer ' + key)
  const response = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(request), signal, redirect: 'error' })
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > MAX_RESPONSE) {
    await response.body?.cancel()
    throw new Error('Embedding response unavailable')
  }
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_RESPONSE) {
        await reader.cancel()
        throw new Error('Embedding response exceeds limit')
      }
      chunks.push(Buffer.from(value))
    }
  } finally { reader.releaseLock() }
  return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as unknown
}

function parseVectors(payload: unknown, count: number) {
  if (typeof payload !== 'object' || !payload || !('data' in payload) || !Array.isArray(payload.data) || payload.data.length !== count) {
    throw new Error('Invalid embedding response')
  }
  const result = new Array<Float32Array>(count)
  let dimensions = 0
  for (const item of payload.data) {
    if (!item || !Number.isInteger(item.index) || item.index < 0 || item.index >= count || result[item.index] ||
        !Array.isArray(item.embedding) || !item.embedding.length || item.embedding.length > MAX_VECTOR_SIZE ||
        item.embedding.some((n: unknown) => typeof n !== 'number' || !Number.isFinite(n))) throw new Error('Invalid embedding vector')
    const values = item.embedding as number[]
    if (dimensions && dimensions !== values.length) throw new Error('Inconsistent embedding dimensions')
    dimensions = values.length
    const norm = Math.hypot(...values)
    if (!norm || !Number.isFinite(norm)) throw new Error('Invalid embedding norm')
    result[item.index] = Float32Array.from(values, n => n / norm)
  }
  return result
}

function searchableMetadata(entry: Entry) {
  if (entry.deletedAt || entry.kind === 'account' || entry.kind === 'subscription') return ''
  const title = publicText(entry.title)
  const tags = entry.tags.map(publicText).filter(Boolean).slice(0, 10)
  return [title, ...tags].filter(Boolean).join('\n').slice(0, 800)
}

export class SemanticSearch {
  readonly enabled: boolean
  private readonly endpoint: URL | null
  private readonly model: string
  private readonly key: string
  private readonly minSimilarity: number
  private readonly timeoutMs: number
  private readonly transport: Transport
  private readonly cache = new Map<string, Float32Array>()
  private cooldownUntil = 0
  private inflight = 0

  constructor(options: SemanticOptions = fromEnv()) {
    this.endpoint = embeddingEndpoint(options.baseUrl?.trim() ?? '', options.allowHttp ?? false)
    this.model = options.model?.trim() ?? ''
    this.key = options.apiKey ?? ''
    this.enabled = Boolean(options.enabled && this.endpoint && this.model && this.model.length <= 160 &&
      !/[\p{Cc}]/u.test(this.model) && this.key.length <= 4096 && !/[^!-~]/u.test(this.key))
    const min = options.minSimilarity ?? 0.58
    this.minSimilarity = Number.isFinite(min) && min >= 0.35 && min <= 0.95 ? min : 0.58
    const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT
    this.timeoutMs = Number.isInteger(timeout) && timeout >= 1 && timeout <= 5_000 ? timeout : DEFAULT_TIMEOUT
    this.transport = options.transport ?? fetchEmbeddings
  }

  private remember(key: string, vector: Float32Array) {
    this.cache.delete(key)
    this.cache.set(key, vector)
    if (this.cache.size > MAX_CACHE) this.cache.delete(this.cache.keys().next().value!)
  }

  async scores(query: string, entries: readonly Entry[]): Promise<Map<string, number>> {
    const result = new Map<string, number>()
    if (!this.enabled || !this.endpoint || this.inflight >= 2 || Date.now() < this.cooldownUntil) return result
    const term = query.normalize('NFKC').trim()
    if (!term || term.length > 400 || sensitive.test(term)) return result
    const documents = new Map<string, { text: string, ids: string[] }>()
    const recent = [...entries].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
    let selected = 0
    for (const entry of recent) {
      const text = searchableMetadata(entry)
      if (!text) continue
      const key = cacheKey(text)
      const same = documents.get(key)
      if (same) same.ids.push(entry.id)
      else documents.set(key, { text, ids: [entry.id] })
      if (++selected >= MAX_DOCUMENTS) break
    }
    if (!documents.size) return result
    const pending = [...documents].filter(([key]) => !this.cache.has(key)).slice(0, MAX_BATCH)
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    this.inflight++
    try {
      const request = { model: this.model, input: [term, ...pending.map(([, doc]) => doc.text)] }
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error('Embedding request timed out')) }, this.timeoutMs)
      })
      const payload = await Promise.race([this.transport(this.endpoint, request, this.key, controller.signal), deadline])
      const vectors = parseVectors(payload, request.input.length)
      const head = vectors[0]!
      for (const [i, [key]] of pending.entries()) this.remember(key, vectors[i + 1]!)
      const ranked: { id: string, score: number }[] = []
      for (const [key, doc] of documents) {
        const vector = this.cache.get(key)
        if (!vector) continue
        if (vector.length !== head.length) { this.cache.delete(key); continue }
        this.remember(key, vector)
        let cosine = 0
        for (let i = 0; i < head.length; i++) cosine += head[i]! * vector[i]!
        if (cosine < this.minSimilarity) continue
        for (const id of doc.ids) ranked.push({ id, score: 20 + Math.min(cosine, 1) * 30 })
      }
      ranked.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
      for (const { id, score } of ranked.slice(0, 40)) result.set(id, score)
      return result
    } catch {
      this.cooldownUntil = Date.now() + BACKOFF_MS
      return result
    } finally {
      clearTimeout(timer)
      this.inflight--
    }
  }
}

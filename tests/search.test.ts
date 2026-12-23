import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Entry } from '../src/contract.js'
import { localScore, prepareLocalSearch, SemanticSearch, type SemanticOptions } from '../src/search.js'

const entry = (id: string, title: string, rest: Partial<Entry> = {}): Entry => ({
  id, title, kind: 'note', body: '', tags: [], pinned: false,
  files: [], version: 1, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', deletedAt: null, ...rest,
})

test('中文检索可以拆解自然问句、识别常见别称，并优先匹配标题', () => {
  const renewal = entry('s', 'Spotify 订阅', { kind: 'subscription', body: '最近一次续订在十二月。' })
  const other = entry('x', '其他订阅', { kind: 'subscription', body: '下个月续费。' })
  const matching = prepareLocalSearch('帮我找一下之前存的 Spotify 会员续费信息。')
  assert.ok(matching(renewal) > matching(other))
  assert.ok(matching(renewal) >= 65)
  assert.ok(localScore('上次存的海边相片', entry('b', '海边照片', { kind: 'image' })) > 0)
  assert.ok(localScore('邮箱账户', entry('c', '邮件地址', { kind: 'account', body: '仅可用网页登录帐号。' })) > 0)
  assert.ok(localScore('打印机设置', entry('d', '打印机配置')) > 0)
  assert.equal(localScore('找一下之前的长城照片', entry('e', '软件许可证')), 0)
  assert.equal(localScore('找一下之前的长城照片', entry('f', '庭院照片', { kind: 'image' })), 0)
})

test('全角英文、大小写、附件名和精确正文仍可匹配', () => {
  const title = entry('t', 'Docker Compose')
  const body = entry('b', '容器笔记', { body: '用 docker compose 拉取镜像。' })
  const file = entry('f', '截图归档', {
    files: [{ name: '订阅控制台.png', id: 'image', mime: 'image/png', size: 100, sha256: 'fixture' }],
  })
  assert.ok(localScore('ＤＯＣＫＥＲ   ＣＯＭＰＯＳＥ', title) > localScore('Docker Compose', body))
  assert.ok(localScore('订阅控制台.png', file) > 0)
  assert.ok(localScore('x?.parent', entry('code', 'API 片段', { kind: 'code', body: 'if (x?.parent) { return; }' })) > 0)
  assert.equal(localScore('go', entry('no', 'Django')), 0)
})

const config = (transport: NonNullable<SemanticOptions['transport']>): SemanticOptions => ({
  enabled: true, baseUrl: 'https://embedding.test.invalid/v1/', model: 'test-model', apiKey: 'fixture-key', transport,
})

const response = (input: string[]) => ({
  data: input.map((text, index) => ({ index, embedding: text.includes('月球') ? [0, 1, 0] : [0.5, 0, 0] })).reverse(),
})

test('Embedding 默认关闭，不接受含地址内嵌凭据的端点或隐式明文 HTTP', async () => {
  let calls = 0
  const transport: NonNullable<SemanticOptions['transport']> = async (_endpoint, request) => {
    calls++
    return response(request.input)
  }
  const docs = [entry('doc', '番茄炒蛋')]
  for (const options of [
    { ...config(transport), enabled: undefined },
    { ...config(transport), baseUrl: 'https://some-user:some-password@example.invalid/v1' },
    { ...config(transport), baseUrl: 'http://10.0.0.1:9000/v1' },
    { ...config(transport), baseUrl: 'https://example.invalid/v1?auth=fixture' },
  ]) {
    const engine = new SemanticSearch(options)
    assert.equal(engine.enabled, false)
    assert.deepEqual(await engine.scores('家常菜怎么做', docs), new Map())
  }
  assert.equal(calls, 0)
})

test('语义检索按向量排序并复用记录缓存，外发内容仅限安全标题、标签和查询', async () => {
  const inputs: string[][] = []
  const engine = new SemanticSearch(config(async (endpoint, request, key) => {
    assert.equal(endpoint.href, 'https://embedding.test.invalid/v1/embeddings')
    assert.equal(request.model, 'test-model')
    assert.equal(key, 'fixture-key')
    inputs.push(request.input)
    return response(request.input)
  }))
  assert.equal(engine.enabled, true)
  const docs = [
    entry('a', '番茄炒蛋', { tags: ['家常菜', '手机号 10000000000'], body: '秘密的正文标记', files: [{ name: 'local-only.png', id: 'zzz', mime: 'image/png', size: 20, sha256: 'fixture' }] }),
    entry('b', '月球探索'),
    entry('c', '网课平台', { kind: 'account', tags: ['账号标签'], body: '账号测试内容' }),
    entry('d', '电视服务', { kind: 'subscription', body: '订阅测试内容' }),
    entry('e', '回收站条目', { deletedAt: '2026-02-01T00:00:00.000Z' }),
    entry('f', 'example@example.invalid'),
  ]
  assert.equal(localScore('晚饭做什么', docs[0]), 0)
  assert.deepEqual([...(await engine.scores('晚饭做什么', docs)).keys()], ['a'])
  assert.deepEqual(inputs[0], ['晚饭做什么', '番茄炒蛋\n家常菜', '月球探索'])
  assert.deepEqual([...(await engine.scores('容易准备的一餐', docs)).keys()], ['a'])
  assert.deepEqual(inputs[1], ['容易准备的一餐'])
  assert.deepEqual(await engine.scores('找出邮箱账号', docs), new Map())
  assert.deepEqual(await engine.scores('192.0.2.12', docs), new Map())
  assert.equal(inputs.length, 2)
  const changed = { ...docs[0], title: '番茄蛋汤', version: 2 }
  await engine.scores('容易准备的一餐', [changed, ...docs.slice(1)])
  assert.deepEqual(inputs[2], ['容易准备的一餐', '番茄蛋汤\n家常菜'])
})

test('语义向量的请求批次和返回数量有界', async () => {
  const inputs: string[][] = []
  const engine = new SemanticSearch(config(async (_endpoint, request) => {
    inputs.push(request.input)
    return response(request.input)
  }))
  const docs = Array.from({ length: 160 }, (_, i) => entry(String(i).padStart(3, '0'), '第 ' + (i + 1) + ' 道菜'))
  for (let i = 0; i < 10; i++) {
    const scored = await engine.scores('家常菜', docs)
    assert.equal(scored.size, Math.min((i + 1) * 16, 40))
    assert.ok(inputs[i].length <= 17)
  }
  assert.equal(new Set(inputs.flat().filter(text => text !== '家常菜')).size, 128)
  assert.deepEqual(inputs[9], ['家常菜'])
})

test('超时中止请求并暂时退回本地检索，异常响应不抛给调用者', async () => {
  let calls = 0
  let signal: AbortSignal | undefined
  const timeout = new SemanticSearch({ ...config(async (_endpoint, _request, _key, current) => {
    signal = current
    calls++
    return new Promise(() => {})
  }), timeoutMs: 10 })
  const docs = [entry('a', '苹果'), entry('b', '香蕉')]
  assert.deepEqual(await timeout.scores('水果', docs), new Map())
  assert.equal(signal?.aborted, true)
  assert.deepEqual(await timeout.scores('水果', docs), new Map())
  assert.equal(calls, 1)
  const malformed = new SemanticSearch(config(async () => ({ data: [{ index: 99, embedding: [NaN] }] })))
  assert.deepEqual(await malformed.scores('水果', docs), new Map())
  assert.ok(localScore('苹果', docs[0]) > 0)
})

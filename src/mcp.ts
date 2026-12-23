import type { FastifyInstance } from 'fastify'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { draft, fileInput, id, Problem, query, version, type Entry } from './contract.js'
import type { Store } from './store.js'
import { renderImage, Uploads } from './media.js'

const instructions = [
  '这是用户的私人知识库。只在用户明确要求时写入，不自动收集日常闲聊。',
  '代码、账号和订阅内容原样保存，包括空格和换行。标题和标签避免写入密码。',
  '查找时先搜索，再按 ID 读原文。修改时使用当前版本，旧版可查可恢复。',
  'Hermes 存图可先用 private_upload_photos 取得上传编号，看图用 get_memory_attachment 的 image 模式。',
].join('')
const target = { id, version: version.describe('记录的当前版本') }
const upload = z.union([z.strictObject({ upload_id: id }), fileInput])
const changes = z.strictObject({
  title: draft.shape.title.optional(), kind: draft.shape.kind.optional(), body: draft.shape.body.optional(),
  tags: draft.shape.tags.unwrap().optional(), pinned: z.boolean().optional(),
  add_files: z.array(upload).min(1).max(12).optional(),
  remove_file_ids: z.array(id).min(1).max(12).optional(),
}).refine(value => Object.keys(value).length > 0, '至少提供一个需要修改的字段')
const chunkLimit = 512 * 1024
const readOnly = { readOnlyHint: true, openWorldHint: false }
const write = { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
const destructive = { ...write, destructiveHint: true }

function json(data: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data }
}
function receipt(entry: Entry) {
  const { body: _body, title: _title, tags: _tags, files: _files, ...metadata } = entry
  return json(metadata)
}
async function run(operation: () => CallToolResult | Promise<CallToolResult>): Promise<CallToolResult> {
  try { return await operation() } catch (err) {
    const known = err instanceof Problem
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify({ error: known ? err.message : '记忆库操作未完成，请检查服务状态。', status: known ? err.status : 500 }) }],
    }
  }
}

function createServer(store: Store, uploads: Uploads) {
  const server = new McpServer({ name: 'private-memory-mcp', title: '私人记忆库', version: '1.1.0' }, { instructions })

  server.registerTool('search_memory', {
    description: '用日常说法或关键词查私人库，返回 ID、版本和摘要。可按类型、标签、置顶或回收站筛选。',
    inputSchema: { ...query.shape, limit: z.number().int().min(1).max(50).default(10) }, annotations: readOnly,
  }, filters => run(async () => {
    const { items, total } = await store.lookup(filters)
    return json({ items, total })
  }))

  server.registerTool('get_memory', {
    description: '读出原文和附件信息。默认最新，指定 version 可查看旧版。',
    inputSchema: { id, version: version.optional() }, annotations: readOnly,
  }, args => run(() => json(args.version ? store.revision(args.id, args.version) : store.get(args.id))))

  server.registerTool('remember', {
    description: '按用户要求保存私人笔记、图片、代码、账号或订阅。代码和账号原样保存。图片可用上传回执 files，纯图片正文可留空。返回 ID 和版本。',
    inputSchema: { ...draft.shape, files: z.array(upload).max(12).default([]) }, annotations: write,
  }, ({ files, ...entry }) => run(() => uploads.withFiles(files, resolved => receipt(store.create({ ...entry, files: resolved })))))

  server.registerTool('update_memory', {
    description: '修改指定字段，保留其余内容。可用 add_files 追加图片，用 remove_file_ids 移除附件。',
    inputSchema: { ...target, changes }, annotations: destructive,
  }, ({ id: recordId, version: expected, changes: delta }) => run(() => {
    const current = store.get(recordId)
    if (current.version !== expected) throw new Problem(409, '记录已更新，请重读当前版本。')
    const remove = new Set(delta.remove_file_ids ?? [])
    if ([...remove].some(fileId => !current.files.some(file => file.id === fileId))) {
      throw new Problem(400, '要移除的附件不属于此记录。')
    }
    const kept = current.files.filter(file => !remove.has(file.id)).map(file => ({ id: file.id }))
    return uploads.withFiles(delta.add_files ?? [], added => receipt(store.update(recordId, expected, {
      title: delta.title ?? current.title, kind: delta.kind ?? current.kind, body: delta.body ?? current.body,
      tags: delta.tags ?? current.tags, pinned: delta.pinned ?? current.pinned, files: [...kept, ...added],
    })))
  }))

  server.registerTool('get_memory_attachment', {
    description: '看图或微信发图选 format=image 和 variant=preview，客户端收到 MEDIA 路径可直接回传，可指定 thumbnail 缩略图、preview 预览或 original 原图。下载原文件可用 base64 分段。传 version 可取历史附件。',
    inputSchema: {
      id, file_id: id, version: version.optional(), format: z.enum(['base64', 'image']).optional(),
      variant: z.enum(['thumbnail', 'preview', 'original']).optional(),
      offset: z.number().int().nonnegative().optional().describe('分段起始字节，默认 0'),
      limit: z.number().int().min(1).max(chunkLimit).optional().describe('分段字节数，默认 96 KiB'),
    }, annotations: readOnly,
  }, ({ id: recordId, file_id, version: rev, format, variant, offset, limit }) => run(async () => {
    const file = store.file(recordId, file_id, rev)
    const { meta, bytes } = file
    if (format === 'image' || (format === undefined && variant)) {
      if (offset !== undefined || limit !== undefined) throw new Problem(400, '图片模式不支持指定字节范围。')
      if (!meta.mime.startsWith('image/')) throw new Problem(422, '此附件请按原文件下载。')
      const size = variant ?? (bytes.length > 1024 * 1024 || meta.mime === 'image/webp' ? 'preview' : 'original')
      const image = await renderImage(file, size, 'jpeg')
      return { content: [
        { type: 'text', text: JSON.stringify({ file: meta, variant: size }) },
        { type: 'image', mimeType: image.mime, data: image.bytes.toString('base64') },
      ] }
    }
    if (variant && variant !== 'original') throw new Problem(400, '如需缩略图或预览，请使用 image 模式。')
    const start = offset ?? 0
    if (start > bytes.length) throw new Problem(416, '字节偏移超出附件大小。')
    const end = Math.min(start + (limit ?? 96 * 1024), bytes.length)
    const data = { file: meta, offset: start, next_offset: end < bytes.length ? end : null, base64: bytes.subarray(start, end).toString('base64') }
    // Send the binary representation once. Text content works in clients without structuredContent handling.
    return { content: [{ type: 'text', text: JSON.stringify(data) }] }
  }))

  server.registerTool('list_memory_versions', {
    description: '按时间从新到旧列出过往版本。用 get_memory 查看某版原文。',
    inputSchema: { id, limit: z.number().int().min(1).max(50).default(20), offset: z.number().int().nonnegative().default(0) }, annotations: readOnly,
  }, args => run(() => json(store.history(args.id, args.limit, args.offset))))

  server.registerTool('restore_memory_version', {
    description: '将指定旧版的内容、附件及置顶状态恢复为新版本，当前版本仍可找回。',
    inputSchema: { ...target, target_version: version.describe('要恢复的历史版本') }, annotations: destructive,
  }, args => run(() => receipt(store.restoreVersion(args.id, args.version, args.target_version))))

  server.registerTool('trash_memory', {
    description: '删除记录，移入回收站。', inputSchema: target, annotations: destructive,
  }, args => run(() => receipt(store.trash(args.id, args.version))))

  server.registerTool('restore_memory', {
    description: '从回收站恢复记录。', inputSchema: target, annotations: write,
  }, args => run(() => receipt(store.restore(args.id, args.version))))

  server.registerTool('pin_memory', {
    description: '置顶或取消置顶。', inputSchema: { ...target, pinned: z.boolean() }, annotations: write,
  }, args => run(() => receipt(store.pin(args.id, args.version, args.pinned))))

  server.registerTool('purge_memory', {
    description: '用户明确要求永久删除时，清除回收站中的记录、历史和附件。此操作不可撤销。', inputSchema: target, annotations: destructive,
  }, args => run(() => {
    store.purge(args.id, args.version)
    return json({ ok: true })
  }))
  return server
}

export function registerMcp(app: FastifyInstance, store: Store, uploads: Uploads): void {
  app.post('/mcp', async (request, reply) => {
    const server = createServer(store, uploads)
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    const headers = new Headers()
    for (const key of ['accept', 'content-type', 'mcp-protocol-version', 'mcp-session-id']) {
      const value = request.headers[key]
      if (typeof value === 'string') headers.set(key, value)
    }
    try {
      await server.connect(transport)
      const result = await transport.handleRequest(new Request('https://localhost/mcp', { method: 'POST', headers }), { parsedBody: request.body })
      for (const key of ['content-type', 'mcp-protocol-version', 'allow']) {
        const value = result.headers.get(key)
        if (value !== null) reply.header(key, value)
      }
      const body = await result.text()
      return reply.code(result.status).send(body || undefined)
    } finally {
      await server.close()
    }
  })
  app.route({ method: ['GET', 'DELETE'], url: '/mcp', handler: (_request, reply) => reply.code(405).header('Allow', 'POST').send() })
}

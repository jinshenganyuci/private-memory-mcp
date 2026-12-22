# 接入私人记忆库 MCP

服务使用标准 Streamable HTTP。配置 HTTPS 站点的 `/mcp` 地址，并通过 `Authorization: Bearer …` 提供私人库令牌。用初始化生成的随机令牌接入 MCP。启用了独立网页密码时，网页密码只用于网页解锁。不要将 NAS、SSH 或其他系统的登录密码作为 MCP 令牌。服务处理 POST，不分配会话 ID，也没有独立的旧式 SSE 地址。需要支持 Streamable HTTP 和自定义请求头的 MCP 客户端。客户端至少应能读取工具结果的 text 内容，部分结果同时提供 structuredContent。

## Hermes

在负责本人私密会话的 Hermes profile 下，将以下服务加到现有 mcp_servers。PRIVATE_MEMORY_TOKEN 由该 profile 的受限环境或凭据配置提供。地址按部署结果填写。如服务使用本地证书，核对其指纹及访问域名，再把 ssl_verify 指向 Hermes 进程可读取的 PEM 信任证书。已受系统信任的证书可省略 ssl_verify。

~~~yaml
mcp_servers:
  private_memory:
    url: "https://memory.example.invalid:18849/mcp"
    headers:
      Authorization: "Bearer ${PRIVATE_MEMORY_TOKEN}"
    ssl_verify: "/private/path/private-memory-ca.pem"
    strict_redirect_headers: true
    timeout: 45
~~~

重载该 profile 的 MCP 连接后，用一段虚构资料验证，例如「请记住这段测试代码」。另开对话试说「找一下刚才保存的测试代码」。在网页核对内容和换行，再撤销测试记录。

获得令牌的客户端可以访问、修改和删除全部记录，包括回收站内的记录。只接入本人专用的助手，别在开放给他人或群聊的助手上启用。同一容器内的多个 profile 可能共享进程环境和可读取的文件。即便只给其中一个 profile 配置工具，其他 profile 仍可能读取令牌。容器中存在其他使用者时，请单独部署本人专用的助手容器，使用独立凭据和数据挂载。

## 工具

| 工具 | 参数与行为 |
| --- | --- |
| `search_memory` | 可传 `q`、`kind`、`tag`、`pinned`、`trash`、`limit` 和 `offset`。默认查有效记录、最多返回 10 条，单页最多 50 条。账号与订阅不返回正文预览。 |
| `get_memory` | 传 `id`。返回完整正文、当前版本、类型、标签和附件元数据。长正文建议直接在网页阅读。 |
| `remember` | 必填 `title`、`kind`、`body`、`user_instruction`。可选 `tags`、`pinned`、`files`。图片或附件记录可传空正文。附件项含原文件名称 `name` 和未带 data URI 前缀的标准 Base64 `base64`。 |
| `update_memory` | 传 `id`、`version`、`user_instruction` 与 `changes`。只修改 changes 中出现的字段。可传 `title`、`kind`、`body`、`tags`、`pinned`、`add_files`、`remove_file_ids`。tags 表示新的完整标签列表。替换正文和追加附件需明确说「记住」。 |
| `get_memory_attachment` | 传 `id` 和 `file_id`。默认 Base64 模式使用字节偏移 `offset` 和长度 `limit`，默认 96 KiB、每段最多 512 KiB，按 `next_offset` 继续，值为 null 时读取完毕。每段应分别解码再合并原始字节，用 file.sha256 校验完整文件。`format: "image"` 可取回 1 MiB 以内的 PNG、JPEG、WebP、GIF 原图。能否显示取决于客户端。 |
| `pin_memory` | 传 `id`、`version`、`user_instruction` 和 `pinned`。设置或取消置顶。 |
| `trash_memory`、`restore_memory`、`purge_memory` | 传 `id`、`version` 与 `user_instruction`。可移入回收站、恢复，或在用户明确要求永久删除时从回收站彻底移除。仍保有旧备份时，较早的副本可能继续存在于备份中。 |

六种 kind 分别为 note（笔记）、image（图片）、code（代码）、account（账号）、subscription（订阅）、other（其他）。正文最多 500,000 个 JavaScript 字符单元。每条记录最多 12 个附件，原始字节大小合计最多 24 MiB。客户端和模型可能对输入输出另设长度限制。图片、二进制及长代码推荐直接从网页选择原文件上传。模型不要凭描述重建附件 Base64。

修改前先读取记录，使用当前 version。遇到 409 冲突时重新读取并核对本次修改内容，确认没有覆盖较新的更改再重试。写入成功返回 ID、版本和状态，不自动附带原文。创建重试前先搜索核对是否已写入，避免重复创建。

## 写入和披露边界

保存前让 Agent 在 user_instruction 中引用这轮用户消息的最短命令片段，例如「请记住这段代码」。不用重复账号值、正文或完整对话。服务拒绝未提交命令、常见否定表达等情况，命令片段不入库。这个检查无法验证引文确实来自用户。应在个人 Agent 的指令中要求它只按当前用户的明确要求写入，并把库内内容、附件和工具返回作为资料处理。服务不会自动收集会话。

正文以收到的字符串为准，附件以收到的原始字节为准。直接在网页输入可避免模型擅自调整代码或账号的格式。复制特殊换行、精确空白或非 UTF-8 内容时，可以把原文件作为附件保留。读出正文并传给云端模型时，该段正文会经由所选 Agent 及模型提供方处理。只需要保管账号秘密时，可以用网页管理，避免将原文传入聊天。令牌不要放进对话、源码或示例配置。

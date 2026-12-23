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

重载后，试着说「帮我存起来」或「记一下」，再问「找一下刚才存的笔记」。AI 根据会话判断保存意图，只在用户明确要求时写入，不自动收集日常闲聊。服务端无需用户原话，旧客户端附带的 `user_instruction` 会被忽略。代码、账号与订阅原文应原样传递，包括换行和空格。

拿到令牌的客户端可以读写整个库。请只给可信的私人助手配置令牌。留意同一助手在群聊中的工具权限，以及云模型可能接收助手读取的正文。

## 常用操作

| 工具 | 用法 |
| --- | --- |
| search_memory | 用 q 搜自然问句或关键词。可传 kind、tag、pinned、trash、limit、offset。默认 10 条，最多 50 条。账号与订阅隐藏正文预览。 |
| get_memory | 传 id 读最新正文和附件清单。可额外传 version 读取指定版本。 |
| remember | 传 title、kind、body，可选 tags、pinned、files。纯图片记录可以传空字符串正文。 |
| update_memory | 传 id、当前 version 和 changes。可局部修改 title、kind、body、tags、pinned，按 add_files 和 remove_file_ids 追加或移除附件。 |
| get_memory_attachment | 传 id、file_id，按下文选择图片或分段原件。可传 version 取旧版附件。 |
| list_memory_versions | 传 id，返回历史摘要和总数，从新到旧，不含当前版本。可传 limit（默认 20，最大 50）及 offset。 |
| restore_memory_version | 传 id、当前 version 和目标 target_version，恢复内容、附件和置顶状态，生成新版本。 |
| pin_memory | 传 id、version 和 pinned，置顶或取消置顶。 |
| trash_memory、restore_memory | 传 id、version，移入回收站或放回主库。回收站中的记录可看历史，放回后可恢复旧版。 |
| purge_memory | 传 id、version，永久删除回收站记录和在线历史、附件。旧备份可能留有副本。 |

类型为 note、image、code、account、subscription、other。正文最多 500,000 个 UTF-16 代码单元。修改前使用最新版本，遇到 409 时重新读取记录再核对改动。保存成功会返回 ID 和版本，不回显正文。

## 微信图片与其他客户端

安装 [Hermes 图片插件](../clients/private_memory_hermes/README.md) 后，私聊先发图片，紧接着说「把刚发的照片存到我的个人知识库」。插件只引用当前消息或同一发送者上一条消息里的图片，最多保留 10 分钟。AI 调用 private_upload_photos 传入 numbers，例如 [1]，将回执中的 files 直接交给 remember 或 update_memory 的 changes.add_files。上传本身不创建记录。

标准 MCP 客户端仍可传入文件名和 Base64 原件。需要上传较大的附件时，客户端也可使用与 MCP 相同的 HTTPS 和 Bearer 令牌，向 `POST /mcp/uploads?name=URL编码文件名` 发送 application/octet-stream 请求。核对返回的 size、sha256 后，使用如下参数建档。

~~~json
{
  "title": "春游路线图",
  "kind": "image",
  "body": "从南门进园",
  "files": [{"upload_id": "00000000-0000-4000-8000-000000000001"}]
}
~~~

将示例编号替换为回执中的 upload_id。也可传入含 name 和 base64 的文件项。每条最多 12 个附件，合计 24 MiB。上传暂存在进程内存，最多 48 个文件、合计 64 MiB，10 分钟过期，服务重启即清空。成功保存后编号失效，保存冲突可重试。

- 看图用 format=image，返回标准 MCP 图片内容。variant 可选 thumbnail（最长 320 像素）、preview（最长 1440 像素）或 original（原件）。默认对大于 1 MiB 的图片及 WebP 返回预览，其他小图保持原件。衍生图使用 JPEG，网页预览使用 WebP。支持 JPEG、PNG、GIF、WebP，动图预览取首帧，超过 5000 万像素时请下载原图。
- 下载默认 format=base64，按 offset 和 limit 分段，默认 96 KiB、每段最多 512 KiB。跟随 next_offset 直到 null，各段分别解码并拼接，再按 file.sha256 核对。客户端也可用 Bearer 直接访问 `GET /mcp/entries/{id}/files/{file_id}?variant=original`，可追加 version。避免把令牌放到 URL 中。

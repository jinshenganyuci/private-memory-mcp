# Hermes 私人知识库图片上传

插件使用 Hermes 已收到的附件原始字节。用户可以在私聊中发图片，再说「把这张图存到我的个人知识库」。如果当前平台在同一条消息里同时交付图片和有权限的保存要求，Hermes 也可以直接处理。微信原生通道请先发图，再用一条普通文字消息说明要保存。

- 将本目录放到对应 Hermes profile 的 HERMES_HOME/plugins/private_memory_hermes 下，启用插件并重载 Hermes。多 profile 环境只给私人助手启用。
- 沿用 mcp_servers.private_memory 的 HTTPS MCP 地址、授权头、证书信任和启用状态。需要令牌环境变量时，使用已有的 PRIVATE_MEMORY_TOKEN 配置。
- 插件工具回执中的 files 供 remember 或 update_memory 使用。上传后仍需调用相应工具保存资料。使用 get_memory_attachment 可取缩略图或预览，使用私人库网页可下载原件。

只接受私聊和已绑定的 Hermes 本地会话。上一条的图片只可在同一会话、同一发件人的紧邻下一条消息使用，最多保留十分钟，进程重启会清空引用。单次可选最多 12 张、合计 24 MiB。工具不扫描硬盘，不自动上传，也不接受路径和链接。微信提供压缩图片时，知识库保留收到的版本。要保留相机原始文件，请以文件发送或用私人库网页上传。

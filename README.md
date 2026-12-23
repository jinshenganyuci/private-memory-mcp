# 私人记忆库 1.1.0

单人自托管的中文资料库。一个容器提供 HTTPS 网页与标准 Streamable HTTP MCP，SQLite 保存加密资料和附件。默认在本机检索，不采集聊天记录。可选的 Embedding 检索默认关闭。新部署是空库。

## 使用

- 网页用访问密码解锁。未设置独立网页密码时，使用初始化生成的库令牌登录。点击「新建资料」选择笔记、图片、代码、账号、订阅或其他，填写标题和内容，按「保存」才会落库。也可以导入 UTF-8 正文，或附加任意格式的原文件。每条最多 12 个附件，合计 24 MiB。正文上限 50 万个 UTF-16 代码单元。
- 在电脑上按 / 或 Command/Ctrl + K 搜索。可以搜标题、正文、标签和文件名，也可以问「上次存的网盘续订在哪」。本地搜索支持中文分词、常见同义词和相关度排序。详见[搜索和语义检索设置](docs/Search.md)。可按分类、标签筛选，支持置顶、卡片和列表视图。回收站保留到手动永久删除。网页锁定只撤销当前浏览器会话，其他客户端的访问不受影响。
- 对助手说「记一下」「帮我存起来」或「你把他记到我的个人知识库」即可保存。「找一下那段代码」只查资料。新对话需由助手调用查询工具，服务不会主动向新对话推送整库。详见 [MCP 接入与工具](docs/MCP.md)。
- 微信私聊中可先发图片，接着说「把这张图存到私人库」。安装 [Hermes 图片插件](clients/private_memory_hermes/) 后，助手用图片序号上传。查图时可以看缩略图、预览或取原图。微信若压缩了图片，库中保留的是微信实际交付的版本。
- 在资料详情中打开「历史版本」可查看旧版正文和附件。恢复后生成一个新版本，恢复前的内容仍能找回。永久删除会一并删除该条记录的在线历史和附件，已有备份保持不变。
- 服务保存收到的原文，包含缩进、尾部空格、换行、组合字符。模型、消息平台与操作系统剪贴板都可能在传输中修改格式。要求逐字节保真的代码、账号清单和图片，优先在网页上传原文件，下载后可用记录中的 SHA-256 校验。正文以 UTF-8 下载。账号与订阅在列表中隐藏正文，详情需点击「显示正文」。标题和标签始终可见。

## 访问与存储

通过鉴权的网页用户和 MCP 客户端均可读、改和删除全部记录。网页通过 Secure、HttpOnly、SameSite=Strict 的 12 小时会话访问，MCP 使用 Bearer 认证。请只连接可信助手，特别留意多用户、群聊、日志、第三方模型和 Agent 自带的记忆功能。私人库的写入规则只适用于此 MCP。若要严格保证某次内容只保存在库中，请直接在网页录入。不要把密码或令牌放进网址、聊天、源码、命令参数或普通日志。

标题、正文、标签、版本、时间、文件名和附件字节使用 AES-256-GCM 独立加密。数据库可见随机 ID、条目与附件的关系、密文大小等结构。运行时服务必须能读取密钥。取得服务主机管理员权限的人可以解密。查询时在本机内存逐条解密记录并匹配，适合个人规模。附件内容不自动 OCR 或建索引。启用语义检索后，查询与符合条件的标题、标签会发给指定的提供方。原始文件存入同一数据库，避免附件与记录在备份期间失配。

## 安装与升级

维护环境使用 Linux amd64、Docker Compose v2 或更新版本、OpenSSL 和 Bash。源代码构建用 Node 24.12+。以下均为维护操作。日常使用只需浏览器或 MCP 客户端。

1. 在源码目录执行 `docker buildx build --platform linux/amd64 --load -t private-memory-mcp:1.1.0 .`，也可以通过 docker load 导入受信任的镜像。核对镜像架构及 SHA-256。独立部署目录只需 compose.yaml 和 scripts/provision.sh。首次初始化前确认地址、端口、UID/GID 可用，默认容器身份 24378。不要复用其他服务的令牌、域名、目录或备份。
2. 在全新部署目录中以 root 执行下列初始化示例，替换示例地址并选择尚不存在的受限访问资料目录。避免同主机名其他端口运行不可信的 HTTPS 服务，浏览器 Cookie 不按端口隔离。建议分配独立受信任的 HTTPS 主机名。

~~~sh
bash provision.sh <NAS_LAN_IP> 18849 /root/my-private-access
docker compose -p private-memory-mcp config -q
docker compose -p private-memory-mcp up -d --wait
~~~

3. 初始化产生访问资料 token、server.crt、recovery.key。令牌与恢复密钥互相独立。令牌文件只给信任的客户端，证书按可信渠道核对 SHA-256 指纹。恢复密钥单独离线保管，不发给 Agent。服务从 `secrets/token.sha256` 读取令牌的 SHA-256 摘要。默认自签证书有效期一年，续期时替换 secrets/server.crt 与 server.key，保留原密钥与令牌摘要，同步客户端信任文件。使用正式证书时还需覆盖健康检查的连接地址或相应调整探针。
4. 访问 `https://<NAS_LAN_IP>:18849/`，MCP 地址在站点末尾加 `mcp`。健康检查 `/health` 应为 204，未登录查询 `/api/session` 应为 401。只挂载部署目录下的 `./data`、`./backups` 和只读 `./secrets`。挂载目录和文件保留容器 UID 的属主和权限。单库只运行一个写入实例，使用本地磁盘。
5. 升级前从网页下载备份并验证，有新镜像时在 .env 调整 PM_IMAGE，再在原项目目录用相同的 Compose 项目名启动。不要重新初始化。轮换 MCP 令牌时生成新的 32 字节随机值，按照 provision.sh 相同算法更新 token.sha256，重启本服务，再单独更新已授权客户端。已设置的独立网页密码继续有效。

### 从 1.0.x 升级

首次启动 1.1.0 会先验证原有密钥，再以事务升级数据库。版本历史从升级后的首次更改开始，无法找回升级前已覆盖的内容。旧附件随历史保留，在存储空间紧张时请留意容量。回退至 1.0.x 需要升级前的数据库备份和原版配置，应先另存升级后的库以免丢失新资料。更新后请重载助手的 MCP 工具列表。

### 设置或更换独立网页密码

启用后，网页仅接受独立密码，MCP 继续使用初始化生成的随机令牌。可选文件 `secrets/web.scrypt` 保存随机盐和 scrypt 密码摘要，缺少该文件时网页沿用库令牌。网页密码应与 NAS、SSH 和其他系统的登录密码分开使用。请勿将系统密码交给 Agent。

在部署目录以 root 使用 Python 3 执行。密码从终端隐藏输入，首尾空格原样保留。

~~~bash
python3 - <<'PYTHON'
import getpass, hashlib, os, secrets, tempfile
from pathlib import Path
password = getpass.getpass('新网页密码 ').encode('utf-8')
if not password or len(password.decode('utf-8').encode('utf-16-le')) > 512:
    raise SystemExit('请输入 1 到 256 个 UTF-16 代码单元')
if password != getpass.getpass('再次输入 ').encode('utf-8'):
    raise SystemExit('两次输入不一致')
salt = secrets.token_bytes(16)
digest = hashlib.scrypt(password, salt=salt, n=32768, r=8, p=3, dklen=32, maxmem=64*1024*1024)
owner = Path('secrets/token.sha256').stat()
with tempfile.NamedTemporaryFile(dir='secrets', delete=False) as tmp:
    os.fchown(tmp.fileno(), owner.st_uid, owner.st_gid)
    tmp.write(f'scrypt-v1:{salt.hex()}:{digest.hex()}'.encode('ascii'))
os.replace(tmp.name, 'secrets/web.scrypt')
PYTHON
~~~

成功写入摘要后，用部署时的 Compose 项目名重启 `vault` 服务以载入新密码。重启会结束现有网页会话。如果曾把共享令牌改成网页密码，请及时轮换 MCP 令牌并更新所有已授权的客户端。

## 备份与恢复

- 每个 UTC 自然日首次检查时运行 SQLite 在线备份，启动后立即检查，之后每小时检查。保留最近七份 daily-YYYY-MM-DD.sqlite。手动下载单独生成当日的 private-memory-YYYY-MM-DD.sqlite，同一天再次下载会更新服务器上的同名副本。永久删除在线记录不清除已有备份。备份会占用额外磁盘，建议定期检查备份时间和剩余空间。
- 备份包含所有资料和文件，使用原加密密钥。恢复前验证文件及密钥可读，先在独立、未对用户开放的还原目录操作。新目录初始化后，停止该目录的实例，将副本放入 data/vault.sqlite，以原 recovery.key 的二进制内容替换 secrets/vault.key，权限设为 0600，属主设置为容器 UID。禁止将密钥作为命令参数。保留原目录及独立备份，核对记录数量、样本原文和附件后再切换。还原后的客户端凭据与 HTTPS 证书取决于目标目录的配置。缺失原密钥无法从令牌恢复。
- 整体搬迁时停止该实例，复制 compose.yaml、.env、data、backups 与 secrets，保留文件属主和权限。不要只复制运行中的 SQLite 主文件。

## 开发验收

在隔离环境使用 npm ci、npm run check、npm test、npm run build。测试使用合成数据。tests/browser.mjs 只允许在全新一次性测试库运行，会生成模拟记录和截图。tests/hermes-probe.sh 使用本地 Hermes 镜像核验 MCP 协商和查询。实际验收见 [验证记录](docs/TESTING.md)。

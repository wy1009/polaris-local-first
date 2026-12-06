# 自托管服务端对话

iOS 和 Mac 使用北极星原有的房间、会话列表、时间线、输入框和气泡菜单。客户端启动时读取设备凭据，首次使用在全局设置的「服务器连接」登录。会话、消息版本、附件和生成任务都以 VPS 为准。设备缓存已确认的记录、草稿及待提交操作。退出应用后 VPS 继续生成回复。

## 启动和连接

环境需要 Node 24、Python 3.11、SQLite FTS5、持久磁盘和 HTTPS 反向代理。在项目根目录运行以下命令。用系统服务管理器注入管理员凭据。模型可以在登录后的客户端设置。

```bash
npm ci
npm run selfhost:build
export POLARIS_STATE_DIR=/path/to/private/state
export POLARIS_ADMIN_TOKEN="$(openssl rand -hex 32)"
export POLARIS_SEREIN_WEB_URL="https://你的网关域名/__serein/"
npm run selfhost:start
```

服务默认监听 `127.0.0.1:4785`，健康检查为 `GET /health`。部署者也可通过环境变量提供备用线路。设置 `POLARIS_MODEL_API_KEY` 后，其默认模型为硅基流动的 `Pro/deepseek-ai/DeepSeek-V3.2`。可配置 `POLARIS_PORT`、`POLARIS_MODEL_ID`、`POLARIS_MODEL_BASE_URL` 和 `POLARIS_PERSONA_FILE`。支持图像输入的模型可设置 `POLARIS_MODEL_VISION=1`。额外的 Web 客户端源通过 `POLARIS_CLIENT_ORIGINS` 指定。服务器地址可以包含反向代理的路径前缀。

在 iPhone 或 Mac 的「设置 → 服务器连接」填北极星 HTTPS 服务地址和**原有的网关网页登录密码**。已用网页登录密码打开 Serein 的浏览器，可以到「设置 → 模型 → 聊天客户端接入 → 复制网关密码」复制给 App。App 登录后同一页的「查看网关密码」可以显示本机已保存的密码，供另一台设备登录。旧设备首次打开嵌入后台时，如提示需要密码，在此退出并用网关密码重新登录一次。每台设备的聊天凭据可以单独撤销（`DELETE /v1/devices/{id}`）。iOS 使用钥匙串，Mac 使用 Electron 安全存储，浏览器使用标签页会话存储。

部署时，`POLARIS_SEREIN_WEB_URL` 填设备能打开的 Serein 网页地址。顾守网关一般带 `/__serein/`，独立部署通常是站点根路径。默认从 `POLARIS_SEREIN_API_URL` 读取条目记忆。如果管理页面与北极星召回服务使用不同的库，可将 `POLARIS_SEREIN_ENTRIES_URL` 指向管理页面的 Serein 后端，并用 `POLARIS_SEREIN_ENTRIES_TOKEN_FILE` 指定该后端的凭据文件。条目导入和逐轮读取都使用这个地址。北极星默认用账号 `aru` 验证网页登录密码，独立部署按实际网页账号设置 `POLARIS_SEREIN_WEB_USER`。同机部署可将 `POLARIS_SEREIN_WEB_INTERNAL_URL` 指向本机 Serein 网关，供北极星校验登录。反向代理需将 `/__serein/polaris-*` 和网页资源路由到 Serein 网关。

已有源码部署时，在 VPS 的北极星源码目录更新 `2.0`。依赖锁文件有变化时先运行 `npm ci`，然后运行 `npm run selfhost:build`，通过原服务管理器重启北极星。沿用原服务的工作目录、状态目录和环境配置。默认端口下可用 `curl -fsS http://127.0.0.1:4785/health` 验证启动。

## 网关日志

在 iPhone 或 Mac 的浏览器打开「北极星服务器地址 + `/logs`」。例如服务器地址为 `https://你的域名/polaris`，日志页就是 `https://你的域名/polaris/logs`。浏览器提示登录时，填写原有网关网页账号（默认 `aru`）和密码。反向代理需将同一前缀下的 `/logs` 转发到北极星服务。

- **召回简报**可切换最近十轮，查看当轮注入的条目记忆、事件记忆、资料和最近对话。
- **完整请求**可查看实际发送的模型请求体、可见回复和工具调用。每次工具续接单列一条。请求头和附件原始数据不写入日志。
- **模型用量**按北京时间查看今天、近七天、本月或累计的调用次数、输入、输出和缓存 token。已知单价且回执完整时显示估算费用。

日志从本版本启用后开始记录。请求正文与召回简报滚动保留七天，用量统计长期保留。日志保存在网关状态目录的 `gateway-logs.sqlite`，恢复聊天备份时仍可查看原来的用量。

## 协作者配置

在房间的「协作者设置」修改设置后，会自动保存到当前连接的服务端。另一台在线设备会收到更新，离线设备在重连时补取。登录前本机已有相同 ID 的协作者时，客户端会用本机改过的设置补齐服务端未配置的字段。已保存的值（包括主动清空的值）会保留。

| 设置页 | 跨设备保存的内容 |
| --- | --- |
| 身份 | 名称、协作者印象、定位、用户称呼、双方头像 |
| 提示词 | 指令原文、消息模板、系统时间、文本替换、语气偏好、常驻或按关键词触发的世界书 |
| 主题 | 房间当前使用的样式、头像显示、背景图片和显示参数 |
| 请求 | 使用原版供应商绑定和引擎设置，保存协作者的线路、模型、采样、上下文与输出上限 |
| 记忆 | 直接打开这个工作区的 Serein 后台 |
| 主动消息 | 每日或间隔规则、创建时的时区、目标对话和提示词。打开规则后由服务端调度 |

「请求」里的「上下文消息数」决定发给模型的对话窗口。步长为设置值的四分之一，四舍五入到整条，最少一条。设为 100 时，前 112 条依次累积，第 113 条到来时移出最早的 25 条，留下 88 条。用户和助手消息各算一条。单条消息很长时，仍受原有的文本大小上限约束。

服务端沿用北极星原版的人设逻辑，优先使用协作者的手写提示词。在顾守的「记忆」页直接打开 Serein「资料 → 条目记忆」，可新增、编辑和删除。北极星每次生成回复时，通过 `POLARIS_SEREIN_API_URL` 读取该实例所有条目的正文，作为协作者记忆放进上下文。关闭跨会话召回后仍然生效。

先更新 Serein 资料库及其网页，再更新北极星。已保存在北极星服务端的旧条目会自动迁入 Serein。迁入失败会重试。Serein 暂时无法读取时，聊天继续，该轮省略条目记忆。

头像和背景原件随设置上传，并纳入服务端备份。客户端离线时会保留待提交的修改。两台设备从同一个旧版本修改时，在「协作者设置」选择使用服务端版本，或重新提交本机改动的字段。

## 供应商和全局设置

在「全局设置 → API / 供应商」编辑线路、模型、协议和 API Key。已登录的设备会自动保存，换设备可使用同一条线路聊天。新请求会读取协作者指定的线路或全局当前线路。支持 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 和 Gemini。自定义线路可以使用公开 HTTPS 接口；内网的 OpenAI Chat Completions 接口需要由部署者在 `POLARIS_MODEL_BASE_URL` 中指定。

工作区还同步摘要和向量检索、图像生成与识别、语音、WebDAV、搜索、工具偏好、任务模式、MCP、伴随连接和触发规则，以及语言、显示、主题、房间背景及字体。全局触发规则等原生功能仍由对应的运行时执行。登录时会补齐尚未设置的项目。离线修改保留在本机，客户端重连时上传。两台设备同时修改同一组设置时，可在「服务器连接」里处理冲突。

常规同步只显示密钥的配置状态，服务端聊天可直接调用保存的模型密钥。在供应商设置里输入新值可以更换密钥，也可以点击「清除服务端 API Key」。如需让本机 WebDAV、MCP、模型测试等功能读取真实凭据，在「全局设置 → 备份与恢复 → 本机功能使用服务端凭据」输入管理员凭据并授权。该设备会把凭据存入本机原有设置；在同一处可以关闭。授权仅对当前登录设备生效。

已有北极星 v1 完整 ZIP 时，选择「从北极星 ZIP 导入全局设置」可以导入运行设置及外观，并保留当前聊天。导入会带上包内已有的服务凭据、被引用的背景图和字体。要同时迁入对话和资料，请使用下方的完整恢复。

## 聊天、断网和版本

客户端在 IndexedDB 写入命令后提交。每次重试沿用相同的操作 ID。设备离线时保留草稿及待办。另一台设备抢先修改同一位置时会显示冲突，可以取回草稿再决定如何发送。登录之后尝试下列操作。

1. 在手机发送消息和一份附件，看到确认后退出。Mac 回前台会补取进度和最终答复。
2. 输入框里的 `/undo` 撤回当前分支的最后一轮，`/fork` 复制当前分支为新对话，`/retry 要求` 将补充要求放进重新生成的上下文。两台设备都从服务端读取操作结果。
3. 用户气泡使用「编辑并重发」，助手气泡使用「编辑」或「重新生成」。通过气泡「更多回答操作」中的分支选择器可以查看旧回复和当时的原声。
4. 显式删除会屏蔽这条消息的所有版本。依赖它的后续回复从可选路径退出。已参与投影的工作区同步撤回 Serein 有效来源。
5. 图片按原件预览，语音用原始音频播放。桌面和 iOS 下载备份使用原生分块写入。普通网页下载使用浏览器文件下载，所需内存随备份大小变化。

业务命令共用 `POST /v1/commands`。支持创建对话、发送、编辑、删除、重试生成、选择分支和停止。命令和回执定义见 [共享协议](../../../shared/protocol/chat.ts)。客户端通过 `GET /v1/events` 获取新游标，重连时使用 `/v1/changes` 和 `/v1/snapshot` 补齐变化。正文接口支持 `branchId`、`limit` 和 `before`。单个任务有状态快照和事件流。事件流传最新进度，历史文字以消息版本为准。

## 语音与记忆

### 新语音

历史语音直接播放迁入的原件。生成新语音时，可在全局语音设置启用 ElevenLabs 官方接口并填写密钥、音色，或给聊天服务配置 `POLARIS_ELEVENLABS_KEY` 并重启。在全局设置原有的「语音」页填写音色和语音模型。部署者也可提供默认的 `POLARIS_ELEVENLABS_VOICE` 和 `POLARIS_ELEVENLABS_MODEL`。完成配置后可以对顾守说「发条语音」，也可以点某条回复下的「生成语音」。Pi 可用的 `send_voice` 工具只需传入要说的话。服务端把合成任务随最终回复提交，保存提供商返回的 MP3，两台已登录的设备可播放同一原件。切回旧分支可以听到旧版本的语音；编辑助手正文后可为新版本另行合成。进程中断后可手动重试，避免自动重复扣费。

### 记忆服务

Pi 在每次生成前读取当前有效分支和人设，使用滑动上下文。一次生成中的工具续写沿用同一份召回。启用自动召回需要配置 `POLARIS_SEREIN_API_URL` 和 `POLARIS_SEREIN_EVIDENCE_URL`。使用 `POLARIS_SEREIN_MCP_URL` 和 `POLARIS_SEREIN_TOKEN` 连接受信任的 MCP 服务，工具按实际 schema 暴露给 Pi。默认提供 `serein_search_library` 和 `serein_open_memory_source`。在 `POLARIS_SEREIN_WRITE_TOOLS` 中按需填写 `write_information_card`、`write_long_term_reference`、`update_long_term_reference`，用逗号分隔。工具箱展示服务端返回的 Serein 目录，标出尚未授权的写入项。中断且结果未知的资料写入会标记为待核对。

已配置 `POLARIS_SEREIN_ENTRIES_URL` 和对应令牌文件时，设置 `POLARIS_SEREIN_NATIVE_TOOLS=1` 可让顾守在本人私聊中调用 `open_serein_tools`，从同一个 Serein 主服务按需加载日记、Scene、偏好等工具。关闭会话的「参与记忆」会禁用这些工具的写入。

已登录设备在原有的 MCP 设置里新增、修改、停用或删除服务，同一工作区的设备会同步这些操作。测试连接和聊天调用均由北极星服务端发起，支持公网 HTTPS 的 Streamable HTTP 和 SSE。请求头按设备权限脱敏；修改目的地址会解除旧凭据的绑定。需要浏览器 OAuth 的服务目前须另外提供可供服务端使用的认证头。

每轮对话读取工作区已启用的服务。协作者的 MCP 设为手动选择时，只提供所选服务的目录入口。打开目录后，Pi 根据远端当时返回的参数直接调用已启用的工具。工具调用使用工作区配置的 MCP 超时。设置 `POLARIS_XHS_MCP_URL`、`POLARIS_LETO_MCP_URL` 可给已有地址使用小红书和 Leto 的专用入口；小红书可通过 `POLARIS_XHS_MCP_CONNECT_URL` 连接本机服务。

共用现有 Serein 时，给北极星主服务和记忆服务都设置 `POLARIS_SEREIN_DATABASE`，填写现有数据库的绝对路径。`POLARIS_SEREIN_CONFIG` 的 `storage.database` 必须指向同一文件。确保这两个服务账号可对这份 SQLite 数据库、索引及其日志执行读写。若 systemd 沙箱原来屏蔽整个 Serein 数据目录，将共享数据库及索引目录列入可写路径，并继续屏蔽 OAuth 数据库和无关目录。原文同步、私聊召回和完整备份随即使用这份库。完整备份在 ZIP 内仍使用 `memory/serein.db`。恢复先校验快照，管理员激活后才写入线上数据库。条目记忆接口也应连接使用同一库的 Serein 实例。

独立部署且按工作区托管记忆时，可以采用随聊天数据一起切换的实例。将其数据库放在活动数据目录 `memory/serein.db`，衍生索引在同一目录，外置资料文件放在 `memory/files/`。设置 `POLARIS_SEREIN_CONFIG`、`POLARIS_SEREIN_PYTHON`、`POLARIS_SEREIN_MODULES`。Python 环境需要已经安装的 Serein、配套资料库 `serein_library` 和 Aru 原文维护适配器 `aru_serein_store`。在同一套服务账号、私有数据目录和环境变量下启动随仓库的伴随服务。

```bash
export PYTHONPATH="$POLARIS_SEREIN_MODULES:$PWD/server/selfhost/ops"
"$POLARIS_SEREIN_PYTHON" -m uvicorn serve_memory:app --host 127.0.0.1 --port 4786 --no-access-log
```

HTTP 根地址指向此端口，MCP 路径为 `/mcp`，原文校验路径为 `/evidence`。服务管理器需设为自动重启（systemd 的 `Restart=always`）。两进程读取同一代次指针后可设置 `POLARIS_MANAGED_MEMORY_RELOAD=1`。Serein 部署环境及其嵌入服务的凭据由部署者独立保管。故障时来源投影保留待办；积压期间暂停使用可能已过期的记忆。

## 全量备份与恢复

在全局设置的备份页点击「下载服务端备份」。可填写独立恢复口令。默认导出会去除工作区保存的凭据。迁移 VPS 时，若需要在新服务端继续使用原密钥，勾选「加密备份中包含已保存的供应商及服务凭据」，输入管理员凭据和至少 12 位的恢复口令。普通文件为 ZIP，加密文件为 `.pbackup`。加密格式使用随机盐、scrypt 和 AES-256-GCM，先完成认证再进行恢复。保管好口令，服务器不会保存它。

归档包含会话及所有保留分支、任务、人设、导入的附属域、原始媒体、已纳管的 Serein 数据库和索引。设备授权、登录密码哈希及部署环境变量独立于备份。新服务器需要安装相同版本的运行环境，并重新配置所需环境变量。仅配置远端 Serein 而没有配套快照时，全量导出会报告缺少记忆快照。

选择「从服务端备份恢复」并上传文件。服务器先写独立目录，校验条目、逐文件摘要、数据库关系和分支父链。切换需要管理员凭据。校验后工作区发生变化时需要重新预检。成功后设备重新登录；上一代目录保留供回退。首次恢复托管记忆也可以在停服的空目录完成。

```bash
# TEMPLATE 是用当前发行版 Store 初始化的空 chat.sqlite
python3 server/selfhost/ops/archive.py restore backup.zip /private/new-generation "$TEMPLATE"
```

原生 Polaris v1 导入包使用 `ops/import_polaris.py 包路径 新目录 TEMPLATE`。由 Aru 转换而来的包追加 `--origin aru`，保留原 Serein 消息身份和已保存的思考内容。如果转换包漏了思考，可同时提供 `--aru-archive 原始备份.polarisarchive`，按会话、消息和回复内容从原始备份补齐。若旧转换包没有携带实际编译的人设，使用 `ops/import_persona.py 原始备份.polarisarchive 新目录` 补入对应协作者的有效人设。附属域随归档保留，结构化服务凭据存入工作区的私有设置，客户端在原有聊天界面处理会话和附件。Aru 房间小游戏和第三方渠道仍由各自的运行时提供。

## 验收命令

```bash
npm run selfhost:typecheck
npm test -- server/selfhost
npm run selfhost:prepare
node tools/selfhost-device-check.mjs
```

设备验收使用两个独立 Chromium 配置文件、真实 HTTP/SSE、独立服务进程和合成模型。可以用 `POLARIS_CHROMIUM` 指定 Chromium 可执行文件。测试包含断网重试、编辑与切分支、音频解码、图片解码、整包下载和全新工作区恢复后续聊。真实模型探针见 [selfhost-live-probe.mjs](../../../tools/selfhost-live-probe.mjs)。

已启用[客户端下载页](../../../tools/client-downloads/README.md)的部署，在北极星服务器地址后打开 `/downloads/`，使用工作区账号登录，即可手动同步并下载最近一次成功构建。页面只在整套校验完成后替换旧包。

Apple 客户端由 [分支工作流](../../../.github/workflows/server-clients.yml) 构建。每次成功运行的 Artifacts 区提供下列三个 Apple 客户端包。

| 产物 | 用途 |
| --- | --- |
| `Polaris-Mac-Apple-Silicon` | M 系列 Mac。解压下载包及其中的 ZIP 即可得到应用。 |
| `Polaris-Mac-Intel` | Intel Mac。两个 Mac 构建都执行临时签名和签名校验，尚未做 Apple 公证。 |
| `Polaris-iOS` | 含模拟器应用和设备版 `Polaris-unsigned.ipa`。安装到实体 iPhone 需要可用于该设备的 Apple 签名与描述文件。 |

试用工作区提供单协作者聊天。导入包里的其他应用域随全量备份保存；房间玩法、第三方渠道和上游本机插件有各自的运行环境。

### 个人微信

在北极星服务环境中设置 `POLARIS_WEIXIN_ROOM` 为目标一对一会话的稳定 ID，设置 `POLARIS_WEIXIN_STATE_DIR` 为服务账号独占的可写目录（权限 0700，位于工作区导出目录之外）。两项都设置后，打开服务地址下的 `/v1/weixin`，用北极星管理页的凭据登录，再用自己的微信扫码。二维码过期后可在同一页面重新领取。

通过微信 ClawBot 发来的文字及微信附带的语音转写会进入该会话，使用相同的 Pi、Serein 私聊召回和消息同步流程。文字回复发回微信。关闭绑定页面或北极星客户端后，VPS 仍然收发消息。绑定凭据、接收游标和待投递消息保存在通道目录中。

### QQ 官方机器人

1. 在 [QQ 开放平台](https://q.qq.com/) 创建机器人，取得 AppID 和 AppSecret。消息接收选 WebSocket，开通单聊消息和群 @机器人消息。如果启用了 IP 白名单，填网关的公网出口 IP。使用测试环境时，按平台要求添加测试成员和测试群。
2. 在北极星的会话列表长按目标会话，选择「指定为 QQ 会话」。机器人每次收到新消息都会读取这个选择。
3. 打开北极星网关地址下的 `/v1/qq`，用网关管理页账号密码登录。填写机器人凭据；使用沙箱时勾选「使用 QQ 开放平台沙箱」。保存后，在状态显示「已连接」后，分别为要使用的私聊或群生成绑定口令。在对应私聊发送口令，或在目标群 @机器人 后发送口令。刷新管理页可以核对已绑定列表、解除绑定。
4. 绑定的私聊和群共享所指定会话的历史。QQ 私聊文字和群 @文字都会进入这个会话，回复发回原来的 QQ 聊天。要让北极星的主动任务同时发到 QQ，在绑定列表点击「主动消息发到这里」，并将任务指向指定的 QQ 会话。主动发送还需 QQ 平台及接收方允许。

机器人凭据保存在网关状态目录的 `qq-bot.json`，仅服务账号可读写。网页不会回显 AppSecret。

# 运行服务端聊天试验

`2.0` 的第一阶段可以用两个设备凭据操作同一份文字对话。手机提交消息后，生成任务由服务端执行。两个设备都能取得同一份最终回复。修改旧消息会保留旧分支；新任务只读新分支的版本链。iOS 和 Mac 的正式聊天页面仍使用上游本地存储。

## 启动

使用 Node 24 LTS。先在空目录中试用，测试用 Serein 也指向独立的数据库。项目根目录执行下列命令。模型密钥可通过进程管理器注入；以下交互示例适用于 Bash。

```bash
npm ci
npm run selfhost:build
export POLARIS_STATE_DIR="$(mktemp -d)"
export POLARIS_ADMIN_TOKEN="$(openssl rand -hex 32)"
read -rsp '模型 API 密钥：' POLARIS_MODEL_API_KEY
echo
export POLARIS_MODEL_API_KEY
npm run selfhost:start
```

服务监听 `127.0.0.1:4785`。再次启动时指定同一个 `POLARIS_STATE_DIR` 即可继续使用原数据。监听端口可用 `POLARIS_PORT` 指定。模型默认为硅基流动 `Pro/deepseek-ai/DeepSeek-V3.2`，地址和模型 ID 可通过 `POLARIS_MODEL_BASE_URL`、`POLARIS_MODEL_ID` 指定。`POLARIS_PERSONA_FILE` 可指向服务端保存的人设文本。

| 可选记忆配置 | 用途 |
| --- | --- |
| `POLARIS_SEREIN_MCP_URL` | Serein 的 Streamable HTTP MCP 地址。Pi 使用目录里实际返回的 schema，直接注册 `serein_search_library` 和 `serein_openMemorySource`。 |
| `POLARIS_SEREIN_API_URL` | Serein HTTP 根地址。每次生成读取一次资料召回。在各次工具续写中复用同一份上下文。 |
| `POLARIS_SEREIN_EVIDENCE_URL` | 原话核验桥的完整 `/evidence` 地址。同时配置 HTTP 根地址时，先向 Serein 召回事件，再用桥验证当前证据。 |
| `POLARIS_SEREIN_TOKEN` | 上述受信入口的 Bearer 凭据。模型端使用直接的 OpenAI 兼容端点，若经过网关，请选择不会再次注入记忆的线路。 |

当前记忆路径只读。试验不会向 Serein 写聊天原文或触发整理。运维日志只记录工具名、阶段和错误码。数据库内含聊天正文，数据目录仅供运行服务的系统账号访问。

## 两个设备怎样使用

1. 管理端用 `Authorization: Bearer <POLARIS_ADMIN_TOKEN>` 调用 `POST /v1/pair-codes`。每台设备分别领取一个码，五分钟内有效，只能兑换一次。
2. 客户端用 `POST /v1/pair` 提交 `{"code":"…"}`，保存返回的 `deviceId`、`token`、`epoch`。业务请求都以该设备的 token 作 Bearer 鉴权。管理员可用 `DELETE /v1/devices/{id}` 撤销单台设备。
3. 向 `POST /v1/commands` 提交下表中的命令。每次提交生成唯一 `opId`，网络超时用原请求重试。回执里的 `branchId` 和 `head` 是服务器确认的位置。
4. 发送回执带 `runId`。用 `GET /v1/runs/{id}` 获取结果状态。另一台设备可通过 `GET /v1/snapshot`、`GET /v1/changes?epoch=…&after=…` 找到变化的会话，再读 `GET /v1/conversations/{id}/messages`。读取旧分支时追加 `?branchId=…`。

所有命令共有 `epoch`、`opId`、`conversationId`、`type`。创建会话后，每次修改带上所见的 `branchId`、`expectedHead`，空会话的尾部为 JSON 的 `null`。

| type | payload | 效果 |
| --- | --- | --- |
| `conversation.create` | 省略 | 使用客户端生成的会话 ID 创建空分支。 |
| `message.send` | `{"messageId":"…","text":"你好"}` | 同一事务内写消息并排入生成任务。 |
| `message.edit` | `{"versionId":"…","text":"修订后的文字","generate":true}` | 保留逻辑消息 ID，从旧位置建立新分支。只保存设为 false，编辑助手消息也设为 false。 |
| `branch.select` | `{"branchId":"要切回的分支"}` | 选回保留的分支及其后续消息。 |

如果另一台设备已经修改了尾部，命令返回 HTTP 409 及当前分支位置。同一操作重试返回第一次的回执。重启时继续处理已排队的任务；已经调用供应商但中断的任务，在三分钟租期过后标记为失败，避免重复调用计费。当前增量返回需要重读的会话 ID，消息接口会返回所选分支全文，适用于小规模测试。大历史分页、原生客户端同步、资料来源写回、媒体和全量备份均在后续阶段。

## 验证

```bash
npm run selfhost:typecheck
npm test -- server/selfhost
```

本地集成测试在 HTTP 上模拟供应商和 MCP，覆盖流式工具参数分片、两次工具调用、续写、配对、撤销、重放、并发编辑与迟到回复。VPS 实测另用全新的 SQLite 库、测试卡和已安装的 Serein 资料模块；两名模拟设备分别发送和修改旧消息，检查 Pi 发给真实 DeepSeek 的每次请求。验收条件是模型先搜索、再用返回的 ID 打开原文，答出卡中的校验词，修改后的请求只包含新版文字，每个请求都只出现一份召回上下文。

要复跑真实模型实验，先在独立 Serein 测试库建一张标题为「冰川测试台账」的信息卡，正文写「通过验收时应读出的校验词是 CITRINE-482。」。设置 `POLARIS_TEST_SEREIN_URL` 为这个测试库的 HTTP 根地址，并设置模型密钥，然后运行下列命令。探针会产生真实模型调用；它在内存中配对两个设备、记录断言所需的标记和计数，退出后释放试验会话。

```bash
npm run selfhost:build
node tools/selfhost-live-probe.mjs
```

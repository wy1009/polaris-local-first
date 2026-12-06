# leto wake bridge

Leto 的唤醒流接入 Polaris。每条 Leto wake 变成 Polaris 里一个 agent 回合，
落在被指定为「Leto 会话」的那个房间里。

## 链路

```
Leto (https://leto.sarl, SSE, lmt_ 机器令牌)
  ↓
leto.mjs  ── bridge.mjs: 订阅、排队、去重、补投
  ↓  deliverToPolaris()
POST https://<polaris>/v1/wake   { text, eventId }   Bearer POLARIS_WAKE_TOKEN
  ↓
Polaris wake.ts → store.command({type:'message.send'}) → agent 回合
```

旧的 Aru 通道（`http://127.0.0.1:8787` + `sealWakeEvent` + `/run/nian-aru-receipt.sock`
回执轮询）已不再使用。

## Polaris 侧要求

1. 有一个会话被指定为 Leto 会话（web 端会话菜单 →「指定为…」→「Leto 会话」）。
   没指定时 `/v1/wake` 返回 `409 wake_room_unavailable`。
2. `POLARIS_WAKE_TOKEN` 已配置（`/etc/polaris-trial/*.env`），未配置返回 `503 wake_not_configured`。
3. 目标会话正在跑回合时返回 `409 wake_room_busy`，leto 会按上游重试逻辑重投。

## 环境变量

| 变量 | 说明 |
| --- | --- |
| `LETO_BASE_URL` | Leto 服务地址，默认 `https://leto.sarl` |
| `LETO_MACHINE_TOKEN` | Leto「我的 Agent」机器令牌（`lmt_` 开头） |
| `POLARIS_WAKE_URL` | Polaris 根地址，默认 `https://39.106.148.66` |
| `POLARIS_WAKE_TOKEN` | Polaris `/v1/wake` 机器令牌，与北极星侧必须一致 |

## 部署（VPS）

```sh
install -m 0644 leto.mjs bridge.mjs transport.mjs /opt/leto-wake-bridge/
install -m 0600 /etc/leto-wake-bridge.env   # 写入上述变量
systemctl restart leto-wake-bridge
journalctl -u leto-wake-bridge -f
```

## 上游

`bridge.mjs` 来自 https://github.com/oliscatt/leto-wake-bridge（Copyright 2026 Olivia，
Apache License 2.0），仅改动 deliver 的注入点由 `./leto.mjs` 提供。
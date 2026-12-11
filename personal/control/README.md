# Faye 工作台（服务端与网页）

在手机上查看、接管并继续这台电脑上已有的 Claude / Codex 会话。由 `../portable/launch.mjs` 启动，监听 `127.0.0.1:8794`，公网经 Cloudflare Tunnel + Access 访问。打包与启动见 [portable/README.md](../portable/README.md)。

## 模块

| 文件 | 作用 |
|---|---|
| `server.mjs` | HTTP / SSE 网关：目录快照、历史分页、接入、控制租约、发送 / 停止 / 审批、推送订阅、静态网页 |
| `discovery.mjs` | 只读扫描本机 Claude `projects` 和 Codex `sessions` 下的 JSONL，聚合电脑 → 项目 → 会话 |
| `native-control.mjs` | 在发现的会话上叠加「接入」状态；发起轮次、审批、停止；处理手机发来的图片 |
| `providers/claude.mjs` `providers/codex.mjs` | 用 Claude Agent SDK 恢复原 sessionId、用 Codex app-server 恢复原 threadId，执行一轮 |
| `registry.mjs` | SQLite：全局会话 ID、控制租约、请求去重 |
| `access.mjs` | 校验 Cloudflare Access JWT、浏览器会话 cookie 与 CSRF |
| `push.mjs` | 网页推送（VAPID + aes128gcm，纯 node:crypto），订阅存在同一个 SQLite |
| `public/` | 网页（`app.js`、`index.html`、`style.css`、`faye.css`、`sw.js`、图标与字体） |

## 目录与标识

```text
电脑（持久 ID）
  └─ 项目（持久 ID、规范化目录）
       └─ 全局会话 ID
            ├─ provider：Claude / Codex
            ├─ 原生 session / thread ID
            ├─ 工作目录、状态、历史、待处理审批
            └─ 当前控制端、租约到期时间
```

全局会话 ID 与原生 ID 的映射持久保存，原生记录更名、网关重启都不会重新生成。同一原生会话出现重复归属时禁止控制。

## 接入、控制与发送

- **接入**：`POST /api/control/sessions/:id/claim` 只接受 `requestId`、`expectedEpoch`、`externalReleased: true`，不接受浏览器提供的路径或原生 ID。网页上的「原任务已停止，接入」按钮就是这份确认。
- **控制租约**：每个会话同一时间只有一个浏览器持有 60 秒租约，页面每 15 秒续租；可接管时打开会话或发送前会自动获取。发送、停止、审批在真正派发前再次校验租约和执行器代次。
- **请求去重**：每个写请求带独立 `requestId`。回执丢失记为 `unknown`，相同 `requestId` 只返回原结果，不会重发；网页会自动读取历史核对。
- **图片**：每次最多 4 张，客户端压缩为 ≤1600px JPEG。服务端校验类型和大小后写入本轮专用临时目录：Claude 收到 base64 图片块，Codex 收到 `localImage` 路径。轮次结束即删除。
- **权限**：Claude 可选默认 / 计划 / 编辑；Codex 支持只读按需审批、只读不升级、项目写入三种模式。扩展权限与交互问卷明确拒绝。
- **停止**：只能停止由 Faye 启动、当前进程持有的轮次。
- **中途插入**：Faye 发起的轮次运行时，发送按钮变为「插入」，文字会加入当前这一轮（Claude 通过 SDK 的流式输入，Codex 通过 `turn/steer`），不会另起一轮；暂不支持图片。消息若在模型最后一次输出之后才到，Claude 会接着回答它，Faye 等这次回答结束才算本轮完成。

网页通过 SSE 接收目录和会话事件；本机 JSONL 变化经 fs.watch 推送。断线、切回前台或重新连接时自动重读状态与历史。

## 手机推送

只针对 Faye 自己发起的轮次：完成（附回复开头摘要）、失败、需要审批时推送，你停止的轮次不推送。订阅只接受 Apple / Google / Mozilla / Microsoft 的推送服务地址，服务返回 404 / 410 时自动删除订阅。iPhone 需要从主屏幕打开 Faye 才能开启。

## Codex 出口代理

某些网络下即使全局 VPN 已连接，Windows 仍会抢先采用本地运营商的 DNS 结果（可能被污染），IPv6 也可能绕过只承载 IPv4 的 VPN，Codex 因此报 `workspace routing discovery timed out`。可在配置里加上（DNS 填 VPN 提供的服务器）：

```json
"codexProxy": { "enabled": true, "port": 8795, "dnsServers": ["10.0.0.53"] }
```

Faye 启动时会在 `127.0.0.1:8795` 起一个只本机可用的代理（`egress-proxy.mjs`）：用指定 DNS 解析、只走 IPv4、只放行 80/443。只有 Faye 发起的 Codex 轮次通过它（`HTTPS_PROXY` 等），Claude 不受影响。指定 DNS 不可达时自动改用系统解析。

## 认证

`access.mjs` 在每个公网请求上校验 Access JWT 的签名、issuer、audience、邮箱和期限；HttpOnly / SameSite cookie 只绑定控制端和 CSRF。写请求额外校验 Origin 和 CSRF。只有精确 localhost Host 且来自环回地址的请求才可走本机入口。

## 测试

```powershell
npm run test:control          # 单元与契约测试（合成 JWT、临时 SQLite、假执行器）
npm run test:conversation-ui  # 390 / 360 / 1440 宽度的会话浏览冒烟（headless Edge）
npm run test:native-mobile    # 接入 → 发送 → 审批 → 停止全流程（合成 provider）
```

测试都不调用真实模型。

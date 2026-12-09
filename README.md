# Faye

Continue the **Claude Code** and **Codex** sessions that already live on your Windows PC — from your phone.

Faye runs next to your existing tools. It discovers the sessions on the PC (`~/.claude/projects`, `~/.codex/sessions`), shows them as *computer → project → session*, and lets you pick one up from a phone browser: read the history, send the next message (with photos), approve tool calls, stop a turn, and get a push notification when it finishes. The conversation stays the same native Claude session / Codex thread, so you can go back to the PC and carry on there.

中文说明见下方。

## Features

- **Auto-discovery** of existing Claude Code and Codex sessions; no per-project setup.
- **Resume the same session**: Claude through the Claude Agent SDK (`resume`), Codex through `codex app-server` (`thread/resume`).
- **Phone-first UI** (installable as a home-screen web app): live streaming, Markdown with tables and code blocks (copy / fold), image attachments, readable run status, one-tap attach.
- **Hand-over between phone and PC**: the session stays with the phone until you type a prompt on the PC; then the phone takes it back with one tap.
- **Permission modes** per turn: default / plan / accept edits / full auto (clearly marked).
- **Web Push** (VAPID, pure `node:crypto`) only for turns started from Faye.
- **Safety**: single-controller leases, request de-duplication (an unknown receipt is never re-sent), a full-auto turn keeps running after the phone leaves and is stopped explicitly.
- Optional local **egress proxy** for Codex on networks where DNS/IPv6 leak around a VPN.

## Requirements

- Windows 10/11, Node.js 24+, Git for Windows (Git Bash, for Claude Code).
- Claude Code and/or Codex already signed in on the same Windows user.

## Quick start

```powershell
git clone https://github.com/<you>/faye.git
cd faye
.\Setup.cmd   # installs pinned dependencies into artifacts/ and enables session control
.\Start.cmd   # opens http://127.0.0.1:8794
```

`Setup.cmd` builds an isolated runtime under `artifacts/runtime/` and never touches your Claude/Codex credentials. Configuration lives in `%LOCALAPPDATA%\PersonalAgentWork\native-discovery\config.json`.

## Reaching it from your phone (safely)

Faye listens on `127.0.0.1` only. **Do not port-forward it.** The intended setup is:

1. A [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) from the PC to a hostname you own.
2. A [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/policies/access/) application in front of it that allows only you.
3. In `config.json`, set `publicOrigin` and `access: { issuer, audience, email }`. Faye then verifies the Access JWT (signature, issuer, audience, email, expiry) on every public request, plus Origin and CSRF on writes.

`personal/portable/KEEPALIVE.md` describes a small supervisor that restarts the workbench and the tunnel after a reboot.

## Project layout

| Path | What it is |
|---|---|
| `personal/control/` | Server (`server.mjs`), discovery, native control, providers, Access check, push, egress proxy, and the web UI in `public/` |
| `personal/portable/` | Setup / Start, runtime builder, config validation, keepalive supervisor |
| `personal/control/tests/` | Unit, contract and headless-browser smoke tests (no real model calls) |

See [`personal/control/README.md`](personal/control/README.md) for the design (identities, attach / lease / send, push, auth).

## Tests

```powershell
npm install
npm test                      # unit + contract tests
npm run test:conversation-ui  # headless Edge smoke test of the conversation view
npm run test:native-mobile    # attach → send → approve → stop, with a synthetic provider
```

## Background image

No background picture is included. Drop your own JPEG at `personal/control/public/assets/backdrop.jpg` before running `Setup.cmd` if you want one (only use an image you have the rights to).

---

## 中文说明

Faye 让你在手机上接着用电脑里已有的 Claude Code / Codex 会话：自动发现本机会话，按「电脑 → 项目 → 会话」浏览，在手机上查看历史、继续发消息（可带图片）、审批、停止，并在 Faye 发起的轮次完成时收到推送。续聊的是同一个原生会话，回到电脑也能接着用。

- 运行环境：Windows 10/11、Node.js 24+、Git for Windows；Claude Code / Codex 已在同一 Windows 用户下登录。
- 安装：`Setup.cmd`；启动：`Start.cmd`，打开 `http://127.0.0.1:8794`。
- 手机访问：只监听本机，请用 Cloudflare Tunnel + Access（只允许本人）暴露，并在配置中填写 `publicOrigin` 与 `access`。**不要直接做端口转发。**
- 背景图不随仓库提供，可自行放置 `personal/control/public/assets/backdrop.jpg`。

## License

MIT. Fonts are under the SIL Open Font License (see `personal/control/public/assets/`).

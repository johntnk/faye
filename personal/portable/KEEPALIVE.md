# 本机工作台和隧道恢复

`keepalive-launch.mjs CONFIG.json` 在当前 Windows 用户下启动隐藏的监督进程。
`keepalive.mjs` 只监听 `127.0.0.1`，每五秒检查已配置的服务。健康的既有
工作台会被直接复用；存活但暂时离线的 cloudflared 会自行重连。只有进程已退出
且端口空闲时才重启，失败时逐步退避至一分钟。不会终止占用端口的其他进程，
也不会为了恢复访问而中断工作台中的执行轮次。

配置和日志放在被 Git 忽略的 `personal/private/` 中。配置包含：

- `port`：监督进程的回环健康端口。
- `stateDirectory`：独立的锁文件和监督日志目录。
- `services`：按依赖顺序排列的工作台与隧道配置。每项包含 `name`、`port`、
  `healthUrl`、`executable`、`stdout`、`stderr` 和 `processFile`。
- 工作台使用 `runtimePointer` 指向源码安装的 `current.json`，从中读取当前
  运行包；`healthMode` 为 `single-owner-control`；`processFile` 指向工作台
  数据目录的 `running.lock`，由工作台自身管理。
- 隧道通过 `args` 和 `cwd` 指定命令，只传 `--token-file` 私有文件路径。
  `writeProcessFile: true` 记录其 PID；`dependsOn` 指向工作台名称。

在用户 Startup 目录创建隐藏的 VBS 启动项，调用
`node keepalive-launch.mjs CONFIG.json`，即可在登录 Windows 后恢复服务。
退出监督进程不会停止工作台或隧道。维护时应先移除该启动项并停止监督进程，
然后确认没有活动执行轮次，再停止工作台。

公网入口仍需在实际工作台配置中设置 `publicOrigin` 和
`access: { issuer, audience, email }`，并在 Cloudflare Access 配置对应的本人策略。
监督进程不会创建或放宽认证规则。运行隧道所需的二进制应来自官方发布，并验证
发布摘要后再启用。电脑关机、休眠或断网期间，本机工作台不能远程访问。

验证：`node --test personal/portable/keepalive.test.mjs`。

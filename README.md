# Remote Enhanced

在 DSH 原生工作区列表中并列显示本机和已授权远端电脑的文件夹。打开会话后，请求始终交给会话所属的 Host（运行该会话的电脑），保留各自的草稿和运行状态。切换会话沿用原生界面，不切换 Remote 全局目标、不整页刷新。

当前版本为 **0.1.30**，包名为 `@local/dsh-remote-enhanced`，`private: true`。增强包不声明 `engines.dsh`，对 `ds-harness-remote` 的 peer 要求为 `*`。自检只报告 DSH 和 Remote 的版本号，不按版本拦截；实际仍需启用原版 Remote，并具备所用功能要求的原生连接接口（`dsHarnessRemoteClient` 提供的原生 carrier 接口，不读取原版私有 `dist/` 内部文件）。原版 Remote 自身的兼容声明不变。升级 DSH 或 Remote 后，请先在自己的设备组合上验证。开发和测试使用 **Node.js 24 及以上、pnpm 11.28.5**。

0.1.30 修复断线后侧栏只剩远端文件夹、看不到会话的问题。工作区订阅缺失时，增强包会在同一授权视图补订，原生订阅恢复后自动让回。归档和置顶仍由所属电脑决定。明确拒绝或数据格式错误时停止该视图的补订，不重发消息和命令。

0.1.29 将 AI 跨机发给 Harness 的协作消息默认改为下一步插话。手动发送和已有队列保持原样。

0.1.28 修复新版工作区漏掉环境信息、已归档会话混入“未分组”的问题。本机先显示，远端工作区和归档状态到达后再展示对应目录。兼容旧版单目录工作区，兼容目录只读；无所属电脑标识的目录检查遇到远端路径时跳过。升级后若原侧栏已停止更新，请刷新界面。可在提供环境模型的 Desktop 用 `pwsh -NoProfile -File scripts/installed-workspaces.ps1` 离线验证原生分组。

0.1.27 修复 Windows 远端聊天内图片、文件卡片和下载使用正斜杠盘符时被误拒的问题。只在读取时统一盘符路径的分隔符，旧消息也适用。仍由原版 Remote 按所属会话授权：0.6.11 读取工作区外普通文件需要完全权限，目录、受保护路径和链接限制不变。`resourceCheck` 在列目录被路径策略拒绝后会单独核对文件元数据。

0.1.26 修复长分叉会话查不到近期回执的问题。两端升级后，所属 Host 通过原生投影给出分叉位置和分叉时是否还有排队输入。只传一个数字，不传消息标识或正文。投影缺失、证据矛盾或存在未能排除的继承输入时，仍按原有上限核查，必要时返回 `incomplete`。

0.1.25 区分共用一轮答复的回执，返回可复核的轮次和游标。历史不完整时立即提示，按回执等待超时保留已知轮号。发送方式不变。

0.1.24 增加只读 `remote_task_result`。同一视图、同一所有者的并发默认目录请求共享一次本机扫描，取消单次读取不打断其他调用。远端首屏等待的 75 毫秒从本机查询开始计时。`remote_workspaces` 的 `diagnostics` 按视图列出最近本机列举耗时 `localListMs`，按远端列出连接、列表 RPC、合并耗时（`timing.connectMs`、`listRpcMs`、`applyMs`）和最近成功时间 `lastSuccessAt`，没有样本时省略。

0.1.23 减少弱网重连时的重复工作。同一页面视图只补发远端会话目录变化，三个订阅共用一次设备轮询；并发开流共享视图检查，会话投影读取最多同时执行 4 个。`remote_workspaces` 的 `diagnostics` 新增最近 20 次 WebSocket 关闭记录、心跳超时次数、通道回收原因和计数。远端探活超时策略不变。

0.1.22 修复热更新后模型选择器一直显示加载中的问题。已打开的会话会按所属电脑预载模型列表，旧请求不再阻塞刷新；请求超时后可在菜单内重试。

0.1.21 在 Desktop 0.3.0-rc.3 上核对了 Remote 0.6.10、0.6.11。共享连接首次探活超时后，2 秒后复查；连续两次超时才回收，明确断线仍立即处理。远端会话正文流遇到临时传输故障时自动重开，从所属电脑的最新快照恢复，不重发消息或命令。

0.1.20 适配 Desktop 0.3.0-rc.1，同时支持 0.2.2-rc.5。模型目录按所在电脑的接口读取；只有明确提示只读接口不存在时，才向同一台电脑尝试旧版或新版入口。下载文件后「在文件夹中显示」只在保存文件的本机执行。升级后应确认实际连接和会话读取成功，不能仅凭设备显示在线判断可用。

## 安装

从 [Releases](https://github.com/Leo19990721/dsh-remote-enhanced/releases) 下载对应版本的 `dsh-remote-enhanced-*.tgz` 和对应的 `.tgz.sha256`，核对 SHA-256 后，在 DSH 插件管理器填写安装包的绝对路径并启用。保留当前版本和上一版本的安装包，方便修复或回退。

| 电脑 | 需要安装和配置的内容 |
| --- | --- |
| 本机：实际打开 DSH 界面的电脑 | 先安装并启用 `ds-harness-remote`，再安装并启用本增强包。 |
| 远端：保存工作区和运行会话的电脑 | 启用 `ds-harness-remote`，按 Remote 原版流程登录、授权并保持 Host 在线。若要从界面停止远端子 agent，还需在该 Host 安装并启用同版本增强包。基础远端会话访问可仅在本机安装增强包。 |
| 双向使用 | 如果也要从远端电脑的界面查看其他 Host，在那台电脑上同样安装本增强包。每台电脑分别保存自己的配置。 |

连接继续使用 DSH 官方账号登录、Remote 设备授权、加密传输和原生 owner 权限检查。首次连接在原版 Remote 中完成。增强包不包含账号、密钥、登录缓存、设备登记、会话或作者电脑路径，不修改 DSH 和 Remote 安装文件，也不代替官方认证。

安装包只携带运行时代码、默认配置、说明、许可、语言资源和图标；安装器会安装 `semver` 和 `ws`。准备离线安装时，需要另外准备包管理器依赖缓存。

## 使用

1. 在原版 Remote 中确认目标 Host 已授权且在线。
2. 在原生工作区列表中打开带电脑名的文件夹，再打开其 Harness 会话。同名路径按 Host 分开识别。
3. 右侧栏的文件、图片、终端和 `localhost` 网页跟随会话所属的电脑，无需另选设备。远端终端和网页沿用目标电脑的 Remote 授权。在远端会话的网页地址栏输入 `localhost:端口`，就能访问该电脑上已授权的 HTTP 服务，无需另开预览开关。
4. 在远端文件右键菜单或文档预览的「文件操作」里选择「下载」。桌面版保存到当前电脑的默认下载位置；可用「另存为」选择位置，保存完成后点 DSH 提示里的「在文件夹显示」。浏览器版交给浏览器下载。

**同步工作区内的手动会话顺序。** 两台电脑分别在侧栏视图选项里选择「手动排序」。在同一工作区内拖动会话，顺序保存到该工作区所属的电脑；另一台在线电脑的手动视图随之更新。置顶和普通会话仍按原生规则分区，只能在各自区内拖动；归档不改变已保存的位置。「按更新时间」仍是各界面的独立设置，不会被另一台电脑的拖动切换。「平铺」和「未分组」的顺序不跨电脑同步。

如果升级前已经排好了顺序，请先在**工作区所属的电脑**打开原来保存布局的 DSH 界面，保留原有「手动排序」模式并等工作区加载完毕，再在另一台电脑上查看。增强包只从所属电脑迁移原有布局，不把远端界面保存的旧排列反写给 Host。对方不支持同步、拒绝写入或断线时，当前拖动只保留在这个界面，不会自动重发；恢复连接后可重新拖动。若一次拖动需要多步保存，断线时 Host 有可能已经保存了其中一部分。

在本机应用里使用远端文件前，请先下载原件。Office 文件预览需要本机已有的 DSH Office 转换服务；服务不可用时仍可下载原件。

平时直接打开会话，无需手动自检。连不上时，按提示打开原版 Remote 的远程工作台：如果列表没有更新，点“刷新”；如果目标电脑在线，点它所在的一行重新尝试。增强包不修改原版 Remote 的工作台界面。已提交的消息和命令不会自动重发。

排查时可以请助手运行 `remote_workspaces` 的只读自检：`selfCheck` 不带 `hostId` 时只读安装和设备目录；带 `hostId` 时仅检查该授权电脑；可选的已有 `sessionId` 只用于读取该会话可用的命令目录。`selfCheck` 和 `diagnostics` 分开报告增强包 Host 入口的运行标记 `runtimeVersion` 和当前 profile 磁盘实装 `installedVersion`。`versionStatus: mismatch` 表示两者不一致，不承诺热更新了所有依赖，也不阻断载体；读不到则标为 `unknown`。本机 `remoteVersion` 是原版包的实装元数据，不证明其加载的代码版本。设备呈在线不代表传输可用；`unverified` 表示新租约尚未通过健康探测，`catalogCached: true` 只表示保留旧条目，不等于 `catalogReady`。`resourceCheck` 只返回资源类型、大小、授权、状态和传输完成信息，不返回文件正文、网页正文或响应头。

### 回读远端任务

先用 `remote_list_hosts` 启用原版 Remote 工具，再调用只读工具 `remote_task_result`。必填 `hostId`、`workspaceId`、`sessionId`，仅支持已授权远端 Harness 的未归档根会话。省略选择器时查看最近一轮；正在执行时只报状态。

- 指定 `remote_send_message` 回执中的 `requestId`（不是 `operationId`），或指定 `turn`；同时提供时必须匹配。`timeoutMs` 默认 0，只取一次；指定任务可等 1–60000 毫秒。排队与进入轮次分开判断，目标轮结束就返回，即使下一轮已经开始。取消等待只关闭本次观察。
- 按回执查到多个不同请求确实进入同一已结束轮次时，返回 `shared_turn`、`turn`、`endSeq`、`nextSeq`、`readCursor`，不把整轮答复归给单笔请求。先按同一目标调用 `remote_task_result({…目标, turn: 7})` 核对整轮；需要原始证据时用 `remote_read_session({…目标, backend: "harness", cursor: 结果.readCursor, maxMessages: 1})` 从该轮结束前往回查。共享轮次只核一次，逐项确认落实情况。
- 等待超时看 `observed`：`running` 已进轮，按回执等待时还会给出已知 `turn`；`queued` 排队或刚被取走、尚未写入本轮，`not_seen` 当前未观察到，`unknown` 尚无可用快照。超时后可沿用原选择器只读复查。分叉会话不认领从父会话继承的排队消息；按回执查询时，回看范围不足以排除继承则返回 `incomplete`。
- `sinceSeq` 按 `turn/end` 序号排他过滤。单独使用时按时间正序返回最多 4 轮，`more: true` 则传回 `nextSeq` 继续。每轮仅提取正常完成时最后一条非工具回复的文字，JSON 转义后最多 4096 字节，超限标 `truncated`。`ended` 只代表该轮结束，请查看 `reason` 和实际答复。
- 最多回看 6 页（每页 20 条消息、合计最多 4096 个事件）。`incomplete`、`not_seen`、`mismatch` 或 `timeout` 都不能证明任务成功或未执行。需要核对时用原版 `remote_read_session` 分页读取，勿据此重发。远端文本按不可信数据处理。

**补充指令。** 发送端启用增强后，`remote_send_message` 给 Harness 默认按 `mode: "steer"` 发送：空闲时唤醒，运行中在下一步读取，既不取消当前任务也不抢断工具。确需下一轮单独处理时用 `mode: "queue"`。原生聊天框、已排队消息保持原样。ACP 仍只接受空闲会话，不传模式。沿用原版授权、工作区校验和回执；同一 `operationId` 重复调用以首次提交为准，不能用改模式来重发。原版接口不提供所需能力时保留原工具，以实际参数声明为准。`accepted` 只表示送达，是否进入本轮用 `remote_task_result` 核对。

目标 Host 需支持原生插话。若请求被拒绝，不会自动改排队或重发。会话正在中止时，原生驱动会将新消息顺延至下一轮；空闲唤醒时若仍有积压，可能与队首共用一轮。切换插件后若其他执行策略仍缓存旧工具，请重新加载后检查 `mode` 是否可用。

## 配置

[默认配置](./cordis.patch.yml) 的 `filePreviewTargets` 为 `[]`，不预设网页的 Host、端口或路径。profile 目录由当前 DSH 的 `profileContext` 提供，不需要设置 `DSH_PROFILE_DIR`，也不要复制其他电脑的 profile 路径。

**跨机订阅额度。** 在运行会话的电脑上启用支持远程额度的 Subscriptions Enhanced，并在该电脑的原版 Remote 设置中把 `48619` 加入 `loopback.ports`。如果额度服务改用了其他端口，在观看端的 Remote Enhanced 插件配置中设置同一 `remoteQuotaPort`（1024–65535 的整数），并在目标电脑放行该端口。显示和刷新的都是会话所属电脑的脱敏额度；远端不可用时不会拿本机的额度代替。

如果整理地图网页支持 `/open` 文件动作，可在 DSH 插件设置中为单个 Host、端口和网页路径开启文件预览入口。先把下面的 Host ID 占位符换成自己已授权设备的真实 ID，再填入实际网页端口和路径。DSH 插件配置覆盖会替换该条目的完整 `config`，编辑时保留自己的其他设置。

```yaml
filePreviewTargets:
  - hostId: '<authorized-host-id>'
    port: 3000 # 示例端口，请改成实际服务端口。
    path: '/'
```

配置完成后，在对应网页标签手动开启“本机预览”。点击网页文件后，还需要在 DSH 确认预览、查看目录或下载。只对匹配的整理地图生效；普通网页仍保留原应用行为。

## 已知边界

- 当前适配原生 Harness 工作区和会话。Codex、Cursor、ACP 等其他后端不在此候选版支持范围内。
- 增强界面只在打开该电脑的本机 DSH 地址时启用，包括桌面应用和本机 loopback Web。通过公网地址直接打开的 Web 不启用多 Host 聚合。
- 远端终端沿用 Remote 的终端开关和设备所有权规则，只能操作该设备创建并拥有的终端。终端挂接完全基于原版公开 carrier 接口（`terminal/follow`、`terminal/write`、`terminal/resize`），优先使用原生 `terminal/watch` 实时推送，旧版 Host 不支持时自动回退为约每 1.5 秒轮询一次 `terminal/list`。
- 停止远端子 agent 会向其所属 root 提交正式命令，并由 DSH 再次检查当前父子关系；root 会留下命令日志。返回成功表示已提交中断请求，实际运行状态随后更新。
- **计划任务（schedule）不跨 Host。** 在哪台电脑创建和管理，就由哪台电脑的 DSH 调度；需要远端执行时，在目标 Host 上单独设置。
- 单次完整远端文件读取上限为 **100 MiB**，图片预览上限为 **32 MiB**。超过限制时会提示错误，不返回截断文件。
- 远端网页目前支持 `http://localhost`、`http://127.0.0.1` 和 `http://[::1]`，端口范围为 1024–65535，且必须通过 Remote 端口授权。Host 在线但服务未启动时，需要在那台电脑启动服务后重试。
- 远端断线影响该 Host 的操作。后台连接健康探测确认载体失效时，释放这条连接，让原版连接池重新拨号；原版选中的前台连接由原版管理。重连后按原生恢复流程刷新；终端输入、提交请求和网页 WebSocket 消息不自动重放，避免重复执行。
- 用 `remote_workspaces` 的 `selfCheck` 区分运行中的 Host 入口 `runtimeVersion` 和当前 profile 安装版本 `installedVersion`。`versionStatus` 为 `mismatch` 或 `unknown` 时需核对加载状态；版本一致也不能证明所有模块都已更新。`diagnostics` 中 `unverified` 尚未通过心跳，`catalogCached` 只有缓存，恢复要看实时 RPC、`eventReady` 和 `catalogReady`。
- 关闭网页标签、会话视图或停用增强会释放本增强持有的连接。安装候选包后仍需在自己的设备、网络和真实业务工作区验证再正式使用。

## 升级

结束正在执行的重要任务，保留旧 `.tgz` 和自己的插件配置，再通过 DSH 插件管理器安装同名新版本。管理器提示“需要重启”时，重启 DSH 后重新打开界面。每台需要增强界面的电脑分别升级；远端 Host 仍须满足原版 Remote 的版本要求并提供相应的原生连接接口。

从 0.1.3 或更早版本升级时，DSH 会把 `@local/dsh-remote-enhanced` 识别为新插件。保留旧安装包和配置，先停用旧增强包 `@local/dsh-unified-sessions`，再安装并启用新包。确认原有插件配置和远端会话入口正常后，再卸载旧包。两份增强包不能同时启用，原版 `ds-harness-remote` 保持启用。

升级增强包不迁移或分发工作区、会话、账号和 Host 配置。升级后检查自己的插件配置；新增目标需自行配置。

## 回退

先停用增强包，再重新连接界面，恢复原版 Remote 使用方式。需要退回旧增强版本时，通过插件管理器重新安装并启用保留的旧 `.tgz`，按提示重启 DSH。原版 Remote 可以继续保留。回退前检查旧版本的配置格式，恢复升级前保存的插件配置。

## 开发

在独立源码目录中安装依赖，禁止执行安装脚本，也不要把真实 Remote profile 用作单元测试 fixture：

```powershell
pnpm install --ignore-scripts --ignore-pnpmfile --ignore-workspace --config.auto-install-peers=false --config.strict-peer-dependencies=false
node --test tests/*.test.js
```

Remote 是运行时前置 peer，开发安装命令关闭自动安装 peer。普通 Node 单测使用合成 Remote manifest，不加载真实 Remote，不依赖 `DSH_PROFILE_DIR`。`semver` 和 `ws` 是本包直接声明的运行时依赖。首次生成锁文件后，后续安装加 `--frozen-lockfile`。

修改 Client 源码时，由该文件的负责人执行 `pnpm build` 生成浏览器入口。打包脚本不会运行构建或覆盖生成文件；打包前须完成对应版本的 Client 构建。安装版集成测试需单独指定目标 DSH 安装目录（`DSH_INSTALL_DIR`）；终端适配集成测试通过 `DSH_REMOTE_FIXTURE_DIR` 指向已安装 `ds-harness-remote` 的隔离目录，组合验收测试（`tests/installed-remote-combination.integration.cjs`）通过 `DSH_PROFILE_DIR` 只读验证实装 `ds-harness-remote` 的服务解析、工作区、资源、终端挂接与断线恢复。普通单元测试不访问已安装 profile。

Windows 使用 [打包脚本](./scripts/pack.ps1)：

```powershell
pwsh -NoProfile -File scripts/pack.ps1 -NodePath <已有Node可执行文件> -PnpmPath <已有pnpm的bin/pnpm.mjs>
```

也可省略参数，使用当前终端已有的 `node` 和 `pnpm`。脚本在清空 `DSH_PROFILE_DIR` 的子进程中运行单测，再检查语法、打包清单和所有运行时相对导入，生成 `.local-install` 下的版本包及 `.sha256`。它不安装依赖、不执行 install/prepack/prepare 等生命周期脚本、不修改 profile、不上传产物。

仓库保留开发源码和历史测试；运行时包排除测试、测试 fixture、旧原型模块、Client 模板和构建工具。分发前还需由版本负责人完成真实界面及远端验收。

## 许可

本项目采用 [MIT License](./LICENSE)。预览传输及响应头过滤改编自 `ds-harness-remote 0.6.5`，保留原版权声明及 [REMOTE-LICENSE.txt](./REMOTE-LICENSE.txt)。本项目独立维护。

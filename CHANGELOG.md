# Changelog

本项目的更改记录在此文件。

All notable changes to this project are documented in this file.

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)。

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.3.1] - 2026-12-26

### 修复

- 适配 DSH `0.4.0-alpha.2` 的批量会话停止请求。归档并停止活动或永久删除时，等待插件释放会话写锁，取消待处理的投递和播报。
- 仅使确认删除的会话路由失效。删除失败且原会话仍有效时，音箱可继续原对话。

### Fixed

- Handle batched session stops in DSH `0.4.0-alpha.2`. When archiving with `stopActivity` or permanently deleting sessions, DSH now waits for the plugin to release its write locks and cancel pending messages and speech.
- Invalidate only routes to sessions confirmed deleted. If deletion fails and the original session still exists, the speaker can resume the conversation.

## [1.3.0] - 2026-12-24

### 更新说明

- 开发基线为 DSH `0.4.0-alpha.1`。保留已有设备绑定和路径配置。旧路径匹配多个工作区时，请先在设置页选择工作区或独立目录，再新建会话。

### 变更

- 新会话按工作区 ID 归组，使用默认环境的主目录；也可指定不分组的独立目录。目标不可用时不再回退到宿主进程目录。
- 恢复时保留会话归属，优先采用会话记录的预设和模型。只有归档或确认会话不存在才替换已有绑定。

### 修复

- 修复设置页的模型服务注入、工作区枚举、切换目标时的重置校验和并发编辑冲突处理。
- 移除导致模型请求中断的未注册目录变量，按宿主接口传递回复器的系统提示词。
- 卸载时取消待处理的模型请求和播报重试。按操作读取凭据，读取失败不覆盖已有令牌。

### Upgrade Notes

- Development targets DSH `0.4.0-alpha.1`. Existing device bindings and saved paths are retained. If a path matches several workspaces, choose a workspace or standalone directory before starting a new session.

### Changed

- New sessions join a workspace by ID and start in its default environment’s main directory, or use an ungrouped standalone directory. Unavailable targets no longer fall back to the host process directory.
- Restored sessions keep their owner and prefer their saved preset and model. Only archival or confirmed absence replaces an existing binding.

### Fixed

- Fixed model service injection, workspace listing, reset validation when switching targets, and concurrent edits in settings.
- Removed an unregistered directory variable that blocked model requests and passed the voice rewriter’s system prompt through the host API.
- Cancel pending model requests and playback retries on unload. Resolve credentials per operation without overwriting tokens on read errors.

## [1.2.0] - 2026-12-13

### 更新说明

- 本版本以 DSH `0.3.0-rc.1` 为基线，不再支持旧版 DSH。管理接口依赖宿主 WebServer 提供的所有者身份，设置页通过 `remote.models.catalog()` 获取模型列表。

### 变更

- 模型目录加载失败时显示错误并提供重试，不再显示为空列表。
- 桥接器依赖使用 ONNX Runtime 1.32.0，用于本地语音推理（[#11](https://github.com/OMSociety/dsh-xiaoai-bridge/pull/11)）。
- 桥接器原生扩展使用 `base64` 0.23.1，解码豆包语音合成返回的音频（[#12](https://github.com/OMSociety/dsh-xiaoai-bridge/pull/12)）。
- 插件开发环境的锁文件将 `@deepseek-ai/schemastery` 固定为 3.19.0。
- npm 包不再附带开发检查脚本、桥接器测试和仓库维护指南。运行和构建桥接器所需的源码、资源及锁文件仍随包提供。

### 修复

- 音箱会话可正常使用 `xiaoai_speak` 和配套技能。恢复同一会话时，新 Agent 会重新挂载预设；Agent 释放后，健康检查不再将其计入活动作用域。
- `xiaoai_speak` 遇到参数、设置、权限或播报错误时向 DSH 报告失败并保留原因。同轮重复调用仍正常返回忽略说明，回执不明时不重播。
- 首次加载插件或保存设置时会自动创建数据目录。即使关闭自动启动，也能在启动桥接器前生成 `config.py`。

### Upgrade Notes

- This release targets DSH `0.3.0-rc.1` and no longer supports earlier versions. Management routes require the owner identity supplied by the host WebServer, and settings fetch the model list via `remote.models.catalog()`.

### Changed

- A failed model catalog request now shows an error and a retry action instead of an empty list.
- The bridge uses ONNX Runtime 1.32.0 for local speech inference ([#11](https://github.com/OMSociety/dsh-xiaoai-bridge/pull/11)).
- The bridge's native extension uses `base64` 0.23.1 to decode audio returned by Doubao text-to-speech ([#12](https://github.com/OMSociety/dsh-xiaoai-bridge/pull/12)).
- The development lockfile pins `@deepseek-ai/schemastery` to 3.19.0.
- The npm package no longer includes development checks, bridge tests, or repository maintenance guides. It still ships the source, assets, and lockfiles needed to run and build the bridge.

### Fixed

- Speaker sessions can now use `xiaoai_speak` and its skill. A new Agent resuming the same session mounts its preset again, and health checks exclude disposed Agents from the active scope count.
- `xiaoai_speak` reports argument, configuration, permission, and playback errors to DSH with their reasons. Duplicate calls in a turn still return a normal notice, and an uncertain acknowledgement never triggers a replay.
- The plugin creates its data directory on load or when settings are saved, so it can write `config.py` before the bridge starts even with autostart disabled.

## [1.1.0] - 2026-11-25

### 安全

- 管理路由要求宿主所有者身份；机器回调独立验证 bearer。托管客户端只拨回环地址，远程技能使用显式 HTTPS 配对和专用凭据。

### 修复

- 播报回执不明时保留本轮占位；留痕记录受理状态，截断时省略号计入长度。设置页以字段为单位保存编辑。
- DSH 自动回复、主动播报和独立桥回复都使用选定音色。合成或播放失败时保留文字和诊断，是否重试由用户决定。
- 启停与重启按请求顺序执行。桥接器用专用就绪接口检查会话投递入口，所有者通过状态卡查看详细诊断。
- 桥接器停止和清理以进程身份、停止结果与端口状态为准。发包检查校验白名单实物与双语日志。

### Security

- Management routes require a host owner; machine callbacks authenticate separately. Managed clients dial loopback, while remote skills use explicit HTTPS pairing with dedicated credentials.

### Fixed

- Unconfirmed playback retains the turn claim. Logs record acceptance, truncation includes the ellipsis, and the settings editor tracks individual fields.
- DSH automatic replies, tool announcements and standalone bridge replies use the selected voice. If synthesis or playback fails, the text and diagnostics remain available for a manual retry.
- Bridge lifecycle requests run in order. The bridge checks session delivery through a dedicated readiness endpoint; owners can view detailed diagnostics in the status card.
- Bridge cleanup checks process identity, stop outcome and port state. Packaging checks validate declared files and bilingual release entries.

## [1.0.3] - 2026-11-23

### 修复

- **插件路由的同源判断不再依赖写死的候选源。** 此前只放行 `webServer.host`、`localhost` 与 `127.0.0.1` 加端口拼出的三个 Origin，经局域网地址、远程地址或反向代理（Host 为域名）打开设置页时，所有写请求被 `403 cross-origin request refused` 拒绝。现在把请求的 `Origin` 与它自己的 `Host` 经 URL 归一后比对，一致即放行；`Origin: null` 与 `sec-fetch-site: cross-site` 仍然拒绝。

### Fixed

- **The plugin routes' same-origin check no longer depends on hard-coded candidates.** It used to accept only three Origins built from `webServer.host`, `localhost` and `127.0.0.1` plus the port, so opening the settings page through a LAN address, a remote address or a reverse proxy (`Host` is a domain name) made every write request fail with `403 cross-origin request refused`. The request's `Origin` is now compared with its own `Host` after URL normalisation and passes when they match; `Origin: null` and `sec-fetch-site: cross-site` are still refused.

## [1.0.2] - 2026-11-02

### 变更

- **离线自检不再把缺前置报成失败。** 缺 `bridge/.venv` 或 `bridge/core/models/keywords.txt` 时，`npm run check` 曾以 ENOENT / file missing 计为未通过并退非零；现判为跳过，并在输出里给出补齐命令，末尾汇总分列通过 / 跳过 / 未通过。

### Changed

- **The offline checks no longer report missing prerequisites as failures.** With `bridge/.venv` or `bridge/core/models/keywords.txt` absent, `npm run check` counted ENOENT / file-missing as failures and exited non-zero; those checks now report as skipped with the command that provides the prerequisite, and the summary separates passed, skipped and failed.

## [1.0.1] - 2026-11-01

### 修复

- **`xiaoai_speak` 的作用域注册不随插件卸载撤销。** `lib/exposure.js` 把工具与技能注册进各会话 agent 自己的 ctx，disposer 只留在局部变量里，`dispose()` 仅关全局层；agent 作用域比插件活得久，禁用之后新会话仍带着这两个条目，重新启用会在同一作用域里再注册一份（同名注册二次抛错，事件监听静默双份）。现在注册包在 `agentCtx.effect` 里——宿主提供该座椅时条目随 agent 一起收回——同时把 unwinder 存进插件自己的 `scopedUnwinders`，`dispose()` 一并清空；两侧谁先跑都幂等，不会重复撤销。
- **客户端样式表在插件停用后残留。** `lib/client.js` 的 `ensureStyles()` 直接往 `document.head` 插 `<style>`、不返回 disposer，`apply()` 又是裸调用，禁用后规则留在宿主页面上。现在返回移除该节点的 disposer，并由 `apply()` 交给 `ctx.effect`。

### Fixed

- **The scoped `xiaoai_speak` registration outlived a disabled plugin.** `lib/exposure.js` registered the tool and its skill into each speaker session's own agent context but kept the disposers in a local array, so `dispose()` only dropped the global layer. An agent scope outlives the plugin, so new sessions kept both entries after a disable, and re-enabling registered a second copy in the same scope (a duplicate named registration throws; event listeners just doubled). The registration now runs inside `agentCtx.effect` — with that seam the entries go away with the agent — and its unwinder is held in the plugin's own `scopedUnwinders`, which `dispose()` drains; whichever side runs first wins, and running twice is a no-op.
- **The client stylesheet survived a disabled plugin.** `ensureStyles()` in `lib/client.js` inserted a `<style>` into `document.head` without returning a disposer, and `apply()` called it bare, leaving the rules on the host page after a disable. It now returns a disposer that removes the node, which `apply()` hands to `ctx.effect`.

## [1.0.0] - 2026-10-04

### 新增

- 插件本体：唤醒词收音 → DSH 会话 → 回复念回音箱的完整链路；设置页可调唤醒词、退出语、回复器提供商与模型、TTS 提供商与音色、语速、会话工作目录、日志级别等，并带一张运行状态卡与最近的错误码。
- `xiaoai_speak` 工具与播报纪律：模型可以主动开口；音箱发起的对话自动把回复正文念出来；工具卡在审批上时只念一句固定提示，审批请求的正文永远不会被念出来；每句真正念出去的话追加进 `spoken.jsonl`。
- 豆包 TTS 与凭据：Access Token 存在 DSH 凭据仓的固定凭据名 `DOUBAO_ACCESS_KEY` 下，在设置卡片里粘贴保存即可，令牌不进设置文件、不进日志。
- 桥接器：插件托管的本地 Python 子进程，负责设备那侧（TCP 音频、VAD、sherpa-onnx 唤醒词、语音识别、语音合成、播放闸门）与 API Server；Rust 原生侧完成 4399 握手与播放器状态三态；崩溃按滑动窗口重启，插件退出时先停它。
- 随包资产与验收底线：`skills/xiaoai-speak` 技能、音箱会话专用的 Agent 预设、`locale/` 中英文案，以及仓库根的 `npm run check`（九条）与 `bridge/tests/`（pytest）作为提交前底线。

### 变更

- 版本从 `1.0.0` 起算，本文件从这个版本开始记录。
- `xiaoai_speak` 的发言权交还收紧：只有桥接器明确答复（HTTP 非 2xx，如 503/401）才把本回合交还给自动播报；超时、连不上、抛异常都保持占用本回合——宁可这一轮不响，也不冒同一轮播两次的风险。
- 作用域注册（`registerScoped`）与全局逃逸门一样收集 disposer：中途失败会回滚已经注册的那一层，不再留半注册状态。
- 设置卡片的模型列表提示分层：「列表为空」优先于「部分条目读取失败」，只有确实读到部分条目时才说列表可能不完整。

### 修复

- 播放链路：后台播报任务创建失败会释放队列槽位并返回 503；`/api/interrupt` 同时取消排队与在播任务；原生唤醒词在播放期间仍能打断。
- 回复器：流中断（aborted 或超时）时不再丢掉已经生成、且已经说完一句的文本，并把 `degraded` 记进播报记录。
- 配置层：校验覆盖 `DEFAULTS` 的全部 44 个键（原先只有 12 条显式规则，其余键的坏类型会原样进运行时）；空串仍然表示「用内置默认」。
- 暴露层：把「宿主没有 scoped seam」这个事实与告警去重拆成两个闩锁，逃逸门开关不再谎报 seam 是否存在。
- 设置卡片：保存遇到 409 冲突时保留草稿、只换版本号；取回配置失败不再丢已有快照；挂载与刷新按钮在草稿脏时不再悄悄重播表单。
- 桥接器：Rust TTS 拿到空音频流时按错误处理（不再静默成功）；ASR 模型加载与 4399 握手加固（鉴权提示、重试退避、超时可配）。

### Added

- The plugin itself: wake word capture → DSH session → reply spoken back to the speaker, with a settings page for the wake word, the exit phrase, the replyer provider and model, the TTS provider and voice, the speaking rate, the session working directory and the log level, plus a status card with the most recent diagnostic codes.
- The `xiaoai_speak` tool and the speaking discipline: the model can speak on its own; speaker-initiated turns have their reply text spoken automatically; a tool card waiting on approval speaks one fixed line and never the approval text itself; every line that was really spoken is appended to `spoken.jsonl`.
- Doubao TTS and its credential: the access token lives under the fixed DSH credential name `DOUBAO_ACCESS_KEY` and is pasted straight into the settings card, so the token never reaches the settings file or the logs.
- The bridge: a local Python child process hosted by the plugin for the device side (TCP audio, VAD, sherpa-onnx wake word, speech recognition, speech synthesis, playback gate) and its API server; the native Rust side does the 4399 handshake and the tri-state player state; crashes restart on a sliding window and the plugin stops it on exit.
- Shipped assets and the acceptance floor: the `skills/xiaoai-speak` skill, the speaker-session agent preset, the `locale/` Chinese and English copy, and `npm run check` (nine checks) plus `bridge/tests/` (pytest) as the pre-commit floor.

### Changed

- Versions start at `1.0.0`; this file is recorded from this release on.
- Handing the turn back from `xiaoai_speak` is now narrower: only an explicit bridge answer (an HTTP non-2xx status such as 503 or 401) gives the turn back to automatic speaking; timeouts, unreachable bridges and exceptions keep owning the turn — better a silent turn than two spoken lines in one.
- Scoped registration (`registerScoped`) collects disposers like the global hatch does, so a failure halfway unwinds the layer it had already registered instead of leaving it half open.
- The settings card's model-list hint is layered: "the list is empty" wins over "some entries failed to load", and it only says the list may be incomplete when some entries really were read.

### Fixed

- Playback: a background speak task that cannot be created releases its queue slot and returns 503; `/api/interrupt` cancels queued and playing tasks alike; a native wake word can still interrupt playback.
- The replyer: a stream that ends early (aborted or timed out) no longer throws away text that was already generated and already finished a sentence, and `degraded` is recorded with the spoken line.
- Configuration: validation now covers all 44 `DEFAULTS` keys (it used to cover only the 12 keys with explicit rules, so a bad type elsewhere reached the runtime unchanged); an empty string still means "use the built-in default".
- Exposure: "the host has no scoped seam" is now a fact separate from the warning dedupe latch, so opening the hatch no longer claims a seam the host does not have.
- The settings card: a 409 conflict keeps the draft and only refreshes the revision; a failed reload keeps the snapshot it had; mounting and the refresh button no longer silently re-seed the form while the draft is dirty.
- The bridge: the Rust TTS path treats an empty audio stream as an error instead of a silent success; ASR model loading and the 4399 handshake were hardened (authentication hints, retry backoff, configurable timeout).

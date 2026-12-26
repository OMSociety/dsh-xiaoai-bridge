# 改动契约（详版）

根 [AGENTS.md](../../AGENTS.md) 的外移章节。动手前先按改动内容读对应的一节；每节给的是「要一起改什么、跑什么」。总入口仍是根文件的「验收标准」与 [risks.md](./risks.md)。

过去的取舍与踩过的坑在 [CHANGELOG.md](../../CHANGELOG.md) 的版本条目里（搜关键词比重新试一遍便宜）。

## 总则

- 一次改动跨了多节时，相关检查**全跑**（例如既加配置项又改界面 = `check-config` + `check-client`），这里只有并集，没有优先级。
- 运行时有一层自愈：`configNow()` 走 `lib/config.js` 的 `sanitizeConfig()`，坏键逐条回退 `DEFAULTS`，并按坏值集合去重告警 `unusable config repaired with defaults: …`（同一组坏值只告警一次，不同坏值各告警一次）；写路由那边用 `validateConfig()` 严格 throw `dsh-xiaoai-bridge config: …`。所以别把「坏值不报错」当成校验通过。
- `wakeupTimeout` 必须是 `1`–`600` 的整数（`Number.isInteger`）。

## 改配置项

- 动手前先确认这个键**是否已经存在**（`logLevel`、`ttsSpeed`、`doubao*` 这几组早就在），别重复新增。
- `lib/config.js` 的 `DEFAULTS` 与 `CONFIG_SCHEMA` 两处一起改。
- `lib/client.js` 的中英两张文案表都要补。
- 值到桥接器有**两条通道**，按桥接器读它的方式选一条或两条都走：环境变量通道 = `lib/process.js` 的 `bridgeChildEnv()`（设置项到环境变量的唯一映射处；键名必须是桥接器**真正读**的那个，`LOG_LEVEL` 曾经是个看着生效的死键，桥接器读的是 `LOGLEVEL`）；渲染配置通道 = `lib/render-config.js` 的 `buildOverrides()`（写进 `<dataDir>/config.py`，键名对应 `bridge/config.py` 里的同名项）。
- 同步[参考手册](../reference.md#配置项说明)的配置表；只有安装、连接、日常操作或常见问题发生变化时才改首页。
- 跑 `node scripts\check-config.mjs` 与 `node scripts\check-client.mjs`。开关类控件会让 `check-client` 的 Switch 计数变化，那是断言在提醒你确认。

## 加 TTS provider

- 桥接器侧名字必须进 `bridge/core/services/tts/router.py` 的 `SUPPORTED_PROVIDERS`；显式未知名称作为配置错误处理。新增服务要验证成功、失败、被打断三条路径，失败或被打断即结束该次播报。
- 插件侧还要把名字加进 `lib/render-config.js` 的 `RENDERED_TTS_PROVIDERS`，否则 `buildOverrides()` 永远不写 `dsh.tts_provider`，设置页选中等于没选。
- 两张表不是同一张：`lib/config.js` 的 `TTS_PROVIDER_VALUES` 是设置页能选什么（只有 `xiaoai` 与 `doubao`，没有「留空跟随」这一档，所以 `buildOverrides()` 总会写 `dsh.tts_provider`），桥接器的 `SUPPORTED_PROVIDERS` 是真正支持什么。独立桥的合成方式留空时，按该会话的 `tts_speaker` 选择服务。
- 断言会一起动：`scripts/check-config.mjs`（`tts_provider` 连默认值也照写、豆包四值按需写进 `tts.doubao`）、`scripts/check-client.mjs`（`ttsProvider` 选项文案逐字断言）。
- 跑 `check-config`、`check-client` 与 `pytest -q tests/test_tts_router.py`。

## 改界面

- 直接改 `lib/client.js`（没有 bundler 兜底），中英两张表都要改。
- 核对[参考手册](../reference.md)的配置项与诊断码。
- 跑 `node scripts\check-client.mjs`：它在沙箱里求值 bundle，断言 module id、`apply`/`inject`、席位注册并渲染一次组件；能拦住语法、模块形态与席位写错，**拦不住**真机上的交互与桥接器进程行为。
- 用户可见行为按验收标准第 5 条隔离验证，真机切换和重启另行确认。

## 加/改诊断码

- `lib/diagnostics.js` 的 `DIAGNOSTIC_CODES`（**数组顺序就是展示顺序**，新码加在语义相邻处）。
- `lib/client.js` 中英文案。
- [诊断码表](../reference.md#状态卡编码)按代码里的数组排序。
- 跑 `node scripts\check-diagnostics.mjs`。
- `token-not-applied` 是 `warn` 不是错误：`collectFacts()` 在 `bridgeApi.auth === 'loopback-only' && tokenConfigured` 时记一次（detail `the bridge started before the API token existed; restart the bridge to apply it`）。

## 改 Agent 预设

- 预设声明就在根 `cordis.patch.yml` 的第二条 insert（`id: preset-xiaoai` / `name: '@deepseek-ai/dsh-agent-preset'`，与插件本体那条在同一个 bundle 里）。
- `plugins` 清单是 **standard 减掉一部分**：清单里**可以有终端与待办**，但**不要加回子代理/工作流、计划模式与 `dsh-tool-ask-user`**，那几样会让语音这一轮卡在没人看的界面上；沙箱与审批在宿主侧，别在预设里再声明一遍。
- 核对安装来源后，在测试宿主中新建会话验证工具。`agentPresets.mount` 持有预设修订；目录上下文由宿主提供，不在预设中写 `{{cwd}}`。
- 新会话按 `agentPreset` 选择预设，留空不指定；恢复时优先使用 `presetForSession` 读出的记录。预设没装、声明损坏或挂载失败时记 `warn`（`agent-preset-missing` / `agent-preset-broken` / `agent-preset-mount-failed`）。
- 预设挂载按 Agent 上下文去重。同一会话恢复到新 Agent 时必须重挂；挂载失败不记为成功。跑 `node scripts\check-session.mjs`（case 11 覆盖预设解析、软降级与 resume 路径）。

## 改会话记录与历史

- `lib/session-target.js` 负责工作区投影与新会话归属，`lib/session.js` 负责设备绑定、恢复及释放自有 AgentHandle。按 ID 归组，不能按标题或路径猜测。仅路径配置通过 `findByMainDirectory` 检查全部匹配，多个匹配必须停下让用户选择。独立目录不归组，任何目标失效都不能改用进程目录。
- 三种目标只由宿主读取，不写入桥接器。设置页用一次 `mutate` 切换，`unset` 恢复继承值。用 `check-session` 验证新建、恢复、归档与 `SOURCE_KIND`，用 `check-client`、`check-http` 和 `node tools\plugin-smoke.mjs` 验证设置与状态。
- `workspace/session-stop` 按 `sessionIds` 停止投递、回复生成和播报，等待自有句柄释放。不能等待排在归档之后的工作区写操作。只在 `workspace/session-deleted` 通知的 ID 仍匹配设备时使其路由失效；不要删除设备记录。用 `check-session`、`check-speak`、`check-diagnostics` 和插件冒烟验证。
- 写锁验收只在隔离宿主使用临时工作区和会话。经 `/asr` 投递后，确认 `sessionPersistence.reserveDeletion(id)` 因写入者存活而失败；调用 `workspaceRegistry.deleteSession(id)` 后确认 Agent 和持久化记录均消失。另用运行中的临时会话调用 `archiveSession(id, { stopActivity: true })`，确认历史保留、可取得并释放删除预留、下次投递换新 ID。模拟停止超时则应保留历史，待释放完成后恢复原 ID。

## 改主动说话与播报

- `lib/auto-speak.js`（触发条件与默认文案）、`lib/replyer.js`（回复路由与提示词拼装）、`lib/speech-log.js`。
- `lib/tools.js` 的 `xiaoai_speak` 仅在受理或同轮忽略时返回 `{ text }`，其他失败抛错并保留原因。仅明确未送达或被拒收时释放当前调用持有的占位；回执不明时保留占位，防止重播。
- `spoken.jsonl` 的轮转：超过 `SPOKEN_LOG_MAX_BYTES = 5 * 1024 * 1024` 就整体轮转到**单槽** `spoken.jsonl.1`，也就是历史只保留上一代，旧的一代会被下次轮转覆盖；轮转失败只 warn 一次 `spoken log rotation failed` 并继续追加，不丢记录；`createSpokenLog(...).size()` 就是 `collectFacts()` 里 `spokenLogBytes` 的来源。
- 跑 `node scripts\check-speak.mjs`。

## 改端口

- `4399` 在仓库里是**三处**硬编码：`bridge/native/src/server.rs` 的 `let addr`、`lib/ports.js` 的 `SPEAKER_PORT`、`bridge/docker-compose.yml` 的端口映射，必须同时改。
- 设备侧还有一处**不在仓库内**的拨号配置（音箱上 `/data/open-xiaoai/server.txt` 写着 `ws://<host>:4399`），改端口要人工改那一份。漏改设备侧的现象是**音箱完全没反应**（本地不报任何端口错误）；漏改插件侧才会让「端口仍被占用」的诊断误报或漏报、并让 teardown 的删/留判断出错。
- 「端口仍被占用」的探测地址跟着 `apiServerHost` 走：`0.0.0.0`、`::` 或空串都落到 `127.0.0.1`，实现是 `lib/index.js` 的 `reportHeldPorts()`。
- 跑 `check-cleanup` 与 `check-supervisor`。

## 改进程托管（接管遗留进程 / watchdog / 进程树清理）

- `lib/bridge-lifecycle.js` 用同一队列处理 start、stop、restart 与 ensureStarted；相邻同类请求共享结果，重启仅在停止成功后启动。`lib/process.js` 执行子进程操作，负责身份核验、环境装配与看门狗。
- 接管要**认身份**，不是只认 pid：pid 文件里存的是 pid + 命令行身份，win32 用 `Get-CimInstance Win32_Process` 取命令行比对解释器与 `main.py`（旧版裸数字 pid 文件的记录退回只比对 `main.py`）。
- 看门狗的重启预算是**滑动崩溃窗口**（`crashWindowMs`，默认 60 分钟）里的崩溃计数，不是「连续崩了几次」。别引入「活够久就清零」的规则（那会让周期性慢崩永远重试下去），只有用户显式 `start()` 才清空。
- spawn 失败也要进看门狗（否则一次失败就再也不重启），start/stop 要有并发守卫。
- 跑 `node scripts\check-supervisor.mjs`。

## 改 HTTP 路由

- `lib/http.js`：前缀 `ROUTE_PREFIX = '/plugin/xiaoai'`；机器路由 `GET /ready` 与 `POST /asr` 共用插件 bearer。所有者路由包括 `/health`、`/config` GET 与 POST、`/bridge/logs`、`/bridge/start`、`/bridge/stop`、`/bridge/status`、`/bridge/health`、`/bridge/restart`、`/devices`、`/data/wipe`。
- 请求体一律 `JSON.parse(await readBody(req))`，设置写入要处理 revision 冲突；同源校验（`Origin` 检查）在同一个文件里，**不要加 CORS 头**。
- 跑 `node scripts\check-http.mjs`：它是唯一直接碰 HTTP 层的离线检查，覆盖缺令牌 fail-closed 503、错误/缺失 bearer 401、正确 bearer 只投递一次、非 JSON 400、真实 socket 上超限体收到 400 而不是 `ECONNRESET`、跨源 403 且不带 CORS 头、未知路由 404、`/data/wipe` 缺 confirm 拒绝、bridge 客户端拒绝恶意 host:port。
- 它拦不住的是真机 socket 时序与设备侧行为，改协议语义时仍要拿真实请求把改动的路由打通一遍（含拒绝路径）。

## 改 teardown / 卸载

- 动 `lib/cleanup.js`，跑 `node scripts\check-cleanup.mjs`。
- 只有「`stop()` 成功且占用的端口都释放」时才删 generated；否则保留 `bridge.pid`（`removeGenerated({ keep: [...] })` 是新签名，保留项同时出现在返回值的 `kept` 里）并告警 `keeping generated files in <dataDir> (…); the next start adopts the leftover process`。

## 改 4399 的客户端鉴权

- 设置项在 `lib/config.js` 的 `DEFAULTS.speakerAuth` / `CONFIG_SCHEMA`，路由在 `lib/process.js` 的 `childEnv()`（开着才写 `DSH_XIAOAI_TOKEN`，关掉时必须 `delete`，否则交互式 shell 里的残留值会把校验偷偷武装起来），校验在 `bridge/native/src/server.rs` 的 `expected_token()` / `query_token()` / `tokens_match()`。
- 401 的日志要把可操作的三条提示写全：设备加 `OPEN_XIAOAI_TOKEN`、把 `server.txt` 写成 `?token=`、或关掉这个开关。
- 断言会一起动：`scripts/check-config.mjs`（默认 `true`）、`scripts/check-supervisor.mjs` case I（真子进程读环境变量，外加 `speakerAuth: false` 的子场景）、`scripts/check-client.mjs`（Switch 计数 9）。文档要同步 README 的「音箱连接鉴权」与设备侧 `server.txt` 的 `?token=` 写法。
- 跑 `check-config`、`check-supervisor`、`check-client`。

## 改桥接器配置模板

- 改 `bridge/config.py` 的默认值与注释。`<dataDir>/config.py` 是插件以它为模板渲染出来的，所以还要确认 `lib/render-config.js` 的 `buildOverrides()` 会写这个键，否则设置页改了不生效。
- 跑 `pytest -q tests/test_config_loader.py`。

## 改豆包语音合成

- 播放路径在 `bridge/core/services/tts/router.py` 的 `_play_doubao`（凭据 `DOUBAO_ACCESS_KEY` 优先、`tts.doubao.access_key` 兜底；`app_id` / `access_key` 缺一即抛 `Doubao TTS credentials are not configured`）。
- 合成客户端在 `bridge/core/services/tts/doubao.py`（`resource_id` 按音色前缀自动判定、`audio_format = auto` 时按字数在 pcm / mp3 之间选）。
- 配置键的默认值与注释在 `bridge/config.py` 的 `tts.doubao`，插件侧设置项与渲染在 `lib/config.js` / `lib/render-config.js`。
- 跑 `pytest -q tests/test_tts_router.py`。

## 改 API Server

- 端点在 `bridge/core/services/api_server.py` 的 setup 里注册，鉴权由 `api_auth.py` 的 middleware 统一加，不要在 handler 里另判令牌。
- 新增端点同步更新 `bridge/docs/openxiaoai-voice-api.md` 的端点表。
- 跑 `pytest -q tests/test_api_server_auth.py tests/test_api_server_playback_queue.py`。

## 改音频链路（VAD / KWS / ASR）

- 代码在 `bridge/core/services/audio/`，模型放 `bridge/core/models/`（不入库）。牢记前提「设备说话时麦克风仍在往本进程送音频」。
- **配置热生效是契约**：`vad` / `kws` / `asr` 都靠 `ConfigManager.add_reload_listener` 在每秒的配置轮询里生效，别再引入「启动时读一次」的路径（`asr` 用 `_load_key()` 当载荷签名，签名变了才在后台线程重建，不能占住 watcher 线程）。
- ASR 还多两条要求：切到本机没装模型的后端不能把音箱弄哑（保留已装好的 recognizer、只警告一次、把原因写进 `_last_error` 与 `/api/health` 的 `data.asr`）；SenseVoice 的 `language` 固定 `"zh"`（本项目只服务中文用户，`auto` 会把短音频判成日文），不要重新暴露成配置项。
- 跑 `pytest -q tests/test_sherpa_asr_load.py`。

## 新增播报点或提示音

- 照 `bridge/core/external_conversation.py` 的现成范例（`_NOTIFY_SOUND_PATH` / `_load_notify_sound()` / `_play_notify()` 一带；音频解码用 Rust 的 `decode_audio(..., format="mp3", sample_rate=24000)`，声音文件放 `bridge/core/assets/sounds/`），播放一律走 `speaker.play(...)`。
- **提示音是「现在开始收音」的信号，开麦必须排在它之前**（`_stop_recording()` 到 `_start_recording()` 再到 `_play_notify()`；提示音本身由 `PlaybackGate` 丢掉），别把开麦留到提示音之后——那样提示音就不是准的，紧跟提示音开口的头几个字会被截掉。
- 跑 `pytest -q tests/test_playback_gate.py`，并实机听一次有没有自问自答。

## 改设备命令面

- 改 `bridge/core/services/speaker.py`，并保持「不打断 FileMonitor」的约束（见根文件的禁止操作）。

## 改 bridge/native/src/*.rs

- Rust 扩展要重编译才生效，且**必须先让桥接器停下来**（否则 `.pyd` 被占用，`uv sync` 报 `failed to remove file …dsh_xiaoai_server.pyd: 拒绝访问 (os error 5)`）。
- 顺序：`POST http://127.0.0.1:19387/plugin/xiaoai/bridge/stop`（该路由不要凭据）→ 在 `bridge/` 里 `uv sync` → 确认 `bridge\.venv\Lib\site-packages\dsh_xiaoai_server\dsh_xiaoai_server.pyd` 的修改时间就是刚才 → `POST …/bridge/start`。
- `bridge/pyproject.toml` 的 `tool.uv.cache-keys` 已声明触发路径。

## 改 PyO3 模块名（现在叫 dsh_xiaoai_server）

- 一次要改 `bridge/native/Cargo.toml` 的 `[package] name` 与 `[lib] name`、`bridge/native/src/lib.rs` 的 `#[pymodule] fn`、所有 Python 侧的 `import` 与 `sys.modules.setdefault` 测试桩、以及文档里的导入示例。
- site-packages 里的包装包目录名与 `bridge/Cargo.lock` 的包名跟着变；改完必须停桥接器，再 `uv sync`，再 `import dsh_xiaoai_server` 验证。

## 改 npm 包内容

- `package.json` 的 `files` 控制顶层收录范围；`bridge/.npmignore` 排除桥接器测试、本地模型、虚拟环境和构建产物。根 `scripts/` 仅供开发，`bridge/scripts/` 则用于启动和 Docker 构建。
- 调整运行资源或构建入口时同步 `scripts/check-pack.mjs`，在仓库根运行 `npm run check:pack`。它对照 `npm pack --dry-run --json` 的实际清单检查缺失和夹带，不属于 `npm run check` 的九项检查。

## 改版本号与对外文档

- 改版本号：**先报备用户**（仓库既有纪律，见 [CONTRIBUTING.md](../../CONTRIBUTING.md)）。
- 改对外文档：零 emoji、不写 `---`、只写最终状态；架构上的偏离与取舍写进 [CHANGELOG.md](../../CHANGELOG.md) 的版本条目（版本取 `package.json` 的 `version`），不要写进 README 或提交信息。
- 文档改完跑 `node tools\doc-check.mjs` 与 `node tools\changelog-check.mjs`（这两个不属于那九条离线检查）。

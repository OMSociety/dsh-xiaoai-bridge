# 参与开发

这个仓库有两半：根目录的 **DSH 插件**（Node，`lib/`）与 `bridge/` 下的 **Python 桥接器**（源码源自 coderzc/open-xiaoai-bridge，本仓库自行演进）。改动前先读 [README.md](README.md)；过去的决策、踩过的坑与取证方式在 [CHANGELOG.md](CHANGELOG.md) 的版本条目里。给编码 agent 的硬规则（命令、模块边界、禁区、验收）见 [AGENTS.md](AGENTS.md)。

## 环境

| 需要 | 版本 / 说明 |
| --- | --- |
| Node | 20 或更新（插件侧） |
| pnpm | 装依赖用（`@deepseek-ai/schemastery`） |
| Python | 3.12（`bridge/` 里的 `.venv` 由 `uv sync` 生成） |
| uv | 建桥接器虚拟环境；`uv sync` 会现场编译 Rust 扩展，需要 Rust 工具链 |
| DSH | 开发基线 `0.4.0-alpha.2`；用 `dsh plugin --profile <profile> add <仓库路径>` 装载到测试环境 |

模型包（VAD / KWS / ASR，约 470 MB）不随仓库走，按 [README 的安装方式](README.md#安装方式)下载到 `bridge/core/models/`。

## 改动之后要跑什么

在源码仓库根目录开始执行。npm 安装包不含开发检查脚本、桥接器测试和维护指南。

```powershell
# 一次跑完九个（聚合入口，等价于下面逐条跑；汇总按 通过 / 跳过 / 未通过 分开报数，只有未通过才整体非 0）
npm run check

node scripts\check-client.mjs      # 客户端 bundle
node scripts\check-config.mjs      # 配置渲染
node scripts\check-keywords.mjs    # 唤醒词 / 退出词
node scripts\check-session.mjs     # 会话与设备路由
node scripts\check-supervisor.mjs  # 进程托管与看门狗
node scripts\check-speak.mjs       # 播报纪律与工具
node scripts\check-diagnostics.mjs # 错误库与失败分类
node scripts\check-http.mjs        # HTTP 层（鉴权、体积上限、同源、路由）
node scripts\check-cleanup.mjs     # 数据目录切分与端口探测

npm run check:pack                 # 独立检查 npm 包的必需文件和排除项

Set-Location bridge
.\.venv\Scripts\python.exe -m pytest -q
```

动了插件行为就补对应的 checker，动了桥接器就补 `bridge/tests/`；两边都改就都跑。`npm run check` 全绿加上 `pytest` 全绿是提交前的底线。

改了对外文档或 CHANGELOG 时再跑这两条（不属于那九条检查）：

```powershell
node tools\doc-check.mjs        # emoji、--- 分隔线、表格列数、README 锚点
node tools\changelog-check.mjs  # 版本标题日期、中英文类别与条目 1:1
```

宿主侧端到端冒烟与设置页大纲渲染等按需工具见 [tools/README.md](tools/README.md)。

## 代码放在哪

```
lib/index.js        插件入口：宿主服务装配、会话事件转发
lib/bridge-lifecycle.js  串行处理启动、停止、重启及按需启动
lib/bridge-credentials.js  按操作访问宿主凭据库，启动时检查 API 令牌
lib/process.js      子进程托管：启动、停止、日志、看门狗、环境变量
lib/render-config.js 设置项 → 渲染出的 config.py
lib/tools.js        xiaoai_speak 工具
lib/auto-speak.js   播报纪律（谁在什么时候出声）
lib/bridge.js       桥接器 HTTP 客户端与失败分类
lib/diagnostics.js  错误库
lib/session.js      设备与会话绑定
lib/session-target.js  工作区列表、新会话的初始目录与归属校验
lib/speech-log.js   播报留痕
lib/cleanup.js      数据目录切分与卸载
lib/client.js       设置页与运行状态卡（客户端 bundle）
skills/xiaoai-speak/  模型用的技能
cordis.patch.yml    bundle 声明（插件本体 + 「小爱模式」预设）
bridge/             Python 桥接器（DSH 后端在 core/dsh*.py）
scripts/            九项离线检查、聚合入口 check-all.mjs、前置判定 prereq.mjs 和发布清单检查 check-pack.mjs
tools/              维护期工具（文档与 CHANGELOG 检查、宿主侧冒烟、设置页大纲；见 tools/README.md）
```

## 约定

- **对外文档零 emoji**（箭头 `→`、`•`、`—` 这类符号不算），README 与 CHANGELOG 里不写 `---` 分隔线。
- 交付物只写最终采用的客观状态：被否方案、中间尝试不写进 README / CHANGELOG / 提交信息。
- **版本号变更先报备**：`package.json` 的 `version` 是唯一版本源，改完记得同步 CHANGELOG（参见 [CHANGELOG.md](CHANGELOG.md)）；README 的版本徽章取 npm 上的 `latest`，发版后自动跟上，不用手改。
- 配置与凭据**绝不入库**：`bridge/config.py` 是桥接器的配置模板，必须保留，渲染产物 `config.py.rendered`、`device.json`、`devices.json`、`*.token`、`credentials.json` 都已在 `.gitignore` 里（凭据一旦进了历史就得轮换，删文件没用）。
- `pnpm-lock.yaml` 也忽略，但**理由和凭据不同，别混为一谈**：它不是敏感文件，只是本插件用不上——消费者侧（DSH 用 pnpm 装包）从 `package.json` 解析依赖边，profile 里有自己的锁与闸门文件；`files` 白名单也不含它，装出来的副本里根本没有这份锁。入库的唯一收益是让贡献者复现插件侧那棵树，代价是锁文件长期在实际解析结果后面漂着。要复现就本地 `pnpm install --lockfile-only` 临时生成。对照：`bridge/uv.lock` 与 `bridge/Cargo.lock` 是**有意入库**的，因为桥接器就在这套源码上原地运行、依赖树必须可复现。
- PowerShell 不支持 `<<<`：提交信息先写临时文件，再 `git commit -F <文件>`。

## 与上游的关系

`bridge/` 的源码来自 [coderzc/open-xiaoai-bridge](https://github.com/coderzc/open-xiaoai-bridge)（MIT，其上游是 [Open-XiaoAI](https://github.com/idootop/open-xiaoai)）。本仓库是**独立演进**的项目，不跟进上游：不合并上游改动、不需要保留上游的 tag，也没有「合上游时必须人工过一遍某几个文件」这类义务。

远端 `upstream` 仍然配置着，但只用来查看上游状态：

```powershell
git fetch upstream
git log --oneline upstream/main | Select-Object -First 20
```

提交只推 `origin`。本仓库对 `bridge/` 的每一处改动逐条记在 [CHANGELOG.md](CHANGELOG.md) 里，别顺手重排格式。

## 许可

本项目自有部分采用 [MIT-NA](LICENSE) 许可。上游代码的 MIT 许可和原始版权声明见[来源与致谢](NOTICE.md)。引用第三方代码前请确认许可证兼容。

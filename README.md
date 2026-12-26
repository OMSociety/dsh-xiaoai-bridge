<div align="center">
<h1><img src="https://raw.githubusercontent.com/OMSociety/dsh-xiaoai-bridge/main/docs/logo.png" width="192" alt="DSH XiaoAI Bridge"><br>小爱音箱桥接器 DSH XiaoAI Bridge</h1>

  <p>把小爱音箱接进 DeepSeek Harness：喊一声唤醒词，答案从音箱里念出来。</p>

  <p>
    <a href="https://www.npmjs.com/package/dsh-xiaoai-bridge"><img src="https://img.shields.io/npm/v/dsh-xiaoai-bridge?label=version&color=4f6ef7" alt="version"></a>
    <a href="https://github.com/deepseek-ai/dsh"><img src="https://img.shields.io/badge/DSH-DeepSeek%20Harness-4D6BFE" alt="DSH"></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT--NA-4f6ef7" alt="License: MIT-NA"></a>
    <a href="https://github.com/OMSociety/dsh-xiaoai-bridge/stargazers"><img src="https://img.shields.io/github/stars/OMSociety/dsh-xiaoai-bridge?color=4f6ef7" alt="stars"></a>
    <a href="https://github.com/OMSociety/dsh-xiaoai-bridge/issues"><img src="https://img.shields.io/github/issues/OMSociety/dsh-xiaoai-bridge?color=4f6ef7" alt="issues"></a>
  </p>
</div>

说「你好肥鱼」，听到应答后问「帮我总结一下这个项目」。你可以在 DeepSeek Harness（DSH）里看到这段对话，也可以继续用音箱追问。

**先确认音箱能不能用。** 本项目需要安装了 [open-xiaoai 客户端](https://github.com/idootop/open-xiaoai/blob/main/packages/client-rust/README.md) 的音箱，原厂固件不能直接连接。项目与小米无隶属关系。[刷机](https://github.com/idootop/open-xiaoai/blob/main/docs/flash.md)有损坏设备、丢失数据和账号受限的风险，请先阅读[免责声明](DISCLAIMER.md)。

[安装方式](#安装方式) · [连接音箱](#连接音箱) · [日常使用](#日常使用) · [常见问题](#常见问题)

## 安装方式

下面以 Windows PowerShell 为例。请先确认 DSH 能正常对话。当前源码适配 DSH `0.4.0-alpha.2`，安装还需要 Git、Node.js 20 或更新版本、pnpm、Python 3.12 或更新版本、uv 和 Rust 工具链。

**1. 下载项目。** 把它放在准备长期使用的目录，装好后别移走。

```powershell
git clone https://github.com/OMSociety/dsh-xiaoai-bridge.git
Set-Location dsh-xiaoai-bridge
```

**2. 安装桥接器。** 首次编译可能要十几分钟。看到 `ok` 后继续。

```powershell
Set-Location bridge
uv sync --no-install-project
uv sync
.\.venv\Scripts\python.exe -c "import dsh_xiaoai_server; print('ok')"
Set-Location ..
```

**3. 下载[语音模型包](https://github.com/coderzc/open-xiaoai-bridge/releases/download/vad-kws-asr-models/models.zip)**（约 470 MB），解压到 `bridge/core/models/`。注意不要多套一层 `models` 文件夹。

<details>
<summary>核对下载文件与模型许可</summary>

压缩包大小为 493,248,891 字节，SHA-256 为 `8E8A709D6EA011F644F3C5055F536D5E6EB363EEAFBA53CC3232398FD636D273`。

模型包由上游 release 提供，本仓库不再分发；其中的语音模型与运行时组件各按其上游项目的许可使用——sherpa-onnx 系组件为 Apache-2.0，silero-vad 为 MIT，SenseVoice 与 Paraformer 等模型以各自上游项目声明的许可为准，再分发或商用前请先核对。

</details>

**4. 安装插件。** 保存当前工作并退出 DSH，在独立的 PowerShell 窗口中进入刚才的 `dsh-xiaoai-bridge` 目录。下面的命令会安装这份本地源码：

```powershell
pnpm install
$profileName = Read-Host '你使用的 DSH Profile 名称'
dsh plugin --profile $profileName add $PWD.Path
```

如果已从 npm 安装对应版本，不要重复安装。请在插件设置里把「桥接器目录」指向前面准备好的 `bridge` 文件夹，安装包不含虚拟环境和语音模型。

## 连接音箱

1. 启动 DSH，打开「插件」里的「小爱音箱桥接器」。在「音箱地址」填**音箱的局域网 IP**，选择「会话工作区」，点「保存」。建议先使用默认的小爱原生语音，无需豆包账号。
2. 保持「音箱连接鉴权」开启。音箱和电脑需要使用同一枚访问令牌。默认凭据名是 `XIAOAI_API_TOKEN`，**凭据名不是令牌**。如果还未配置，可在 DSH 凭据库为它设置一枚随机令牌。修改地址或令牌后，重启桥接器。
3. 在音箱的 `/data/open-xiaoai/server.txt` 中填写下面的地址。这里用的是**电脑的局域网 IP**，不要填音箱地址或 `127.0.0.1`。替换两个占位符后，重启音箱上的客户端。

```text
ws://<电脑的局域网IP>:4399?token=<访问令牌>
```

设置页显示桥接器正在运行后，等几十秒让它加载模型。说「你好肥鱼」，听到「肥鱼来了」后问「一加一等于几？」在 DSH 看到这句话、在音箱听到答案，就连通了。

**只在可信局域网使用。** 能让音箱听见的人，也可能让 DSH 读写文件或运行命令。请选择合适的工作区并保留审批，不要公开带令牌的连接地址。

## 日常使用

- **想换唤醒词或连续追问**：在设置页修改「唤醒词」，每行一个。开启「连续对话」后，不必每句都唤醒，说「再见」即可结束。
- **想换个项目聊**：先选好「会话工作区」并保存，再归档原音箱会话。下次说话会新开会话，旧记录仍在。只改设置不会移动已有对话。同名工作区可按 ID 区分，不想分组可选「独立目录」。
- **想让电脑主动播报**：开启「任何会话都能让小爱说话」，然后在桌面或网页会话里说「完成后用小爱音箱告诉我结果」。默认只有音箱自己的会话能播报。

## 常见问题

| 现象 | 先检查什么 |
| --- | --- |
| 桥接器启动失败 | 看设置页状态卡，确认桥接器目录正确，第 2 步能输出 `ok`。 |
| 音箱没反应 | 确认音箱能连接电脑的 `4399` 端口。日志报 `401` 时，核对两端令牌；已连接但唤不醒时，检查模型目录和唤醒词。 |
| 提示无法新建会话 | 在「会话工作区」重新选择并保存。旧路径对应多个工作区时，需要你指定一个；没有工作区可选已有的独立目录。 |
| DSH 有文字，音箱不出声 | 检查「自动念出回复」和「启用本地 API 服务」，再看状态卡。使用豆包时还要核对令牌和音色。 |

[完整设置与诊断码](docs/reference.md) · [更新日志](CHANGELOG.md) · [反馈问题](https://github.com/OMSociety/dsh-xiaoai-bridge/issues)

反馈前请删去日志中的对话原文、地址和令牌。卸载插件会保留日志和设备绑定。

## 许可证与致谢

本项目由 [OMSociety](https://github.com/OMSociety) 维护，原创及修改部分采用 [MIT-NA](LICENSE) 许可。第三方内容按各自许可使用。详见[来源与致谢](NOTICE.md)。

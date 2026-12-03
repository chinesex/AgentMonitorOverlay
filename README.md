# XPlatform

XPlatform 是一个面向游戏策划的桌面工作台。为每个项目绑定工程目录和模型，在项目内直接创建会话、发起构建和管理本地化配置。Codex、Claude 和 DeepSeek 的对话、审批、变更和批注都可以在工作台里查看。看板和画布继续用于整理任务。

随它一起的还有两个可以单独使用的小程序：**AMO Reviewer**（Git Review 和查看器）和 **AMO 便签**。

**[快速开始 →](studio/docs/tutorial/showcase.md)**　·　[详细教程](studio/docs/tutorial/index.md)

[![AMO 展示页：几个模型同时在跑的看板](docs/images/showcase.png)](studio/docs/tutorial/showcase.md)

![看板](docs/images/board.png)

## 功能一览

### 游戏工作台

在左栏选择项目，再打开会话或项目工作台的对应标签。每个项目有自己的会话、市场配置、Android 构建历史和表格版本。

- **Unity 编辑器出包**：在 Unity 完成 Android 构建，再归档项目目录内的 APK 或 AAB。命令行构建可另外保存可执行文件、参数和环境变量，脚本从 `AMO_BUILD_OUTPUT_DIR` 取得本次产物目录。
- **市场和表格**：保存语言、回退语言、币种、时区和活动时间。将 Excel 或 Google Sheets 导出为 UTF-8 CSV，即可和工程里的原表对照，也可直接用 JSON。确认后生成候选文件与原表备份。
- **项目 MCP**：在项目的「MCP」标签直接连接 Figma 桌面和 AppsFlyer，已发现的本机连接可按项目启用。首次连接需要服务商授权，AppsFlyer 授权后可以选择应用。Figma 的项目文件链接在「市场与配置」里绑定。
- **主题**：顶栏的黑白圆形按钮切换深浅主题，设置里也可以选择跟随系统。

### 模型与渠道

在「设置 → 模型」用浏览器登录内置 GPT 或使用 Claude Code 的账号登录。GLM、DeepSeek 和第三方 API Key 保存到系统凭据库。「一键获取最新型号」会用当前渠道的授权查询型号，并更新会话的模型选择。

添加渠道可选择 OpenAI、Anthropic、OpenRouter、SiliconFlow 或 XD Pool。XD Pool 需要先在 DSH 插件里启用本地网关，再使用网关签发的 Key。它使用 OpenAI Chat Completions，由装有兼容版本的 DSH 运行。

### 看板：任务和会话

一件事是一个**任务**，看板分为待办、进行中、待审阅、完成四列，列由你来移动。任务卡片上能看到所属项目、会话数，以及有没有在等你批准。左栏按**专题**和**项目**筛选任务；顶栏的「需要你」汇总所有在等你的事。

### 任务页：和模型对话

![任务页](docs/images/task.png)

任务页中间是会话。回复按 markdown 渲染，每一轮改了哪些文件会列在回复下方，点开就能看差异。生成中也可以继续发消息。想换个思路时可以「分支」出新会话，或者另开一个会话换别的模型。型号、思考强度和权限在输入框下方随时切换。需要原版 CLI 时，「在终端打开」会把会话交给终端。

### 审批和提问

![提问卡片](docs/images/question.png)

agent 要运行命令或改文件时，对话里会出现批准卡片。agent 向你提问时会弹出问题卡片，可以选一个选项，也可以自己写答案。卡片可以收起，选项和没提交的文字都会保留。回复里的任何一段都能选中后写批注，攒够了再一起发回会话。

### 画布：看全局

![画布](docs/images/canvas.png)

每个专题有一张无限画布：任务卡片、分组（可以绑定项目）、依赖箭头、便签。侧栏里有「整体待办」，记还没成为任务的事，之后可以一键转成任务。agent 能读画布，但要写画布时每次都需要你批准。

### Focus 悬浮窗

![Focus](docs/images/focus.png)

桌面角落的小窗，只列出需要你处理的事：待批准的命令、待回答的问题、调度提案。可以在小窗里直接批准，也可以跳回工作台处理。顶栏的「Focus」按钮开关它。

### Git Review 和查看器

![Git Review](docs/images/review.png)

Git Review 可以看工作区改动、整个分支的改动、某个提交或某个范围，支持目录树或平铺、单栏或左右对照，大部分操作都有键盘快捷键。改动行上可以写批注；写完点「复制注释」，把批注连同文件、行号和原文复制出来，贴给需要的 agent。查看器显示单个文件的全文，也能在指定行上写批注。

### 查看包

![查看包](docs/images/viewpack.png)

agent 改完代码，可以把要你看的东西放进一个窗口：未提交的改动、某个提交、改动预览，左边列出各项，右边是内容，标出的重点行附带说明。这样就不用一个个文件去找。

### 书签

![书签](docs/images/bookmarks.png)

对话里的一段话、文件里的一段代码，都可以收进书签，按专题归类，还能加说明。把书签拖到输入框会变成引用，在输入框里输入 `@` 也能找到书签里的文件。

### AMO 便签

![便签](docs/images/notes.png)

一个常驻托盘的便签窗口，全局快捷键（默认 Ctrl+Alt+Space）呼出，用来随手记东西、攒要发给 agent 的话。最多 9 页，用 Alt+数字 切换；可以贴图片；Ctrl+Enter 复制当前页并隐藏窗口。便签是独立进程，Studio 重启也不会关掉它，没有 Studio 也能单独用。

### AMO Reviewer

就是上面的 Git Review 和查看器，但作为一个独立程序：不需要 Studio，也不接模型，任何工具或模型都能用它让人看改动、写批注，批注同样复制后贴回去。用命令行打开某个文件夹，或者定位到某个文件的某几行。

### 另外

- **提示词模板**：常开的同一类任务，把提示词存成模板；在输入框里打 @ →「提示词模板…」选一条就粘进来。可以全局用或只在某个项目里出现，也可以让 AI 按你的要求帮你加。
- **agent 之间协作**：受管会话自带 AMO 的 MCP 工具，可以读看板、任务和画布，写自己任务的进度和交接，给别的会话留言，向你提问。它们不能移动看板列，也不能自己开会话。
- **数据在本机**：一个本机后台服务（Host）管理会话和数据，关掉窗口会话也不会断。密钥由系统凭据服务保存。

## 下载

从 [GitHub Releases](https://github.com/chinesex/AgentMonitorOverlay/releases) 下载对应系统和 CPU 架构的包。

| 系统 | Intel／AMD 64 位 | ARM64 | 启动方式 |
|---|---|---|---|
| Windows 10／11 | `windows-x64.zip` | `windows-arm64.zip` | 解压后打开 `XPlatform.exe` |
| macOS 13 及更新版本 | `macos-x64.zip` | `macos-arm64.zip`（Apple 芯片） | 解压后打开 `XPlatform.app` |
| Linux | `linux-x64.tar.gz` | `linux-arm64.tar.gz` | 解压后运行目录里的 `launch-xplatform`，需要桌面环境与 Electron 运行库 |

Windows 初次启动可选择数据目录。macOS 默认写入 `~/Library/Application Support/XPlatform`，Linux 默认写入 `~/.config/XPlatform`（遵循 `XDG_CONFIG_HOME`）。三个系统都可通过 `AMO_STUDIO_DATA_DIR` 指定位置。

macOS 预发行包采用临时签名，尚未通过 Apple 公证。macOS 使用钥匙串保存密钥。Linux 使用系统密钥环保存 MCP 和模型密钥，需安装 `secret-tool` 并运行 Secret Service。各系统可用的模型取决于本机安装的 CLI。

## 支持的模型

- **Codex**（通过 Codex app-server）：你自己的 GPT 订阅（用本机 Codex 的登录），或 DeepSeek 等兼容渠道。需要先 `npm i -g @openai/codex`。
- **Claude**（通过 Claude Agent SDK）：你自己的 Claude 订阅（默认用本机 Claude Code 的登录，也可以改用 `claude setup-token` 生成的令牌），或 GLM 等兼容渠道。需要先装好 Claude Code（PowerShell 里运行 `irm https://claude.ai/install.ps1 | iex`），Portable 版不自带；没装时这些渠道在 设置 → 模型 里显示为不可用。
- **DSH · DeepSeek**：用你本机的 DeepSeek Harness 源码运行。

渠道和密钥在「设置 → 模型」里配置。点击「一键获取最新型号」可刷新各渠道的可用列表。

## 从源码运行

需要 Node 24 LTS 和 Git。

```
git clone <本仓库>
cd AgentMonitorOverlay/studio
npm ci
npm start              # 工作台（开发版数据在 studio/.data）
npm run notes          # 单独运行便签
npm run reviewer -- <文件夹>   # 单独运行 Reviewer
```

也可以直接双击 `studio/start-studio.cmd`：它会在需要时安装依赖，然后构建并打开 Studio。

## 文档

- [studio/README.md](studio/README.md)：使用说明、Review 的命令行和接口、常见问题
- [studio/design/architecture.md](studio/design/architecture.md)：架构
- [studio/design/interaction-notes.md](studio/design/interaction-notes.md)：已确认的交互
- [studio/HANDOFF.md](studio/HANDOFF.md)：开发交接

## 许可

[MIT](LICENSE)。第三方组件见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

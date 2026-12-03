# 游戏策划工作台

在项目侧栏的右键菜单打开 **游戏工作台**，也可以从 **设置 → 项目** 进入。如果同一个项目关联多个环境或检出目录，先选择要操作的那一份。语言配置、表格版本和 MCP 连接按选中的项目保存。

## 多项目构建

在 **设置 → 项目 → 动作** 为各项目添加构建命令，或将动作写入各项目根目录的 `t3.json`。在线程的动作菜单运行，构建日志显示在对应终端。构建脚本可以用 `T3CODE_WORKTREE_PATH` 或 `T3CODE_PROJECT_ROOT` 确定工作目录，再指定目标平台和项目自己的产物目录。需要同时修改同一仓库时，可以分别从 Git 工作树启动线程。 [项目动作](./t3-json.md) · [终端](./terminal.md)

## 海外本地化

为巴西、美国等市场分别设置语言、回退语言、币种和时区。将原表和候选表放进选中的项目目录，输入相对路径进行预览。支持 UTF-8 CSV 和 JSON，单文件上限 2 MiB。预览检查缺词、占位符和设定的文本长度，并列出行级改动。文本长度用于初筛，是否溢出还需在游戏 UI 中确认。

## 数值表

可以在线程里让 AI 根据目标生成一份候选 CSV 或 JSON，然后在 **数值表** 对照原表审核。支持校验主键、数值上下限、引用及概率组的总和。Excel 或 Google Sheets 的表可先导出为 CSV。

确认后点击 **导出候选版本**。工作台在环境的应用数据目录保存候选表、原表快照及记录，界面显示文件路径和时间。预览后任一输入文件发生改动时，需要重新预览。要采用一版数据，可从该版本复制候选表到项目原位置。回退时可取该版本的原表快照。

## MCP 连接

- **AppsFlyer**。选择预设，填写项目的 App ID 并保存官方 MCP Token。点击发现工具后，可以按官方工具提供的参数读取该应用的信息和聚合数据。界面中的查询时间是实际取数时间，数据产出时间和延迟取决于 AppsFlyer 报表。 [AppsFlyer MCP](https://support.appsflyer.com/hc/en-us/articles/36349070304785--Beta-AppsFlyer-MCP) · [报表数据时效](https://support.appsflyer.com/hc/en-us/articles/23461861877009-My-Dashboards)
- **Figma**。选择远程或桌面预设并绑定文件。工作台读取能明确按文件查询的工具。桌面预设需要在运行该环境的电脑上打开 Figma，并启用其桌面 MCP。远程直连需要服务接受的授权令牌。服务要求 OAuth 时，可以在支持该服务的 AI 线程中通过提供商的 MCP 登录入口授权。 [Figma MCP](https://developers.figma.com/docs/figma-mcp-server/) · [Codex MCP 登录](./providers-codex.md#features-and-options)
- **其他平台**。添加支持 Streamable HTTP 或 `stdio` 的 MCP 服务。HTTP 填服务地址，`stdio` 选择环境中已安装的可执行程序。发现后可调用服务声明为只读的工具。仅提供 API 的平台需要 MCP 适配器。

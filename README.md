# XPlatform

XPlatform 是一个面向游戏策划和开发团队的桌面工作台。它将项目、AI 会话、构建脚本和游戏数据检查放在同一个工作区。

XPlatform 基于 T3 Code v0.1.13 的 MIT 许可源码，是独立维护的非官方衍生项目，与 T3 Tools, Inc. 无关联。项目保留原版权和许可声明。[上游源码](https://github.com/pingdotgg/t3code/tree/v0.1.13) · [MIT 许可](./LICENSE)

## 下载与安装

在 [GitHub Releases](https://github.com/chinesex/AgentMonitorOverlay/releases) 选择与你的系统和 CPU 架构匹配的包。每个版本提供 Windows 安装程序、macOS 磁盘映像和 Linux AppImage，并附有 SHA-256 校验文件。

- Windows 中，普通 Intel 或 AMD 电脑选 x64，Windows on Arm 电脑选 arm64。
- macOS 中，Apple 芯片选 arm64，Intel 芯片选 x64。
- Linux 中，`uname -m` 显示 `x86_64` 时选 x64，显示 `aarch64` 时选 arm64。给 AppImage 添加执行权限后即可运行。

首次安装支持界面热更新的版本后，可在应用内获取与该版本匹配的界面更新。[界面更新发布指南](./docs/operations/xplatform-ui-updates.md)

## 游戏策划工作台

在项目侧栏的右键菜单选择 **游戏工作台**，也可以从 **设置 → 项目** 打开。

- 用原生项目动作分别运行构建脚本，并在对应线程的终端查看日志。
- 配置市场语言、回退语言、币种和时区，检查本地化表中的缺词、占位符和文本长度。
- 预览并校验 CSV 或 JSON 数值表，确认后导出候选文件和原表快照。
- 按项目连接 AppsFlyer、Figma 或兼容的 MCP 服务。实际可查询的数据由服务的授权和报表时效决定。

[使用指南](./docs/user/game-workbench.md)

## 源码构建

使用 `package.json` 中指定的 Node.js 和 pnpm 版本。安装依赖后运行 `pnpm run build:desktop:bundle`。桌面打包由 [GitHub Actions 工作流](./.github/workflows/xplatform-release.yml) 在各目标系统和架构上执行。

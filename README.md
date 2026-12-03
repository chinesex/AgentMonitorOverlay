# T3 基线

这个分支固定到官方 T3 Code v0.1.13，提交 `bc0f04da94f64b5e487c598761a43b4cf06b2ac9`。工作区的 `t3/` 指向原始上游源码，桌面端、Web、会话编排和模型接入都使用该版本。此分支由 XPlatform 项目维护，与 T3 Tools Inc. 无关联。

## 直接使用

Windows、macOS 和 Linux 的官方安装包由 T3 Tools Inc. 发布。[官方 v0.1.13 下载](https://github.com/pingdotgg/t3code/releases/tag/v0.1.13)

## 从源码运行

```sh
git clone --branch t3-baseline --recurse-submodules https://github.com/chinesex/AgentMonitorOverlay.git
cd AgentMonitorOverlay/t3
vp i
vp run dev:desktop
```

使用 Vite+、Node 26.13.1 和 pnpm 12.14.0。平台依赖和测试命令见上游文档。[开发手册](https://github.com/pingdotgg/t3code/blob/v0.1.13/docs/operations/00_development.md)

上游源码采用 MIT 许可证。公开分发派生应用时需使用独立品牌。[MIT 许可证](https://github.com/pingdotgg/t3code/blob/v0.1.13/LICENSE) · [品牌政策](https://github.com/pingdotgg/t3code/blob/v0.1.13/TRADEMARK.md)

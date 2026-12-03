# 发布 XPlatform 界面更新

首次发行支持界面热更新的版本时，按常规方式构建和发布桌面安装包。对应的正式版本标签（例如 `v1.2.1`）需要包含桌面界面更新加载器和发布脚本。用户先安装这个版本，后续才能接收匹配该运行时的界面更新。保持正式版本标签指向原发行提交。

1. 将界面修改提交到以对应版本标签为祖先的分支。允许修改 `apps/web/` 中的界面源码和资源、文档及界面发布工具。依赖、桌面壳、服务端或共享协议有变化时，发布新的桌面安装包。
2. 在 GitHub Actions 运行 **XPlatform release builds**，选择含该改动的分支，将 `ui_runtime_version` 填为已安装的运行时版本（例如 `1.2.1`），让 `release_tag` 留空。下方命令可在有工作流运行权限的 GitHub CLI 中执行。

   ```bash
   gh workflow run xplatform-release.yml --repo chinesex/AgentMonitorOverlay \
     --ref xplatform-t3 -f ui_runtime_version=1.2.1
   ```

3. 等待发布任务验证 ZIP 并推进 `xplatform-ui-updates` 分支。该运行时版本的目录中会出现 `manifest.json` 和以 SHA-256 命名的界面 ZIP。桌面端可以用该版本的更新入口检查并应用它。

工作流只构建 Web 渲染器。界面 ZIP 上限为 90 MiB，展开后的文件总量上限为 240 MiB。发现不兼容变更、ZIP 校验失败或已有更新序号更高时，发布失败并保留现有分支。重跑成功发布过的同一次工作流会使用相同序号。需要再发布时，请发起一次新的运行。

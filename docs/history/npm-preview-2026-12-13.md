# NEUMA 桌面试用包发布验证（2026-12-13）

摘自[安装与发布维护](../npm-installation.md#6-验证证据与边界)。2026-12-13 的两次发布均基于 `1128b17`。Mac 包包含当时的本机文档更新，Windows 包包含该平台的适配改动。以下包摘要、标签和安装命令记录发布当日的结果。重新安装时，标签可能已指向其他版本。

## Apple 芯片 Mac 试用版实测

2026-12-13 在 Apple 芯片 Mac 上使用 Node 26.3.0 和 npm 11.16.0 发布 `@chrissliu/neuma@0.1.0-preview.4`。发版分支 `codex/npm-macos-release` 的本地提交为 `fa53ee5`。npm 公开记录显示 `preview` 从 `0.1.0-preview.2` 更新到 `0.1.0-preview.4`，`latest` 保持 `0.1.0-preview.1`，`windows` 保持 `0.1.0-preview.3.windows`。

本次通过 Mac 发布检查、13 项发布规则测试、仓库规范检查和免费桌面旅程。使用匹配 Playwright 修订号 1255 的本机 Chrome Headless Shell 缓存，已核对签名和版本。实际安装包的解包启动与独立临时安装均通过，包括随包浏览器、47 个前端模块、设置保存、重启和 Ctrl+C。未运行全量回归。安装包共 349 个文件，SHA-1 为 `a919f19865c260ed500c9e5f26c95f6eff358c2d`，打包记录中的 SHA-1 和 SHA-512 均与 npm 公开记录一致。

公开下载地址最初返回 404，稍后恢复。分段下载的 101,294,351 字节与本地安装包逐字节一致。以下命令在独立目录安装公开包并核对版本，返回 `0.1.0-preview.4`。本次安装约用 50 分钟，期间 npm 提示间接依赖 `node-domexception@1.0.0` 已弃用。

```sh
verify=$(mktemp -d /tmp/neuma-npm-check.XXXXXX) &&
npm install -g --prefix "$verify" @chrissliu/neuma@preview --registry=https://registry.npmjs.org/ --ignore-scripts --no-fund --no-audit --prefer-online &&
HOME="$verify" "$verify/bin/neuma" --version
```

## Windows x64 试用版实测

2026-12-13 在 Windows 11 x64 桌面使用 Node.js 26.15.0 和 npm 11.21.3 验证。源码基线为 `1128b17` 加上本机改动，npm 上的发布时间为 13:32:48（UTC+8）。本次公开发布仅涉及 Windows 试用包。

- 发布前执行了 `npm ci --ignore-scripts`、严格构建、试用版发布检查、实际包解压和独立安装测试。两组定向测试共 74 项通过，2 项依赖 POSIX 信号行为的测试在 Windows 跳过。另以独立 Windows 控制台向编译后的 CLI 发送 Ctrl+C，退出码为 0，端口可以重新绑定。未运行全量测试。
- 免费桌面旅程使用本机模拟模型和锁定版本的 Chrome Headless Shell。上线工作台的 15 项和候选报告的 22 项检查全部通过，版本与助手动作通知一致，两份报告均无页面、控制台、请求或 HTTP 错误。
- 公开包共 419 个文件，压缩后 124,044,377 字节。上传的文件、打包记录和 npm 的 `dist.integrity` 一致，摘要为 `sha512-0np/SvHJlCueHgvqTYs/vmIkLEj7YnaTKHRAoKnSnRmp2ZjoLIAF/dmuAfR/0HSSuFj0BWDbILfeNMYgiVYFlw==`。
- 发布后从官方仓库用 `npm.cmd install -g @chrissliu/neuma@windows` 指定独立前缀和缓存进行实装。两个原生程序的 SHA-256 与打包前一致。`neuma.cmd doctor` 通过，安装版工作台健康检查返回 `ready`，随包浏览器确认主聊输入框可编辑，四类浏览器错误均为零。验证使用新数据目录，未调用真实模型。受管 JavaScript 和 Python 服务仍限 Apple 芯片 Mac。

当时两台电脑通过 `npm view @chrissliu/neuma@windows version os cpu engines dist.integrity dist-tags --json` 查到 `windows` 指向 `0.1.0-preview.3.windows`。此次 Windows 发布前后 `preview` 均为 `0.1.0-preview.2`，`latest` 均为 `0.1.0-preview.1`。同日稍晚 Mac 发布更新了 `preview`。

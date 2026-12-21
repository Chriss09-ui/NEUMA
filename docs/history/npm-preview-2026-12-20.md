# NEUMA 三平台试用包发布与验收（2026-12-20）

当天按授权先后从两个 `main` 提交发布了三平台试用包。**群组协作、成员上下文管理和自动交接随 preview.6 发布。** 两次均保留 `latest=0.1.0-preview.1`。以下时间均为 UTC。安装现行版本请查[安装指南](../npm-installation.md#1-当前支持与发布状态)。

<a id="preview-6"></a>
## preview.6 · 群组更新

[群组改动 3b4cb42](https://github.com/Chriss09-ui/NEUMA/commit/3b4cb427aeaf1959131614f6ae81d836361525f0) 经 [17c560e](https://github.com/Chriss09-ui/NEUMA/commit/17c560e89e805154bc5b2285e2f17154c79c3465) 合入主线。[发布提交 0ac290e](https://github.com/Chriss09-ui/NEUMA/commit/0ac290e5362a8fcfd067a7a46fb7c906e4535b8b) 更新清单、锁文件和说明。与上一批相比，[70 个文件](https://github.com/Chriss09-ui/NEUMA/compare/845e60bdd79a7e7994309321dfd5af32d454e3f4...0ac290e5362a8fcfd067a7a46fb7c906e4535b8b)新增 6,278 行、删除 321 行。当时另存的 13 份文档草稿未参与打包。

新任务按依赖自动交接，旧任务沿用原有规则。每位成员默认输入目标为 256,000 token，实际输入受模型窗口限制。详见[群组操作](../group-interaction-guide.md)、[成员预算](../group-context-plan.md#budget)与[交接实测](../group-collaboration-plan.md#handoff-trial)。

### 公开包与摘要

截至 15:17:32，三个标签和精确版本均已核对。从 npm 官方地址取回的文件与同一提交的 GitHub Actions 原包逐字节相同。下表点版本查看 npm 记录，点字节数下载对应原包。

| 平台 | 标签 | 版本 | 文件数 | 压缩字节数 |
| --- | --- | --- | ---: | ---: |
| Apple 芯片 Mac | `preview` | [0.1.0-preview.6](https://www.npmjs.com/package/@chrissliu/neuma/v/0.1.0-preview.6) | 404 | [104,688,379](https://registry.npmjs.org/@chrissliu/neuma/-/neuma-0.1.0-preview.6.tgz) |
| Windows x64 | `windows` | [0.1.0-preview.6.windows](https://www.npmjs.com/package/@chrissliu/neuma/v/0.1.0-preview.6.windows) | 474 | [124,260,534](https://registry.npmjs.org/@chrissliu/neuma/-/neuma-0.1.0-preview.6.windows.tgz) |
| Linux x64 · glibc | `linux` | [0.1.0-preview.6.linux](https://www.npmjs.com/package/@chrissliu/neuma/v/0.1.0-preview.6.linux) | 390 | [3,077,464](https://registry.npmjs.org/@chrissliu/neuma/-/neuma-0.1.0-preview.6.linux.tgz) |

以下为打包回执和 npm `dist.integrity` 一致的 SHA-512 摘要。

```text
0.1.0-preview.6  sha512-J1ezBNef4Amfnb2jM2t3tlcEjokfE1Tj9898M2cnJccNXIB6cR3OwY3cT6EE9LgD+k1mLzorHQSXOYSUMfmNRw==
0.1.0-preview.6.windows  sha512-iPLz+VbLnXEOj+iCjEJAjuE3vEC7ESy9NVfzeN8E4ZKq2eQ3FyvSA8Ax+5rnJS7CGEIXiMTr6g1zC38WJkJDMQ==
0.1.0-preview.6.linux  sha512-f6SPb4SK9dlNEUBke1JyL7ACJZPXo3EWi+PXro4bo4iX8v0Hjobjetu4w3YGsIqJS4kE6QvFk28LtSQeXyMw4w==
```

发布前分别用原包执行 `npm publish --dry-run`，核对系统、处理器、libc、Node 范围和 145 项锁定依赖。三个包各有 386 个通用文件与同一提交的本机构建在统一换行后相同。Mac 的 822 项构建输入摘要相符，Linux 换入当次 CI 的辅助程序后也可复算。Windows 构建包含临时诊断程序，未在 Mac 上独立复算完整输入摘要。Windows 和 Linux 各自的两个原生程序均与同次独立归档一致。

Mac 上传遇到超时和网页验证中断，每次都先确认公开版本尚未产生，再使用同一原包。Windows 版本索引更新后，下载地址曾返回 404。15:17 通过官方地址和空缓存的 npm 取包分别复核成功。已有成功回执的版本没有重复上传。

### 验证范围

本机的构建与群组专项通过 254 项，跳过 1 项外部浏览器检查，该项已在远端 Node 26 执行通过。本机还通过了 `npm run check:hygiene`、`npm run release:preview:check` 和 `git diff --check`。全量回归由 [Mac CI](https://github.com/Chriss09-ui/NEUMA/actions/runs/50628905025) 执行。[六组原生检查](https://github.com/Chriss09-ui/NEUMA/actions/runs/50628954587)与 [Windows 11 ARM 模拟 x64 试装](https://github.com/Chriss09-ui/NEUMA/actions/runs/50629201103)使用同一发布提交。下表按环境列最终结果，跨环境的用例有重叠。

| 环境与日志 | 测试 | 通过 | 跳过 | 失败 | 取消 |
| --- | ---: | ---: | ---: | ---: | ---: |
| [Mac · Node 22.22.2](https://github.com/Chriss09-ui/NEUMA/actions/runs/50628905025/job/156234456792) | 4079 | 4028 | 51 | 0 | 0 |
| [Mac · Node 24.15.0](https://github.com/Chriss09-ui/NEUMA/actions/runs/50628905025/job/156222994086) | 4079 | 4028 | 51 | 0 | 0 |
| [Mac · Node 26.3.0](https://github.com/Chriss09-ui/NEUMA/actions/runs/50628905025/job/156222993782) | 4079 | 4078 | 1 | 0 | 0 |
| [Ubuntu 26.04 / x64](https://github.com/Chriss09-ui/NEUMA/actions/runs/50628954587/job/156223647756) | 48 | 48 | 0 | 0 | 0 |
| [Windows Server 2025 / x64](https://github.com/Chriss09-ui/NEUMA/actions/runs/50628954587/job/156223647918) | 90 | 87 | 3 | 0 | 0 |
| [Windows 11 ARM / arm64](https://github.com/Chriss09-ui/NEUMA/actions/runs/50628954587/job/156223647947) | 52 | 51 | 1 | 0 | 0 |
| [Ubuntu 24.04 / x64](https://github.com/Chriss09-ui/NEUMA/actions/runs/50628954587/job/156223647963) | 86 | 86 | 0 | 0 | 0 |
| [Ubuntu 26.04 / arm64](https://github.com/Chriss09-ui/NEUMA/actions/runs/50628954587/job/156223647979) | 48 | 48 | 0 | 0 | 0 |
| [Ubuntu 24.04 / arm64](https://github.com/Chriss09-ui/NEUMA/actions/runs/50628954587/job/156223647983) | 48 | 48 | 0 | 0 | 0 |
| [Windows 11 ARM 模拟 x64](https://github.com/Chriss09-ui/NEUMA/actions/runs/50629201103/job/156227759521) | 90 | 87 | 3 | 0 | 0 |

- [Node 22 首次执行](https://github.com/Chriss09-ui/NEUMA/actions/runs/50628905025/job/156222993981)中，120 项需求和超过 512 KB 依据的集成用例触及 60 秒时限，4,027 项通过、51 项跳过、1 项取消。本机单跑用时 27.25 和 27.26 秒。仅重跑失败任务，原提交、时限与断言不变，复验用时 43.64 秒。
- Mac Node 26 覆盖浏览器、受管 Python、主聊、群组交付和取消自检，仅跳过未随仓库检出的本机启动器。Mac 原包在本机 Node 22 复用依赖验证 57 个前端模块、随包浏览器、只读目录、设置、重启与 Ctrl+C。独立安装由远端验证。
- Windows 和 Linux x64 包均独立试装，模拟桌面旅程中候选与启用版本一致，页面、控制台、请求和 HTTP 错误均为零。Linux 使用系统浏览器。Windows x64 跳过一项 POSIX 检查和两项真实控制台 Ctrl+C 检查。Windows 11 原生 x64 普通用户桌面的手工 Ctrl+C 未验证。ARM64 原生工具验证不扩展安装包支持范围。

<a id="preview-5"></a>
## preview.5 · 同日早先的三平台版本

[845e60b](https://github.com/Chriss09-ui/NEUMA/commit/845e60bdd79a7e7994309321dfd5af32d454e3f4) 对应的 [Mac](https://www.npmjs.com/package/@chrissliu/neuma/v/0.1.0-preview.5)、[Windows](https://www.npmjs.com/package/@chrissliu/neuma/v/0.1.0-preview.5.windows)、[Linux](https://www.npmjs.com/package/@chrissliu/neuma/v/0.1.0-preview.5.linux) 分别为 `0.1.0-preview.5`、`0.1.0-preview.5.windows`、`0.1.0-preview.5.linux`。08:55 已按精确版本和标签核实，三份公开下载的 SHA-512 与 CI 原包一致。当天稍后，三个试用标签均移至 preview.6。

[Mac 全量](https://github.com/Chriss09-ui/NEUMA/actions/runs/50596956172)、[原生检查](https://github.com/Chriss09-ui/NEUMA/actions/runs/50596959826)和 [Windows 模拟试装](https://github.com/Chriss09-ui/NEUMA/actions/runs/50596982668)共 10 个任务最终成功，按环境累计通过 12,346 次，跳过 110 次。Node 22 的大输入用例曾超时，同提交按原时限复验通过。本机的放行与拦截回放分别完整消费 24/24 和 28/28 条交互，上游请求均为零。

## 资料来源与复核

依据两批发布验收报告、原包、打包回执、GitHub 任务记录及 npm 公开元数据整理。2026-12-21 复核了两批各三份留存包的 SHA-512、两次提交的工作流结果，以及 preview.6 三份包的清单、文件数、完整性摘要和公开标签。当日未重复上传或重新试装。核对历史版本时用完整版本号，例如下列命令。

```sh
npm view @chrissliu/neuma@0.1.0-preview.6 version os cpu engines dist.integrity --json --registry=https://registry.npmjs.org/
npm view @chrissliu/neuma@0.1.0-preview.6.windows version os cpu engines dist.integrity --json --registry=https://registry.npmjs.org/
npm view @chrissliu/neuma@0.1.0-preview.6.linux version os cpu libc engines dist.integrity --json --registry=https://registry.npmjs.org/
```

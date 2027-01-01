# NEUMA npm 安装、数据与发布维护

- 快速查[当前支持与发布状态](#1-当前支持与发布状态)、[安装与更新](#2-安装启动与更新)或[试用包验收记录](history/npm-preview-2026-12-20.md#preview-6)。
- 本文记录当前源码、本地打包流程和已核实的公开发布结果。日常开发规则见 [AGENTS.md](../AGENTS.md)，运行与权限边界见 [ARCHITECTURE.md](../ARCHITECTURE.md)。
- 整理前的安装文档已[全文归档](history/npm-installation-chronicle-2026-10.md)。旧发布摘要、测试数量、分支状态与远程原生检查均保留为历史证据，不用于证明最新源码已经公开发布。

## 1. 当前支持与发布状态

当前源码版本为 `0.1.0-preview.6`。[发布提交 0ac290e](https://github.com/Chriss09-ui/NEUMA/commit/0ac290e5362a8fcfd067a7a46fb7c906e4535b8b) 的三平台试用包已于 2026-12-20 发布到 npm。2026-12-21 复核了下表中的公开标签、版本和包摘要。`latest` 仍为 `0.1.0-preview.1`，安装或更新请明确选择平台标签。

本版包含[群组协作](group-interaction-guide.md)、[成员上下文管理](group-context-plan.md#execution)和[自动交接与去重](group-collaboration-plan.md#handoff-plan)。这些改动经 `17c560e` 合入主线。升级后新任务采用自动交接，已创建的任务保留原处理规则。

| 试用包 | npm 标签 | 复核时的公开版本 | 安装范围 | Node.js |
| --- | --- | --- | --- | --- |
| Windows 桌面 | `windows` | `0.1.0-preview.6.windows` | `win32/x64` | x64 26+ |
| Linux 桌面 | `linux` | `0.1.0-preview.6.linux` | `linux/x64`，glibc，目标 Ubuntu 24.04 | x64 22.22.2+（22.x）、24.15+（24.x）或 26+ |
| Apple 芯片 Mac | `preview` | `0.1.0-preview.6` | `darwin/arm64`，macOS 14+ | ARM64 22.22.2+（22.x）、24.15+（24.x）或 26+ |

试用包由各目标系统独立构建。每个包及其发布锁限定一组系统和处理器，Linux 还限定 glibc。没有单独的 Windows ARM64、Linux ARM64、musl 或 Intel Mac 试用包。

[preview.6 的 Windows 试装](history/npm-preview-2026-12-20.md#验证范围)覆盖 Windows Server 2025 原生 x64 和 Windows 11 ARM 模拟 x64。Windows 11 原生 x64 桌面与 Node 26.15.0 的[实测记录](history/npm-preview-2026-12-13.md#windows-x64-试用版实测)对应 12 月 13 日的历史包。

Mac 的材料解析原生依赖要求 macOS 14+，锁定依赖中的 `which@7` 要求表中的 Node 分支。Windows 额外依赖 Node 26 的网络权限限制。CLI 在加载应用模块前检查版本。

TypeScript M0–M8 迁移已经完成，安装包包含编译后的运行程序，使用者无需安装 TypeScript 或开发依赖。源码提交、本地打包和上传 npm 是独立操作。

可用 `npm view @chrissliu/neuma dist-tags --json --registry=https://registry.npmjs.org/` 查询当前标签。用 `npm view @chrissliu/neuma@preview version dist.integrity --registry=https://registry.npmjs.org/` 查询 Mac 版及安装包摘要。将 `@preview` 换成 `@windows` 或 `@linux` 可查另外两个平台。

## 2. 安装、启动与更新

Windows x64 的试用包使用独立的 `windows` 标签。请在已登录用户的桌面 PowerShell 里运行以下命令。

```powershell
npm.cmd install -g @chrissliu/neuma@windows
neuma.cmd doctor
neuma.cmd
```

若希望把程序、依赖、缓存和数据放在 E 盘，可在桌面 PowerShell 指定安装前缀。请为数据和临时文件选用仅当前用户可控制的 NTFS 目录。

```powershell
npm.cmd install -g --prefix E:\neuma-app --cache E:\neuma-cache @chrissliu/neuma@windows
E:\neuma-app\neuma.cmd doctor
E:\neuma-app\neuma.cmd --data-dir E:\neuma-data
```

Linux x64 使用 `linux` 标签。以普通用户运行。系统需要 glibc、GLib/GIO、支持 Landlock ABI 3 或更高版本的内核及 seccomp。系统文件选择和打开操作需要桌面会话及对应的桌面门户。页面验收建议先安装支持沙箱的系统版 Google Chrome 或 Chromium。Ubuntu 24.04 的 [AppArmor 限制](https://documentation.ubuntu.com/release-notes/24.04/)可能阻止单独下载的浏览器创建沙箱。请保留系统和浏览器安全策略。

```sh
npm install -g @chrissliu/neuma@linux
neuma doctor
neuma
```

Linux 的隔离 Node 子进程使用 `--jitless`，使较新的 Node 能在原有内存限制内启动。此进程不提供 WebAssembly，计算密集型脚本可能变慢。工作台主进程和浏览器保持原来的执行方式。受管 JavaScript 和 Python 服务仍限 Apple 芯片 Mac。

Apple 芯片 Mac 使用 `preview` 标签。

```sh
npm install -g @chrissliu/neuma@preview
neuma
```

安装命令取得对应标签在 npm 上的实际版本。安装需要下载锁定的生产依赖；NEUMA 自身没有 install/postinstall 自动编译或启动服务的脚本。启动后自动打开本机网页，保留终端运行；按 Ctrl+C 关闭服务及受管任务。自动打开失败时，使用终端给出的地址。

Windows x64 和 Apple 芯片 Mac 安装包内含 Chrome Headless Shell。Linux 使用系统浏览器。托管页面在后台使用独立会话验收。`neuma doctor` 检查隔离能力，浏览器是否可用需单独验证。

| 命令 | 作用 |
| --- | --- |
| `neuma --no-open` | 启动服务，不自动打开浏览器 |
| `neuma --port 3010` | 指定端口，保存为该数据目录的默认端口 |
| `neuma --data-dir <独立目录>` | 使用指定数据目录 |
| `neuma doctor` | 检查本机运行与隔离能力 |
| `neuma vm setup` | 在 Linux 虚拟机上以普通用户配置常驻托管服务、同机配对锁、内存上限与自检（支持 `--port`、`--data-dir`、`--memory`、`--public-url`、`--rotate-secret`、`--show-secret`、`--dry-run`） |
| `neuma vm status` | 只读查看 Linux 虚拟机托管服务、Linger、健康、同机配对锁与托管接收状态（`--show-secret` 查看配对密钥） |
| `neuma --help` / `neuma --version` | 查看命令选项或已安装版本 |

默认端口为 3000，不自动换端口。重复启动同一数据目录时复用已经就绪的实例；初始化或迁移尚未完成时提示等待。系统互斥锁使用只监听 `127.0.0.1` 的端口，进程退出后由系统释放。哈希冲突会阻止启动，不冒险重复加载同一数据目录。

更新时，先关闭运行中的服务，再执行同一安装命令并重新启动。升级和卸载程序不会删除用户数据。

Mac 源码开发使用仓库的严格构建入口。Windows 和 Linux 开发者先按下文准备原生程序。

```sh
npm ci --ignore-scripts
cp .env.example .env
npm start
```

`npm start` 先严格编译到 `dist/ts-build/package/` 再启动，开发数据、配置与 Agent 工作根仍指向源码仓库。安装版则从编译后的 `bin/neuma.cjs` 启动，两者的数据根规则不同。不要手改 dist，也不要将源码根直接作为 npm 安装包发布。

## 3. 数据与运行环境

安装目录只读取程序和静态资源。安装版默认数据根是用户主目录下的 `.neuma/`，其中模型设置保存在 `.env`，启动端口保存在 `installation.json`；环境变量优先于文件配置。源码版使用源码根的 `.neuma/` 和 `.env`。`npm start -- --open` 在编译并启动服务后打开实际就绪的本机地址。无模型配置也能打开网页设置页。

选用 Vertex AI 的本机用户可安装 Google Cloud CLI，运行 `gcloud auth application-default login` 登录，并在「设置 → 模型服务」填写 Google Cloud 项目 ID。Google 认证库随 NEUMA 安装。使用其他模型服务可直接在设置中填写服务商的 API Key。

当前交付按已评审方案选择运行方式：

- **内置 Node 操作**：`node-action` 仅使用 Node 内置模块，单次最多 120 秒；旧 `node-json` 交付保留兼容。
- **受管服务**目前只在 Apple 芯片 Mac 上支持 JavaScript 和 Python，平台准备经过校验的锁定依赖。首次使用 Python 时会准备受管环境。依赖类型、请求时限及隔离要求见[受管服务与流程](node-flow-and-fields.md#受管服务与流程)及[开发执行环境](node-flow-and-fields.md#开发执行环境)。
- **Docker 托管**：需要本机已经安装并启动 Docker 引擎；使用经核实并固定摘要的镜像和锁定依赖。它是条件支持路径，实际交付前仍需环境检查与执行验收。

生成程序通过平台授予的能力访问外部服务，不直接联网、监听端口或自行安装包。已有本机项目使用其自身环境和依赖，仍按用户明确启动时的当前账户权限运行。两种权限边界不复用，隔离探测失败会阻止生成程序执行。

配置外部业务服务见[连接配置流程](connections-guide.md#配置流程)。服务数据版本的迁移和回退见[激活与版本回退](node-flow-and-fields.md#激活与版本回退)。向 Codex 或本机程序开放助手时，见[本机接口指南](connections-guide.md#从-codex-调用智能体)。

<a id="linux-vm"></a>
### 在 Linux 虚拟机上常驻运行

[虚拟机托管](connections-guide.md#vm-hosting)采用“本机制作与迭代、云端纯托管运行”的分工。准备一台可信、独占的 Linux 虚拟机和普通用户账号。需要支持本机端口转发的 SSH 服务。系统密钥和代理模式使用本机 OpenSSH 客户端。密码或私钥文件直连使用随包安装的 `ssh2`，不读取 OpenSSH 别名。NEUMA 仍只监听 127.0.0.1，不要对外开放 3000。系统与 Node 版本见[支持范围](#1-当前支持与发布状态)。

使用 `neuma vm setup` 配置的远端服务默认启用 `NEUMA_VM_RECEIVE=1` 与 `NEUMA_VM_HOST_ONLY=1`（纯托管运行节点），只运行已部署的成品助手、定时任务和站内通知，不在云端新建或研发助手。计划随所在工作空间的 NEUMA 后台启动，无需再为每项任务配置系统定时器。确保系统时间准确。远端与本机独立保存计划；本机迭代出更高版本后，可在「设置 → 虚拟机托管」一键升级云端版本并保留云端记忆、工作文件与计划记录。

首次准备时，在虚拟机上使用包含本次功能的同版源码，以下示例假设代码位于 `~/neuma`。不要上传本机工作数据。先准备 Node、npm、C 编译器、静态 libc、pkg-config 与 GLib/GIO 开发文件，按以下步骤核对隔离程序。

```sh
cd ~/neuma
npm ci
sh native/isolation/build-linux.sh
sh native/projects/build-linux.sh
npm run build
node dist/ts-build/package/bin/neuma.cjs doctor
```

隔离不可用时先解决主机条件，国内外云主机的内核和权限配置可能不同。无需图形界面即可用 `NEUMA_VM_RECEIVE=1 node dist/ts-build/package/bin/neuma.cjs --no-open --port 3000` 临时检查。此入口使用安装版默认数据根 `~/.neuma/`。支持该协议的安装包也可使用 `NEUMA_VM_RECEIVE=1 neuma --no-open --port 3000`。旧版 npm 发布记录不覆盖这项新功能。

**在使用 systemd 的主机上保持后台在线。** 适用于任意 Linux 云主机或本地虚拟机。先关闭临时检查进程，再以专用普通用户（禁止 root）直接运行通用初始化命令：

```sh
neuma vm setup --port 3000
# 如需其他机器通过公网 HTTPS 反代或 Cloudflare Tunnel 凭 Key 调用云端 Agent：
neuma vm setup --port 3000 --public-url https://agents.example.com
# 仅预览生成的单元文件与系统检查、不写入文件：
neuma vm setup --port 3000 --dry-run
# 随时只读复查服务、Linger、健康与接收状态：
neuma vm status --port 3000
```

`neuma vm setup` 会自动核对安全执行隔离能力，在数据根以 `0600` 权限生成 256 位节点配对密钥（`vm-host-auth.json`，默认在非交互终端隐藏输出，可用 `neuma vm status --show-secret` 查看、`neuma vm setup --rotate-secret` 轮换，使同服务器其他普通账号访问 `127.0.0.1:<port>` 时全部返回 `401`），按宿主机总内存计算安全的 `MemoryMax` 与 `NODE_OPTIONS=--max-old-space-size`（总内存不超过 2 GiB 时启用轻量内存护栏，避免影响同机网站或其他服务，可用 `--memory <MiB>` 覆盖），以 `0600` 权限写入 `~/.config/systemd/user/neuma.service`（默认开启 `NEUMA_VM_RECEIVE=1`、`NEUMA_VM_HOST_ONLY=1` 与 `UMask=0077`；传入 `--public-url https://...` 时附加 `NEUMA_GATEWAY_PUBLIC_URL` 并输出仅放行 `/gateway/` 的最小 Nginx 反代片段），执行 `daemon-reload`、`enable` 和 `restart`，并复查 `127.0.0.1:<port>` 的 `/api/health`、认证/未认证 `/api/vm/peer`。如从源码构建产物运行，可用 `node dist/ts-build/package/bin/neuma.cjs vm setup --port 3000`。

若输出提示 `Linger=no`，按主机权限要求由管理员为该账号运行 `sudo loginctl enable-linger 用户名`，再退出 SSH 并从桌面重新连接验证。关闭接收时移除服务里的 `NEUMA_VM_RECEIVE`，在没有任务执行时重新加载配置并重启服务。停止常驻使用 `systemctl --user disable --now neuma.service`。这些操作会影响该工作区正在执行的任务。

## 4. 显式迁移源码版数据

先关闭旧服务，特别是可能没有数据锁的旧版本。目标必须不存在或为空，不合并、不覆盖已有数据：

```sh
neuma migrate --from <原源码目录> --data-dir <空目标目录>
neuma --data-dir <同一目标目录>
```

迁移持有两端数据锁，复制到目标同级临时目录，校验成功后整体 rename 发布；原文件保留，不初始化原 Store 或修改其运行状态。保留稳定 Agent ID、需求、记忆、已保存对话、研发代码、快照、预算和外部项目路径，会校验并重定位控制器管理的代码快照、正式规划和历史规划草稿。迁移沿用正式需求的 2 MiB 紧凑 UTF-8 JSON 上限和 Unicode 字符限制。目标启动后按现行控制器规则处理被中断的工作，不自动重放外部动作。

模型配置和凭据文件不复制，需在新设置页重新配置。迁移会跳过数据目录中旧版 Pi 的临时目录 `pi/` 和 `agents/<id>/pi/`。已绑定任务的 JSONL 会话保存在各自的业务目录，恢复时仍核验原文件和绑定。Skill 管理继续识别用户目录下的 `.pi/agent/skills` 和项目中的 `.pi/skills`。

未保存的浏览器或内存内容不属于文件迁移。链接文件、坏元数据、快照摘要不一致或超过预算时拒绝迁移。失败时清理临时目录，可修正问题后重试。

默认迁移限制：总量 256 MiB、单文件 16 MiB、控制器 JSON 8 MiB、最多 20000 条目，按 64 KiB 分块复制。扩大限制需要先评估实际数据和迁移预算，不能通过跳过验证取得成功。

### 项目登记库容量与恢复

项目登记保存在数据目录的 `projects.json`。常规写入上限为 2,000,000 个 UTF-8 字节。达到上限后，原有登记仍可使用。旧版本写出的超限文件在 8 MiB 以内仍可打开，可以逐个移除登记，缩小到上限以内后再添加项目。

超过 8 MiB 时，工作台其他功能仍可启动。恢复项目列表时先关闭 NEUMA，将 `projects.json` 完整备份到数据目录以外。在副本中保留顶层 `version: 1` 和 `projects` 数组，按项目移出暂时不用的完整条目，保留每条的原编号、路径及启动配置。确认副本是有效 JSON 且不超过 2,000,000 字节，再将副本放回数据目录并重启。项目源文件在各自的项目文件夹，备份保留全部原登记。

## 5. 构建、测试与打包

所有自有后端、前端、测试、安装与维护程序均以 TypeScript 维护并严格编译，关闭 `allowJs` 和 `skipLibCheck`，不使用 `noCheck`。Node `.mts`、浏览器 `.ts`、CLI `.cts` 分别发射成原 `.mjs`、`.js`、`.cjs` 路径。唯一自有 JavaScript 源码例外是薄的 `scripts/build.mjs`。原生辅助程序、Python 工作进程、Shell、HTML/CSS 和第三方资源保留对应格式。

当前源码由 NEUMA 负责会话执行，生产依赖直接声明传输用的 `undici`、生成编辑补丁的 `diff` 和解析 Skill 的 `yaml`。[本机模型能力目录](../src/runtime/model-catalog.mts)保留了旧目录的来源和许可。`pi-local-catalog` 用于识别这批能力数据，加载时无需安装 Pi SDK。调整依赖后先更新 `package-lock.json`，再执行 `npm run package:prepare` 同步 `npm-shrinkwrap.json`。

| 命令 | 验证或产物 |
| --- | --- |
| `npm run typecheck` | 严格检查全部自有 TypeScript |
| `npm run check:hygiene` | 检查源码依赖、测试登记、部分文档链接与误生成文件。覆盖范围见[引用检查](../scripts/hygiene-docs.mts) |
| `npm run build` | 编译到 `dist/ts-build/package/`，生成源码与产物摘要 |
| `npm run test:impact -- --list` / `npm run test:impact` | 在 Git 源码仓库预览关联文件与理由，或构建后执行选测。版本范围和本地报告见[自动选测与失败分析](test-maintenance.md#自动选测与失败分析) |
| `npm run test:unit` / `npm run test:integration` | 先构建，再运行对应层的产物测试 |
| `npm run e2e:journey` | 编译后在全新临时工作台验证主聊、制作、激活和页面交互 |
| `npm run test:browser` | 运行桌面页面回归及候选应用激活的放行、拦截实测，记录实际浏览器与跳过原因 |
| `npm test` | 先构建，再执行全量回归。外部浏览器和托管 Python 用例按环境开关运行 |
| `npm run package:prepare` | 同步 shrinkwrap 并生成编译 stage |
| `npm run package:pack` | 按平台准备资源，构建安装包到 `dist/npm/` |
| `npm run test:package:smoke` | 解包实际 `.tgz`，复用仓库 `node_modules`，验证页面构建与验收浏览器打开工作台 |
| `npm run test:package:install` | 独立安装实际 `.tgz` 的生产依赖，核对发布锁与依赖树均无 Pi 包，用包内模块验证模拟模型的工具往返、Skill 解析、隔离页面构建及验收浏览器启动 |
| `npm run release:preview:check` | 验证源码、编译产物、版本、发布标签、系统和处理器。Windows 和 Linux 还检查两份原生程序，Linux 另查 glibc 约束 |

同一源码目录同时只允许一次构建，持锁目录为 `dist/ts-build/.lock`，内含持有构建的进程号和开始时间。构建时按 Ctrl+C、关闭终端或收到结束信号，会先结束编译子进程、删除工作目录并释放锁，再按原信号退出。强制结束或断电留下的锁，下次构建发现持有进程已退出、锁早于本次开机或属于不含进程号的旧版空锁时自动回收，并清理遗留的 `.work-*` 目录。持有进程仍在运行时提示进程号并拒绝构建。实现与用例见[构建锁](../scripts/build-core.mts)和[构建管线测试](../test/build/build-pipeline.test.mts)。

测试按领域放在 `test/` 子目录，由 [scripts/run-tests.mts](../scripts/run-tests.mts) 显式登记并递归发现。新增或移动测试时更新源码的 `TEST_LAYERS`，条目使用相对 `test/` 的编译后路径。运行器为 Node 测试进程开启 `--expose-gc`，让内存释放用例可执行，文件并发为 1。构建失败、源码变化或产物摘要不匹配会阻止运行器使用过期产物。

定向验证先按[测试维护指南](test-maintenance.md#按改动选测试)选择相关文件，再执行 `npm run build`。下列命令分别列出分层清单、验证运行时的协议与恢复边界，以及在临时工作台通过模拟模型检查主聊制作、群组协作、文件交付和取消。直接运行编译产物前如有源码变更，须重新构建。

```sh
node dist/ts-build/package/scripts/run-tests.mjs integration --list
node --expose-gc --test --test-concurrency=1 dist/ts-build/package/test/runtime/model-adapter.test.mjs dist/ts-build/package/test/runtime/model-stream-bounds.test.mjs dist/ts-build/package/test/runtime/session-state.test.mjs dist/ts-build/package/test/runtime/execution-history.test.mjs
node dist/ts-build/package/test/helpers/unified-workspace-fixture.mjs --self-check
```

Apple 芯片 Mac 上，托管 Python 的研发、验收、服务与网关集成测试需要 `NEUMA_TEST_SERVICE_PYTHON` 指向[运行环境存储](../src/services/service-runtime.mts)的根目录。未设置时这些用例跳过。准备新环境会下载并校验项目锁定的 Python 归档。可在构建后用独立临时目录运行，已准备好的目录可直接复用。

```sh
export NEUMA_TEST_SERVICE_PYTHON="$(mktemp -d /tmp/neuma-python.XXXXXX)"
node --input-type=module -e 'import { ServiceRuntimeStore } from "./dist/ts-build/package/src/services/service-runtime.mjs"; await new ServiceRuntimeStore({ rootDir: process.env.NEUMA_TEST_SERVICE_PYTHON }).prepare("python");'
node --expose-gc --test --test-concurrency=1 dist/ts-build/package/test/services/managed-services.test.mjs dist/ts-build/package/test/services/python-gateway-integration.test.mjs
```

单元和集成测试会清除外部浏览器开关。`npm run test:browser` 显式启用浏览器测试。改动选测和全量回归沿用当前环境，设置 `NEUMA_REQUIRE_BROWSER_TESTS=1` 或指定 `NEUMA_TEST_BROWSER` 可启用外部浏览器。托管页面上线前的浏览器验收独立执行，通过后才能切换版本。

浏览器驱动使用生产依赖 `playwright-core`。研发试用、激活验收和桌面旅程共享浏览器选择逻辑。驱动在启动浏览器前先检查能否监听本机回环端口。监听受限时直接报告错误。每个候选默认限时 7 秒，须无头启动、打开 `about:blank`、执行脚本并正常退出。没有可用候选时拦住激活。

- Mac 和 Windows 默认只启动 Chrome Headless Shell。安装包使用随包程序（`bundled`），源码版查 Playwright 缓存（`playwright-cache`）。缺失或失败时不会自动尝试桌面应用。源码版可运行 `npx playwright-core install chromium --only-shell` 准备专用浏览器。
- Linux 安装版与源码版优先探测 PATH 与桌面安装位置中的 Chromium 系浏览器，再查本机 Playwright Chromium（含 headless shell）和 Firefox 缓存。
- 源码版可运行 `npm run test:browser`。显式指定 `NEUMA_TEST_BROWSER` 时只尝试该可执行文件。指定完整桌面应用后，启动异常可能触发系统提示。

默认视口为 1440 × 900。报告包含实际路径、来源、探活耗时和逐项跳过原因。桌面夹具遇到宿主或子帧的未捕获异常、控制台错误、请求失败或 HTTP 4xx/5xx 即失败。控制台警告单独记录，截图只写入调用方指定的位置。

<a id="agent-build-environment"></a>
### 托管页面构建与按需运行环境

2026-12-18 的本地源码新增[按需选库和环境交付](node-flow-and-fields.md#agent-environments)。第 1 节记录的旧版 npm 发行包不含这项更新。工作台安装时只带构建所需的 `esbuild@0.28.2`、`parse5@8.1.1`、`resolve.exports@2.0.3` 和[页面库目录](../src/services/page-libraries.json)等平台依赖。目录只含元数据，业务包在获准的制作阶段按实际选择准备。升级工具链需同步两份锁和[构建配置](../src/applications/page-bundle.mts)。

- 打包目标的 esbuild 原生可执行文件来自平台可选依赖。安装时保留对应目标的可选包，不能复制其他平台的 `node_modules`。从本机运行 `npm run package:pack`、`npm run test:package:smoke`、`npm run test:package:install`，核对只读安装目录、目录元数据、真实 JS 与 CSS 构建以及对应平台的验收浏览器。独立安装检查在禁用安装脚本的条件下运行。
- [构建器](../src/applications/page-compiler.mts)在受限的 Node 子进程接收已批准的虚拟文件，清空业务环境变量，调用固定的 esbuild。宿主先从安装目录解析三个工具的真实文件入口，子进程在读取页面输入前完成加载。通过链接复用工具时也不授予整个依赖目录的读取权限。Mac 另加系统沙箱。只允许单个浏览器 ESM 入口和静态可解析的导入，连同本地 CSS、图片和字体生成相对路径。禁用第三方构建插件、安装钩子、远端脚本和动态加载。构建超时或隔离不可用时停止。
- 源码和生成的页面文件分别按 200 项、单项 2 MiB、总计 10 MiB 计量。环境回执另限 2 MiB。[资源宿主](../src/applications/application-resources.mts)对同一宿主内的并发页面资源共限 96 MiB。交付后只按封存清单提供页面，打开和回滚时不重新打包。
- 依赖准备只按制作授权访问官方 npm 源、PyPI 元数据及 `files.pythonhosted.org` 的兼容 wheel。Apple 芯片 Mac 的受管 Python 3.13.16 使用[固定发布文件和校验值](../src/services/service-runtime.mts)，从 GitHub 及获准的发布资源域下载。Docker 需要事先具备引擎，基础镜像按官方来源与摘要核对。明确禁止联网时只核验已有本地工件，缺失即报告，工作 Agent 不继承下载权限。
- [原始包缓存](../src/services/dependency-cache.mts)、平台与运行时对应的依赖目录、[封存交付](../src/development/development-release.mts)分开管理。恢复先核对摘要，不按最新版本替换。保留活动版、历史版、待验候选和研发检查点所引用的文件。首次打开缓存时只清理超过 24 小时且原进程已退出的下载暂存文件。已发布的完整工件不按时长删除。搬迁时按第 4 节处理完整数据目录。

### 完整桌面用户旅程

修改源码后按[开发验证要求](../AGENTS.md#验证)选择测试。试跑、读报告和排查失败见 [neuma-e2e 自测技能](../.agents/skills/neuma-e2e/SKILL.md)。

安装依赖后，在源码目录运行以下命令。默认旅程用回环 HTTP 模型驱动 NEUMA 会话、需求预审、架构和研发控制器，在激活前和上线后用真实浏览器检查页面。启动器等待 `/api/health` 就绪。NEUMA 和假模型各自监听系统分配的本机端口，结束时关闭浏览器、服务并删除临时业务目录。

```sh
npm run e2e:journey
npm run e2e:journey -- --out /tmp/neuma-journey
npm run e2e:journey -- --live --observe --url http://127.0.0.1:3000 --agent <agentId>
npm run e2e:journey -- --live --scenario /tmp/my-journey.json --out /tmp/neuma-live
npm run e2e:journey -- --live --scenario /tmp/my-journey.json --record-sample /tmp/my-run.sample.json --out /tmp/neuma-record
npm run e2e:journey -- --replay /tmp/my-run.sample.json --out /tmp/neuma-replay
npm run e2e:journey -- --replay test/journey/samples/hosted-page-pass.sample.json
npm run e2e:journey -- --replay test/journey/samples/hosted-page-blocked.sample.json
```

- **免费试跑**从主聊发送固定的看板需求，补充指标和操作，点击“确认需求并开始制作”。同一工作台等到版本上线，再操作沙箱内的控件，核对页面桥、区域绘制摘要和四类浏览器错误。可用 `--scenario <文件>` 指定 `mode: "mock"` 的看板剧本。
- **只读观察**用 GET 读取已保存草稿、操作回执、研发和活动版本。可用 `--operation <opId>` 或 `--dev <devId>` 定位。页面检查默认开启，用 `--no-page-check` 关闭。观察器只读打开活动版本资源，使用独立的本机宿主核对桥接、内容和隐藏状态。旧服务通过本机实例锁匹配仓库或用户目录，按编号读取已保存的研发批次，并按活动清单逐项核对页面资源摘要。观察到失败批次时，终端报告对应节点并返回退出码 1，即使原先上线的版本还能打开。
- **隔离实盘**要求场景标记 `mode: "live"` 并显式传入 `--live`。NEUMA 从当前进程的环境变量解析模型运行配置，服务使用新建的临时业务目录。请在已配置模型环境变量的终端运行；实际模型调用按服务商计费。上线前验收使用真实研发交付的页面清单，上线后的工作台检查使用场景所描述控件的 CSS 选择器。
- **证据**包含 `journey-report.json` 和本次运行子目录中的 PNG。隔离旅程保存独立的 `activation.json`，候选被浏览器拦截时还会保存验收失败截图。省略 `--out` 时报告写入系统临时目录。重复使用输出目录会更新顶层报告，每次的截图使用独立目录。浏览器无法启动时，报告记录探活原因。

场景文件使用 UTF-8 JSON。话术为 2 至 20 轮，`timeoutMs` 为一次旅程的时间预算，可设为 10,000 至 1,800,000 毫秒。页面检查沿用候选清单的 `browserChecks`，包含至少一次操作和一次 `assert-changed`。操作可用点击、填写、滑块、动作、悬停、按键、滚轮和拖动。还可用 `assert-number` 核对读数，用 `assert-line` 核对 SVG 线段。画面变化单独判定。下面的场景把要验证的选择器写进了需求。

```json
{
  "name": "可调比例图",
  "mode": "live",
  "userTurns": [
    "帮我创建一个可视化比例的助手，先和我确认要如何输入并展示结果。",
    "我在讲课时使用。请在 NEUMA 托管页面提供 id 为 scale 的 0 到 100 滑块，初值 20。拖动后让 id 为 plot 的 SVG 柱条按比例改变长度，不需要联网。"
  ],
  "browserChecks": [
    { "kind": "range", "selector": "#scale", "value": 80 },
    { "kind": "assert-changed", "selector": "#plot" }
  ],
  "timeoutMs": 900000
}
```

**录制。** `--record-sample` 随隔离实盘使用。配置的模型可以是远端服务，也可以是实现同一 HTTP 协议的回环服务。录制代理监听系统分配的本机端口，按原模型配置和接口转发 JSON、SSE 及已启用的 Jev 请求。记录只写入显式指定、尚不存在的仓库外 JSON 文件。样本不接受业务目录、受保护路径或链接文件。

**脱敏。** v1 样本包含名称、UTC 录制日期、协议配置、用户话术、页面检查、预期停点和有序交互。请求正文转成匹配摘要，响应只保存状态、内容类型以及脱敏的 JSON 或 SSE 事件。凭据字段、已知密钥、上游地址和本机路径经过递归处理。工具参数和文本增量会拼回逻辑内容检查，避免一个值分散在多个事件里。发布文件前再检查完整序列化内容，发现敏感值会终止写入。话术、业务文本、生成的页面源码仍构成样本内容，分享时应选用可公开的业务示例。PNG 和诊断报告属于本次运行的本机证据。

**回放。** `--replay` 直接使用样本内的场景。也可把 `"replaySample": "my-run.sample.json"` 加入有相同话术和页面断言的场景文件，运行 `npm run e2e:journey -- --scenario /tmp/my-journey.json`。相对样本路径以场景文件所在目录为准。回放只使用回环模型服务。NEUMA 会话、控制器、候选验收和桌面页面在新目录实际运行，重新产生交付编号与画面证据。

请求签名覆盖接口、消息、工具定义和参数。运行时引用按本次编号和路径匹配，兼容旧录制样本的临时工作目录。自研运行时不再将工作目录附加到系统提示。用户话术仍逐字核对。请求错序、额外调用或正常停点仍有未消费条目时，报告给出交互序号、期望与实际摘要。意外提前停止时保留实际原因和消费数量。

仓库中的两份样本在 2026-12-14 录制的基础上，于 2026-12-18 用临时工作台和本机回环模拟模型更新。新平台能力、交互契约与试用工具改变了请求。沿用原话术、页面断言和预期停点。当前放行、拦截样本分别有 24、28 条交互。按各自样本核对完整消费与零上游请求。`pass` 核对画面变化和浏览器错误。`blocked` 在填写备注后检查 `#plot` 隐藏，候选仍显示该图形时退出码为 1，报告指向候选失败截图。样本和旅程工具随源码提供。[样本格式](../test/journey/cassette.mts) · [场景契约](../test/journey/scenario.mts) · [页面检查契约](../src/applications/browser-check-contract.mts)

源码维护的真实研发续测使用编译后的 `dist/ts-build/package/scripts/resume-development.mjs`，参数、后台查询和日志说明见[研发续测](node-flow-and-fields.md#研发续测)。它需要显式指定原数据目录和研发编号，不属于安装版自动启动或恢复流程。

发布包包含白名单中的编译后程序、前端与运行资源、Windows 或 Mac 的 Chrome Headless Shell 及其许可文件、Windows 或 Linux 对应的隔离与项目管理程序、命令入口、必要发布检查、README 演示图和依赖清单。实际文件检查拒绝 TypeScript 源码、用户数据、凭据、会话、材料、测试、开发日志及捆绑的本机 `node_modules`。依赖通过 `npm-shrinkwrap.json` 锁定。

Windows x64 维护者在 VS 2022 的 x64 开发者 PowerShell 内进行以下操作。使用 `Enter-VsDevShell` 时传入 `-Arch amd64`，构建脚本使用 `-Architecture x64`。请在独立源码副本中执行 `npm ci`，它会替换当前依赖目录。

```powershell
npm.cmd ci --ignore-scripts --no-audit --no-fund
.\native\isolation\build-windows.ps1 -Architecture x64
.\native\projects\build-windows.ps1 -Architecture x64
$env:PLAYWRIGHT_BROWSERS_PATH = Join-Path $PWD 'dist\playwright'
node node_modules/playwright-core/cli.js install --only-shell chromium
npm.cmd run release:preview:check
node dist/ts-build/package/bin/neuma.cjs doctor
npm.cmd run package:pack
npm.cmd run test:package:smoke
npm.cmd run test:package:install
```

隔离测试需要普通用户的交互式桌面和可由该用户完全控制的 NTFS 临时目录。服务会话中的 Node 可能在启动时退出。隔离失败时保留拒绝执行的默认行为，先在桌面运行 `node dist/ts-build/package/.github/scripts/diagnose-isolation.mjs` 核对各检查项。Windows 安装测试会运行包内 `doctor`，检查只读程序文件、页面与强制结束后重启。真实控制台 Ctrl+C 退出需另外验证。

Linux x64 在独立源码副本中准备 C 编译器、静态 glibc 开发文件、`pkg-config` 和 `libglib2.0-dev`。确认系统版 Chrome 或 Chromium 可以启动。执行以下命令构建并试装。

```sh
npm ci --ignore-scripts
sh native/isolation/build-linux.sh
sh native/projects/build-linux.sh
npm run release:preview:check
node dist/ts-build/package/bin/neuma.cjs doctor
npm run package:pack
npm run test:package:smoke
npm run test:package:install
```

Apple 芯片 Mac 的维护者在源码目录准备随包浏览器、生成 `.tgz` 并试装。

```sh
PLAYWRIGHT_BROWSERS_PATH="$PWD/dist/playwright" node node_modules/playwright-core/cli.js install --only-shell chromium
npm run package:pack
npm run test:package:smoke
npm run test:package:install
```

Mac 和 Windows 随包浏览器版本由锁定的 Playwright 依赖决定。打包只读取 `dist/playwright` 内的对应版本。独立安装检查清除浏览器路径覆盖并指向空缓存，核对 Mac 和 Windows 使用包内浏览器、Linux 使用 PATH 或桌面安装位置的系统浏览器打开工作台。为控制压缩包体积，Windows 无头浏览器只保留 `zh-CN`、`zh-TW`、`en-US`、`en-GB` 界面语言资源。

`package:pack` 本身不上传 npm。源码根直接 `npm pack` / `npm publish` 会被保护入口拒绝。独立临时安装会下载生产依赖；复用本机依赖的 smoke 检查不能代替它。每次准备发布都要检查实际包，不能用此前同名包或相同版本号代替当前产物。

## 6. 验证证据与边界

[2026-12-20 三平台验收](history/npm-preview-2026-12-20.md)分开记录同日先后发布的 preview.5 和 preview.6。查询 [preview.6 原包与 SHA-512](history/npm-preview-2026-12-20.md#公开包与摘要)或[各环境通过、跳过和复验情况](history/npm-preview-2026-12-20.md#验证范围)。

<a id="apple-芯片-mac-试用版实测"></a>
<a id="windows-x64-试用版实测"></a>
2026-12-13 的 [Mac 0.1.0-preview.4](history/npm-preview-2026-12-13.md#apple-芯片-mac-试用版实测)和 [Windows 0.1.0-preview.3.windows](history/npm-preview-2026-12-13.md#windows-x64-试用版实测)基于 `1128b17` 及各自的本机改动。历史安装结果仅适用于对应的包。

### Mac 与其他平台的验证范围

Mac CI 的 Node 26 扩展任务检出 Git 历史，用 `NEUMA_TEST_IMPACT_BASE` 指定拉取请求的目标提交、推送前提交或手动运行时的 `HEAD^`。测试脚本先生成预选清单，再用原全量测试的实际结果报告预选之外的失败文件。对照没有单独再跑一批测试。基线不可用时报告原因并继续全量。CI 日志打印对照摘要，详细报告保留在该次运行的工作目录中。

TypeScript M8 的本地验收已在 Mac ARM64 上用 Node 22.22.2、24.15.0、26.3.0 分别执行同包 smoke 和独立生产依赖安装，并检查只读程序目录、任意 cwd、网页资源、SDK、原生材料解析、设置保存、重启及 Ctrl+C。证据与当时的包摘要见 [M6–M8 实施与验收](history/typescript-m6-m8-results-2026-10-24.md)。这些是对应代码和安装包的历史结果，后续源码或依赖变化需要重新验证。

最低 Node 分支的上述安装验证已经完成；最低 macOS 与完整系统认证仍待补齐。现有受管 Python 执行证据不代表任意 Python 依赖都通过；当前文档也不声称真实 Docker 引擎验收已完成。Linux/Windows 原生历史检查不扩展当前 Mac 安装包的支持范围。 2026-10-18 的 Apple 芯片 Mac 验收记录覆盖 Node 和受管 Python、暂停继续、隔离、迁移和回退，该次 Docker 路径使用模拟控制。[当日验收记录](history/three-stage-implementation-2026-10-18.md)

Linux 和 Windows 的[手动原生检查](../.github/workflows/native-check.yml)在目标架构安装锁定的构建依赖，生成原生辅助程序后运行 `npm run build`，再从同一编译目录执行原生测试、`doctor` 和失败诊断。

[Mac CI](../.github/workflows/typescript-check.yml) 在拉取请求、推送到 main 或手动触发时，使用上述三组 Node 执行依赖安装、严格检查、hygiene、构建、同代次全量测试、preview 检查、实际打包、smoke 和独立安装。Node 26 任务在这次测试中开启外部浏览器和托管 Python，覆盖两份离线回放，并单独执行群组工作台自检。Node 22 和 24 沿用默认测试环境。核对远端结果时逐项查看实际运行、跳过和失败情况，工作流定义本身不能证明验证通过。

### Linux 与 Windows 云端试装

在 Mac 上用已登录且有仓库操作权限的 GitHub CLI 运行手动工作流。下面的命令一次选一个。`--ref` 指向远端分支，本机未推送的修改不会参与。公开仓库使用免费的 [GitHub 标准托管运行器](https://docs.github.com/en/actions/reference/runners/github-hosted-runners#standard-github-hosted-runners-for-public-repositories)。

```sh
gh workflow run native-check.yml --ref main -f target=all
gh workflow run native-check.yml --ref main -f target=linux-x64
gh workflow run native-check.yml --ref main -f target=linux-arm64
gh workflow run native-check.yml --ref main -f target=windows-x64
gh workflow run native-check.yml --ref main -f target=windows-x64-emulated
```

| 目标 | 主机与用途 |
| --- | --- |
| `all` | Ubuntu 24.04、26.04 各自的 x64 和 ARM64，加上两台 Windows 主机。六项原生检查，其中 Ubuntu 24.04 x64 和 Windows Server 2025 x64 还试装实际包。 |
| `linux-x64` | Ubuntu 24.04 x64，编译隔离与桌面门户程序，验证 glibc x64 试用包（标签 `linux`）及 `neuma vm setup --dry-run`。 |
| `linux-arm64` | Ubuntu 24.04 ARM64，编译隔离与桌面门户程序，验证 glibc ARM64 试用包（标签 `linux-arm64`）及 `neuma vm setup --dry-run`（需远端运行器实测确认）。 |
| `windows-x64` | Windows Server 2025，原生 x64。优先验证 x64 试用包。 |
| `windows-x64-emulated` | Windows 11 ARM，使用 x64 Node 和 x64 辅助程序，补充验证桌面系统上的模拟执行。 |
| `windows` | 在上述两台 Windows 主机分别原生运行 x64、ARM64 的隔离和项目适配测试及 `doctor`。此入口不试装，ARM64 通过也不改变 npm 支持范围。 |

试装使用 Node 26.15.0，保留源码清单和锁文件的平台约束。运行器用 C 编译器或 Visual Studio 编译两份原生程序，再从同一份 TypeScript 构建运行原生测试、`doctor` 和安装规则测试。Windows 按锁定版本准备随包浏览器，Linux 使用系统浏览器。打包后解包启动，再在独立目录安装同一份 `.tgz`，检查浏览器、设置保存和重启。Windows 检查强制结束，Linux 检查 SIGINT 退出。随后从编译目录执行回环模型桌面旅程，核对候选验收与实际启用的版本，以及两份报告中的页面、控制台、请求和 HTTP 错误。流程不会调用真实模型或发布 npm 包。

Linux 编译若缺少 GLib 开发文件，先刷新运行器的 Ubuntu 官方索引，再检查下载计划和大小限制。隔离启动失败时查看 `doctor` 与本次探测的错误。回环旅程通过[专用诊断](../.github/scripts/diagnose-journey.mts)记录原次失败的有限字段，包括状态、退出码和可用的原生错误编号。独立安装与桌面旅程均通过后，原生试装任务将 `.tgz` 和 `pack-result.json` 保存七天，归档名为 `native-package-linux-x64`、`native-package-linux-arm64` 和 `native-package-win32-x64`。原生辅助程序的独立归档只保留一天。

### Windows x64 云端试装

排查时先看失败步骤本身，随后运行的 `doctor` 和诊断脚本会另起探测。Windows 的固定隔离探测需复制 Node 并准备独立配置，最多使用 10 秒，同时遵守执行器更短的时限。实际任务的时限和安全校验不变。隔离程序为每次运行在私有运行目录创建独立的空 `openssl.cnf`，受限 Node 只能读取它。试装与隔离桌面旅程在启动前[预检临时目录](../scripts/windows-fixture.mts)。试装用实际包的数据目录锁，旅程用本次编译的锁。仅在 `127.0.0.1` 监听返回 `EACCES` 时换一个空目录，最多检查五个。选定目录后释放预检锁，正式启动失败仍报错。用户数据目录和正常启动行为不变。

2026-12-20 的[基线检查](https://github.com/Chriss09-ui/NEUMA/actions/runs/50583566425)在 Server 2025 上有六项隔离失败。[环境对照](https://github.com/Chriss09-ui/NEUMA/actions/runs/50584066877)确认它已经处于交互会话，受限 Node 退出码为 5，错误涉及 OpenSSL。改用独立配置后，[Server 2025 试装](https://github.com/Chriss09-ui/NEUMA/actions/runs/50584576862/job/156085001784)通过。同轮额外对照的 [Server 2022](https://github.com/Chriss09-ui/NEUMA/actions/runs/50584576862/job/156085002101) 在替换隔离恢复记录时遇到文件占用（Win32 32），这台机器未通过。

`94e2a4d` 的[双架构原生复查](https://github.com/Chriss09-ui/NEUMA/actions/runs/50585884091)中，两台主机各通过 47 项，各跳过一项 POSIX 专用测试，`doctor` 均通过。[Server 2025 x64 试用包](https://github.com/Chriss09-ui/NEUMA/actions/runs/50585411744)也通过解包、独立安装和离线桌面旅程。[Windows 11 模拟试装](https://github.com/Chriss09-ui/NEUMA/actions/runs/50585436069)通过两种安装，候选验收中的 `setPeriod` 动作失败。该次只返回了通用错误，无法确定底层原因。

同一提交的[模拟复测](https://github.com/Chriss09-ui/NEUMA/actions/runs/50586544501)捕获到权限回收时的共享冲突。[占用用例](https://github.com/Chriss09-ui/NEUMA/actions/runs/50587240442)在 Server 2025 上复现了相同位置和错误码。回收程序仅在按恢复记录打开对象、遇到共享冲突时等待，每次重新校验完整路径，整份记录累计最多等待 1.5 秒。超限仍按清理失败处理，业务脚本不会重跑。这个处理不改变 Server 2022 替换恢复记录的逻辑。

`6b21047` 的 [Server 2025 原生 x64 试装](https://github.com/Chriss09-ui/NEUMA/actions/runs/50587806656)、[Windows 11 ARM 模拟 x64 试装](https://github.com/Chriss09-ui/NEUMA/actions/runs/50587906303)和[双架构原生复查](https://github.com/Chriss09-ui/NEUMA/actions/runs/50588292716)均通过。每个任务通过了包括短暂占用在内的 48 项测试，仅跳过一项 POSIX 专用测试，`doctor` 正常。两个 x64 试装入口均完成解包、独立安装和离线桌面旅程，候选与启用版本相同，四类浏览器错误均为空。

在 Windows 上保存智能体 JSON（包括应用进度）时，读取句柄可能暂时阻止原子替换。遇到 `EPERM`、`EBUSY` 或 `EACCES` 时只有限重试同一次重命名。取消、原文件或临时文件变化、持续占用都会中止这次写入，业务动作不会因此重跑。Windows 原生检查用真实读取句柄验证进度保存。

Windows 11 原生 x64 普通用户桌面与真实控制台 Ctrl+C 仍需单独验证。试装清理临时目录时对 Windows 的短暂占用做有限重试。试装和清理同时失败会保留两份错误，任何一项失败均拦截交付包。

## 7. 发布维护与源码定位

维护者发布前应递增版本、同步清单与锁文件、重新生成 shrinkwrap，并对当前实际 `.tgz` 完成所需验证。公开上传需要明确授权。同批发布应核实 Mac 全量和 `target=all` 都通过且提交一致。分别下载 `typescript-package-node-26.3.0` 和两个原生 x64 包，先用 `pack-result.json` 核对文件名、版本和 SHA-512，再对三个原始文件逐一预演。示例中的变量应指向已验证的实际文件。

```sh
npm publish "$mac_tgz" --tag preview --access public --registry=https://registry.npmjs.org/ --dry-run
npm publish "$windows_tgz" --tag windows --access public --registry=https://registry.npmjs.org/ --dry-run
npm publish "$linux_tgz" --tag linux --access public --registry=https://registry.npmjs.org/ --dry-run
```

核实三个版本都可用后，去掉 `--dry-run` 分别上传。保留 `latest`。每次上传后比较 npm 版本、系统、处理器、libc、标签和 `dist.integrity` 与实际包记录。三个上传独立生效。按精确版本和标签复查，再从公开地址取回文件，比对原包摘要。已收到成功回执但索引或下载地址尚未更新时，保留回执并只读复查，避免重复发布。

`npm run release:check` 保留原有三平台完整发布门槛。它读取版本、辅助程序摘要及完整认证记录，不能通过手写未执行项为 true 放行。三种桌面试用包使用独立的试用版检查，完整系统认证仍由原流程裁定。

| 范围 | 当前源码或测试入口 |
| --- | --- |
| CLI 与实例生命周期 | `bin/neuma.cts`、`src/installation/installation-cli.mts`、`src/installation/installation-runtime.mts`、`src/installation/instance-lock.mts` |
| 数据迁移 | `src/installation/installation-migration.mts`、`test/installation/installation-migration.test.mts` |
| 源码与编译启动 | `scripts/build.mjs`、`scripts/build-core.mts`、`scripts/start-source.mts`、`test/installation/source-launcher.test.mts` |
| 打包与包验收 | `scripts/package-artifact.mts`、`scripts/smoke-package.mts`、`test/build/build-pipeline.test.mts` |
| 发布范围与完整门槛 | `scripts/check-preview-release.mts`、`scripts/check-release.mts`、`test/build/preview-release.test.mts`、`test/build/release.test.mts` |

当前安装与操作入口见 [README](../README.md)；旧 M0/M1 过渡说明、已发布包 SHA-1、旧测试数字、旧分支状态和三平台远程日志入口均保留在[安装历史档案](history/npm-installation-chronicle-2026-10.md)，不改写为本轮结果。

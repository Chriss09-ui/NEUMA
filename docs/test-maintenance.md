# NEUMA 测试维护指南

按[改动范围](#按改动选测试)选测试，用[自动选测](#自动选测与失败分析)核对遗漏。合并或删除用例前，先查[历史审计](#审计记录)，再按[复核步骤](#如何验证精简是否安全)验证。运行前提、分层命令与平台支持见[安装与发布维护](npm-installation.md#5-构建测试与打包)，执行授权见[开发约定](../AGENTS.md#验证)。

当前分层以[运行脚本](../scripts/run-tests.mts)和 `npm run check:hygiene` 的去重登记为准。登记检查只统计文件，实际通过、失败与跳过的用例数以对应版本的运行报告为准。

## 按改动选测试

先选直接决定结果的用例，再根据实际变更补充跨层验证。下表的第二列是起点，第三列说明何时值得多跑一层。产品实现从[源码导航](../ARCHITECTURE.md#按问题找源码)进入。

| 改动范围 | 先验证什么 | 什么时候再向外验证 |
| --- | --- | --- |
| 虚拟机绑定、宿主机初始化、助手部署升级与云端 API/MCP 网关 | [SSH 参数、分层诊断、双实例部署升级、云端计划代理与云端 API/MCP 网关](../test/services/vm-hosting.test.mts) · [助手云端面板与网关交互](../test/services/agent-cloud-ui.test.mts) · [本机与统一网关授权](../test/services/service-gateway.test.mts) · [Linux 宿主机配置、公网域名校验与内存护栏](../test/installation/vm-host-setup.test.mts) | 使用临时 SSH 服务和临时密钥验证指纹、密码与加密私钥、转发禁止/无监听/非 NEUMA/未开接收分层诊断、原地升级保留云端记忆与工作文件、云端定时任务代理与离线快照、本机 `/cloud/gateway/*` SSH 隧道直连（REST/MCP）、跨机公网域名持 Key 调用与管理面 403 拦截、429 防暴破限流以及远程签发/撤销。系统 SSH 配置、真实钥匙串、真实公网 TLS 反代与 Linux 实机常驻需另验。 |
| 纯托管边界、定时任务和站内通知 | [计划时区、重启和取消](../test/services/schedules.test.mts) · [纯托管拦截、云端计划代理与离线快照](../test/services/vm-hosting.test.mts) | 在临时工作台检查云端纯托管节点拦截制作/项目接口、本机保持唯一主工作台、本机统一代理云端定时任务与通知汇总、离线缓存降级、展开结果和暂停编辑。免费桌面旅程覆盖原有本机路径，不能替代定时任务专项。 |
| 需求澄清、预评估 | [草稿状态](../test/requirements/core.test.mts)、[候选与复核](../test/requirements/requirement-consultation.test.mts) | 确认、恢复、版本绑定改变时，验证[主聊交接与跨对话冲突](../test/collaboration/main-context-integration.test.mts)及[独立会话](../test/requirements/requirement-sessions.test.mts)。正文不变时，分别检查[新返需选择和等价重评](../test/collaboration/main-requirements.test.mts)。 |
| 主聊、群组、材料 | [主聊行为](../test/collaboration/main-agent.test.mts)、[群组控制](../test/collaboration/groups.test.mts) | 主对话发送时的输入清空、卡片与重试查[工作台交互](../test/collaboration/collaboration-ui.test.mts)，发送动效和减少动态效果查[桌面页面](../test/ui/browser-page.test.mts)。成员权限、文件分享或中断改变时，跑[群协作集成](../test/collaboration/groups-integration.test.mts)，核对成员可见范围、产物和停止状态。 |
| 群成员上下文、补读和压缩 | [预算与局部选择](../test/collaboration/group-context.test.mts)、[来源、并发与恢复](../test/collaboration/group-replies.test.mts) | 改请求时加[窗口](../test/runtime/model-context.test.mts)、[准入和结算](../test/runtime/session-state.test.mts)。改桌面时加[群界面](../test/collaboration/collaboration-ui.test.mts)、[静态入口](../test/server.test.mts)和[选测规则](../test/build/test-impact.test.mts) |
| 群内选人、讨论、审阅与群决定 | [消息寻址](../test/collaboration/group-routing.test.mts)、[独立意见和接话](../test/collaboration/group-replies.test.mts)、[分工与交付](../test/collaboration/groups.test.mts) | 用[协作接口](../test/collaboration/collaboration-api.test.mts)查用户确认与版本，用[工作台交互](../test/collaboration/collaboration-ui.test.mts)查草稿、打断和文件预览。改动态加载入口时核对[选测映射](../scripts/test-impact.mts)和[选测测试](../test/build/test-impact.test.mts)。 |
| 对话引导与排队 | [会话队列](../test/runtime/conversation-queue.test.mts)、[桌面输入框](../test/ui/browser-page.test.mts) | 验证引导顺序、工具回执、独立轮次、停止与恢复、跨助手隔离和清理。桌面用例「桌面三个聊天入口」用本地模型夹具检查输入、编辑、引导与主聊刷新。涉及群协作还需对照[群组回合](../test/collaboration/group-replies.test.mts)。 |
| 模型、工具、执行循环 | [协议适配](../test/runtime/model-adapter.test.mts)、[字节流](../test/runtime/model-stream-bounds.test.mts)、[会话状态](../test/runtime/session-state.test.mts) | 改动实际请求、记账、重试或工具副作用时，跑[模型与工具往返](../test/runtime/agent-loop.test.mts)。工具内抛错可能被捕获，在回调外核对次数、参数和回执。 |
| 历史、分支、压缩 | [历史读写](../test/runtime/execution-history.test.mts) | 改动角色投递、历史复用或压缩后首包时，查看[研发会话恢复](../test/development/development-session-recovery.test.mts)和[会话状态](../test/runtime/session-state.test.mts)，比对原文件和适配层实际收到的消息。核对二次压缩来源、完整工具配对、旧授权隔离、同一回执一次、摘要故障和请求前记账。 |
| 架构、评审、范围复核 | [分阶段契约](../test/architecture/architecture-design-stages.test.mts)、[平台说明和历史摘要](../test/architecture/platform-contract.test.mts)、[主评审检查点](../test/architecture/architecture-main-review-checkpoint.test.mts) | 改动阶段切换、退回和原会话续跑时，验证[管线集成](../test/architecture/architecture-design-integration.test.mts)及[范围复核恢复](../test/architecture/requirement-fidelity-recovery.test.mts)。 |
| 架构 JEV 准入与原判保护 | [评分与原回执](../test/architecture/architecture-review-judgment.test.mts)、[两道分类题的离线对照](../test/architecture/architecture-review-choice.test.mts)、[范围与修订](../test/architecture/architecture-fidelity-revision.test.mts) | 用[原生请求](../test/architecture/architecture-design-integration.test.mts)核对实际投递、无权请求次数为零、旧任务恢复和未证结论。涉及托管页提示再用[录制回放](../test/journey/cassette-browser.test.mts)比较各节点的共用段。 |
| 研发规划、开发、交付 | [规划契约](../test/development/development-contract.test.mts)、[续交](../test/development/development-submission-continuation.test.mts) | 改动工作区、文件授权或实际执行时，验证[研发集成](../test/development/development-integration.test.mts)、[交付验收](../test/development/acceptance-delivery-integration.test.mts)和[执行器](../test/development-executor.test.mts)。 |
| 研发角色、交接、平台与评分 | [上下文与权限](../test/development/development-context.test.mts)、[分组派单](../test/development/development-work-dispatch.test.mts)、[控制器](../test/development/development.test.mts) | 控制器测试含真实隔离执行，登记在集成组。核对原始工具、实际调用、长用例下的直接依赖、分组修复后的文件与证据版本、恢复和跨任务回归。线上评分查[取材](../test/development/development-judgment-materials.test.mts)，[离线两题](../test/development/development-review-choice.test.mts)在单元组用合成响应检查错误分流与弃权。提示变动按[自测技能](../.agents/skills/neuma-e2e/SKILL.md)跑旅程及两份回放。 |
| 助手、旧版本和操作 | [运行状态](../test/agents/agent-runtime.test.mts)、[操作回执](../test/agents/agent-operations.test.mts) | 版本切换、重启或失败回落时，查[实际可用版本](../test/agents/agent-active-runtime.test.mts)与[界面](../test/agents/agents-ui.test.mts)，同时确认旧版仍可用和新版真实失败。 |
| 托管应用、页面桥和激活 | [实例与上下文](../test/applications/application-context-ui.test.mts)、[页面与消息来源](../test/applications/application-ui.test.mts) | 改动交付、激活、绘制判定时，查[激活记录](../test/applications/activation-browser-integration.test.mts)和[真实候选页面](../test/applications/activation-browser.test.mts)。候选看板分两组验证页面交互与助手行为，各用独立工作台。两组都核对被拦截的新版不会改变已激活版本和交付历史。主聊到上线的路径再跑桌面旅程。 |
| 开发试用、探索和恢复 | [试用检查点](../test/development/page-probe.test.mts)、[进度与按需取图](../test/development/development-ui.test.mts) | 分别在登记、执行、证据落盘、提交后中断。核对已确认步骤、未知结果、跨助手拒绝、探索停用、重试计数和额度。 |
| 手势、独立复测与多轮对话 | [真实浏览器](../test/applications/activation-browser.test.mts)、[对话判定](../test/applications/activation-assistant.test.mts) | 使用[微积分夹具](../test/helpers/calculus-page.mts)分开核对直接输入、缩放后拖动的读数、绘制变化和几何。确认错误切线在正式验收被拦截，修复后重新验收。确认拖动只选中坐标文字时静止图形不算重绘。另查复位反例、通知迟到、换版回归、隔离撤销、遮挡和旧版保留。固定脚本不衡量真实模型发现率。 |
| 桌面布局、交互和富文本 | [布局操作](../test/ui/panel-resize.test.mts)、[富文本](../test/ui/rich-text.test.mts)、[协作界面](../test/collaboration/collaboration-ui.test.mts) | 涉及焦点、绘制、滚动与跨源错误时，用[侧栏布局](../test/ui/sidebar-layout.test.mts)和[真实浏览器](../test/ui/browser-page.test.mts)核对。 |
| 工作台确认框 | [主聊与群组](../test/collaboration/collaboration-ui.test.mts)、[私聊与草稿](../test/agents/agents-ui.test.mts)、[已存对话](../test/requirements/requirements-ui.test.mts)、[技能回收](../test/installation/skills-ui.test.mts) | [真实浏览器](../test/ui/browser-page.test.mts)验证默认取消、焦点恢复、快速重开和只提交一次。[项目界面](../test/projects/projects-ui.test.mts)验证等待确认时状态改变，以及停止失败后单独确认仅移除记录。 |
| 本机项目与进程 | [检查与启动方案](../test/projects/project-inspection.test.mts)、[项目界面](../test/projects/projects-ui.test.mts) | 涉及启停、进程归属和端口时，查[项目管理](../test/projects/projects.test.mts)、[平台进程](../test/project-platform.test.mts)与[运行快照](../test/project-runtime.test.mts)。 |
| 研发选库、页面构建和运行环境 | [本地打包、目录与并发缓存](../test/applications/page-bundle.test.mts)、[规划交接与直接依赖](../test/development/development-context.test.mts)、[后台解析与恢复](../test/services/service-dependencies.test.mts) | 变更补库、修复或用户决定时检查[修复调度](../test/runtime/repair-scheduler.test.mts)和[进度详情](../test/development/development-ui.test.mts)。交付变更要跑[内置后台与受管页面激活](../test/applications/activation-browser.test.mts)、[资源宿主](../test/applications/application-resources.test.mts)和两份旅程回放，改构建器再查[工具导入登记](../test/build/hygiene-graph.test.mts)和[实际安装包](npm-installation.md#agent-build-environment)的共享依赖、独立安装两条路径。 |
| 服务、连接、授权和迁移 | [网关](../test/services/service-gateway.test.mts)、[协议与取消](../test/services/connections-protocols.test.mts)、[迁移回退](../test/services/service-data-migrations.test.mts) | 涉及进程、真实序列化或文件传输时，加[托管服务](../test/services/managed-services.test.mts)和[Python 网关](../test/services/python-gateway-integration.test.mts)。 |
| 安装、Skill 与隔离 | [迁移](../test/installation/installation-migration.test.mts)、[Skill 边界](../test/installation/skills-boundaries.test.mts)、[原生隔离](../test/isolation-native.test.mts) | 改动安装包、锁文件或浏览器资源时，按[打包流程](npm-installation.md#5-构建测试与打包)分别验证解包和独立安装。初始加载大量校验规则时，在三条 Node 版本线上复核 [CLI 与源码入口](../test/installation/installation.test.mts)的 128 MiB 堆限制和[研发记录读取边界](../test/build/m4-development-boundaries.test.mts)。 |
| Windows 隔离与试装 | [只读启动配置与短暂占用](../test/development-executor.test.mts)、[进度原子保存](../test/agents/agent-storage.test.mts)、[试装与旅程的临时目录预检](../test/build/prepare-package.test.mts)、[同一次构建的入口](../test/build/build-pipeline.test.mts) | 按[云端试装](npm-installation.md#linux-与-windows-云端试装)先跑 `windows-x64`，需要 Windows 11 模拟对照时再跑 `windows-x64-emulated`。占用用例由宿主 Windows PowerShell 临时打开测试文件。隔离回收用例先等持锁进程就绪，再启动有独立时限的隔离脚本。分别核对隔离程序只执行一次且清理完成、进度在读取句柄释放后成功保存。存储用例另查持续占用、并发替换、取消与不可重试错误。保留原次探测的状态和错误码，单独核对实际安装与桌面旅程结果。验证 Windows 固定探测的启动时限时，另查短时限与正式任务参数。 |
| Linux 隔离与试装 | [原生隔离](../test/isolation-native.test.mts)、[试用包约束](../test/build/preview-release.test.mts)、[CLI](../test/installation/installation.test.mts) | 按[云端试装](npm-installation.md#linux-与-windows-云端试装)用 `linux-x64` 核对 glibc、可执行权限、系统浏览器及独立安装。`all` 另查 Ubuntu 双版本与两种架构，ARM64 仅验原生能力。 |
| 构建、测试登记和 HTTP 入口 | [分层选择](../test/build/test-layers.test.mts)、[登记](../test/build/hygiene-tests.test.mts)、[服务端](../test/server.test.mts) | 变更编译产物、构建锁与中断回收、原生入口或平台矩阵时，核对[构建管线](../test/build/build-pipeline.test.mts)、[Mac CI](../.github/workflows/typescript-check.yml)与[原生 CI](../.github/workflows/native-check.yml)。 |
| 桌面旅程、录制与回放 | [场景和只读观察](../test/journey/contract.test.mts)、[交互匹配](../test/journey/cassette-match.test.mts)、[录制传输](../test/journey/cassette.test.mts) | 变更旅程使用的协议、提示、工具或样本时，按[自测技能](../.agents/skills/neuma-e2e/SKILL.md)分别检查正常与拦截样本。额外核对[浏览器回放](../test/journey/cassette-browser.test.mts)中的外部请求数和证据绑定。 |

### 文档引用复核

`npm run check:hygiene` 的[文档检查](../scripts/hygiene-docs.mts)只扫描根目录的 `README.md`、`AGENTS.md` 和 `ARCHITECTURE.md`。它检查本地目标是否存在，跳过章节锚点和外部网址。`docs/` 下仅检查 `docs/images/` 与 `docs/typescript-` 开头的目标，其余引用只计数。输出中的“本地文档库引用”表示脚本跳过的范围，`docs/` 下的 Markdown 仍随主仓库提交。

1. 用 `git diff --cached --name-status` 核对拟提交的正文、档案和索引，用 `git diff --cached --check` 检查补丁格式。新增文件在暂存前可从 `git status --short` 查看。
2. 按引用所在文件的目录核对相对路径。用 `git ls-files -- docs` 确认目标已纳入主仓库，再核对标题锚点、显式 `id`、源码行号和示例命令。归档时从[历史索引](history/README.md)和原文档分别检查入口。
3. 带提交号的历史引用在对应版本核对。例如 `git show 0ac290e:package.json` 可查发布时的版本和脚本。现行用法另对照当前源码与测试。

### 自动选测与失败分析

日常修改先在源码仓库运行预览。先看变更和推荐的测试文件，再按上表补充跨进程、权限、浏览器和历史数据方面的验证。

```sh
npm run test:impact -- --list
npm run test:impact
npm run test:impact -- --base origin/main --list
npm run --silent test:impact -- --commit 525a07b --json
```

- 默认比较工作区与 `HEAD`，合并已暂存、未暂存和未跟踪的非忽略路径，改名按删除和新增处理。`--base` 指定本地已有的比较版本。`--commit` 只取该提交相对第一父提交的路径。二者互斥。所有模式都使用当前工作区的依赖图和代码，历史分析不能证明旧版本当时的行为。
- `--list` 和 `--json` 只临时编译分析工具，后者给出所有入选原因和未选中的间接路径。省略这两个参数时先严格构建，再按文件串行运行，沿用当前浏览器与托管 Python 开关。没有变更或仅改仓库根目录和 `docs/` 下的 Markdown 时可直接结束。若有待复核的未知改动且没有选中测试，会报错。选中全部文件时停在预览结果，本地全量仍遵循[执行约定](../AGENTS.md#验证)。
- [选测脚本](../scripts/test-impact.mts)从每个改动分别反查[依赖图](../scripts/hygiene-graph.mts)。运行时导入可以逐层追溯，纯类型边仅在起点跟随。测试本身改动、直接引用和测试助手链优先保留。只对静态导入难以表达的工具注入、旧平台评估、工作台资源、激活验收等场景补充业务规则。
- 单个路径关联超过一半测试文件时，保留最短距离的测试、直接引用、仅经过测试代码的路径以及业务规则命中项。其余间接路径列入 `indirect`。动态导入、缺失映射、构建变化或大范围依赖会提示复核。没有找到关联也不能据此判定没有风险。

运行后的 `dist/test-impact/latest.json` 保留本次范围、逐项结果和摘要。下一次运行按 Node 版本、系统、架构与环境开关筛选上一份报告，再按文件及嵌套标题比较。没有可比样本时不推断故障起点。检查报告时按下列顺序处理。

1. 先查 `counts` 和 `unverified`。父级汇总、取消、跳过和待办单独列出。`failureGroups` 按错误类型与消息摘要聚合，组内可能有多个原因。复现时保留 Node 终端输出，报告不存断言原文或调用栈。
2. 再查 `changes` 与 `unchangedAssertions`。同一构建的结果波动需要复跑。关联测试未改却出现断言失败时，对照需求和旧版行为判断是产品回归还是预期过时。例如平台评估变化后，旧样本要先验证构建被拦截，再验证重新确认后仍保留原有义务。不能直接把实际值写成新预期。
3. 用 `slowest` 找耗时用例。`repeated` 只标记同文件内完整标题重复的用例，跳过其历史比较。删减前仍须[验证独立证据](#如何验证精简是否安全)。工具不修改或删除用例。

[Mac CI 扩展任务](npm-installation.md#mac-与其他平台的验证范围)用同一批全量结果对照预选清单。`dist/test-impact/ci.json` 的 `missed` 给出预选之外的失败文件。先排查基线失败、环境差异和偶发问题，再为确认漏选的场景补规则和[选测回归](../test/build/test-impact.test.mts)。全量没有失败时，无法由此推算选测的漏检率。

### 运行与复验

在仓库根目录先构建，后续用同一份产物选择文件。直接调用 `node --test` 前若源码有变化，先重新构建。下例只列出分层清单并运行两组指定测试。

```sh
npm run check:hygiene
npm run build
node dist/ts-build/package/scripts/run-tests.mjs unit --list
node dist/ts-build/package/scripts/run-tests.mjs integration --list
node dist/ts-build/package/scripts/run-tests.mjs browser --list
node --expose-gc --test --test-concurrency=1 dist/ts-build/package/test/runtime/model-adapter.test.mjs dist/ts-build/package/test/runtime/model-stream-bounds.test.mjs
node --expose-gc --test --test-name-pattern="通用结构化提交通道保留" dist/ts-build/package/test/development/development-submission-continuation.test.mjs
```

- `--list` 返回文件。用 `--test-name-pattern` 过滤后核对实际命中的标题和数量，零匹配不能算通过。修订后还要完整跑相应文件，防止只测到某种排列。
- 单元与集成分层命令清除外部浏览器开关。直接运行编译文件会继承环境。浏览器层有普通断言和真实页面两类用例，核对实际浏览器、跳过原因与候选报告。
- `--expose-gc` 供[界面消息释放](../test/agents/agents-ui.test.mts#L218)和[动态提交规则释放](../test/development/conversation-verification.test.mts#L42)使用。[分层运行器](../scripts/run-tests.mts)已开启。Apple 芯片 Mac 的 `NEUMA_TEST_SERVICE_PYTHON` 指向准备好的运行环境根目录，设置方式见[安装指南](npm-installation.md#5-构建测试与打包)。
- [工作台自检](../test/helpers/unified-workspace-fixture.mts)用 `node dist/ts-build/package/test/helpers/unified-workspace-fixture.mjs --self-check` 检查主聊确认、群组分工、两份文件和取消。[桌面旅程](npm-installation.md#完整桌面用户旅程)另验实际页面与激活，两者不可互相代替。
- [成员交接与去重](group-collaboration-plan.md#handoff-plan)改动先跑[群工作](../test/collaboration/groups.test.mts)和[提问链](../test/collaboration/group-question.test.mts)。检查实际启动顺序、每次的工具权限、文件归属、同一条答复只恢复一次、嵌套追问先答后恢复、本人重领不重新开工、用户改稿与旧任务兼容。把模型请求、任务启动和交付文件分开计数，见[三人群复测](group-collaboration-plan.md#handoff-trial)。
- [群协作集成](../test/collaboration/groups-integration.test.mts)使用本机回环模拟模型，经过真实控制器与文件存储。核对普通直答、跨话题决定、首轮意见、定向追问与总结，再查缺少用户选择时零产物、补充后的文件引用。对照样本和验证边界见[群组实施记录](group-collaboration-plan.md#rollout)。
- [离线压力对照](../test/helpers/group-context-scenarios.mts)由群上下文用例调用，固定短问答、重复讨论、成组回执和独立历史，变动证据位置与读取策略。核对保留内容和真实送入的调用配对。这里的 token 是估算值。真实模型的请求、返修与交付见[实测记录](group-context-plan.md#rollout)，日常选测不会付费重跑。
- 仓库样本放行时核对交付版本、页面绘制变化和错误数组。拦截时退出 1 还须命中上线前浏览器验收、`#plot` 仍可见和候选截图。两条路径都应完整消费样本且零上游请求。不要通过直接更新摘要消除未知漂移。
- 本地全量回归按[开发约定](../AGENTS.md#验证)执行。报告区分已通过、失败、跳过和未运行。远端工作流定义、实跑日志、本机安装包和已发布版本分别取证。

<a id="本轮审计结论"></a>
<a id="优先修复会漏检的用例"></a><a id="可合并与可改写项"></a>
<a id="需要补证据的候选"></a><a id="保留的独立验证"></a>
<a id="本次精简与全量回归"></a>
<a id="必要性与独立性验证"></a><a id="执行独立性"></a>
<a id="故障对照后的处理建议"></a><a id="15-对相似用例的差异验证"></a>
<a id="数量和统计口径"></a>
## 审计记录

[2026-12-14 测试审计与回归](history/test-audit-2026-12-14.md)保留当时的源码摘要、环境、[独立性实验](history/test-audit-2026-12-14.md#必要性与独立性验证)和[统计口径](history/test-audit-2026-12-14.md#数量和统计口径)。复用结论前，先在当前版本重现对应条件。

| 原审计项 | 复核重点 |
| --- | --- |
| [A1–A5 漏检](history/test-audit-2026-12-14.md#优先修复会漏检的用例) | 优先检查错误派发、损坏回执下的记账、输入原始字节、头像资源内容和服务关闭顺序。 |
| [B1–B7 精简与回归](history/test-audit-2026-12-14.md#本次精简与全量回归) | 已合并或改写。按表中保留位置核对各角色、重启和界面行为仍有独立证据。 |
| [C1–C7 补充核对](history/test-audit-2026-12-14.md#故障对照后的处理建议) | 先查故障对照结果，再决定补强哪些断言。架构角色恢复分支和研发旧回执各有独立证据。 |
| [15 对相似用例](history/test-audit-2026-12-14.md#15-对相似用例的差异验证) | 按各自能捕获的故障判断是否重复。标题、代码相似度和一次独立运行都不足以证明等价。 |

## 如何验证精简是否安全

1. **定义实际风险。** 用一句话写清输入、外部可见结果和会破坏它的改动。先核对生产调用者、失败历史、权限和相邻测试。
2. **选主要证据。** 纯函数保护映射规则，集成测试验证实际传输、落盘和重启，浏览器验证焦点、渲染和跨窗口行为。多层保留时，分别列出只有该层才能发现的故障。
3. **做一次反向验证。** 例如换错文件、给错角色或改变取消顺序。证明故障已经触发，也证明测试能因此失败。对 `assert.rejects` 检查拒绝原因。对“不允许执行”在调用结束后检查外部计数，避免回调内抛错被当成预期失败。
4. **小批量维护。** 优先补强已确认的漏检，再核对疑似重复项。一次只改同一职责，记录原测试、保留位置和失败证据。删整个文件时更新 [TEST_LAYERS](../scripts/run-tests.mts) 和相应链接。调整混合层时同时核对 [ALLOWED_MIXED](../scripts/hygiene-tests.mts) 的例外理由。
5. **复跑并记录。** 同一版本、环境和参数下复跑目标文件与相关兄弟文件。界面、消息和交接变更按[验证规则](../AGENTS.md#验证)补旅程与回放。对比结果和耗时，保留失败与跳过原因。没有证明等价时继续保留。

### 维护记录模板

| 日期与版本 | 风险与测试入口 | 故障如何触发 | 处置与保留证据 | 复验范围与结果 |
| --- | --- | --- | --- | --- |
| 年月日、提交或源码摘要 | 保护的行为、文件与标题 | 实际到达的错误条件、观察值 | 保留、补强、合并或待查，列出承担验证的用例 | 运行命令、环境、通过/失败/跳过、耗时、未验证范围 |

**更新方式。** 日常增删用例以源码和分层清单为准，保留原审计快照。职责、测试入口、验证前提或处置结论发生变化时同步维护对应行。跨模块审计时重新构建并核对三个 `--list`，按文件路径和完整测试标题关联结果。核对新增的子测试与共享注册函数。用新日期、源码摘要和运行条件保存新快照，旧记录保持原统计口径。诊断只使用可公开或合成的测试数据。

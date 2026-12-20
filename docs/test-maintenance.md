# NEUMA 测试维护指南

改动前先查[选测表](#按改动选测试)，发现疑似重复时查[审计结论](#本轮审计结论)，准备精简时按[复核步骤](#如何验证精简是否安全)操作。运行前提、分层命令与平台支持统一见[安装与发布维护](npm-installation.md#5-构建测试与打包)。执行授权见[开发约定](../AGENTS.md#验证)。

**2026-12-14 精简后共 3,787 项。** [本次精简与全量回归](#本次精简与全量回归)记录减少的 6 项及保留的证据。[必要性与独立性验证](#必要性与独立性验证)保留精简前的单跑、换序和故障对照。后续优先补强 [A1–A5 的漏检](#优先修复会漏检的用例)。

## 按改动选测试

先选直接决定结果的用例，再根据实际变更补充跨层验证。下表的第二列是起点，第三列说明何时值得多跑一层。产品实现从[源码导航](../ARCHITECTURE.md#按问题找源码)进入。

| 改动范围 | 先验证什么 | 什么时候再向外验证 |
| --- | --- | --- |
| 需求澄清、预评估 | [草稿状态](../test/requirements/core.test.mts)、[候选与复核](../test/requirements/requirement-consultation.test.mts) | 确认、恢复、版本绑定改变时，验证[主聊交接与跨对话冲突](../test/collaboration/main-context-integration.test.mts)及[独立会话](../test/requirements/requirement-sessions.test.mts)。正文不变时，分别检查[新返需选择和等价重评](../test/collaboration/main-requirements.test.mts)。 |
| 主聊、群组、材料 | [主聊行为](../test/collaboration/main-agent.test.mts)、[群组控制](../test/collaboration/groups.test.mts) | 成员权限、文件分享或中断改变时，跑[群协作集成](../test/collaboration/groups-integration.test.mts)，核对成员可见范围、产物和停止状态。 |
| 群成员上下文、补读和压缩 | [预算与局部选择](../test/collaboration/group-context.test.mts)、[来源、并发与恢复](../test/collaboration/group-replies.test.mts) | 改请求时加[窗口](../test/runtime/model-context.test.mts)、[准入和结算](../test/runtime/session-state.test.mts)。改桌面时加[群界面](../test/collaboration/collaboration-ui.test.mts)、[静态入口](../test/server.test.mts)和[选测规则](../test/build/test-impact.test.mts) |
| 群内选人、讨论、审阅与群决定 | [消息寻址](../test/collaboration/group-routing.test.mts)、[独立意见和接话](../test/collaboration/group-replies.test.mts)、[分工与交付](../test/collaboration/groups.test.mts) | 用[协作接口](../test/collaboration/collaboration-api.test.mts)查用户确认与版本，用[工作台交互](../test/collaboration/collaboration-ui.test.mts)查草稿、打断和文件预览。改动态加载入口时核对[选测映射](../scripts/test-impact.mts)和[选测测试](../test/build/test-impact.test.mts)。 |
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
| 构建、测试登记和 HTTP 入口 | [分层选择](../test/build/test-layers.test.mts)、[登记](../test/build/hygiene-tests.test.mts)、[服务端](../test/server.test.mts) | 变更编译产物、原生入口或平台矩阵时，核对[构建管线](../test/build/build-pipeline.test.mts)、[Mac CI](../.github/workflows/typescript-check.yml)与[原生 CI](../.github/workflows/native-check.yml)。 |
| 桌面旅程、录制与回放 | [场景和只读观察](../test/journey/contract.test.mts)、[交互匹配](../test/journey/cassette-match.test.mts)、[录制传输](../test/journey/cassette.test.mts) | 变更旅程使用的协议、提示、工具或样本时，按[自测技能](../.agents/skills/neuma-e2e/SKILL.md)分别检查正常与拦截样本。额外核对[浏览器回放](../test/journey/cassette-browser.test.mts)中的外部请求数和证据绑定。 |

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

## 本次精简与全量回归

2026-12-14，分支 `codex/neuma-agent-runtime`，基于 `5325835` 加本机未提交变更。精简后构建的源码摘要为 `0087172097a9bdd14fcb065931772f6eeb394cb92935eac248198f1c66447ec8`。本次只调整测试和维护记录，保留全部 282 个文件及原分层。

| 改动和保留位置 | 减少项数 | 保留的独立检查 |
| --- | ---: | --- |
| B1 [结构化提交](../test/development/development-submission-continuation.test.mts#L257) | 2 | 三条成功用例的请求顺序和会话次数相同。现在一次核对规划、开发、评审各自的正式提交，每个会话一次提示，开发写文件、包内入口内容及独立评审通过。各角色的拒绝和续交场景仍分开。 |
| B3 [格式锁定后重启](../test/development/development-submission-continuation.test.mts#L210) | 1 | 保留旧配置从 1 调高到 12 的重启，合入按规划角色核对原会话文件的检查。恢复后仍有 4 次请求、3 次续交，无旧上限、无新增请求。 |
| B4 [异常集合](../test/build/hygiene-tests.test.mts#L7)与[真实登记](../test/build/hygiene-tests.test.mts#L25) | 1 | 两处都包含合法跨层文件，去掉单独放行用例。用非空发现集和登记差异替代文件数大于 240 的门槛，仍检查漏登、失效、重复及例外过期。 |
| B6 [文件库弹窗](../test/agents/agent-details.test.mts#L876) | 1 | 两条静态结构检查合为一条，核对控件唯一性、弹窗归属和可访问标签指向的真实标题。[关闭与焦点恢复](../test/agents/agent-details.test.mts#L939)独立保留。 |
| B7 [模型画像与预算](../test/runtime/model-profile.test.mts#L129) | 1 | 纯计算在一处检查官方目录、显式配置、未知与错配模型，补充超额申请封顶。执行循环仍检查[实际请求和短探针](../test/runtime/agent-loop.test.mts#L95)。 |
| B2 [群聊气泡](../test/collaboration/collaboration-ui.test.mts#L1390) | 0 | 去掉类名整串相等要求。继续核对角色、归属、发送者、接收者及正文顺序。 |
| B5 [确认需求](../test/collaboration/main-requirements.test.mts#L28)与[主聊交接](../test/collaboration/main-agent.test.mts#L545) | 0 | 去掉底层两条重复文案断言。底层核对先确认再保存、保存一次及需求绑定，主聊核对用户看到的提示和动作目标。 |

**全量结果。** 按用户要求运行一次 `npm test`，在 Apple 芯片 Mac 上启用本机 Google Chrome 与托管 Python。3,787 项全部通过，失败、取消、跳过、待办均为 0。测试阶段耗时 958.92 秒。逐一核对了 3,592 个顶层标题及 53 个父项下的 195 个子测试。未运行真实模型、Windows 或远端 CI。

**定向复验。** 9 个相关文件在默认顺序和随机种子 73 下各通过 329 项。9 个文件内部的执行顺序均有变化。另做 24 组内存对照，分别破坏各角色提交、恢复数据、气泡角色、跨层登记、主聊交接、弹窗关联和模型额度，22 组错误均被对应检查捕获。两组等价的类名、属性换序均通过。定向复验和故障对照不计入全量汇总。

**统计。** 顶层用例从 3,598 减至 3,592，另有 195 个子测试。单元 115 个文件、1,764 项，集成 157 个文件、1,997 项，浏览器 11 个文件、38 项。[制作进度](../test/agents/agent-build-view.test.mts)在后两层重复登记，合计时只算一次，扣除 12 项。精简前的分布和统计方法见[原始基线](#数量和统计口径)。

## 本轮审计结论

下文记录精简前的审计，源码摘要为 `f252c6c23ceb580076391f7e8b4a6bc931ea7a03829ed2817961311c15a979f1`。日期、分支与上方相同。B1–B7 已完成，A 和 C 项保持原审计结论。

### 优先修复会漏检的用例

对照实验在独立 Node 进程中进行。先对原始编译文件按名称筛选，再仅在内存中改变指定输入或增加观测点。使用合成数据和本机模拟服务。实验检验的是测试能否发现故障，不能由此推断正式程序已经出现同样的故障。

| 编号与保护目标 | 实测现象 | 建议的验收标准 |
| --- | --- | --- |
| A1 [架构修订拒绝损坏来源或新契约](../test/architecture/architecture-review-revision.test.mts#L177)，另见[契约变化](../test/architecture/architecture-review-revision.test.mts#L218) | 两条用例本应拦在角色派发之前。模拟错误派发 6 次，仍然 2/2 通过。`assert.rejects` 接受了 `runRole` 内 `assert.fail` 产生的异常。 | 先确认前置中断确实落在预期步骤并保存旧账。再匹配[来源核验](../src/architecture/architecture-review-revision.mts#L359)的具体错误，在回调外断言无新增派发、写入或额度重置。强行派发一次须失败。 |
| A2 [范围复核损坏回执与额度](../test/architecture/requirement-fidelity-recovery.test.mts#L234) | 原测试声称两次用尽。缺失、错误、截断和重复回执分别触发了一次 `charge`。回调自己抛错，测试仍通过。显式使用旧模式 `meterRequests: false` 后同一用例通过且未进入回调。[计数实现](../src/architecture/requirement-fidelity.mts#L414)在该回调之后累计。 | 初始、中断、恢复使用一致的额度模式。旧模式在回调外检查零新增记账尝试、零新请求、无有效结果。现行模式单独核对坏回执不能直接恢复成功。保留[有真实回执时免重跑](../test/architecture/requirement-fidelity-recovery.test.mts#L197)。实验只观察到回调进入，未产生真实扣费。 |
| A3 [工作进程输入字节](../test/requirements/input-framing-integration.test.mts#L57) | 将[发送端](../src/services/managed-service-manager.mts#L100)行尾从 LF 换成 CRLF，测试仍通过。子进程按行读取，去掉换行后自行补上 LF。 | 子进程直接累计原始字节到首个 LF，按独立构造的协议字段、动态请求编号与一个 LF 比对。CRLF、多余字段和编码错误应失败。保留[输入上界](../test/requirements/input-framing.test.mts)验证。 |
| A4 [头像资源路由](../test/server.test.mts#L230) | 模拟将六个遮罩请求都送到同一张 `core.png`，测试仍通过。当前只查状态、类型与解码后的文本长度。 | 用响应 `body` 与每个目标资产的原始字节对照。调换两张图应失败。保留 MIME、未知路径和越界拒绝。[素材本身的解码与尺寸](../test/agents/agent-avatar.test.mts#L35)仍有独立价值。 |
| A5 [关闭服务等待正在执行的请求](../test/runtime/model-connection-api.test.mts#L142)，另见同文件第 253、315 行 | 在内存中移除[等待活动请求](../src/server.mts#L687-L692)这一步，三项仍通过。观测到四次关闭执行到此时活动请求数均已归零。`Promise.all` 验证最终都结束，无法证明先后关系。 | 让探针收到取消后等待受控放行。先验证关闭尚未完成，再释放探针、核对服务退出和新请求 503。三条路由保留各自的取消和迟到响应检查。 |

**复验顺序。** 先证明原输入可通过，再让错误实现或错误条件确实到达被测位置，补强断言，确认同一错误能让用例失败，最后用原始实现重跑。A2 要先决定该用例验证当前模式还是旧版兼容规则，不能把旧额度加回现行流程。

### 可合并与可改写项

B1–B7 的[改动和保留位置](#本次精简与全量回归)已更新。合并前的对照结果见[故障对照后的处理建议](#故障对照后的处理建议)。

### 需要补证据的候选

以下为初查时提出的问题，按顺序编号 C1–C7。后续实测结果见[故障对照后的处理建议](#故障对照后的处理建议)。

| 范围 | 下一步检查 |
| --- | --- |
| [项目切页保留启动草稿](../test/projects/projects-ui.test.mts#L370) | 当前只看列表版本和渲染次数。用[有启动表单的项目](../public/project-view.ts#L119)实际输入未提交参数，轮询与切页后检查原值或最终提交。单独保留列表无变化时不重建。 |
| [连接探针时限](../test/helpers/connection-probe.mts#L76) | 两组共享用例只能证明完全停滞时会取消。对照[普通模型持续有正文仍成功](../test/runtime/model-connection.test.mts#L153)，给 [Jev](../test/requirements/jev-connection.test.mts) 增加持续来数据但累计超时的受控时钟用例。共享标题改为描述停滞。 |
| [Skill 恢复冲突](../test/installation/skills-boundaries.test.mts#L251) | 当前接受任意拒绝。匹配真实冲突原因，模拟无关的权限错误时应失败。保留新旧目录内容与回收记录验证，对照[重启恢复](../test/installation/skills.test.mts#L191)。 |
| [用尽旧预算](../test/runtime/execution-runtime.test.mts#L43) | 除了最后一次请求和零提交，核对拒绝来自轮次耗尽，而非无关异常。对照[正式续交](../test/architecture/architecture-submission-continuation.test.mts#L107)确认累计用量与续交次数。 |
| [原生 CI 入口](../test/build/build-pipeline.test.mts#L11) | 路径和构建顺序值得保留。检查删除 `--test` 或 `doctor` 参数是否会失败，按命令语义验证，避免锁死整行。 |
| [架构修订恢复矩阵](../test/architecture/architecture-revision-recovery.test.mts#L84) | 两个角色乘以 11 种故障。先对照[原因判断和角色分支](../src/architecture/architecture-revision-source.mts#L406)。只有证明故障共享判断且无角色特例时，才把原因表集中验证。分别保留设计者重启和评审者续评、输出截断、未知错误、历史绑定和额度断言。 |
| [研发恢复与旧回执](../test/development/development-session-recovery.test.mts#L219) | [材料回执用例](../test/development/development-session-recovery.test.mts#L297-L342)直接覆盖默认模式，[生产调用](../src/development/development.mts#L823)明确传 `latestOnly: true`。先找历史兼容消费者，并核对压缩后的第一份实际请求。恢复前压缩与工具续轮压缩是两个时序，不凭最后一轮正确就合并。 |

### 保留的独立验证

| 看起来相似的测试 | 各自能发现的故障 |
| --- | --- |
| [网关授权](../test/services/service-gateway.test.mts#L339)和[读取后复查](../test/services/service-gateway.test.mts#L266) | 初始授权正确也可能在等待磁盘时被撤销。产物、单任务、列表走不同读取路径，任一路遗漏二次核验都可能返回旧数据。 |
| [旧版重启](../test/agents/agent-active-runtime.test.mts#L28)、[版本判定](../test/agents/agent-runtime.test.mts#L127)和[工作台](../test/agents/agents-ui.test.mts#L2111) | 分别发现重启丢绑定、错误放行、界面丢失失败进度或输入草稿。 |
| [页面来源和幂等](../test/applications/application-ui.test.mts#L186)、[重载后的在途响应](../test/applications/application-context-ui.test.mts#L90)和[激活浏览器](../test/applications/activation-browser.test.mts#L908) | 分别检测伪造来源、旧文档响应进入新页面、正确数据在真实浏览器中没有绘制。 |
| [工作进程](../test/services/managed-services.test.mts#L39)和[完整 Python 网关](../test/services/python-gateway-integration.test.mts#L243) | 前者检查同一进程连续调用与隔离，后者跨 HTTP、MCP 和文件边界检查完整字节、分页及下载。 |
| [协议录制](../test/journey/cassette.test.mts#L16)、[离线重放](../test/journey/cassette-browser.test.mts#L16)与[桌面旅程](../test/journey/desktop.test.mts#L84) | 前者保护隐私和匹配规则，第二项验证关闭上游后仍可在新目录重走，第三项覆盖当前流程、失败证据和服务清理。旧样本与新流程可分别失效。 |
| [执行历史](../test/runtime/execution-history.test.mts)、[流式模型](../test/runtime/model-stream-bounds.test.mts)、[工具编号](../test/runtime/model-adapter.test.mts)与[并行取消](../test/runtime/session-state.test.mts#L424) | 损坏记录被静默忽略、无效字节被替换、重复调用实际执行、取消丢失拒绝回执是四种独立故障。四条回归均有此前先失败再通过的验证记录。 |

## 必要性与独立性验证

2026-12-14 在精简前的源码基线上验证。**运行顺序**和**能抓住哪些缺陷**分开判断。独立运行通过说明在本机能脱离其他顶层用例执行。要判断是否值得单独保留，还需比较同一个故障条件下相邻用例的结果。只要有独自发现的故障，就要保留那份证据。没有发现差异也只能说明在已试条件下重叠。

- 优先补强 A1–A5 和 C 项中的漏检。A1、A3、A4、A5 的临时改写都在正常实现上通过，在相应故障下失败。A2 还须区分现行与历史额度规则。
- B1、B3、B4、B6、B7 有重复流程或计算。B2、B5 只涉及断言。精简后复核了各组的故障检测能力。
- [15 对相似用例](#15-对相似用例的差异验证)中，14 对都找到了只能由各自一侧发现的不同故障，另一对只有一侧证明了独有价值。没有按相似度删除任何测试。

### 执行独立性

以 Node 26.3.0、Apple 芯片 Mac 的同一编译产物为基线。按完整标题筛选，每个顶层用例单独启动 Node 进程，核对标题、子测试数、通过数、跳过数和退出码。父项内的子测试仍继承该父项的准备过程。文件顶层初始化、公共夹具及平台环境仍会加载。

- **重点文件。** 44 个文件、915 个顶层用例及 29 个子测试，共 944 项。默认顺序、随机种子 73 和 20261214 均通过，零跳过。43 个可换序文件在种子 73 下都改变了文件内部顺序。915 个顶层用例再逐条单跑，结果与整组一致。
- **定向补测。** 在其他 54 个文件中补测 214 个顶层用例与 166 个子测试。按文件筛选后使用种子 73，另逐条独立运行，两个条件下 380 项均通过。两批合计覆盖全部多标题注册点、带子测试的父项及下表 15 对相似用例。
- **其他文件。** 剩余 184 个文件各自选 1 项单独运行，优先选取消、恢复、错误或边界场景，184 项均通过。这部分没有做文件内换序对照。

合计在 282 个文件中用 1,313 个独立进程核对顶层标题，连同 195 个子测试共 1,508 项，零失败、零跳过。其余 2,285 项没有在本轮单跑。每个进程仍会执行模块初始化。未验证所有执行顺序、同进程并发和不同平台的资源隔离。数量按同一标题去重，多次重复运行只计一次。

要复核顺序，可在支持随机化的 Node 26.3.0 上先构建，比较下列命令的实际输出。单跑前应核对完整标题，正则元字符需要转义。单条测试文件本身没有顺序可变。

```sh
node --expose-gc --test dist/ts-build/package/test/build/hygiene-tests.test.mjs
node --expose-gc --test --test-randomize --test-random-seed=73 dist/ts-build/package/test/build/hygiene-tests.test.mjs
node --expose-gc --test --test-name-pattern='^真实源码树的测试登记完整且无重复$' dist/ts-build/package/test/build/hygiene-tests.test.mjs
```

精简前的独立性实验只在临时进程里替换指定位置，执行结束后复核构建摘要。该阶段未改动产品、测试、CI 和样本，也未运行本地全量回归、真实模型、用户业务任务或远端 CI。上面的单跑命令使用精简后仍保留的标题。

### 故障对照后的处理建议

**先处理断言漏检。** A1–A5 均在独立进程里临时改用更强的检查。正常对照均通过，反向实验的行为如下。这里的“捕获”指测试因预期问题失败。实验版本没有写入仓库。

| 编号 | 临时检查 | 与原检查的实际差别 |
| --- | --- | --- |
| A1 | 在回调外核对角色调用次数及新增保存记录 | 错误派发时原两条均通过，补强后两条都能拦住。仍应限定拒绝原因。 |
| A2 | 计数放到回调外，分别核对当前与旧版额度模式 | 强制旧模式时零新增尝试。把当前模式误当成旧版两次上限时，计数检查能揭示额外尝试。应分开验证预算与证据是否可恢复。 |
| A3 | 在子进程中截取到首个 LF 的原始数据，以独立构造的协议对象比对 | 正常 LF 通过，改成 CRLF 时只有补强版失败。 |
| A4 | 逐个比较响应与目标资源的实际字节 | 正确文件通过，首个被错换的遮罩即被识别。 |
| A5 | 让主模型探针收到取消后等待放行，先查关闭是否完成 | 正常实现会等待。移除等待后，旧检查到达该点时有 0 项在途，补强后仍有 1 项，成功识别提前退出。Jev 和构建能力的取消检查仍保留。 |

**合并前的证据。** 下表保留当时的行号和处置建议。精简后的源码位置、实际处理与复验见[本次精简与全量回归](#本次精简与全量回归)。

| 编号 | 验证结果 | 处置 |
| --- | --- | --- |
| B1 | 分别让规划、开发、评审的结构化提交失效，三种故障每次均被全部三条捕获。原始请求角色顺序和会话次数相同 | 可将三次成功流程合为一次，保留三种角色的实际提交证据。这是本轮最明确的整条合并机会 |
| B2 | 改为检查角色成员关系后，合法调序通过，错误角色仍被捕获 | 换掉整串类名比较，保留角色、正文和归属 |
| B3 | 改变恢复后的文件名只有第 222 行发现，恢复旧上限只有第 210 行发现，清零续交数两条均发现 | 可共用一次重启过程，不能直接删任一边的检查 |
| B4 | 误拒合法混合文件时第 7、25、30 行都失败。放过非法重复仅第 7 行失败。模拟 240 个有效条目时数量门槛误报，去掉门槛后漏扫文件仍被发现 | 可以合并第 25 行的单独正例、去除数量门槛，保留真实树和异常集合 |
| B5 | 两段确认文字分别删掉时两层均捕获。去掉底层两条文字检查后，主聊仍能发现。错绑需求内容仅底层发现，动作目标错位仅主聊发现 | 去掉底层重复文案检查，保留两条业务测试 |
| B6 | 两条都查按钮关联。缺文件列表或标签错绑只有第一条发现，重复按钮只有第二条发现。标题元素改名造成悬空引用时原检查都漏过 | 共用属性解析，补标题真实存在。临时合并版对五种错误均失败，等价属性换序通过 |
| B7 | 两条都发现已知额度回退与默认值错误。目录来源损坏只有循环文件的纯计算用例发现，显式来源损坏只有画像用例发现。取消未知模型封顶时原六条均通过 | 可集中计算表并补超额输入。临时合并表通过正常对照并捕获六种错误。短探针 512 被替换为大额度时只有实际请求用例发现，单独保留 |

**补充候选的判定。** C1–C7 与上方“需要补证据的候选”按行对应。

| 编号 | 实测区分结果 | 处置 |
| --- | --- | --- |
| C1 项目草稿 | 列表或详情重建能被发现。切页时清空启动参数仍通过。接入真实详情渲染、填入启动参数并核对返回值后，清空会导致失败 | 保留刷新次数，补表单真实值 |
| C2 探针时限 | Jev 的总时限改为空闲时限，五条原检查均通过。临时增加持续分片时，正确实现一次请求超时并取消，错误实现成功。普通模型反向改成总时限时，现有持续正文用例能区分 | 补 Jev 的持续分片对照，保留两类探针的停滞与取消 |
| C3 Skill 冲突 | 用权限错误替代冲突，重启测试能识别，现场检查漏过。反向损坏新文件内容时只有现场检查发现 | 现场匹配冲突原因并核对两份原文，保留重启检查 |
| C4 旧预算 | 把已用 4 次再加 1 次的累计值误报为 1，三条原用例全过。补强后只有续跑回放能发现。改错耗尽原因后，从头用尽和续跑两边都能发现 | 补具体原因、累计 5 次、零续交，保留从头与恢复两种起点 |
| C5 原生 CI | 单独去掉测试标志或诊断命令参数，原检查仍过。删一条入口能被发现。临时按子命令语义核对后，两种漏参均失败，合法顺序调整通过 | 保留路径与构建顺序，补子命令。该实验只检查工作流配置 |
| C6 架构恢复矩阵 | 逐个排除 11 种共享原因，两个角色的相应用例都失败。仅损坏某个角色的恢复分支时，限流和输出截断对照都只有该角色失败 | 保留两个恢复分支。可以研究集中检查共享原因，暂不能证明其余交叉组合可删 |
| C7 研发恢复 | 恢复前压缩后，只在首个开发请求丢失原要求，后续请求正常，原检查漏过。工具后压缩的首个开发请求缺失时，对应检查失败。禁用旧回执复用和错误接受异绑定分别只有第 229、256 行发现 | 补首个请求的检查。当前三个控制器场景的 24 次调用均走最新投递。旧路径正反例有独立价值，保留到兼容边界确认 |

**对原先建议保留的六类测试也做了抽样。** 以下按 R1–R6 排列。下列结果验证的是局部独立价值，不能证明每一层里的所有用例都有必要。

- 网关 12 项中，分别模拟单任务、列表、文件读取后漏查，只有对应的 2、2、1 项失败。中央授权验证不能代替三个读完后的检查。
- 旧版可用性分别模拟错取最新架构、取消时误判和切回时清空草稿，三个目标各自只有一条失败。
- 页面桥分别丢失文档代次、请求去重、解绑后禁止回复的保护，三个故障各自只触发一条失败。
- 让 Python 进程不再累计状态和损坏下载页，前者只有托管进程测试发现，后者只有网关测试发现。
- 回放匹配分别忽略工具声明、破坏修复任务编号绑定、把用户文本当临时工作目录处理，三条匹配测试各自只发现一种。这次没有重新覆盖整个录制和桌面闭环。
- 在八条运行时对照中，角色类型、无效字节、调用编号以及并行取消故障只影响各自的目标。取消时若遇迟到成功就立刻抛错，只有迟到成功排在拒绝之前的排列会暴露回执丢失。

### 15 对相似用例的差异验证

对 3,447 个不同注册点的编译回调做结构筛选。把字符串、数值归一化，保留标识符与运算符，取连续 5 个词法单元组成的集合，以交集大小除以并集大小。至少 32 个词法单元的 3,445 个注册点中，有 15 对相似度达到 0.75。这个阈值只用于挑选人工复核对象。另有 84 个注册点展开多个标题，同一注册点的重复运行需单独看参数是否改变行为，见 B1。

每行的故障只改变对应路径或输入。左、右分别指前后两个源码位置。前 14 对具有双向证据，最后一对只取得单向证据。一个位置可能展开多个标题，不能由一对的结果外推到其他参数组合。

| 左侧与右侧 | 只被左侧发现 | 只被右侧发现 |
| --- | --- | --- |
| 面板拖动 [254](../test/ui/panel-resize.test.mts#L254) / [265](../test/ui/panel-resize.test.mts#L265) | 最小宽度停顿后松手误折叠 | 向右调宽后仍累计上次拉动 |
| 面板预览 [452](../test/ui/panel-resize.test.mts#L452) / [461](../test/ui/panel-resize.test.mts#L461) | 松手后把受限宽度存为偏好 | 预览时越过宽度上限 |
| 栏目开合 [259](../test/ui/shell.test.mts#L259) / [299](../test/ui/shell.test.mts#L299) | 主导航写存储失败时抛错 | 项目栏写存储失败时抛错 |
| 制作入口 [78](../test/agents/agent-build-view.test.mts#L78) / [85](../test/agents/agent-build-view.test.mts#L85) | 模块已保存后丢失继续整合按钮标签 | 已有评审时丢失评审修订按钮标签 |
| 文档引用 [28](../test/build/hygiene-docs.test.mts#L28) / [44](../test/build/hygiene-docs.test.mts#L44) | 把外部链接当成本地文件 | 先解码再分离锚点，误截文件名内的井号 |
| 架构准入 [144](../test/architecture/architecture-module-output-limit.test.mts#L144) / [161](../test/architecture/architecture-module-output-limit.test.mts#L161) | 漏记设计者顶层拒发 | 汇总时漏记子模块拒发 |
| [提交续接 124](../test/architecture/architecture-submission-continuation.test.mts#L124) / [未提交草稿 336](../test/architecture/architecture-unsubmitted-draft.test.mts#L336) | 额外新建无用会话 | 虚增草稿次数。只有截断分支实际收到了完整 JSON，错误和取消分支不能代替它 |
| 已解决问题复用 [95](../test/architecture/architecture-feedback-closure-reuse.test.mts#L95) / [102](../test/architecture/architecture-feedback-closure-reuse.test.mts#L102) | 只按旧编号找，改名后误判 | 改名且移动后按全局同文错误复用 |
| 群内追问 [145](../test/collaboration/group-replies.test.mts#L145) / [157](../test/collaboration/group-replies.test.mts#L157) | 多允许一层自动接话 | 禁止向前一个发言者正常追问 |
| 需求删除 [491](../test/requirements/requirements-ui.test.mts#L491) / [505](../test/requirements/requirements-ui.test.mts#L505) | 忽略导入记录的删除标记 | 忽略待同步状态的删除标记 |
| 服务错误 [110](../test/runtime/model-connection-api.test.mts#L110) / [222](../test/runtime/model-connection-api.test.mts#L222) | 主模型路由暴露合成的内部错误 | Jev 路由暴露合成的内部错误 |
| 关闭取消 [142](../test/runtime/model-connection-api.test.mts#L142) / [253](../test/runtime/model-connection-api.test.mts#L253) | 主模型探针漏传取消信号 | Jev 探针漏传取消信号。两者都不能证明关闭等待顺序，见 A5 |
| 模型设置 [105](../test/runtime/settings-ui.test.mts#L105) / [117](../test/runtime/settings-ui.test.mts#L117) | Vertex 项目名残留首尾空格 | OpenAI 发出错误认证标记 |
| 测试中取消 [178](../test/runtime/settings-ui.test.mts#L178) / [337](../test/runtime/settings-ui.test.mts#L337) | 只禁用主模型的取消按钮 | 只禁用 Jev 的取消按钮 |
| 探针额度 [245](../test/runtime/model-connection.test.mts#L245) / [275](../test/runtime/model-connection.test.mts#L275) | 尚未找到独有错误。放宽到五轮时两条都失败 | 同一失败轮重复撤回预算。暂保留普通路径和重试路径 |

## 数量和统计口径

2026-12-18 新增页面构建单元测试。当前分层以[运行脚本](../scripts/run-tests.mts)和 `npm run check:hygiene` 的去重登记为准。以下历史审计保留当时的文件数和执行范围。

**精简前的审计基线（3,793 项）**，不设最低用例数。表中每行按测试文件所在目录归属，跨领域用例只归入一行。最后一列仅指 2026-12-14 上一轮维护的 44 个定向文件与 11 个浏览器文件，不含本次实验、之前迁移时运行的其他批次或独立脚本。

| 目录 | 文件 | 顶层 | 子测试 | 合计 | 上轮通过 |
| --- | ---: | ---: | ---: | ---: | ---: |
| [architecture](../test/architecture/) | 65 | 899 | 128 | 1,027 | 192 |
| [development](../test/development/) | 44 | 532 | 33 | 565 | 189 |
| [collaboration](../test/collaboration/) | 23 | 422 | 8 | 430 | 10 |
| [agents](../test/agents/) | 23 | 391 | 5 | 396 | 116 |
| [runtime](../test/runtime/) | 24 | 331 | 2 | 333 | 171 |
| [requirements](../test/requirements/) | 21 | 279 | 2 | 281 | 0 |
| [ui](../test/ui/) | 12 | 148 | 0 | 148 | 5 |
| [applications](../test/applications/) | 18 | 127 | 10 | 137 | 17 |
| [services](../test/services/) | 12 | 114 | 5 | 119 | 17 |
| [installation](../test/installation/) | 8 | 99 | 0 | 99 | 0 |
| [projects](../test/projects/) | 9 | 96 | 2 | 98 | 17 |
| [test 根目录](../test/) | 5 | 76 | 0 | 76 | 29 |
| [build](../test/build/) | 13 | 70 | 0 | 70 | 13 |
| [journey](../test/journey/) | 5 | 14 | 0 | 14 | 14 |
| **去重合计** | **282** | **3,598** | **195** | **3,793** | **790** |

- 分层清单为单元 115 个文件、1,766 项，集成 157 个文件、2,001 项，浏览器 11 个文件、38 项。[制作进度](../test/agents/agent-build-view.test.mts)在后两层各登记一次，包含 10 项普通状态检查和 2 项浏览器验证。合计扣除 1 个文件、12 项。分层为文件归类，浏览器层 38 项中还有不启动浏览器的用例。
- [登记检查](../scripts/hygiene-tests.mts)只核对文件。本次核实产物摘要后，在临时进程接收 `node:test` 注册参数而不执行测试回调，按入口逐个导入。按调用位置匹配回源码的 3,447 个注册点，保留循环和[共享连接夹具](../test/helpers/connection-probe.mts)生成的不同标题。再逐处核对 53 个父测试中的 54 处 `t.test` 及参数表，展开 195 个子测试。按此口径回算上轮定向为 718 个顶层加 34 个子测试，与 752 项实跑结果一致。
- 3,793 包含父测试和子测试。若只数不再包含子测试的条目，则为 3,740。普通循环里的多次断言不拆分计数。不同平台、开关和提前失败都会影响实际汇总。源码行数、注册数与通过数都不能代替覆盖率。
- 全部顶层标题和回调文本经机械比较，未找到完全同名的顶层条目或不同注册点上逐字相同的编译后回调。B1 说明同一注册点也会生成重复行为。另有 15 项回调内未直接出现 `assert` 调用，已查到[拒绝原因辅助断言](../test/architecture/architecture-repair-evidence.test.mts#L46)和[布局辅助断言](../test/helpers/sidebar-layout.mts#L164)等委托路径。53 项出现直接检查类名相关属性的写法，属于复核线索。不能据这些匹配数批量裁剪。
- 上轮 752 项定向测试在并发 2 下约 122 秒，38 项浏览器测试串行约 290 秒。其中[录制与回放](../test/journey/cassette-browser.test.mts#L16)约 74 秒，[候选通过与拦截](../test/applications/activation-browser.test.mts#L908)约 51 秒，[空白遮层复核](../test/applications/activation-browser.test.mts#L825)约 42 秒。三项合计约占该次浏览器层耗时的 58%。先检查重复启动成本，保留独立工作目录、浏览器上下文和失败证据。这是一次本机测量，不能当作稳定耗时预算。
- 精简前的盘点覆盖文件、注册标题、层级、参数化和静态特征，重点复核了以上风险和相邻实现。未逐个证明所有条目的独立必要性。当时未运行本地全量回归、真实模型、Windows 或远端 CI。独立桌面命令、打包验证和工作台自检不加入 Node 测试数量。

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

**更新方式。** 日常增删用例以源码和分层清单为准，不需每次重写本次基线。职责、测试入口、验证前提或处置结论发生变化时同步维护对应行。跨模块审计时重新构建并核对三个 `--list`，按文件路径和完整测试标题关联结果。核对新增的子测试与共享注册函数。用新日期、源码摘要和运行条件保存新快照，旧记录保持原统计口径。诊断只使用可公开或合成的测试数据。

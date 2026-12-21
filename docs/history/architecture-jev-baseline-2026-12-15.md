# NEUMA 架构层改造前核对与首轮验证（2026-12-15）

摘自[架构层改造与 JEV 使用方案](../architecture-jev-plan.md#implementation)。带行号的源码链接固定在改造前的 [a3154bd](https://github.com/Chriss09-ui/NEUMA/commit/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e)。首轮验证和清单记录 12 月 15 日的 `codex/architecture` 工作区，合入主线的改动见 [4bd6507](https://github.com/Chriss09-ui/NEUMA/commit/4bd6507dc80e3df972f9474b1ac09f3d8b2886d0)。保留原节号，评分公式见[原方案第 1.2 节](../architecture-jev-plan.md#score)。

<a id="baseline"></a>
## 1.1 改造前的四条业务判断路径

| 位置 | 基线交给 JEV 的问题 | 基线程序如何使用结果 |
| --- | --- | --- |
| [需求澄清](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/requirements/core.mts)与[回答判断](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/requirements/answer-review.mts) | 符合条件时选一个业务疑点，回答充分度为 0–2 档，建议采纳为接受、拒绝、附条件、不明确四选一 | 某档概率严格大于其余之和才明确，否则保留不明。是否再问由后续逻辑处理。不能据此批准制作、外发或扩权 |
| [架构分组评审](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/architecture/architecture-review-judgment.mts) | 对阻塞问题、未通过主题、不充分验收、未关闭旧问题逐条核对。组内已有对应具体问题时跳过相应汇总标记 | 新判定采用 `group-jev-v5`。必要性和过严度决定是否保留打回。依据分类、置信度及分歧只记录。有效结论也用于核对旧候选是否确需修订 |
| [架构范围裁决](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/architecture/architecture-fidelity-judgment.mts) | 范围报告非 `preserved` 且列出限制时，逐条询问必要性和过严度。没有依据分类题 | 过滤被撤销限制，按剩余限制关联的需求编号生成有效报告，之后再做结构和冻结事实校验 |
| [研发评审](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/development/development-review-judgment.mts) | 规划、任务、整体评审中的阻塞异议，同样有两分一分类 | 新策略 v9 仍用 75/50。自 v6 起 `contradicted` 会把有效必要分归零，`unproven` 不能自行区分证据不足。实际测试与验收结果仍独立有效 |

另有[设置页连通性测试](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/model-connection.mts)，它只检验服务能否返回合法结果。不能用试连成功证明模型在本项目判得准。接口与题面见[请求实现](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/requirements/providers.mts)，源码默认型号为 `jev-1.14.0`，可配置。未检查任何个人配置或真实服务。

<a id="scope"></a>
## 1.3 已复现的范围合并错误

[范围报告校验](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/architecture/requirement-fidelity.mts#L202-L216)对 `narrowed` 要求负向检查与限制逐项对应。`unproven` 没有相同的对应要求。[有效报告生成](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/architecture/architecture-fidelity-judgment.mts#L52-L58)对未出现在保留限制列表中的需求统一写入三个正向标记。

用下面的最小测试检查[范围入口](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/architecture/architecture.mts#L2347-L2369)、报告生成、再次校验和恢复读取四处实际结果。

1. 原报告是 `unproven`。R1 的 `deliveryPreserved=false`，无法证明附件已完整纳入输出，未列 R1 限制。R2 有一条关于文件格式的具体限制。
2. 固定回执只撤销 R2 的限制，检查 R1 的三项标记是否被改写，整体是否变成 `preserved`。
3. 新策略用同一原报告另建测试，检查范围 JEV 零调用、R1 保持未证。只有同版材料的独立正面核对才能更改。再测同一需求下两条限制只被反证一条。

**复现结果**　模拟旧回执撤销 R2 后，原算法将 R1 的未证标记改为正向，重新校验仍能通过。修复后新任务不发范围评分，旧回执可核验但不能证明 R1。已验证[两个限制只撤销一个](../../test/architecture/architecture-fidelity-revision.test.mts)、[旧交付的复用和就绪](../../test/architecture/architecture-deferred-verification.test.mts)。这是受控反例，未据此认定任何真实交付误放。

<a id="capabilities"></a>
## 2.3 平台能力投递差异

**改造前核实到的差异**　下表依据当时的源码和实际截取的开场。修正后的测试见[实施记录](../architecture-jev-plan.md#implementation)。

| 位置 | 基线证据 | 处理办法 |
| --- | --- | --- |
| 需求预评估与架构选型 | [需求说明](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/architecture/platform-contract.mts#L172-L191)把托管页写成使用 `node-action` 协议 2，另列受管服务。[原测试](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/test/architecture/platform-contract.test.mts#L170-L180)还匹配这句话。[架构规程](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/architecture/architecture-prompts.mts#L49-L53)、[范围复核](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/architecture/requirement-fidelity.mts#L487)和[研发配置](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/development/development-execution-config.mts#L13-L27)允许托管页搭配受管服务，见[现有页面用例](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/test/applications/activation-browser.test.mts#L85-L101) | 页面决定交互入口和研发验收责任。后台按已批准的 `execution` 选择。需求阶段说明两条合法路径，保留用户目标，不替架构选语言 |
| 主评审与分组评审 | [主审](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/architecture/architecture.mts#L2387-L2400)有平台上下文。[组内派单](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/architecture/architecture.mts#L2257-L2274)传入了摘要用于绑定，但[冻结材料](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/architecture/architecture-review-evidence.mts#L105-L112)和[子组载荷](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/architecture/architecture-review-dispatch.mts#L163-L171)缺平台版本与快照。[最终开场](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/architecture/architecture.mts#L1380-L1385)因此跳过 [v4 边界段](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/architecture/architecture-model-context.mts#L224) | 在派单前从同一冻结记录生成[共用段](../architecture-jev-plan.md#shared-prompt)。主审和每个子组都带上它。保留各自的材料范围、工具权限和提交渠道 |
| 专项顾问、模块与整合 | [专项取材](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/architecture/architecture-blueprint-consultation.mts#L64-L72)和[模块取材](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/architecture/architecture-design-pipeline.mts#L913-L935)省略完整草稿。开场按 `draft.interaction.page !== false` 选择页面详单，缺草稿也选中 | 由控制器传已确认的页面选择、助手开关与用途，避免重发完整草稿。缺失、未确认、明确关闭分别处理。不得由候选或字段缺省反推用户意愿 |
| 范围 JEV 与当前验收 | [范围题面](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/architecture/architecture-fidelity-judgment.mts#L19-L41)直接引用[旧句](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/runtime/platform-boundaries.mts#L33)，把 DOM、渲染和交互留给运行期。[当前宿主](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/runtime/platform-boundaries.mts#L20-L22)在激活前实测新托管页核心交互 | 新范围路径按[原方案第 4.4 节](../architecture-jev-plan.md#44-范围复核单独处理)停用自动裁决。其他新题若涉及验收，只摘同版、同条件的事实。旧范围回执和[研发 v5 材料](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/development/development-test-capabilities.mts#L16-L23)保留原文与校验 |
| 返需条件 | [开场末段](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/architecture/architecture-model-context.mts#L245)仅写需求不清。[返需复核](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/architecture/architecture-handoff-verification.mts#L28)另允许已证超出平台且要用户决定可接受交付范围 | 共用 `HANDOFF_POLICY` 的业务判据。技术疑问、缺少配置和环境故障由系统处理。只有开放返需渠道的角色可提案 |
| 群成员的当轮权限 | [群任务](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/collaboration/group-runtime.mts#L428-L429)分别传业务权限和联网限制。[执行器](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/agents/agent-prototype.mts#L1829-L1849)按两者装配，但群成员提示只看业务权限就说可公共联网。[执行层仍会拦截禁网请求](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/runtime/web-capabilities.mts#L240-L244) | 用当轮有效策略渲染可用操作。允许本地业务且禁网时，保留获准的本地操作，明确禁止外部请求。这里查到的是告知差异，未发现据此绕过执行限制的证据 |

**改造前复核方法与边界**　以基线源码构造 v4 禁网、托管页、Python 受管动作的模拟候选。调用 `architectureReviewEvidenceContext` 和 `runArchitectureReviewDispatch` 取得实际分组载荷，使用 `ArchitectureDesigner.role` 的替身会话工厂截取传入的 `systemPrompt` 和工具名。主审核对走同一角色入口，提供带版本和页面选择的上下文。另用 `blueprintConsultationContext` 构造无页面专项。用内存存储复核得到相同结果。未发模型请求、运行真实任务、执行候选或验证实际环境。

| 观察点 | 存储边界段 | 完整页面指南 | 提到 `host-browser` | 提到 `managed-service` | 配有 `check_platform_contract` |
| --- | --- | --- | --- | --- | --- |
| 托管页主审 | 有 | 有 | 有 | 有 | 有 |
| 同候选分组评审 | 缺 | 缺 | 缺 | 有 | 无 |
| 同一子组仅在内存补入版本和页面选择 | 有 | 有 | 有 | 有 | 无 |
| 明确无页面的专项顾问 | 有 | 有 | 有 | 有 | 无 |

改造前同一任务的提示确有差异。子组仍持有运行契约与验收资料，不能推断它完全没有依据。当时在内存中补值仅用于定位原因。该探针未验证模型最终会怎样判断。其余差异根据源码和现有测试静态核对。

<a id="results"></a>
## 首轮对照与回归

[架构集成测试](../../test/architecture/architecture-design-integration.test.mts)捕获本地替身模型实际收到的请求。无页面和托管 Python 两案都包含顾问、13 条验收和分组续读。七种角色的共用段逐字相同，页面指南按条件提供，子组未获主审工具。故意追加“托管页面只能使用内置动作”或“文件可自动删除”会触发反例检查。该检查针对已知冲突，不能识别任意同义改写。Python 样本验证到架构交接，未运行真实受管服务。

| 对照 | 可重复观察到的结果 | 能说明什么 |
| --- | --- | --- |
| 原有评分请求 | 有完整依据的单条阻塞首次评分 1 次，进入修订后累计仍为 1 次。只有主题负评、已有程序阻断、新任务范围未证与缩水分别为 0 次 | 验证实际请求入口和重复调用控制 |
| 六条合成异议 | 原评分保留 3 条，撤销 3 条。两题保留 3 条，反证撤销、后续验证、非阻塞建议各 1 条。关闭评分保留 6 条。两种评分保留的异议只有 1 条重合 | [固定输入与逐行预期](../../test/architecture/architecture-review-choice.test.mts)使用独立编写的回执。验证程序分支，不能据此估算误放率 |
| 同一单模块四条验收 | 现行分组 9 次请求，沿用分阶段设计并走单主审 5 次，在测试内用同一完整稿直接提交并单审 3 次。三路均覆盖八项主题、完整验收与独立范围 | 只统计指定替身场景的请求。直接稿由测试提供。未测真实生成质量、返工、费用或端到端加速 |

**桌面与验收**　原提示更新后，两份旧回放均在首个主聊请求的摘要处报出漂移。确认是系统提示的变化后，在隔离目录用本地替身模型重录。比对场景、工具响应、模型回答和停点无变化，仅更新录制日期与受影响的请求摘要，放行样本变动 18 条，拦截样本变动 25 条。默认桌面旅程和放行样本均通过，候选验收版本与实际激活版本一致。拦截样本在上线前浏览器检查发现 `#plot` 应隐藏却可见，未获得新交付版本。两次回放分别完整消费 23/23、28/28 条请求，均为零上游请求，页面、控制台、网络请求和 HTTP 错误记录均为空。单独的受管 JavaScript 页面通过实际浏览器、助手及截图流程。模型响应和依赖源均使用本地替身。

**本地验证范围**　`npm run build`、`npm run check:hygiene` 与 `git diff --check` 通过。本轮按文件去重统计，架构目录 1,051 项、26 个跨层文件 503 项、页面激活与回退 15 项、强制浏览器的录制回放 1 项通过，共 1,570 项通过，0 项失败。5 项受管 Python 的真实宿主验收因未提供已校验的 `NEUMA_TEST_SERVICE_PYTHON` 环境目录跳过。未运行全仓测试、真实收费模型或用户业务任务。统计不包含改造前复现失败、同一文件的重复运行或另跑的桌面命令。

<a id="changed-files"></a>
## 首轮文件清单

<details>
<summary>改动文件清单（45 个文件）</summary>

按本地分支相对 `a3154bd` 的累计差异列出，含前一轮方案和导航。两份 JSON 仅更新录制日期与对应请求摘要。

- **平台规则与主聊**　[main-agent.mts](../../src/main/main-agent.mts) · [platform-boundaries.mts](../../src/runtime/platform-boundaries.mts)
- **需求和工作助手**　[agent-prototype.mts](../../src/agents/agent-prototype.mts) · [requirement-verification.mts](../../src/agents/requirement-verification.mts)
- **架构控制与分工**　[architecture-controller-port.mts](../../src/architecture/architecture-controller-port.mts) · [architecture-design-pipeline.mts](../../src/architecture/architecture-design-pipeline.mts) · [architecture-model-context.mts](../../src/architecture/architecture-model-context.mts) · [architecture-prompts.mts](../../src/architecture/architecture-prompts.mts) · [architecture.mts](../../src/architecture/architecture.mts) · [platform-contract.mts](../../src/architecture/platform-contract.mts)
- **评审与 JEV**　[architecture-judgment-materials.mts](../../src/architecture/architecture-judgment-materials.mts) · [architecture-review-choice.mts](../../src/architecture/architecture-review-choice.mts) · [architecture-review-dispatch.mts](../../src/architecture/architecture-review-dispatch.mts) · [architecture-review-judgment.mts](../../src/architecture/architecture-review-judgment.mts)
- **范围、返需、修订与交付**　[architecture-fidelity-judgment.mts](../../src/architecture/architecture-fidelity-judgment.mts) · [architecture-fidelity-revision.mts](../../src/architecture/architecture-fidelity-revision.mts) · [architecture-handoff-verification.mts](../../src/architecture/architecture-handoff-verification.mts) · [architecture-instruction-revision.mts](../../src/architecture/architecture-instruction-revision.mts) · [architecture-revision-source.mts](../../src/architecture/architecture-revision-source.mts) · [architecture-storage-boundary.mts](../../src/architecture/architecture-storage-boundary.mts) · [requirement-fidelity.mts](../../src/architecture/requirement-fidelity.mts)
- **研发与修复**　[development-repair.mts](../../src/development/development-repair.mts) · [development.mts](../../src/development/development.mts)
- **架构测试**　[architecture-deferred-verification.test.mts](../../test/architecture/architecture-deferred-verification.test.mts) · [architecture-design-integration.test.mts](../../test/architecture/architecture-design-integration.test.mts) · [architecture-fidelity-revision.test.mts](../../test/architecture/architecture-fidelity-revision.test.mts) · [architecture-handoff-verification.test.mts](../../test/architecture/architecture-handoff-verification.test.mts) · [architecture-platform.test.mts](../../test/architecture/architecture-platform.test.mts) · [architecture-review-choice.test.mts](../../test/architecture/architecture-review-choice.test.mts) · [platform-contract.test.mts](../../test/architecture/platform-contract.test.mts) · [requirement-fidelity.test.mts](../../test/architecture/requirement-fidelity.test.mts)
- **跨层与旅程测试**　[agent-web-runtime.test.mts](../../test/agents/agent-web-runtime.test.mts) · [agent-collaboration-runtime.test.mts](../../test/collaboration/agent-collaboration-runtime.test.mts) · [cassette-browser.test.mts](../../test/journey/cassette-browser.test.mts) · [model.mts](../../test/journey/model.mts) · [hosted-page-blocked.sample.json](../../test/journey/samples/hosted-page-blocked.sample.json) · [hosted-page-pass.sample.json](../../test/journey/samples/hosted-page-pass.sample.json) · [requirement-verification.test.mts](../../test/requirements/requirement-verification.test.mts)
- **测试登记与文档**　[AGENTS.md](../../AGENTS.md) · [ARCHITECTURE.md](../../ARCHITECTURE.md) · [README.md](../../README.md) · [architecture-jev-plan.md](../architecture-jev-plan.md#implementation) · [node-flow-and-fields.md](../node-flow-and-fields.md) · [test-maintenance.md](../test-maintenance.md) · [run-tests.mts](../../scripts/run-tests.mts)
</details>

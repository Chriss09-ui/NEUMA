# NEUMA 节点协作与收发字段

- 本文按节点说明职责、上下游交接、收发字段与对应测试。研发五阶段的执行与恢复规则随节点维护。初稿依据 2026-10-25 的 `6570f2b`。2026-11-28 按本地工作树（HEAD `f0fbe0d`）复核了阶段化设计的顺序、检查点与计数、独立评审的材料交接，以及研发恢复规则。 研发部分原规范的核对基线为 2026-10-25 的 `e4f1974`。
- 全文示例统一使用同一个贯穿场景——**客户合同审查助手**（custom 路径，3 个模块、托管服务 + 页面 + 动作），这样各节点的示例值前后衔接，可以当一条完整数据流读下来。
- 示例中的哈希缩写为 `9f86d081…0a08`，时间以 `2026-10-25T09:30:00.000Z` 为例。查具体字段可沿各节链接核对类型、运行校验和测试。[架构基线](../ARCHITECTURE.md)

## 一、总览：节点数量与主流程

主链路共 **6 个主节点**。“架构设计”内部有蓝图、模块、程序组装及整合，模块最多同时运行 3 个。蓝图可按需咨询专项顾问。“研发”内部含 5 个阶段节点。

[需求确认](#二节点-1需求澄清与确认srcrequirements) · [架构设计](#三节点-2阶段化架构设计srcarchitecture) · [独立评审](#四节点-3独立评审评估者角色) · [研发五阶段](#研发五阶段) · [激活](#六节点-5激活运行层核验切换) · [运行交付](#七节点-6运行交付srcapplicationssrcservices) · [收发速查](#八速查节点--输入--输出--存哪里)

```
用户消息
 → ① 需求澄清与确认        出：RequirementDraft + TaskSpecV1 + 确认回执
 → ② 架构设计：蓝图 → 模块 → 宿主组装基底 → 整合补丁 → 校验后的 CandidateDraft
 → ③ 独立评审              出：ArchitectureReview（verdict 决定 status/delivery）
 → ④ 研发五阶段            出：DevelopmentPlan → 代码快照 → DevelopmentEvidence + AcceptanceLedger → DevelopmentPackage
 → ⑤ 激活                  出：AgentDefinition（mode=designed）+ ActivationTransaction
 → ⑥ 运行交付              出：ApplicationTask（result + artifacts）+ activeRuntime
```

无代码 `light` 使用已有能力，显式验收只选运行期对话，且没有冻结的研发义务时，可在评审通过后直接生成定义。`workflow`、`custom` 及含托管页面、代码操作或独立服务的 `light` 走研发。旧 v1 代码交付按 `node-json` 兼容。

---

### 对话执行中的引导和排队

主聊、工作助手私聊和项目助手可按会话启用[对话队列](connections-guide.md#工作台对话队列)。用户点「立即引导」后，运行时在正常模型请求前、工具之间和本轮收尾前检查补充。正在执行的工具保留真实回执，同批尚未启动的调用返回未执行回执。补充按接收顺序写入用户消息，模型再决定下一步。重试原请求、恢复超长上下文和生成压缩摘要时不会重复注入。

- 主聊把补充投递为 `currentUserMessage` 和 `currentMaterials`。管理和派单按最新原话检查授权，本轮不联网要求持续有效。进入需求确认或专用交接阶段后关闭引导入口。
- 工作助手按原助手、会话、版本、连接与应用实例执行，附件由原材料服务解析。引导不能扩大网络权限或跳过交付检查。项目助手沿用项目工具权限，移除失败后仍须在后续轮次明确确认。
- 「排队发送」等上一轮业务处理结束、释放执行资源后才按顺序发起独立请求。失败、取消、需要用户确认或仍有未消费引导时暂停。重启后中断轮次不自动重放，待处理消息可取回。
- 队列只接入上述对话。群组内的发言、分工、评审、交付和接话继续由原控制器调度。主聊已派出的任务、架构和研发节点不接收这条对话的引导。

## 二、节点 1：需求澄清与确认（`src/requirements/`）

主聊说明本轮联网政策。需求预评估和独立复核使用[平台交付事实](../src/architecture/platform-contract.mts)，[宿主核实](../src/agents/requirement-verification.mts)按本次冻结版本回答。托管页必须研发。内置 JavaScript 可用 `node-action` 协议 2，平台支持受管服务时也可使用 `managed-service` 协议 3。需求层只判断有无可行路径，不代选后端。技术事实、配置和环境问题由系统核实。业务范围不明确或确实超出宿主能力且须用户选择可接受的结果时，才按[返需必要性](../src/architecture/architecture-handoff-verification.mts)复核。

> 收：用户消息 + 材料 + 业务澄清后的技术预评估 → 出：需求草稿 `RequirementDraft` + 任务规格 `TaskSpecV1` + 确认回执 `RequirementReceipt`。主对话草稿和请求保存在 `.neuma/main/conversations/<id>.json`，确认后的正式需求保存在 `.neuma/agents/<id>/requirements.json`。流向：确认后把 `draft` + `requirements[]` + `deferredVerifications` 交给架构层。

主聊先区分讨论、一次性工作、创建和修改。对当前需求追问、比较或改口时保留原会话，只有明确切换需求或离开原对话时才切换去向。寻址引用须保留原话的否定和转折。收到需求控制器的答复后结束本轮，不再请求主模型改写。独立会话通过普通响应和 NDJSON 传递相同的 `reply`。

**答疑与决定**　[对话处理](../src/requirements/dialogue.mts)在同一次需求整理中接收面向用户的解释、可选建议和草稿候选。主聊与独立会话共用核对和答复规则，先解释，再展示核对后的变化或预览。有未决事项时仍可停在解释上。需要用户处理的冲突和对外动作仍按控制器的规则核对。

- 纯讨论 `discuss` 只给答复，可附建议。保留原草稿、正式依据、待定事项和有效预览，不发起预评估、保存正式需求或制作。即使模型附带新草稿也忽略。
- 补充或修改 `update` 可同时解释和提交有依据的变更。进度和确认以程序核对结果为准。草稿格式、依据或跨轮修改未通过时，整理模型最多有一次纠错机会，与原有的引文修复共用。修正后仍不合格就保留原稿，按讨论返回，独立答疑可保留，不要求用户替程序修草稿。主聊在该请求的 `diagnostic` 记录原因、尝试次数和可定位的字段或条目编号，独立会话保留 `diagnostic.model.rejection`。模型请求失败和取消沿用原有处理。
- 修改后暂停 `pause` 保留核对后的草稿，本轮不接着追问或预评估。旧预览不能确认改动后的版本。面板显示“讨论中”时暂不重复旧问题。

会话的 `dialogue.recent` 保留最近四轮的限长上下文。`dialogue.offer` 记录实际展示的有序选项、对应回复编号和可核实的事项编号。插问不清除原选项。出现多组可能的指代时，先核对名称。主聊成功请求的 `requirementDialogue` 标记用于重载后区分讨论与决定，纯讨论不回填为正式依据。主聊保留实际消息，独立会话按请求编号保留结果。没有这些字段的旧记录沿用原读取方式。

**整理与追问**　用户只说宽泛目标时，先给一条具体建议和一个有实质差别的选项。修改时更新有依据的内容，保留其他有效条目和编号，最多问一个当前需要决定的问题。输入内容、来源和交给方式要有用户依据。按次处理且能说明超限时怎样处理、规模不影响承诺的，可把未约定规模单列为非关键未知。批量、全量、容量和时限会影响结果时先问相关量级。系统继续核实承载能力，不把未知解释成小规模、无限处理或允许截断。

**回答判断**　[需求控制器](../src/requirements/core.mts)先核对逐字依据，再按稳定编号[合并任务要求](../src/requirements/task-spec.mts)。漏写已约定条目或关键未知项时保留原项。改写已约定内容、撤销或恢复时核对本轮用户原话。“不需要改”不能作为缩减承诺的依据。来源补丁只修待修编号。

**暂缓追问**　原先的关键疑问若仍未得到回答，但根据新信息可能不影响交付，整理模型可提议暂缓。原条目保留编号、维度和两处 `unknown`，填写 `critical:false`、`source.reason` 和 `changes[].status=deferred`。只适用于数量、篇幅或大小、处理、工作过程和交付。已知的冲突、资料内容、提供方式、保存与对外权限不走此路径。程序把原问题和暂缓理由登记为仍阻断的 `consultation.issues[]`，通过 `previousIssues` 交给[预评估与独立复核](../src/requirements/consultation.mts)。遗漏、笼统通过或旧评估都不能解除阻断。复核按实际依据决定关闭、继续追问或交给相应阶段核实，用户仍须确认展示的当前版本。

[逐项回答状态](../src/requirements/answer-state.mts)按 `taskSpec.items[].id` 关联本轮整理结果 `changes[]`，核对主题、适用性、来源和消息编号。只将与有效条目一致的状态保存在 `consultation.answers[]`，供下一轮使用。未改变的条目继承原决定，已撤销的条目退出当前选择。旧会话允许缺少此字段，无需改写历史。状态本身不授予权限。

[单项判断](../src/requirements/answer-review.mts)按本轮原话、上一问、拟采纳的变化和引用挑选至多一个影响交付的疑点。整理模型的 `answeredPoint` 指明本轮主要回答点，可选 `alternative` 说明另一种解释。其他字段待补时也可核对当前疑点。明确选择、明确拒绝、放弃可选标准和正式确认不追加 JEV 判断。争议修改未核实时保留原决定和其他明确修改。

再由 `decideNext` 处理冲突、对外操作、必需字段、`unresolved` 和有效的 `proposedGap`。`proposedItemId` 指向同一类的关键未知条目或当前须由用户解决的阻断问题。编号无效或已解决时舍弃候选问法，保留实际缺口。`proposedTopic` 辅助归类。已明确要看公式的几何含义，仍可以单独讨论是否需要操作图形。已核实的具体任务或结果可通过 `displayFields` 替换旧摘要中的占位描述，不改写已核对的草稿。对于资料来源，程序还核对候选问题实际在问什么。即使模型漏标或错标主题，已确认的提供方式也不会因为原问被再次提交或换了常见说法而重开。问题中的措辞只能用于识别追问主题，不能作为用户接受选项的依据。

回答“第二项”时，优先按保留的实际选项定位内容，没有单列选项时沿用上一问。即使引文覆盖整个问题，也只采纳能唯一对应的内容。若只提取了错项，保留待澄清的问题。程序只推荐一项交付时，“按建议”可以采纳该项。明确拒绝时，句中出现的候选词不能作为同意依据。对外动作结合动作所在的原句判断。“请不要帮我发送周报”排除发送，“我确认后把邮件草稿发送给主管”可记为有条件的发送需求。既有禁止又有发送要求而范围未明确时先追问。

[资料提供方式](../src/requirements/input-methods.mts)以实际展示的选项或会话保存的 `lastQuestion` 及消息原文为依据。上一问明确列出多种交付资料的方式时，“都有吧”只选中当时列出的方式。即使整理模型遗漏条目，程序也会为能核实的选项逐项保留 `input_scale` 条目、建议与答复引文以及 `method` 状态。摘要 `inputSource` 可据此恢复漏写的方式，同时保留新数量。改口只撤销对应选项。条件、否定和对外授权另行核对。缺少资料内容、关键数量或篇幅时仍需追问对应事项。

提供方式明确后，若上一问还在核对数量，用户只修改交付要求时仍保留数量问题。用户答“每次一篇”后，若模型只更新了用户说明的 `inputSource`、标明回答点是 `source` 且没有新问题，程序会清除增量草稿沿用的旧 `source` 标记。有关键未知项或核验争议时仍保留缺口。见[增量草稿回归](../test/requirements/requirement-consultation.test.mts)。

旧草稿若只记下已采纳的资料内容，仍缺输入方式，可用同一条明确建议及当时的接受原话补录。例如用户同意“仅在页面内选择知识点或手动输入函数，按次操作，不上传文件”，后来表示沿用，整理模型补交原方式条目和 `method/accepted`。程序按原始两条消息核对并保留完整选项中的限制。改口、多选或缺少采纳依据时不自动补录。只说没有缺口却仍漏记已有选择，会触发同一次纠错。

旧会话下一次澄清时，若仍在重复问提供方式且缺少逐项状态，程序可从原问和紧接的明确回答恢复。例如后来列了四项，用户说“这三种情况都会有”，可沿用先前明确选中的上传、粘贴和提供公开链接。缺少唯一依据或存在改选时，只问用户指的是哪几种。恢复沿用正常的草稿保存和确认流程，不替用户确认制作。该场景由[连续对话回归](../test/requirements/core.test.mts)用模拟模型返回值验证。

| 判断对象 | 返回 | 控制器处理 |
| --- | --- | --- |
| 回答是否充分 | `point_sufficiency` 三档 Score，0 未回答、1 部分明确、2 已明确 | 明确拒绝也能解决问题。2 档占多数时不复问 |
| 是否采纳具体建议 | `suggestion_adoption` 单项 Choice，`accepted / rejected / conditional / unclear` | 必须同时有建议和接受的原话。拒绝的条目排除，条件、未核实项和其他选择分开处理。复问为否不能补作同意 |

新判断记录 `diagnostic.jev.policy=2`，保留有效原始回答、判定、耗时和失败诊断。单项概率超过其余合计才有多数。只对仍会影响交付的分歧调用一次普通模型决定 `reask` 和 `question`，不传分数、置信度或旧通过线。JEV 未配置、超时或返回无效时按现有证据与程序规则继续，不能把缺失的采纳依据当成同意。历史记录不重算。架构与研发的裁决规则独立。

业务选择明确后才做六维预评估。系统核实在当轮请求内完成。读取失败可回复“重试”立即复查。纯进度追问复用原草稿，已有业务取舍时返回原问题。只有真正改变业务要求的回答才参与改稿。旧稿的唯一缺口为 `boundary` 时，只有去掉它能精确还原最近系统阻断评估的业务哈希、原决定与证据绑定有效且之后只有进度消息，才使用恢复后的副本复评。通过后仍需明确确认。

候选提交 `issues[].question` 和 `issues[].impact`。同编号修订保留仍有效的需求引用，复核收到当前正文和有改动的原义务 `knownIssues[].revisedFrom`，控制器以同一正文核验并交接。当有修订的旧问题在本轮被独立关闭时，服务商通过内部字段 `candidateRevisions` 将候选正文交给控制器登记。托管页面激活时核对清单和资源哈希，并在真浏览器中检查页面桥、渲染和已声明的交互。滑块手感、用户主观体验或实际对话仍由运行期观察。把这些观察指定为系统激活义务时，`activation_live_page_check` 指出需要修订的字段。对没有托管页面的交付，研发或激活义务指定页面适配器会触发 `page_adapter_incompatible`。[平台与验证边界](../ARCHITECTURE.md#42-平台契约与能力目录)

独立复核只提交 `decisions[]`。同一次预评估中按问题内容和系统依据复用有效决定，当前系统依据失效时仅重审受影响事项，保留原预算。决定理由由复核者修正，问题正文退给候选后重新独立复核。遇到宿主专有字段或剩余额度不足时停止。拒绝事件记录 `reason`、`paths`、可定位的 `issueIds`、`startedAt` 和 `durationMs`。旧评估、回执和诊断按原版本读取。[实盘回放与测试记录](history/requirements-preflight-replay-2026-12-07.md)

### 1.1 输入（最全形态）

| 字段 | 类型 | 含义 | 示例 |
| --- | --- | --- | --- |
| `message` | string（≤12000 字符） | 用户当前消息正文 | `"帮我做一个合同审查助手，每次上传合同 PDF，提取关键条款并输出风险清单"` |
| `attachments[]` | 材料引用（≤10 项） | 本条消息引用的上传材料 ID | `["mat-8f3a2b"]` |
| `evidenceMessages[]` | `{id,role,content}` | 主对话本轮原话和近期成功请求的消息，可另附实际测量；纯讨论、失败、被拒、取消及偏好回合保留在审计历史 | 用户回复“每次最多 20 份” |
| `dialogueContext` | 服务端可选的会话记录 | 近期问答及当前建议，供需求整理理解指代。采纳时仍须引用建议和本轮同意的原话 | “第二种”对应本轮看得到的第二个选项 |
| `correction` | 可选的草稿核对反馈 | 仅纠错请求携带，按原稿及本轮证据重新提交 | `{"stage":"llm","reason":"invalid_evidence","rejection":"critical_item_changed","itemIds":["count"]}` |
| `assessment` | `PreflightAssessment`（服务端生成） | 本轮交付前评估，见 1.2 输出表 | `verdict:"sufficient"` |
| `systemChecks[]` | `SystemCheck` | 当轮读取的宿主事实。`verified` 表示读取成功，`unavailable` 表示冻结版本未声明能力，`unknown` 表示未取得所需事实 | `{id:"page_activation_check",status:"verified",message:"已核对托管入口",evidence:[{source:"platform",reference:"platform.deliveryRoutes.hostedApplication",detail:"支持托管页面"}]}` |

新托管页面的核心交互和候选助手隔离对话由系统在激活阶段验证。预审和问题复核只确认平台能否承载。实际用户的现场对话与主观手感留在运行期。

当前 v4 的 `platform.deliveryRoutes.hostedApplication` 同时返回 `platform.applicationExperience`。页面用 `assistant.setContext` 提供快照。浮窗或仍持有快照的私聊调用已验收动作后，同实例页面可订阅 `tasks.changed`，检查版本及过期标记，再按任务编号读取结果并绘制。单独的聊天回复只进入对话。没有页面绑定的私聊任务，以及旧实例的任务，都不会向新实例发送当前视图事件；页面可主动选取本助手的私人任务。文档重载会清快照，关闭实例会释放当前视图。已提交的任务仍绑定原实例，可继续执行；任务与对话记录可以跨会话保留。宿主没有打开即投递一次、用后自动清理的机制。

### 1.2 输出（最全形态）

例如，用户问“拖动切点是啥意思”，模型可只返回 `{"dialogue":{"mode":"discuss","answer":"你移动曲线上的点，切线跟着转，旁边的斜率也会变。"}}`。可选的 `dialogue.options` 放一到四条具体建议，程序按顺序展示。解释性例子不自动成为建议。旧格式没有 `dialogue` 时沿用原摘要与下一问。

`update` 或 `pause` 修改草稿时，整理模型在没有版本化任务规格时返回完整 `draft`。已有 `taskSpec.version=1` 且启用该协议后，可在顶层声明 `incremental:true`。例如仅改名可交 `{"dialogue":{"mode":"update","answer":""},"incremental":true,"draft":{"name":{"value":"论文讲解助手","source":"user"}},"changes":[]}`。程序沿用省略的字段，逐个校验提交的完整字段。普通列表整项替换，`taskSpec.items` 只需提交新增或修改的条目，撤销仍需 `retired` 和本轮用户依据。完整提交继续使用原校验，未声明增量的残缺草稿不能通过。两种方式均须核对引用、授权和确认版本。

修改时在草稿外返回本轮 `changes` 和下一问的 `proposedTopic`。例如，接受上传文件后仍缺数量时，相关字段可写成 `{"changes":[{"itemId":"upload","topic":"method","status":"accepted"}],"proposedGap":"source","proposedTopic":"quantity"}`。`upload` 对应的任务条目同时引用上一问中的建议和用户接受它的原话。

- `topic` 把输入分为内容 `material`、方式 `method`、数量 `quantity`、篇幅或大小 `size`、限制 `restriction`。其他主题为 `task`、`deliverable`、`boundary`。
- `status` 记录直接说明 `stated`、接受 `accepted`、拒绝 `rejected`、有条件 `conditional`、待澄清 `unclear`、可暂缓 `deferred` 或冲突 `conflict`。条件、正文和依据保存在任务条目内。

[需求草稿 `RequirementDraft`](../src/contracts/requirements.d.mts) 的九个核心字段均为 `RequirementField = { value, source }`，`source` 取 `user`（用户说明）/ `inferred`（推导）/ `default`（缺省）/ `unknown`（未知）。

| 字段 | 界面含义 | 示例（取 value，source 略） |
| --- | --- | --- |
| `name` | Agent 名称 | `"合同审查助手"`（source:`"user"`） |
| `agentType` | 初步类型 | `"document_analyst"` |
| `goal` | 核心目标 | `"自动识别合同中的风险条款并输出结构化风险清单"` |
| `scenario` | 使用场景 | `"法务每周批量审查供应商合同"` |
| `inputSource` | 每次输入 | `"每次上传 1–20 份 PDF 合同，单份 ≤20 MiB"` |
| `task` | 核心任务与处理方式 | `"解析 PDF 文本，定位违约、赔偿、保密条款并分级"` |
| `deliverable` | 输出结果 | `"每份合同一份风险清单页面，可导出报告"` |
| `successCriteria` | 完成标准 | `"关键条款召回率经抽样核对不低于 95%"` |
| `routingCondition` | 建议调用场景 | `"用户上传合同并要求审查时调用"` |
| `constraints[]` | 工作限制 | `[{ text:"不得外传合同内容", source:"user" }]` |
| `usage` | 使用方式 | `{ mode:"on_demand", detail:"法务按需上传", source:"user" }` |
| `externalAction` | 对外动作 | `{ mode:"none", operation:"", target:"", scope:"", trigger:"", source:"user" }` |
| `interaction` | 交互形态 | `{ defaultEntry:"application", page:true, operations:["导出报告"], inputs:"合同 PDF", results:"风险清单", persistentData:"审查历史", assistant:{ enabled:false, purpose:"" } }` |
| `connections[]` | 外部连接 | `[]`（本例无外部连接） |
| `capabilityDependencies[]` | 能力依赖 | `["read_material"]` |
| `unresolved[]` | 当前待澄清的业务字段 | `["deliverable"]` |
| `conflict` | 需求冲突 | `null` |
| `taskSpec` | 任务规格 | 见下表 |

任务规格 [`TaskSpecV1`](../src/contracts/versions.d.mts#L11)：

| 字段 | 类型 | 含义 | 示例 |
| --- | --- | --- | --- |
| `version` | `1` | 结构版本 | `1` |
| `items[].id` | string | 稳定条目编号 | `"req-001"` |
| `items[].dimension` | 六维度枚举 | 输入规模 `input_scale` / 处理要求 `processing` / 交付标准 `delivery` / 工作过程 `workflow` / 数据生命周期 `data_lifecycle` / 外部条件 `external_conditions` | `"input_scale"` |
| `items[].content` | string（≤2000 字符） | 需求正文 | `"单次最多 20 份合同，单份 PDF ≤20 MiB"` |
| `items[].applicability` | 枚举 | 适用性 | `"applies"` |
| `items[].critical` | boolean | 改写或撤销已约定要求须有本轮用户依据。关键未知转为暂缓时，原问题继续阻断至独立复核 | `true` |
| `items[].source.kind` | 枚举 | 来源：`user` 用户说明 / `accepted` 接受建议 / `measured` 实际测量 / `inferred` 直接推导 / `unknown` 未知 | `"user"` |
| `items[].source.evidence[]` | `{messageId,quote}` | 原文证据（服务端消息 ID + 逐字摘录） | `[{ messageId:"msg-1024", quote:"每次上传合同 PDF" }]` |
| `items[].source.reason` | string? | 推导理由或原关键疑问的暂缓理由 | `"按次手动输入，无批量承诺，超出范围时提示"` |
| `retired[]` | `{id,reason,evidence}` | 撤回记录 | `[{ id:"req-007", reason:"用户改口不需要 Word", evidence:[…] }]` |

**正式确认**　新建只接受“确认”“确认需求”，迭代只接受“确认”“确认修改”“确认本次修改”。按钮提交对应短句。“可以”“按建议”、问句、附加条件和模型返回的 `confirmed` 均不能签发确认。迭代先展示相对已保存版本的变化，无变更不再次开工。确认制作不增加对外发送、修改、删除等执行权限。 “确认？”会解释确认的后果，保留有效预览。预览后若另有尚未采纳的选项，先重新展示当前有效版本，不凭这次短答开工。

主聊界面从澄清开始，按所见草稿附带 `expectedRequirementAgentId` 和 `expectedRequirementVersion`。待确认时缺少整组编号或版本不匹配，后台提交接口在受理前返回 `conversation_conflict`。重新加载保留输入文字和材料，等待用户核对后主动重发。相同请求的回执仍可按原编号查回。独立会话校验 `requirementSessionId` 和 `requirementVersion`。

两者均核对展示时的 `consultation.displayedHash` 和 `displayedReviewHash`，后者绑定完整草稿、平台与评估编号。缺少绑定的旧展示、平台或评估变化时重新展示，已签发的历史回执不改写。若此时收到新的架构返需，按原编号恢复对应问题。

修改已保存的助手时，服务端用 `baselineReviewHash` 比较已保存的评估和本次评估。即使正文相同，平台、核实后的业务选择、已解决的返需或后续验证义务变化，也要在 `changes` 中提示，再由用户确认。仅评估编号或时间更新不重复制作。保存时再核对正式需求版本。若两个主聊对同一问题选择不同，后提交的一方会看到已保存的选择和本次选择，重新确认后才能覆盖。[需求差异](../src/main/main-requirement-changes.mts) · [跨对话回归](../test/collaboration/main-context-integration.test.mts)

主对话提前确认会返回 `requirement_not_ready`。请求和对应回复保留失败状态与可读提示，后台快照标记 `inputRejected=true`。当轮和重新打开历史时均在对应消息下显示提示。

独立需求会话在保存时核对本次编辑的正式需求基线，过期保存返回 HTTP 409 和 `requirement_version_conflict`。主对话后台保存完成后，服务端按原请求编号提交制作并核对助手、操作和代次。未拿到对应回执时只查询原编号，不另开任务。面板按 `systemReviewPending`、`status` 和 `buildSubmission` 区分“等你选择”“系统待复查”“等你确认”“已保存待核对”“已提交”。旧后台交接可从匹配的已保存稿、`open_agent` 和原主聊请求还原编号，重新打开时只读核对。同步兼容入口的 `build_agent` 仍由客户端处理。

确认与评估输出：

| 字段 | 类型 | 含义 | 示例 |
| --- | --- | --- | --- |
| `RequirementReceipt.version` | `1` | 回执版本 | `1` |
| `RequirementReceipt.requestId` | string | 确认请求编号 | `"req-9c41"` |
| `RequirementReceipt.requirementHash` / `platformHash` / `draftHash` | sha256 | 需求/平台/草稿绑定哈希 | `"9f86d081…0a08"` |
| `RequirementReceipt.assessmentId` / `confirmedAt` | string | 评估 ID / 确认时间 | `"asm-31"` / `"2026-10-25T09:30:00.000Z"` |
| `RequirementState.confirmed` | boolean | 是否已确认 | `true` |
| `RequirementState.question` / `lastQuestion` / `confirmationQuestion` | string \| null | 当前追问 / 上一追问 / 确认提问 | `null` / `"报告需要 Word 格式吗？"` / `"确认需求并开始制作吗？请回复“确认”，或直接说需要修改的地方。"` |
| `PreflightAssessment.verdict` | 枚举 | `sufficient` / `needs_input` / `blocked` | `"sufficient"` |
| `PreflightAssessment.dimensionChecks[]` | 数组 | 每维度 `sufficient/not_applicable/unknown` | `[{ dimension:"input_scale", status:"sufficient", reason:"用户给出上限", requirementIds:["req-001"] }]` |
| `RequirementIssue.owner` | 枚举 | `user` 处理业务取舍，`system` 处理仍可核实的条件，`runtime` 处理使用时的检查 | `"user"` |
| `RequirementIssue.blocking` | boolean | 阻断性（阻断则不能创建） | `false` |

系统把验证义务交给研发、激活或运行阶段前，会核对每个需求引用能否展开为正式编号。例如草稿已有服务连接时可引用 `connections`，没有连接时，应关联实际承载该要求的目标、交付物或适用的任务条目。缺少有效引用会交回候选修订。

当前问题的引用都已读取，独立复核仍无法支持原交付方式且没有新的核实步骤时，保留问题编号、需求引用及 `systemChecks`，将问题和决定交给 `user`，保持 `open`、`blocking=true`，结论为 `needs_input`。回复列出可支持的方式和保留原要求暂停的选项。

---

## 三、节点 2：阶段化架构设计（`src/architecture/`）

构建入口先核对活动定义、最新就绪架构及其交付路径。需求指纹和后续义务摘要均相同、原方案仍能承接其冻结义务和验收时，直接返回原版本。旧无代码方案若含研发义务或依赖交付包的验收，宿主把当前确认需求交给新版蓝图，旧版已完成的设计阶段保存在原记录。

使用模拟模型在 `4cdb835` 发布的三份记录回放构建。带冻结研发义务和仅带研发验收的两个样本都保存了新版蓝图，在模块开始时取消后，旧版仍可使用且落盘记录一致。普通对话样本直接返回原版本，模型调用为零。[构建入口回归](../test/architecture/architecture-deferred-verification.test.mts)

> 蓝图派单后，各模块按依赖提交。宿主先组装候选并核验，再由整合节点处理允许修改的字段，通过程序检查后进入独立评审。新设计在 `architecture.json` 的 `designProgressCheckpoint` 保存 v7 检查点，蓝图派单协议为 `module-handoff-v3`，交付的候选为 schema 3。这三个版本分别标识恢复格式、节点交接和候选结构。历史检查点按各自版本读取。[设计管线](../src/architecture/architecture-design-pipeline.mts) · [架构基线](../ARCHITECTURE.md)

架构节点等待主模型超时时，运行时把阶段与收包统计交给宿主，宿主写入失败记录的 `diagnostic.modelTransport`。`phase` 的 `auth` 表示 Vertex 正在取 Google 本机凭据，`headers` 表示已调用模型 HTTP 传输并在等响应头，`body` 表示已收到响应头并在等正文。旧记录保留原阶段与数值，早期 Vertex 记录的 `headers` 也可能包含取凭据等待。[字段与计时口径](../ARCHITECTURE.md#模型输出等待与重试)

平台 v4 的新任务用 [platformTaskBrief](../src/runtime/platform-boundaries.mts)从同一快照和需求交付选择生成共用说明。实际系统提示包含默认入口、是否交付页面、助手开关、专属操作、联网政策、工具目录摘要、合法交付组合和证明边界。蓝图、顾问、模块、整合、修订、主审和子组共用这些事实。控制器向子节点单独提供已核对的平台来源，不增加提交字段和工具权限。缺少页面选择时不默认开启。范围与返需复核获得相应的交付和验收事实。新本地证据在 `versionScope` 标记 `delivery guidance v2`，历史摘录按原摘要读取。

托管页面节点接收浏览器桥契约和各阶段的验证分工。蓝图、模块与整合节点共用文件回执。轻量文件工具与 `ctx.files` 均按原文件返回 `integrity.sha256/bytes/utf16Units`。降级产物、预览脱敏和验收证据的含义见[平台契约与能力目录](../ARCHITECTURE.md#42-平台契约与能力目录)。

### 2.1 子节点：蓝图（blueprint）

`designModelBudget` 随任务交给设计节点，记录轮次和退回计数。单次输出额度是模型请求参数，由蓝图、模块、专项咨询或整合角色及模型画像决定。[阶段退回计数](../ARCHITECTURE.md#阶段设计的退回计数) · [模型输出额度](../ARCHITECTURE.md#模型输出等待与重试)

截断时，架构失败记录保存 `requestedMaxOutputTokens` 和 `modelStopReason="length"`。可选的 `providerOutputTokens` 是该条回复的服务端输出总数，`reasoningTokens` 是其中的思考用量。模型画像摘要独立于检查点和会话绑定。在一次旧版 Pi 会话的跨版本回归中，测试使用 `0404b9d9c081` 的编译代码和模拟 Vertex 回复生成蓝图停点。升级后，同一会话的申请额度从 4096 变为 65,536，蓝图累计请求从一次增至两次，原检查点和会话的绑定哈希一致。[阶段派发与恢复测试](../test/architecture/architecture-design-integration.test.mts)

**输入（最全形态）**：

| 字段 | 类型 | 含义 | 示例 |
| --- | --- | --- | --- |
| `requirements[]` | `{id,text}` | 已确认正式需求 | `[{ id:"req-001", text:"单次最多 20 份合同…" }]` |
| `draft.taskSpec` | `TaskSpecV1` | 任务规格 | 见节点 1 |
| `deferredObligations[]`（存在时） | 冻结义务摘要 | `stage="development"` 要求蓝图选择研发路径。冲突反馈指出 `blueprint.global.profile` 和原义务位置 | `{requirementId:"verification_…",stage:"development",…}` |
| `platformSnapshot` | 平台快照 v4，新增 `environmentVersion:1` 能力标识 | 公共工具（公共能力目录 v2 新增私聊流程图）、能力目录、验收适配器指南 | `platformHash:"9f86d081…0a08"` |
| `designModelBudget` | 管线请求用量与本责任节点的退回计数 | 启用 `submissionPolicy` 时，`used` 记录模型请求，`rejections` 和 `formatRejections` 分别记录内容退回和连续格式退回 | `{policy:"task_rejections",limit:null,used:0,remaining:null,stageLimit:null,rejectionLimit:5,rejections:0,formatRejectionLimit:3,formatRejections:0}` |
| `blueprintProtocol` / `pipelineStage` | 标识 | 协议与阶段标识 | `"module-handoff-v3"` / `"blueprint"` |

**输出**见 `src/contracts/architecture-stages.d.mts` 中的 `ArchitectureBlueprint`。

| 字段 | 类型 | 含义 | 示例 |
| --- | --- | --- | --- |
| `global.profile` | 枚举 | `light` / `workflow` / `custom` | `"custom"` |
| `global.rationale` | string ≤4000 | 方案理由 | `"需要 PDF 解析、条款分析与页面交付，属定制路径"` |
| `global.instructions` | string | 全局指令 | `"你是合同审查助手，输出分级风险清单"` |
| `global.state.mode` | 枚举 | `none` / `task` / `persistent` | `"task"` |
| `global.schemaVersion` | `3` | 候选契约版本 | `3` |
| `global.interaction` | 对象 | 交互交付 | `{ defaultEntry:"application", page:true, operations:true, inputs:"合同 PDF", results:"风险清单", persistentData:"审查历史" }` |
| `global.execution` | 对象 | 语言与托管 | `{ language:"javascript", hosting:"managed", reason:"需要常驻解析与页面服务" }` |
| `global.selectionBasis` | 对象 | 选型依据 | `{ capacity:"单文件 20 MiB", process:"解析→分析→组装", quality:"条款分级输出", requirementIds:["req-001"], assumptions:["PDF 为文本型"] }` |
| `global.connections[]` | `ConnectionDefinition` | 连接定义（本例无） | `[]` |
| `modules[].id` | string | 模块编号 | `"contract-ingest"` |
| `modules[].handoffText` | 非空白正文 ≤6000 码点 | 职责、输入、交付和例外 | `"按材料编号读取合同 PDF，逐份交付带来源的条款文本。遇到不可读页时标出页码并保留其他页的结果。"` |
| `modules[].requirementIds[]` | string[] | 主责需求（全模块合计与需求清单不重不漏） | `["req-001","req-002"]` |
| `modules[].dependsOn[]` | string[] | 依赖模块 | `[]`（clause-analysis 例：`["contract-ingest"]`） |

v7 可在顶层提交全局字段，以 `handoffText` 对应规范蓝图的 `global.rationale`。下表所列 `global.*` 是程序持久化后的路径，完整 `global` 输入也可使用。

本例需求显式关闭页面助手，蓝图省略了 `global.interaction.assistant`。无论需求省略助手还是显式关闭，蓝图和完整候选都可以省略该字段或提交 `{enabled:false,purpose:""}`，不得启用或填写非空用途。需求确认启用时，必须保留 `page=true`、`enabled=true` 和逐字相同的 `purpose`。

本例三个模块：`contract-ingest`（解析）、`clause-analysis`（风险分析，依赖 ingest）、`report-compose`（报告组装，依赖两者）。

需求已确认专属操作时，蓝图可省略 `global.interaction.operations`，宿主绑定为 `true`。新专项派单为 `{topic,requirementIds,handoffText}`，顾问回复 `{handoffText,references}`。例如顾问建议“给每条风险附上页码，扫描件识别准确度留待验证”，再引用本组实际收到的需求或平台材料。v4/v5 咨询按原格式恢复，旧模块分工仍读取 `purpose/inputs/outputs`。

### 2.2 子节点：模块设计（module）

模块按业务职责提交组件和步骤，一份场景可承担多条主责需求。模块、完整候选及评审补丁按同一交付路径核对验收。无代码轻量方案只可显式填写 `{stage:"runtime",owner:"conversation",adapterId:"conversation"}`。研发或激活适配器冲突会指出该行的 `verification.adapterId`。选择 `page-resources` 还须有托管页面；纯前端托管页面的核心任务与交付要求须由 `page-resources` 或 `action` 覆盖，不能全部转给宿主或运行期。

**输入**由 `architecture-design-pipeline.mts` 按模块分工生成。

| 字段 | 类型 | 含义 | 示例 |
| --- | --- | --- | --- |
| `assignment` | `BlueprintAssignment` | 本模块分工 | `clause-analysis` 分工行 |
| `blueprint` / `blueprintHash` | 蓝图及其摘要 | v6 及以后首包内联全局选择和各模块的编号、依赖，完整派单按路径读取 | `blueprintHash:"9f86d081…0a08"` |
| `dependencyInterfaces[]` | `{moduleId,components,steps,handoffText?}` | 直接上游的接口和交接正文 | `[{ moduleId:"contract-ingest", components:[…], steps:[{id,componentId,input,output,completion}] }]` |
| `requirements[]` | `{id,text}` | 过滤后的正式需求 | 本模块主责两条 |
| `designModelBudget` / `pipelineStage` | 共享字段 | 用量和退回按上述策略记录，责任模块由 `assignment.id` 标识 | `stageLimit:null` / `"module"` |

**输出**见 [ArchitectureModule 类型](../src/contracts/architecture-stages.d.mts)。

| 字段 | 类型 | 含义 | 示例 |
| --- | --- | --- | --- |
| `moduleId` | string | 等于分工 id | `"clause-analysis"` |
| `blueprintHash` | sha256 | 绑定蓝图 | `"9f86d081…0a08"` |
| `instructions` | string ≤3000 | 模块补充指令 | `"按违约/赔偿/保密三类输出 {clause,risk,level}"` |
| `handoffText` | 非空白正文 ≤6000 码点 | 给下游和整合节点的设计说明 | `"扫描件缺页时保留可读页，列出缺页页码。"` |
| `components[].requirementIds[]` | 需求编号 | 声明本组件负责的需求，宿主据此生成覆盖清单 | `["req-003"]` |
| `dependencyCoverage[]` | 上游组件引用 | 仅用于主责需求引用直接上游组件 | `[{moduleId:"contract-ingest",id:"parser",requirementIds:["req-003"]}]` |
| `components[].id/purpose/necessity/inputs/outputs` | 组件 | 内部组件 | `{ id:"risk-classifier", purpose:"条款风险分级", necessity:"分级是交付标准", inputs:"条款文本", outputs:"{level:'高\|中\|低'}" }` |
| `steps[].id` | string | 步骤编号（局部唯一） | `"step-score"` |
| `steps[].componentId` | `StageReference` | 所属组件（跨模块用 `{moduleId,id}`） | `"risk-classifier"` 或 `{ moduleId:"contract-ingest", id:"step-parse" }` |
| `steps[].input` / `output` / `completion` | string | 步骤输入/输出/完成判据 | `"条款文本数组"` / `"分级结果数组"` / `"每条条款均有 level"` |
| `steps[].dependsOn[]` | `StageReference[]` | 步骤依赖（无环） | `[{ moduleId:"contract-ingest", id:"step-parse" }]` |
| `capabilities[].id/status/reason` | 能力声明 | status：`available`/`needs_connection`/`needs_development`/`unverified` | `{ id:"read_material", status:"available", reason:"按授权材料编号读取已提取的合同文字" }` |
| `failureHandling[].scenario/response` | 失败处理 | `{ scenario:"扫描件无文本层", response:"检查可用的页面图像，无法核对时标明缺失范围，不报完整审查" }` | — |
| `decisions[].*` | 决策；模型可省略补充疑点，程序保存 `uncertainties:[]` | `{ id:"dec-01", problem:"分级规则", choice:"三级", alternatives:[{option:"五级",reason:"过细"}], reason:"用户只要高/中/低", evidenceIds:["ev-01"], uncertainties:[] }` | — |
| `coverage[].requirementId/componentIds/verification` | 规范覆盖或旧格式输入 | 新格式由明确组件关联生成，与主责编号相等，每条另有验收 | `{ requirementId:"req-003", componentIds:["risk-classifier"], verification:"对照冻结用例核对分级输出" }` |
| `acceptance[].*` | 验收场景 | `{ id:"acc-01", kind:"success", requirementIds:["req-003"], input:"含违约条款的样例合同", expected:"输出 level=高 的风险项", verification:{ stage:"development", owner:"generated-code", adapterId:"action" } }`；kind 另有 `missing_input`/`boundary`/`tool_failure` | — |
| `unknowns[].question/blocking/resolution` | 未知项 | `{ question:"扫描件占比未知", blocking:false, resolution:"运行期统计" }` | — |
| `platformClaims[]` | 平台声明 | 关联平台事实字段 | `[{ id:"claim-01", source:"runtimeCapabilities", path:"/admission/taskEnvelopeBytes", expected:131072, decisionIds:[], acceptanceIds:["acc-01"] }]` |

### 2.3 程序组装（宿主执行）

**输入**：`blueprint` + 全部已校验 `modules[]`（跨模块重名编号分配稳定全局编号）。

**输出**见 [CandidateDraft 类型](../src/contracts/architecture-stages.d.mts)。

| 字段 | 类型 | 含义 | 示例 |
| --- | --- | --- | --- |
| `schemaVersion` | `2 \| 3` | 契约版本（含 taskSpec 必须 3） | `3` |
| `profile` | 枚举 | 执行形态 | `"custom"` |
| `rationale` | string ≤4000 | 方案理由 | 同蓝图 global |
| `instructions` | string ≤12000 | 总指令（global + 各模块拼接） | `"你是合同审查助手…\n按违约/赔偿/保密三级…"` |
| `components[]` | 组件（全模块合并、全局编号） | `{ id:"m2-risk-classifier", purpose:…, necessity:…, inputs:…, outputs:… }` | — |
| `steps[]` | 步骤（依赖无环、组件全覆盖） | `{ id:"m2-step-score", componentId:"m2-risk-classifier", dependsOn:["m1-step-parse"], input:…, output:…, completion:… }` | — |
| `capabilities[]` | 能力 | 最终路径实际依赖 | `[{ id:"read_material", status:"available", reason:"按授权编号分段读取合同文字" }]` |
| `state` | 状态模式 | `{ mode:"task", reason:"每次任务独立" }` | — |
| `failureHandling[]` | 失败处理 | `{ scenario:"扫描件无文本层", response:"核对页面图像和实际可读范围，缺页不报完整审查" }` | — |
| `decisions[]` | 决策 | 各模块 decisions 合并，evidenceIds 引用记录层证据 | — |
| `coverage[]` | 需求覆盖 | 覆盖全部正式需求 | `{ requirementId:"req-003", componentIds:["m2-risk-classifier"], verification:… }` |
| `acceptance[]` | ≥3 项验收 | 必含 success/missing_input/boundary，用工具另含 tool_failure | `[{ id:"acc-01", kind:"success",… },{ id:"acc-02", kind:"missing_input",… },{ id:"acc-03", kind:"boundary",… },{ id:"acc-04", kind:"tool_failure",… }]` |
| `unknowns[]` | 未知项 | `{ question:"扫描件占比", blocking:false, resolution:"运行期统计" }` | — |
| `interaction` | 对象 | 沿用蓝图的交互交付 | `{ defaultEntry:"application", page:true, operations:true, inputs:…, results:…, persistentData:… }` |
| `connections[]` | 连接（0–40） | 本例为空 | `[]` |
| `execution` | 执行选择 | `{ language:"javascript", hosting:"managed", reason:"…" }` | — |
| `selectionBasis` | 选型依据 | `{ capacity:…, process:…, quality:…, requirementIds:[…], assumptions:[…] }` | — |
| `platformClaims[]` | 平台声明 | expected 与公开平台材料逐字相同 | `[{ id:"claim-01", source:"runtimeCapabilities", path:"/admission/taskEnvelopeBytes", expected:131072, … }]` |

### 2.4 整合（integration）

**输入（最全形态）**：

| 字段 | 类型 | 含义 | 示例 |
| --- | --- | --- | --- |
| `baseCandidate` | `CandidateDraft` | 程序组装出的候选 | 见 2.3 输出 |
| `baseHash` | sha256 | 组装候选哈希 | `"9f86d081…0a08"` |
| `conflicts[]` | `{path,reason,relatedPaths,moduleIds}` | 跨模块冲突清单 | `[{ path:"/instructions", reason:"两模块指令重叠", relatedPaths:[], moduleIds:["contract-ingest","clause-analysis"] }]` |
| `integrationPolicy` | `{allowedRoots,frozenRoots,instruction}` | 可修改的根字段、冻结字段以及已有验收用例的修改条件 | `allowedRoots:["instructions","failureHandling",…]` |

首次整合和继续原会话时，模型都直接收到当前 `baseHash`、`conflicts` 和这份规则。只有冲突清单明确覆盖某条已有用例时，才可修正该条。所有原用例保留编号和需求归属，其余用例的内容和验证分工照原稿保留。跨模块场景可用新编号追加。没有待解冲突且无需补充时，提交当前 `baseHash` 和 `updates: []`。

**输出（最全形态）**：

| 字段 | 类型 | 含义 | 示例 |
| --- | --- | --- | --- |
| `baseHash` | sha256 | 必须与当前组装候选一致 | `"9f86d081…0a08"` |
| `path` / `value` | 单处替换 | 与当前 `baseHash` 一起提交，和批量格式互斥 | `"/instructions"` |
| `updates[].path` | JSON Pointer（0–24 项） | 只能指向已存在字段，根字段限于派生字段或冲突许可路径 | `"/instructions"` |
| `updates[].value` | 任意 JSON | 替换值 | `"合并后的总指令：解析→分级→组装报告"` |

---

## 四、节点 3：独立评审（评估者角色）

> 宿主绑定完整候选、正式需求、证据和平台快照。主评审及分组评审收到任务、当前进度和只读资料目录 `materialFiles`，用 `read_architecture_file` 按文件名和路径读取所需原文。报告可用 `{file:"candidate.json",path:"/components"}` 指明依据。宿主校验位置与版本后，在 `architecture.json` 保存评审结果和尝试记录。[评审输入](../src/architecture/architecture-model-context.mts) · [资料文件](../src/architecture/architecture-material-files.mts)

新任务先检查是否适合启用[分组评分](../src/architecture/architecture-review-dispatch.mts)。仅对无代码、无连接或外部操作、无持久状态、只依赖对话、没有未知项、历史问题或程序阻塞的轻量候选考虑 JEV。还须核对原需求和后移义务。其他候选沿用独立主审，材料量达到原有分组条件时先分组。已有未完成的评分按原记录恢复，不能通过关闭配置重置。

各组按一个可独立修复的场景给出事实、差异、原文位置和最低修复目标。分组原稿都通过时无需评分请求。有负评时只允许单条、可追溯到原要求和候选具体位置的设计异议进入现有评分。主题仅限最简性或验证设计。当前要求只有一个组件的 `purpose` 或 `necessity` 位置，分别引用该位置与一条原始需求。组件必须在这条需求的 `coverage` 中，且有对应验收。涉及平台事实、范围、历史关闭、验收不足、多个阻塞、算术事实、关联材料缺失或超出单题容量的负评交独立主审。主审接收已有分项。修订时不会因后来启用 JEV 而给原先未经评分的负评补做评分。

子组按 `assignment.ids` 提交自己负责的结果行。若某组对同一主题同时提交通过和阻塞意见，程序退回该组。当其他组的 `issues[].checkId` 指向主责组已通过的主题且 `blocking:true` 时，分派汇总将副本中对应的 `checks[].passed` 置为 `false`，`evidence` 列出来源组。逐组 JEV 从 `groups[*].parts` 的原稿取意见。主责组原判通过时，相关阻塞全部撤销则该项通过，保留任一条则未通过。[分组评审](../src/architecture/architecture-review-dispatch.mts) · [JEV 判定](../src/architecture/architecture-review-judgment.mts)

分组评审按 `sourceFingerprint`、`candidateHash` 和当前蓝图的 `pipelineId` 续接。新蓝图生成相同候选时，按本轮配置分派评审。旧分组结果和 JEV 判定留在原版本。[同候选跨蓝图回归](../test/architecture/architecture-design-integration.test.mts)

`reviewRevisionJudgment` 保存修订所用的评审判定，分组修订按需读取原 `deferredVerifications.json`。哪些原判定可沿用、何时建立新版并重新评审，见[修订路径](../ARCHITECTURE.md#45-修订路径)。

本机模拟一条 JEV 打回意见时，首次评审发出 1 次评分请求，进入原候选局部修订后累计仍为 1 次。[控制器定向回归](../test/architecture/architecture-design-integration.test.mts)

`modelBudget` 保存 `policy:"task_rejections"`、`limit:null` 和累计请求数 `used`。正式报告退回和读取参数纠正分别记录，恢复时沿用原分项与会话。[评审提交](../ARCHITECTURE.md#范围复核与评审报告的提交) · [读取参数纠正](../ARCHITECTURE.md#读取参数纠正)

架构 JEV v5 的 `state.materials` 提供本条引用的来源、路径和原值，并补充相关组件、步骤、失败响应与验收。已提供正文的验收从 `acceptanceIndex` 去重，确认引文和待验证义务按需附带。两层的 `previousPolicy` 保存升级来源，已用请求次数和格式失败计数继续累计。现有架构组内判断保留必要分至少 75 且过严分低于 50 才打回的规则。[事实关系和阶段责任两道分类题](../src/architecture/architecture-review-choice.mts)仅用于带独立标注的离线对照，不发送线上请求，也不能改变交付。

### 独立范围复核与局部修订

范围复核将 `contextHash,verdict,checks,restrictions` 提交给架构控制器。新任务无论是否配置 JEV，均保留独立范围原判。`preserved` 才能通过范围检查，仍须程序校验。`narrowed` 的负向检查与限制逐条对应，符合条件时可以沿原依据修订。`unproven` 保留未证项目，不自动分派设计缺陷。手动继续时可按限制位置由原模块补证，不因补证本身新增设计退回。变更候选后仍须完整独立复核。

历史记录即使已保存为通过，只要原范围判为 `unproven`，也不能据此再次交付。构建复用、局部改格式、写入新定义、标记就绪、研发接收和激活均执行[同一检查](../src/architecture/architecture-storage-boundary.mts)。原活动版本和原始证据保留。[历史交付回归](../test/architecture/architecture-deferred-verification.test.mts)

如果旧版只撤销部分限制，主评审保存的可能是当时的有效子集。恢复时先重算原回执，只接受与原报告或合法子集精确匹配的检查点。`source.evidenceHash` 继续绑定当时保存的报告，`unproven` 的补证材料交回未经删减的原检查与限制。不会重发已结算的题。[历史续判回归](../test/architecture/architecture-fidelity-revision.test.mts)

下表仅适用于已有 `fidelityJudgmentCheckpoint` 的历史续判。

| 交接 | 字段与用途 |
| --- | --- |
| 控制器 → 范围 JEV | `requirement` 和与其关联的 `confirmedRequirementContext,deferredVerifications`。另有 `materials[{source,path,value}]` 中的候选引用原值、`design` 顶层选择、`platformBoundaries` 和单条 `objection`。 |
| JEV → 控制器 | `necessity` 和 `strictness` 的有效评分转换为百分制，产生 `revise` 或 `pass`。[评分门槛](../ARCHITECTURE.md#jev-评分规则) · [单题容量](../ARCHITECTURE.md#模型输出等待与重试) |
| 控制器 → 修订或交付 | 可选的 `fidelityJudgmentCheckpoint` v1 保存 `bindingHash,original,receipts,effective,hash`。回执按限制原序保存材料摘要、模型、每次请求计数、各响应及对应尝试序号、`transportFailures` 中的传输失败、格式失败数与评分。旧 `narrowed` 报告全部撤销并再校验后才可变为 `preserved`。旧 `unproven` 回执按原公式核验，交付仍以原未证报告为准，不将未涉及的要求一并转正。 |

`needs_changes` 提供评审修订授权，`scope_not_preserved` 可能表示已证实缩水或证据不足，须核对 `requirementFidelity.verdict` 与对应原文。控制器用这些回执建立下一版，轮次与停止条件见[修订路径](../ARCHITECTURE.md#45-修订路径)。

### JEV 请求失败的交接

研发评审的字段与版本差异见[研发 JEV 逐条取材](#研发-jev-逐条取材)。以下回执分别定位架构和研发的待判位置。

单题预检超限返回 `review_judgment_material_capacity`。服务商报告超限的 HTTP 400 保留 `providerReason=max_tokens_exceeded`。HTTP 回执保存 `httpStatus`、脱敏摘要或跳过原因，400 另附 `judgmentStateBytes` 与 `judgmentStateShape`。本条 `attempts` 记录实际发送次数，最终传输失败可带白名单 `code`、`modelTransport`，原报告与格式计数保留。[预检、等待与重试](../ARCHITECTURE.md#模型输出等待与重试)

| 节点 | 请求失败原因 | 待判位置 |
| --- | --- | --- |
| 架构分组评审 | `review_judgment_request`，分组外层通过 `causeReason` 保留 | `groupId`、`objection` |
| 历史架构范围裁决续判 | `fidelity_judgment_request` | `index`，从 0 起算的限制条目 |
| 研发评审 | `review_judgment_request` | `groupId`、`issueId` |

<a id="jev-中文材料预检校准"></a>
单题预检见[容量检查](../src/runtime/jev-material.mts)。2026-12-01 的[中文材料校准记录](history/jev-material-replay-2026-12-04.md#jev-中文材料预检校准)保留了 19 份成功回包的估算与实测值，以及两条超限样本。

### 宿主绑定的评审材料

| 字段 | 类型 | 含义 | 示例 |
| --- | --- | --- | --- |
| `candidate` | `CandidateDraft` | 经过组装、整合和校验的候选，可读取 `candidate.json` 中的具体位置 | `/components` |
| `reviewEvidenceIndex.candidateSections` | 名称到 `{source,pointer}` 的目录 | 主评审和分组评审可直接选择设计稿中存在的项目 | `"能力清单": {"source":"candidate","pointer":"/capabilities"}` |
| `requirements[]` | `{id,text}` | 正式需求清单 | `[{ id:"req-001", … }]` |
| `evidence[]` | `EvidenceItem` | 证据目录（decisions 引用） | `[{ id:"ev-01", … }]` |
| `platformSnapshot` | 控制器冻结的平台快照 v4 | 主审与子组共享其适用说明，分组不接收完整草稿。引用使用实际可读的运行契约和验收指南 | `platformHash:"9f86d081…0a08"` |
| `acceptanceAdapterGuide` | 指南 | 九类适配器能力边界 | — |

设计声明和 `check_platform_contract` 仅支持 `runtimeCapabilities`、`acceptanceAdapterGuide`，工具以实际装配为准。评审问题的 `factClaims` 支持 `runtimeCapabilities`、`contextManifest`，平台类问题须有前者的真实依据。不得用不存在的 `platformSnapshot` 引用，或由方法表的缺项推断平台不支持。

证据工具的 `source="candidate"` 对应评审消息里的 `design`。选择这份来源后，`pointer` 可填目录中的名称或相对路径。只多写一次 `/design`、候选没有同名字段且目标存在时，工具读取目标原文，用实际路径签发引用回执。

### 输出（最全形态）`ArchitectureReview`

字段结构由 `REVIEW_SCHEMA` 和 `reviewSubmissionSchema` 定义。[评审提交契约](../src/architecture/architecture-contract.mts)

| 字段 | 类型 | 含义 | 示例 |
| --- | --- | --- | --- |
| `candidateHash` | sha256 | 被评候选哈希 | `"9f86d081…0a08"` |
| `verdict` | 枚举 | `pass` / `revise` / `insufficient` / `infeasible` / `needs_input` | `"pass"` |
| `checks[].id` | 六/八项 | 基础六项 `requirements`、`feasibility`、`minimality`、`interfaces`、`failure_handling`、`verification`；v3 另加 `requirement_sufficiency`、`acceptance_quality` | `"requirements"` |
| `checks[].passed` | boolean | 该项是否通过 | `true` |
| `checks[].evidence` | string ≤4000 | 判断依据 | `"req-001~006 均有 coverage 行"` |
| `issue` | 单项问题 | 多项用 `issues`，明确 `pass` 可省略问题清单 | 证据规则同下行 |
| `issues[].id/blocking/description/remedy` | 问题 | `{ id:"iss-01", blocking:false, description:"unknowns 未给占比来源", remedy:"运行期统计即可" }` | — |
| `issues[].checkId/kind/candidatePaths/references/factClaims` | 证据属性 | 非阻断的 `context` 待验证项引用候选或验证安排，可省略 `factClaims` 或填 `[]`。断言平台能力时用 `platform`，须给出 `runtimeCapabilities` 的路径和实际值。 | `candidatePaths:["/unknowns/0"]` |
| `summary` | string ≤4000 | 结论摘要 | `"方案可行、最小，验收可区分质量"` |
| `acceptanceScopeChecks[]` | 每项验收一行 | 指定本项验收、规则位置、判断与理由，宿主核对适配器及规则 | `{acceptanceId:"acc-01",adapterRulePath:"/adapters/action/proves",sufficient:true,reason:"冻结用例实际调用已实现动作并核对输出"}` |
| `priorFindingDecisions[]` | 历史问题处置 | `{ findingId:"f-07", status:"resolved", reason:…, checkIds:[…], candidatePaths:[…] }` | — |

记录状态流转（`architecture.json`）：`status`：`designing`→`evaluating`→`passed` / `needs_changes` / `needs_evidence` / `infeasible` / `needs_input` / `failed` / `cancelled` / `pending`；`delivery`：`blocked`→`ready` / `needs_connection` / `needs_development`。本例通过后 `delivery:"needs_development"`（custom 需研发）。

---

## 五、节点 4：研发（五阶段，`src/development/`）

### 研发五阶段

研发控制器把通过评审的架构变成 `DevelopmentPackage`。研发记录用 `architectureRef` 绑定架构，用 `planHash`、代码快照和验收台账绑定这次交付。

| 阶段 | 上下游交接 | 主要实现与测试 |
| --- | --- | --- |
| [接收设计](#41-阶段节点intake-接收设计) | 架构层交来已通过评审的候选，研发绑定版本并建立工作区。 | [接收控制器](../src/development/development.mts) · [计划契约测试](../test/development/development-contract.test.mts) |
| [规划](#42-阶段节点planning-规划) | 规划者把冻结的需求和验收拆为任务、接口和用例，经程序检查与独立评审后交给开发。 | [分组规划](../src/development/development-planning-dispatch.mts) · [规划派单测试](../test/development/development-work-dispatch.test.mts) |
| [开发](#43-阶段节点implementing-开发每任务一个会话) | 开发者按任务依赖和文件授权实现、自测，提交代码快照与交接记录。 | [工作区](../src/development/development-workspace.mts) · [研发流程测试](../test/development/development.test.mts) |
| [验收](#44-阶段节点verifying-验收) | 验证器对快照执行冻结用例，独立评审检查结果，控制器决定通过或交回责任节点。 | [验收执行器](../src/development/development-executor.mts) · [验收事实测试](../test/development/acceptance-execution-facts.test.mts) |
| [打包](#45-阶段节点packaging-打包) | 打包阶段冻结代码、应用清单和证据，交给激活节点核对并切换版本。 | [交付包契约](../src/development/development-controller-types.mts) · [交付测试](../test/development/development-delivery.test.mts) |

各阶段共用[会话与上下文](#研发会话与上下文)、[退回计数](#研发退回计数)、[修复分派](#失败流转与分组修复)和[检查点恢复](#研发检查点与恢复)。

### 4.1 阶段节点：intake 接收设计

**输入（最全形态）** `PassedDevelopmentArchitecture`：`agentId:"agent-7c9e"`、`version:3`、`candidateHash:"9f86d081…0a08"`、`requirements:[…]`、`design`（含 `execution:{language:"javascript",hosting:"managed"}`、`acceptance:[…]`）、`deferredVerifications`（需求阶段保留义务）、平台快照。
**输出**：status=`"running"`、phase=`"intake"` 的研发记录 + 独立工作区 `workspaces/<runId>/`。

#### 接收条件与执行分流

完整程序检查、独立评审及范围复核均已通过，研发才接收绑定同一 Agent、需求、架构版本和候选摘要的方案。架构决定业务职责、输入输出、主要失败响应和验证方向，研发规划负责文件、函数、任务、可执行用例和模拟数据。托管页面的架构设计、独立评审和范围复核只确认页面、动作与助手的职责，以及结果如何回到当前页面。稳定选择器与用例明细由研发规划确定。业务范围、权限或交付选择要变更时，回到负责该问题的架构节点。业务明确要求的异常处理仍须验收，纯代码和平台运行机制本身不会增加业务工具故障义务。上游重查形成修正验收后，研发各阶段承接同一版。[架构资料与评审](../ARCHITECTURE.md#47-模型输入投影与提交通道) · [架构退回](../ARCHITECTURE.md#阶段设计的退回计数) · [修订路径](../ARCHITECTURE.md#45-修订路径)

接收时沿用冻结的业务动作、必须验证的场景和每项后续义务的原验证阶段。通过架构的交接失败时保留原评审结论。旧接收停点只有与原完整通过快照匹配、且尚未开始规划时才可继续，另存原失败快照。

[研发接收检查](../src/development/development-platform.mts)核对已批准的交付选择、执行配置、验收适配器和相应的平台契约。对已绑定的平台快照与运行能力逐项核验。恢复、模型请求、文件写入、自测、探针或提交前若发现批准版本、需求、交互、联网条件、后移义务或平台依据已变，停止沿用旧授权，保留记录供核对。即使版本与候选摘要相同，也要比对接收时的[范围复核报告和历史裁决](#独立范围复核与局部修订)。其中任一项变化，研发就停止使用原批准依据。项目允许联网只给出操作上限。公开网页、受管依赖、容器镜像、外部业务操作各按本轮权限执行。

已交付纯对话助手的局部输出格式修改可在上游通过样例核验后发布，判断条件见[架构层](../ARCHITECTURE.md#4-架构层)。轻量方案直接生成执行定义的条件是仅用已有能力、没有冻结的研发验证义务，且显式验收均为运行期对话。研发阶段的验收和依赖交付包的激活检查都需要研发路径。如果已发布的旧版轻量方案违背这些条件，再次构建时由架构重新设计，研发接收新版通过评审后的方案。`workflow`、`custom` 以及需要托管页面或操作代码的方案进入研发。v3 架构的 `execution.language="none"` 不进入代码研发，控制器保留进度并要求核对分流。旧 `buildable` 不是研发入口的唯一条件。

| 架构与计划 | 当前执行协议 | 必须核对的内容 |
|---|---|---|
| 旧 v1 | `node-json` | 按原协议读取和验证，保留历史摘要 |
| v2 | `schemaVersion=2`、`node-action` | application、动作及页面交付与已评估架构一致 |
| v3，`execution.hosting="builtin"` | `schemaVersion=3`、`node-action` | 保持已评估的内置 Node 执行选择 |
| v3，`hosting="managed"` 或 `"docker"` | `schemaVersion=3`、`managed-service` | 服务 `language`、`host` 与架构选择完全一致 |

这些运行选择由 [development-execution-config.mts](../src/development/development-execution-config.mts) 转换为同源 `executionConfig`，规划、用例、开发、评审和修复统一使用；长上下文裁剪也保留完整配置。计划 `schemaVersion/runtime`、`application.runtime/protocolVersion` 及受管 `service.language/host` 由宿主填写，模型不再选择。模型提交工具只展示本轮固定值并允许省略；旧稿填写不同值时，以本轮已批准架构为准。其余字段仍完整检查，不能省略业务、入口、动作、依赖或必要服务配置。

完整计划、分组骨架和规划文件使用同一填充规则。文件仅在显式写入、编辑或恢复到当前工作目录时带入固定字段，返回实际保存后的字节数和文件摘要；恢复回执的 `sourceFileHash` 保留原稿摘要，历史源文件不改写。接受后的计划和冻结快照读取仍按原完整契约核对，不自动改配置。恢复已有分组不改变旧 schema/材料绑定或会话编号；模型投递说明单独更新，已有结果、历史退回和用量不清零。

实现：[研发入口与控制器](../src/development/development.mts)、[计划校验及版本分流](../src/development/development-contract.mts)、[架构是否需要研发的判断](../src/architecture/architecture-contract.mts)。

### 4.2 阶段节点：planning 规划

**输入**包括冻结架构、正式需求和已有的历史规划失败参考。程序先从批准方案生成 `executionConfig`，再按[本轮分工](../src/development/development-prompts.mts)和实际工具组装提示。完整规划在 v2/v3 用文件工具准备计划，只提交 `indexPath`。旧 `node-json` 沿用完整计划提交。骨架组只交 `plan,actionOwners,activationScopes`，用例组只交 `cases,activationCases`。只有实际开放技术阻断工具的规划者才能正式报阻断。

已批准托管页面时，规划与骨架收到桥接签名及检查规则。资源与共享逻辑交给 `page-resources`，纯页面可用空动作数组；当架构仅交付纯托管页面（`interaction.operations=false` 且无专属后台操作）但为页面助手声明了公开控制动作时，核心页面要求保持由 `page-resources` 或 `action` 覆盖，公开动作本身须对应至少一项 `development/action` 验收，不再强迫所有核心页面要求改用 `action`。分组规划骨架冻结前同步检查三类前置条件：承担 `actionOwners` 公开动作或迁移/验证动作导出接入的任务须在自身 `files` 中包含运行入口（允许多个任务共享同一入口文件，缺失报 `action_entrypoint_unauthorized`；完整计划的 `freshWorkspace` 前检同样检查首次引入新动作的任务是否授权入口），承担 `page-resources` 验收的任务须在自身 `files` 中预留至少一个独立的 `.mjs/.js` 检查脚本（不能同时列入 `application.page.resources` 或与公开入口同名，缺失报 `page_check_file_missing`），已分配 `action`/`input-contract` 验收时动作清单不能为空（缺失报 `action_missing`），避免冻结无解骨架导致后续用例组或开发死锁。规划提交触发[验收覆盖契约](../src/verification/acceptance-contract.mts)冲突时，[研发提交诊断](../src/development/development-diagnostics.mts)透传受控的缺失要求编号并区分 `architecture_acceptance_conflict`、`acceptance_action_missing` 与 `acceptance_verification_invalid`（上游架构缺口引导使用 `submit_development_blocker`），不再吞成通用的 `contract_invalid`。相关用例组和仲裁收到冻结的 `pageAcceptance` 与验证分工。承担页面职责的开发、评审和修复收到对应实现或核对说明。只有开启助手才要求助手对话与事件检查。用例组另收 `caseAssignments`、本组任务与验收、当前接口及 `testFixtureLimits`、`jsonValueSchemaGuide`、`testFixtureSchema`。`fullDesign`、`fullRequirements`、`acceptanceAdapterGuide` 通过 `read_development_context` 按需分页。

<a id="agent-environments"></a>
#### 页面与后台依赖

新增能力由 v4 平台快照中的 `environmentVersion:1` 启用。历史快照缺少此字段时仍按原内容核对摘要和权限。新建 v3 规划依照已评审的 `interaction.page` 决定能否选页面库。内置后台也能配托管页面。仅交付可下载 HTML 的任务不进入这个构建流程。

| 场景 | 发送方与接收方 | 决策与回执 |
| --- | --- | --- |
| 查页面组件 | 负责页面的规划、总规划骨架、开发或代码修复组 → `find_dependencies` | 按能力或包名查本机[目录元数据](../src/services/page-libraries.json)，空查询列出候选。可以直接描述交互目标，按包名、入口和用途排序。返回用途、精确版本、许可、入口和间接依赖数量，内置候选另附导入示例。查询不取包。 |
| 锁页面依赖 | 规划或总规划骨架 → `resolve_page_dependencies` | 给出 `module` 和全部直接 `packages`。宿主按准入目录检查传递版本与共享约束，核实文件后返回 `build`、导入入口及依赖总数。单独用例组沿用冻结结果。 |
| 新版本准入 | 允许制作期联网的页面规划 → `propose_page_dependency` | 提交包名、精确版本、用途和可选的同包入口。固定 npm 来源、无安装钩子、许可和隔离导入检查通过后，`pageProposal` 交用户[仅本次决定](connections-guide.md#托管页面的单次组件准入)。`libraryDecisions` 保存结果，拒绝的版本不能重复申请。探测不等于业务效果验收。 |
| 后台依赖与镜像 | 已批准受管或容器的规划 → `resolve_service_dependencies`，容器另有 `resolve_service_image` | 全程禁网的新规划只提供对应的 `resolve_cached_service_dependencies`、`resolve_cached_service_image`。只能取已核实的本机结果。缺少所需环境时保留进度，不能擅自换用另一种宿主。 |

例如页面规划调用 `resolve_page_dependencies` 时提供 `{"module":"ui/plot.js","packages":[{"name":"d3-scale"},{"name":"katex"}]}`。把回执的 `build` 整体放到 `application.page.build`。`resources` 仍只登记分配给任务的页面源码与本地资源。开发消息 `pageImports` 给出精确版本、可用入口和可选的导入示例。用静态 `import` 引入模块及样式，例如 `import "katex/dist/katex.min.css"`。Node 检查使用独立入口核对纯逻辑。浏览器负责实际渲染和交互。

[依赖锁](../src/services/page-dependencies.mts)绑定助手、研发记录、架构、模块、直接包、入口及传递闭包。规划提交、独立复评后冻结和恢复时核对来源。后台核实回执另绑定执行目标。补库时还要核对全部直接包和版本，防止同一轮的其他解析结果混入额外的直接包。缓存只共享经校验的字节，不能共享工作目录、会话、业务数据和授权。制作时取包的许可不改变运行时联网边界。

`caseAssignments.rows` 指定本组任务、验收和必须执行的动作。`capacity` 是用例数上限，`expandedBytes` 和 `materialBytes` 是字节份额。

开发自测触发仲裁时，规划接收 `caseRevision` 中的原用例、失败差异、原计划与代码哈希、报告编号、连续次数、相关代码摘录和已有的研发说明。可读取同一快照的代码文件及 `caseResult` 原始结果。规划通过 `submit_case_arbitration` 返回 `kind,reason,guidance,updates`。例如用例订正可提交 `{"kind":"case","reason":"补齐默认字段增加 29 字节","guidance":"","updates":[{"path":"/assertions/0/expectedJson","value":"16413"}]}`。路径相对于这一条原用例。独立计划评审核对订正依据、原需求和覆盖标准。该评审的 `subjectVersion=3`，`caseRevisionHash` 绑定订正证据。通过后控制器保存新计划哈希，保留旧稿和评审记录。 候选订正经独立评审退回后，只能继续交 `kind=case` 的实际订正，不能改判代码问题绕过复评。

**输出（最全形态）** [`DevelopmentPlan`](../src/contracts/development.d.mts#L31-L34)：

| 字段 | 类型 | 含义 | 示例 |
| --- | --- | --- | --- |
| `schemaVersion` | `2 \| 3` | 计划版本（旧 v1 无此字段，runtime 固定 `node-json`） | `3` |
| `runtime` | 枚举 | `node-json` / `node-action` / `managed-service` | `"managed-service"` |
| `summary` | string | 计划摘要 | `"三个任务：解析、分析、报告"` |
| `entrypoint` | string | 入口 | `"src/main.js"` |
| `tasks[].id/title/description` | 任务 | 编号/标题/描述 | `{ id:"task-2", title:"条款风险分析", description:"实现分级器" }` |
| `tasks[].requirementIds[]` / `acceptanceIds[]` | 引用 | 覆盖需求 / 验收项 | `["req-003"]` / `["acc-01"]` |
| `tasks[].dependsOn[]` / `files[]` | 依赖/文件 | 前置任务 / 涉及文件 | `["task-1"]` / `["src/classify.js"]` |
| `cases[].id` | string | 研发与激活共用的全局唯一用例编号 | `"case-cls-001"` |
| `cases[].taskId/acceptanceId` | 引用 | 所属任务/验收项 | `"task-2"` / `"acc-01"` |
| `cases[].kind` | 枚举 | `action`（真实动作）/ `node-check`（只读检查）/ `input-rejection`（输入拒绝） | `"action"` |
| `cases[].input` | `TestJson` | JSON 字符串或 `{fixture:FixtureNode}` 声明式夹具 | `'{"contractId":"CT-0001","clauses":["乙方逾期每日千分之五违约金"]}'` |
| `cases[].assertions[]` | `{path,expectedJson}` | 输出断言 | `[{ path:"/risks/0/level", expectedJson:"\"高\"" }]` |
| `cases[].actionId` / `entrypoint` / `inputTarget` | 定位 | 动作 / node-check 入口 / 拒绝目标（`action-value`/`task-envelope`） | `"analyze_contract"` |
| `cases[].mocks[]` | 能力替身 | `{capability,argsJson,resultJson}`，回执只填业务或验收用到的字段 | `[{"capability":"files.write","argsJson":"{\"file\":\"report.txt\",\"content\":\"OK\"}","resultJson":"{\"saved\":true}"}]` |
| `cases[].materialChecks[]` | 材料度量 | `{source:"input",pointer,measure,encoding?,expected}` | `[{"source":"input","pointer":"/clauses/0","measure":"utf8-bytes","encoding":"text","expected":39}]` |
| `activationChecks[]` | 启用前检查 | `{acceptanceId,executionScope:"isolated"\|"shared",caseIds[]}` | `[{ acceptanceId:"acc-host-01", executionScope:"isolated", caseIds:["case-act-001"] }]` |
| `application.page.build` | 可选 `{module,packages,lockRef}` | 模块已列入页面资源。锁引用来自本次规划，开发者不填写产物摘要 | `packages:[{name:"d3-scale",version:"4.0.3"}]` |
| `application.page.browserChecks[]` | 页面步骤 | 新规划的托管页面须依次执行核心交互和结果断言 | `[{"kind":"click","selector":"#apply"},{"kind":"assert-text","selector":"#result","value":"已更新"}]` |
| `application.page.assistantCheck` | 一轮发话 | 启用页面助手时必填。问答只填 prompt，驱动页面更新时再给公开动作和 1–8 条断言 | `{"prompt":"请切到月度","expectAction":"setPeriod","expectPageChecks":[{"kind":"assert-changed","selector":"#revenue"}]}` |
| `activationCases[]` | 启用前专用用例 | 绑定 host-business 验收，不计研发覆盖 | `[{ id:"case-act-001", acceptanceId:"acc-host-01", input:…, assertions:… }]` |
| `application` | `DevelopmentApplication` | 应用清单（见节点 6） | `{ protocolVersion:3, runtime:"managed-service", entrypoint:"src/main.js", page:{…}, actions:[…], stateVersion:1, evidenceIds:["ev-01"], service:{…} }` |

规划材料目录（v2/v3）：`index.json`（`PlanIndex:{caseFiles:["cases-batch-1.json"],activationCaseFiles:["activation-batch-1.json"]}`）+ 用例批次文件；冻结快照 `PlanningSnapshot:{agentId,runId,path,hash,files[],indexPath}`。计划经独立评审 `DevelopmentReview`：`{subjectHash:"9f86d081…0a08", verdict:"pass", summary:"覆盖完整", issues:[{id,blocking,kind:"plan",description,remedy}]}`（verdict：`pass`/`revise`/`blocked`；issue kind：`code`/`plan`/`architecture`/`environment`）。

#### 规划材料与冻结计划

新v2/v3批次以 `workloadPolicyVersion:1` 启用按工作量分派。初始规划超过24条正式需求或10项验收时，先生成全局接口、任务骨架、动作归属和激活作用域，再分组设计冻结用例。骨架每任务最多24条需求、6项验收。程序按本组必需覆盖量确定用例上限，随后合并校验并封存完整计划。

v2/v3 规划者只在独立的 `development/workspaces/<runId>/planning/` 目录写 JSON 数据。索引保留任务、运行时、入口及 application 等计划字段，用有序 `caseFiles` 引用研发用例，`activationCaseFiles` 可引用独立启用前用例；正式提交仅发送 `indexPath`。旧 v1 直接结构提交继续兼容。

规划工具及宿主检查保持以下边界：

- `save_plan_json` 的文件内容仍接受结构化对象/数组或严格解析一次的完整 JSON 文本。已声明为对象或数组的提交字段使用共享接收器：可还原单个多余尾部闭合符，或明确的字段外壳套错；重复键、字段冲突、歧义和超额不猜改。业务样本、字符串、数值和布尔值保持原值。还原后照常执行完整契约。数组或对象字段误传坏 JSON 文本时，反馈先要求直接提交原生数组或对象，再指出括号、引号、转义或逗号等语法问题的位置。`location.offset` 从 0 起，`line` 和 `column` 从 1 起，诊断不附原文。原生工具调用和结构化终止回复共用该边界，具体限制见 [架构基线第4.7节](../ARCHITECTURE.md#47-模型输入投影与提交通道)。
- [受限工具](../src/runtime/file-tools.mts) `read/write/edit` 与 JSON 保存、更新共用工作区锁、路径和链接校验、权限、配额及取消检查。`edit` 在同一原文中定位每处替换，拒绝重叠或不唯一的目标，整批校验后一次原子写入。`read` 按行分页，超长单行可在对应工作区用 `read_plan_file` 或 `read_code_file` 按字符续读。代码工具不能访问规划材料，开发者不能修改冻结断言。JSON Pointer 更新、按用例编号的编辑和恢复必须核对正确作用域的摘要。
- 用例批次覆盖必须保留原稳定编号；删除或替换须使用带当前文件摘要的显式编辑。不能仅用修改过的少数用例覆盖完整批次。
- 写入与正式提交均复用同源契约检查。`DevelopmentArtifacts.diagnose` 最多保留 2048 项独立问题，并返回编号、总数、截断和分页入口。`incomplete`、`rejected`、`valid` 均为只读预览。只有正式提交才推进状态。
- 正式提交在整组锁内封存只读材料快照，组装完整计划，核对任务/验收覆盖、动作及迁移覆盖、依赖、文件、输入、替身和断言，再交独立计划评审。首次空工作区按真实调度顺序检查入口是否及时存在；已有代码的恢复不能套用空目录假设。
- 规划、历史草稿与代码快照共用[只读封存流程](../src/development/development-workspace.mts)。在 macOS 上，文件和子目录先设为只读，临时根目录仅当前用户可写，改名后立即将根目录设为只读。封存失败时撤回本次新建的目录。若进程在改名后中断，再次生成同一快照时会先核对内容摘要，匹配后才补做只读封存。
- 分组提交的 `cases` 和 `activationCases` 均为原生 JSON 数组，非本组承担的一项填 `[]`。每组最多四项任务/验收分配。每项至少一例，指定多个动作时每个动作各需一例。激活专用组的最低数为一。设本组最低数为 `m`，新组目标上限为 `min(12, max(2*m, m+2))`。全计划先预留所有最低数，再轮流增配至各自上限或总数 200。已派发的旧分组按原契约和份额续接。
- `expandedBytes` 和 `materialBytes` 以本组容量占各组实际总容量的比例向下取整。边界夹具可使用全计划余量。程序在保存分组结果前合计已收组和本次材料，包括同一波已收组。每例按单元素数组封存，接收时核对 2 MiB 单文件限制。分组材料紧凑 JSON 合计最多 8 MiB，夹具展开及文本合成、测量各自累计最多 16 MiB。重新验证按当前结果重算，每例和每个通道仍执行原限额。[分组容量分配](../src/development/development-planning-capacity.mts)
- 规划通常每验收点设计 1～2 例，每例用 2～6 条关键断言验证业务结果与错误信号。核心正常路径、必要异常和安全边界都要有证据。独立评审据具体缺口打回，用例数、断言数和未使用的模拟回执字段均不构成最低指标。
- 每个 `(task.id, acceptanceId)` 分配组合都须有对应执行用例。公开动作、迁移动作须有实际执行证据；集成任务、输入拒绝或专属激活用例不能替代前序任务的研发覆盖。正式修订保留冻结输入、替身、断言及验收范围。
- 任务的 `acceptanceIds` 只接收原 `verification.stage=development` 且适配器不是 `delivery-review` 的验收；平台交付审核和其他阶段的检查保持原责任。错配反馈列出具体任务数组位置、验收编号和原负责方，一次最多12项；修正映射须保留业务实现和原验收义务，不能改标签绕过检查。此类语义错误计内容退回。
- 骨架的 `actionOwners` 每个公开动作及迁移/验证动作仅列一个负责的任务/验收组合，不逐测试场景重复列出；其他用例仍可测试同一动作。`activationScopes` 只覆盖原 `host-business` 验收，没有则填空数组。两项校验分别返回对应字段与具体修正建议。

规划材料单文件最多 **2 MiB**、总计 **10 MiB**、最多 **201 文件**；研发和激活专用用例共用 **200 例**及全局唯一编号。代码工作区另限 200 文件，不能把其文件数套给规划索引。任务需求引用与正式架构共用容量；具体契约由 [共享需求限制](../src/requirements/requirement-limits.mts) 和 [计划契约](../src/development/development-contract.mts) 定义。

尚无合法计划时，规划者可用 `submit_development_blocker` 提交带冻结来源依据的技术阻断。宿主验证后保存 `blocked` 和反馈；该结果是不可信的规划意见，不是独立评审、有效计划或交付授权。同一模型回复也提交修订方案时，无论工具先后，方案仅存入该会话的 `planningDraftSubmission`（原工具/调用编号、轮次、值和 unvalidated 标记），不执行正式计划接受或分组提交。完整原文仍保留在原会话。问题报告必须通过原结构、版本和引用检查；不合格时返回明确原因，沿用[研发格式纠正流程](#研发退回计数)，不能用同轮草稿绕过。

已有规划问题报告恢复时先完整核验原冻结来源和报告摘要，再比较当前架构；仅顶层状态说明 `summary` 与更新时间 `updatedAt` 的差异不使报告失效。需求、设计、平台/运行能力、来源、权限、评审及版本变化仍阻止复用，嵌套字段仍完整比对。旧报告、原绑定与引用不改写；正确复用时不再打开规划会话、不增加模型用量或退回次数。

失败研发的计划、评语、规划草稿和公开工具失败可以在严格绑定下作为新轮参考。它们保持来源、摘要和不可信标记，不继承旧会话、代码、计数、权限或通过状态，不改写旧记录。同批次恢复仍保留原计数；未接受规划且退回次数耗尽时，只有用户明确选择“新一轮研发”才建立新批次。历史草稿必须由原存储和快照核对，不从模型聊天重造。显式新批次复用旧草稿时，也只忽略顶层状态说明与更新时间；先核对原批次的草稿绑定和快照，再比较实质内容。旧绑定摘要不改写，恢复读取仍从原批次重新核验来源；材料仍是未验证草稿。

#### 用例、接口与诊断

规划和用例组在投递时共享 `testCapabilities`，开发与评审也读取同一说明；`mockableTools` 从执行器同源工具清单生成，不额外复制设计全文、不改已有分组绑定。mocks只替换实际ctx工具调用的返回，不能把设计能力编号、待开发代码或内部函数当工具；普通计算与输入检查直接执行代码，无工具调用时填空列表。规划核对真实故障触发方式和负责层，不能为了测试新增连接或隐藏开关；上游义务无法按当前能力落实时，明确交回规划或架构，不让用例组编造手段或删除义务。提交在夹具展开前检查工具名，文件预检和正式提交给出具体位置、错误名称及真实支持范围；该问题仍为内容退回，不作自动名称替换。工具字段说明只在投递视图更新，旧材料摘要不变。

输入拒绝的负责方由已批准验收决定。要求业务代码处理错误输入时，规划须用平台支持的原始数据容器承接待校验内容，业务限制仍严格执行，输出契约也要容纳约定错误；用例、代码和评审引用同一当前接口。仅当原验收属于 input-contract 时使用入口拒绝证据，不因接口冲突换标签或删掉负例。

[骨架输入检查](../src/development/development-input-admission.mts)只比较可明确对应的样本：单一公开对象动作、原 action 验收、可直接解析的 JSON 对象及已声明字段。复用正式输入校验器，不推测自然语言、多动作映射或封装转换。冲突反馈接口位置、验收编号及输入位置，样本与预期按需读取。用例组按校验时的同一接口报告 `cases` 或 `activationCases` 的具体下标。夹具报安全路径和已知算子，例如 `input.fixture.fields.html.items[1]` 的 `concat` 项须展开为字符串。模拟写入定位到 `argsJson.content` 或不一致的回执字段，可用 `measure` 生成摘要或长度。材料容量、夹具工作量、归属及动作漏测分别指向本组材料或分配行。提交短反馈去重后最多 12 条，完整文件诊断沿原入口分页。

`submit_development_plan_part` 返回用例诊断。`path` 定位到 `plan.cases[i]`、`plan.activationCases[i]` 的字段或 `caseAssignments.rows[i]` 的缺项，单例封存文件超过上限时指向对应的用例下标，超出累计字节额度时指向 `caseAssignments` 相应额度字段。JSON 容器写法有误时，`remedy` 指明所需类型，`location` 给出位置。例如 `plan.cases[0].input.fixture.fields.html.items[1]` 可定位到 `concat` 收到了数组。

旧骨架有冲突时，现有调度器保留旧结果并回到原骨架会话，允许修正输入输出契约及配套摘要、任务标题/说明和动作标题；任务编号、依赖、动作编号、文件授权、运行配置和验收分配不变，文字内容由后续评审核对。用例分组绑定原分配，投递及重验使用最新已接受接口，已收结果有效则保留、无效则进入原调度修订。重验旧结果不算新的正式退回，后续正式提交和合并失败仍计数。

规划按本轮 `testCapabilities` 和批准的验证目标分配用例。公开动作若需冻结文件名、请求参数或状态值，须从用例输入确定这些参数，或把标识和时间作为公开输入。研发 `action` 在匹配调用后使用替身回执，激活 `host-business` 匹配同一参数后使用真实隔离文件和业务状态。后者核对调用参数与结果断言，缺少外部状态差异审计或真实第三方调用的证明。适配器适用范围见[平台契约与能力目录](../ARCHITECTURE.md#42-平台契约与能力目录)。

实现：[规划材料与工具](../src/development/development-artifacts.mts)、[规划阻断](../src/development/development-planning-blocker.mts)、[历史规划失败来源](../src/development/development-sessions.mts)、[输入测量](../src/development/development-case-facts.mts)、[计划评审对象绑定](../src/verification/plan-review-subject.mts)。

规划材料、索引和历史草稿的回归见 [development-artifacts.test.mts](../test/development/development-artifacts.test.mts) · [development-index-contract.test.mts](../test/development/development-index-contract.test.mts) · [development-planning-draft-recovery.test.mts](../test/development/development-planning-draft-recovery.test.mts)。

### 4.3 阶段节点：implementing 开发（每任务一个会话）

开发者收到当前任务、写入授权、对应需求和用例、上一轮反馈及[直接依赖交接](../src/development/development-handoff.mts)。可读取同一研发代码区内的上游实现，只能写本次 `task.files`。拥有页面资源的任务和整合任务直接收到 `pageAcceptance` 中的冻结选择器、步骤与已启用的助手声明。页面使用同一组选择器，SVG 显隐通过属性或 CSS 实现。

#### 开发试用与独立复测

新研发批次的架构同时具有页面交互和 `browserProbeVersion: 1` 时，控制器创建 `pageProbes`。有页面资源写入职责的开发者可用 [`probe_page`](../src/development/page-probe.mts)。`run_development_checks` 仍执行原有逻辑自测。工作助手、规划和评审均没有试用工具。旧批次保留已有授权、历史、冻结计划及计数。

| 请求 | 控制器核对和返回 |
| --- | --- |
| `{"mode":"observe"}` | 按当前快照和获准依赖离线构建，在临时宿主打开页面。返回 `sceneId`、`state`、可见控件编号、读数和结果。未装好入口或组件时说明待整合或环境阻塞。 |
| `act` | 带上一次观察的 `sceneId`、`state` 和 `steps`。每步使用 `control`，例如 `{"kind":"click","control":"c2"}`。重建前序动作并核实状态和控件，定位过期就重新观察。一批 1–6 步，失败即停。禁止自定网址、脚本、文件路径或跨页定位。 |
| `frozen`、`replay` | 开发者可运行冻结的 `browserChecks`，或按本任务的 `sceneId` 在新实例重放。历史步骤可供换版复测，旧结果仅证明原版本。重复失败须改变代码、输入或说明新的 `hypothesis`。 |
| `close` | 用 `sceneId` 结束当前试用的续接。每批结束均回收浏览器、服务与临时状态。 |
| `image`、历史读取 | 可请求 `latest` 或 `pair`。权限、目标模型和上下文均允许时，仅在紧跟该工具的请求中附上最多两张遮挡后的图。`read_development_history` 从 `pageTrialIndex` 取本任务的最新索引，再按 `pageTrials` 的 `/trial_…` 指针读取原始步骤、逐步回执、任务和图片索引。网页和作者假设均不提供授权。 |

开发任务提交进入验收时，控制器补查对应快照的核心路径。资源不齐或仅前端可用时交整合补验，缺包走批准过的依赖准备流程。`pageTrials` 给评审最近结果和未解决的失败。预览和正式候选共用[构建逻辑](../src/development/development-release.mts)，各自使用独立描述和状态。预览只接隔离动作和测试数据，不启动候选助手对话。一个本机浏览器队列串行执行试用和正式验收，后者优先。取消等待者不会停止其他助手。

复杂页面的冻结路径通过后，[独立探索](../src/development/page-exploration.mts)用临时只读会话先收确认需求和验收目标。仅能观察、操作和结束。断言必须给出 `acceptanceId`。首轮有操作且全部通过后才补充已有失败。失败断言按截至失败点的步骤在新实例重放，比较源码、构建、锁、测试数据、视口、运行时、浏览器和结果。两次吻合的 `pageFindings` 含 `sceneId, acceptanceId, replayId, steps, actual`。整合评审确认违反原目标时，退回阻断代码问题并引用场景编号。控制器重查报告及评审对象，把确认路径绑定到交付包的 `pageRegressionHash`，修复后复测，正式验收再次独立运行。与需求冲突的检查仍走规划仲裁。

编码中发现缺库或版本冲突时，开发者保存进度并以 `continue:false` 单独提交 `dependencyRequest`，不能同时提出用例异议。拥有对应文件的代码修复组可在 `submit_repair_patch` 使用同字段和空 `updates`。其他组的已收补丁仍按原范围合并，申请随检查点保留。每次以一个冻结基底处理一项变更。

[控制器](../src/development/development-dependencies.mts)在交接中绑定来源任务、源码和原计划，传给规划的 `dependencyRevision` 包含任务、申请和可改范围。重新规划只允许调整 `application.page.build` 或 `application.service.dependencies`。保留原任务、权限、业务用例、浏览器断言及助手检查。新计划独立评审通过后重验相关任务，保留会话、用量和退回次数。重复申请、基底变化或越界修订受到拦截。

**开发者收到的交接**由程序从记录投影。每个直接依赖取最近一条作者记录，本任务已有交接时另带自己的最新记录。其他任务的原件通过历史工具读取。以下字段用于接手，模型提交结构保持不变。

| 交接字段 | 来源与读法 |
| --- | --- |
| `contract.description/files/acceptanceIds` | 当前计划对上游任务的约定、文件归属和验收编号。以实际文件核对接口。 |
| `summary,changedFiles,knownIssues,nextAction,continue,codeHash,history` | 作者提交及当时的代码摘要。`history` 指向原交接。缺少作者记录时保留任务约定。 |
| `fileStatus,changedSinceHandoff,authorNeedsReview` | 对比作者快照和当前任务开始时上游所属文件。状态为 `unchanged`、`changed` 或 `unknown`。清单无法核对时差异为 `null`。作者未交完、有异议或文件发生变化时需重新核对。 |
| `verification` | 取与当前计划匹配、独立任务评审通过且覆盖该依赖全部用例的正式通过报告。可来自后续回归。带 `reportId,planHash,codeHash,caseIds,history`。`matchesCurrentFiles` 为真、假或无法比对的 `null`。没有适用证明时整个字段为 `null`。 |

例如，解析任务允许输入 `0,,2`，承诺输出 `[0,null,2]`。统计任务应沿用 0、忽略空值，经过两个实际入口后均值为 1。解析任务的通过报告只证明已测解析行为。后续修复若改动解析文件，先核对文件差异和对应报告，再使用作者说明。三任务的[隔离验证记录](development-agent-plan.md#implementation)保留了失败与复验顺序。

**输出（最全形态）**：

| 字段 | 类型 | 含义 | 示例 |
| --- | --- | --- | --- |
| `TaskProgress.status` | string | 任务状态 | `"verified"` |
| `TaskProgress.attempts/repairs/turns` | int | 已发生的尝试、修复和模型轮次，内容退回另记在 `retryPolicy` | `1` / `0` / `6` |
| `TaskProgress.taskHash` / `verifiedCodeHash` | sha256 | 任务/已验证代码哈希 | `"9f86d081…0a08"` |
| `TaskProgress.nextAction` / `summary` | string | 下一步 / 摘要 | `"verify"` / `"分级器已实现并自测"` |
| `handoffs[].summary/changedFiles/knownIssues/nextAction/continue` | [`DevelopmentWork`](../src/contracts/development.d.mts#L40-L41) 交接 | 作者声明的接口与未决问题，continue 为真时仍在本任务 | `{ summary:"分级器完成", changedFiles:["src/classify.js"], knownIssues:["长合同截断待观察"], nextAction:"接入报告组装", continue:true }` |
| `handoffs[].caseObjection` / `selfTestReportId` | 可选异议与程序绑定的自测报告 | 开发引用本任务最新自测中的失败用例并说明依据 | `{"caseId":"snapshot_defaults","reason":"补齐的两个字段应计入总字节数"}` |
| `handoffs[].dependencyRequest` / `dependencyPlanHash` | 页面或后台依赖申请与原计划摘要 | `packages` 是新直接依赖全集，空数组表示移除。后台给精确版本，页面有包时给现有模块路径 | `{"target":"browser","module":"ui/plot.js","packages":[{"name":"katex"}],"reason":"需排版公式并打包字体"}` |
| `snapshot` | `DevelopmentSnapshot` | 代码快照 files 清单 | `[{ path:"src/classify.js", hash:"9f86d081…0a08", … }]` |

#### 自测失败与规划仲裁

控制器按任务和冻结计划检查自测报告。签名取用例编号、错误类别及实际不符的断言值，忽略时刻、日志和代码版本。同一签名连续三次出现，当前开发轮立即结束。开发也可在首次失败后随交接提交异议。两种情况都由规划裁决，每任务最多两次，先保存占额再调用模型。

规划判为代码问题时，原任务收到 `caseGuidance` 的用例编号、报告编号、依据和修复指引。交接时如尚未复测，控制器执行冻结自测。原计数继续累计，再次卡在已指引的同一失败时任务结束为失败。用例订正进入完整计划校验和独立计划评审，拒绝的候选及意见保存在 `planAttempts`。通过后，用例所属任务、依赖它的任务及本次中断的任务重新验收。自测和仲裁均保留原报告。

从原研发记录继续时，控制器按已运行的用例归属和此前通过的任务测试识别未标任务编号的旧自测。普通规划的退回上限继续有效，已卡死的用例可用本任务的仲裁额度单独核对。`caseArbitrations` 保存每次裁决、来源报告和评审后的候选哈希。使用文件封存的计划另记进入仲裁时的材料哈希 `previousArtifactHash` 和通过后的 `approvedArtifactHash`。

正常开发按任务顺序写代码；多问题或单个跨任务问题通过独立修复子 Agent 提交补丁，程序统一合并和写入工作区。验收读取固定快照，等待验收期间不继续写入。任务 A 通过后保存其历史与交接，再建立任务 B 的会话；接口、决定和未解决问题必须交接，A 的完整聊天不复制给 B。

#### 开发执行环境

Node 动作和 `node-check` 使用真实操作系统隔离，只读代码快照及受控可写临时范围；设置 cwd 或过滤命令字符串不构成隔离。生成代码通过可信 stdin/stdout NDJSON 启动层调用已授权的 `ctx` 能力，不直接联网、监听端口、启动任意子进程或读取用户凭据。运行生成的 `.mjs` / `.js` / `.cjs` 文件仍是协议允许格式，TypeScript 源码迁移不改变交付协议。 兼容旧 `node-json` 交付时，固定启动层从 stdin 还原 `process.argv[2]` 并读取单个 JSON 结果。

Windows x64 桌面使用低权限 AppContainer、作业对象和 Windows 子进程限制。容器只声明 `registryRead` 能力，用于初始化 Winsock。Node 26 权限模型进一步禁止网络及子进程，只开放本次任务需要的文件目录。固定自检会让 Node 访问整套临时测试文件，以验证操作系统是否真正拒绝越界读写。网络和子进程检查分别要求 `Net` 和 `ChildProcess` 的明确权限拒绝。任何一项未通过都会阻止执行。受管 JavaScript 和 Python 服务仍限 Apple 芯片 Mac。

研发规划及其骨架先定页面验收契约，用例组沿用已定接口。页面开发、整合与独立评审使用同一套页面桥和验证分工。纯前端可提交空动作清单。有后台动作时用 `action` 运行并核对结果，用 `input-contract` 检查入参。打包绑定页面资源，激活自动核对清单和各资源的 SHA-256，`host-runtime` 检查隔离运行与交付绑定。`host-browser` 在激活前验证实际渲染、冻结交互与已声明的助手闭环，用户打开页面后的手感和现场对话归 `runtime/conversation`。[三阶段验证分工](../ARCHITECTURE.md#42-平台契约与能力目录)

页面通过宿主 `state` 恢复草稿，后台业务数据由独立的 `ctx.state` 管理。启用助手时，页面等待 `setContext` 或 `clearContext` 返回 `{revision}`，仅采用修订号相符且 `stale=false` 的任务事件。计算 16,384 字节上限时要计入宿主补齐的字段及外层实例、交付版本和修订号。完整方法签名与错误回执由同一来源投递。[页面桥契约](../src/runtime/platform-boundaries.mts) · [iframe 实现](../public/application-frame-bridge.ts)

页面、Node 动作与检查可以相对导入同一快照内自写的纯 ESM 模块，浏览器模块列入资源清单；共享模块不能混入 DOM、Node 专属 API 或凭据。页面 CSP 禁止 eval、Function 和远程脚本。资源与 Node 逻辑检查必须明确 `browserVerified:false`，不能宣称已经做过真实浏览器或视觉验收。

上传材料的权威原件保存在 `attachments/<材料 ID>/original/`，`workspace/inputs/` 只提供工作副本。工作目录操作不改变材料服务的原件；公共工具保护登记输入副本，结果另存产物。材料和运行文件单文件最多 **20 MiB**，保持路径、普通文件、符号链接及硬链接检查；代码单文件 **2 MiB**、总计 **10 MiB**、最多 **200 文件**。历史超限材料保留记录，但读取、转交及运行明确拒绝。

运行清单、依赖与服务时限见[受管服务与流程](#受管服务与流程)。隔离执行与流程验证见 [development-executor.test.mts](../test/development-executor.test.mts) · [managed-development-integration.test.mts](../test/development/managed-development-integration.test.mts) · [managed-workflow-verification.test.mts](../test/development/managed-workflow-verification.test.mts)。

### 4.4 阶段节点：verifying 验收

有受管页面构建或后台服务的新计划，在整体验收前由[交付封存](../src/development/development-release.mts)保留可编辑源码快照并生成独立交付快照。`neuma-release/environment.json` 记录源码、计划、运行目标、锁、构建器及本地资源。页面构建只读清单内文件和核实包，输出于 `neuma-release/page/`。编译失败给出模块或源码位置，进入整合复评与修复。运行环境、授权或隔离未准备好时在原研发记录等待处理。

**输入**：固定代码快照 + 冻结用例（任务回归；全部完成后整体验收）。

| 规划与代码评审交接 | 字段与用途 |
| --- | --- |
| 控制器 → 单组或分组评审 | 按 `plan`、`task:<id>` 或 `integration` [分别计轮](../src/development/development-review-round.mts)。首轮不发 `reviewRound`。复审发送 `{round,isReReview,priorBlockingIssues,changedFiles}`。上一轮阻断保留 `id,kind,taskIds,files,description,remedy`；开发整体验收（非 `mode: "runtime"` 报告）会过滤来自激活运行态评审的环境类阻断，避免跨阶段死循环。规划的 `changedFiles` 为 `null`。代码复审按两份快照的文件哈希列出增删改路径并排序，`[]` 表示没有变化，`null` 表示缺少可比元数据。 |
| 控制器 → 研发 JEV | v10（默认型号 `jev-1.16.0`）对每条阻断评分时都带轮次。首轮示例为 `reviewRound: {round:1, isReReview:false, priorBlockingIssues:[], changedFiles:null}`。复审按[本条意见取材](#研发-jev-逐条取材)。 |
| 代码评审 → 隔离验证器 | `probe_action({actionId,input})` 指定已声明的 Node 动作或受管服务。旧 `node-json` 的入参为 `{input:"文本"}`。探针额度、隔离范围和证据用途见[独立评审与探针](#独立评审与探针)。 |
| 验证器 → 本组评审和 JEV | 工具返回 `readOnly,formalAcceptance:false,ok,status,codeHash` 以及观察摘要或拒绝原因。运行记录 `reviewProbes` 按 `subjectHash,groupId,codeHash` 校验。`pendingReview.probeHashes` 同次保存各组摘要，恢复可检出整组回执丢失。先占额后运行，同一动作和相同序列化输入读回既有结果。中途退出保留 `not_run/probe_interrupted`。 |
| 生效评审 → 开发或修复 | `unresolvedIssues` 取各活动责任方最近完整评审的去重阻断。历史 `reviews[]`、退回次数与凭据保留，正式测试失败独立交接。 |

**输出（最全形态）**：

| 字段 | 类型 | 含义 | 示例 |
| --- | --- | --- | --- |
| `DevelopmentEvidence.id/status` | 报告 | 报告 ID / 状态 | `"rpt-12"` / `"passed"` |
| `DevelopmentEvidence.codeHash/planHash` | sha256 | 绑定代码与计划 | `"9f86d081…0a08"` |
| `DevelopmentEvidence.results[]` | 用例结果 | `{caseId,status,…}`，status：`passed`/`failed`/`not_run`/`error` | `[{ caseId:"case-cls-001", status:"passed" }]` |
| `AcceptanceLedger.binding` | 五方绑定 | `{agentId,architectureVersion,architectureHash,requirementsHash,planHash,codeHash}` | `architectureVersion:3, codeHash:"9f86d081…0a08"` |
| `AcceptanceLedger.status` | 枚举 | `passed`/`failed`/`not_run`/`error` | `"passed"` |
| `AcceptanceLedger.items[].acceptanceId/requirementIds` | 引用 | 架构验收项 | `"acc-01"` / `["req-003"]` |
| `items[].verification` | 对象 | `{stage:"development"\|"activation"\|"runtime", owner:"generated-code"\|"platform"\|"conversation", adapterId}` | `{ stage:"development", owner:"generated-code", adapterId:"action" }` |
| `items[].adapterId` | 九类适配器 | `action`/`input-contract`/`page-resources`/`host-files`/`host-runtime`/`host-business`/`host-gateway`/`delivery-review`/`conversation` | `"host-business"`（激活期真实业务） |
| `items[].status/evidence` | 状态与证据 | `{kind,bindingHash,reportId,caseIds,…}` | `evidence:{ kind:"development-report", reportId:"rpt-12", caseIds:["case-cls-001"] }` |

#### 独立评审与探针

独立评审按 `mode` 选择一个阶段。计划评审核对可执行的设计、覆盖和验证归属。任务评审检查当前及已完成的实现，整体评审检查跨任务结果与待激活的义务。单组用 `submit_development_review`，分组按 `reviewScope` 用 `submit_development_review_part`。每条阻断说明原要求、触发条件、观察差异和业务后果，改法写最低修复目标。计划评审核对稳定选择器、动作和任务说明能覆盖核心路径。边缘按钮和主观样式偏好不作为打回依据。任务及整合评审按冻结检查核对 DOM、桥接和动作；Node 报告的 `browserVerified:false` 属于正常阶段交接。

规划和编码使用独立会话。评审检查冻结的计划、任务或整体交付，按本组职责提交完整报告。研发新评分使用 `development-group-jev-v10`（缺省模型 `jev-1.16.0`），按阶段和冻结的页面声明判断。已有判定按原材料核验，采用[研发 JEV 评分规则](../ARCHITECTURE.md#jev-评分规则)。实际探针反证所称输出时，依据为 `contradicted`，必要分归零。控制器汇总生效报告，正式测试、环境、隔离、权限和存储校验仍独立决定能否交付。没有 JEV 配置时使用普通评审，已开始的判定保留原停点。 [研发两道分类题](../src/development/development-review-choice.mts)仅供离线对照，无线上请求或改判入口。

代码评审可对声明动作或旧文本入口调用 `probe_action`。输入最多 16 KiB UTF-8，回传最多 4 KiB 输出。分组各有 3 次，单组有 6 次，同组同快照的相同动作与输入复用回执。控制器仅通过隔离验证器运行，使用空替身、全新临时范围和 8 秒执行期限。受管服务核验已准备的本地验证工件，缺件即报告未执行。探针既不追加正式用例，也不产生验收台账项。

规划、任务和整合分别按责任方计轮。整合修复和整体评审共用 `integration` 的轮次。[单组](../src/development/development.mts#L945-L961)和[分组](../src/development/development-review-dispatch.mts#L65-L98)评审从第二轮起，先复核上一轮仍阻断的事项与快照变更，再检查具体回归及确认的硬要求和安全边界。开发者只改获授权的代码。冻结测试通过、常规输入及合理边界或回退有效且已说明局限时，从实现阈值逆推的病态反例、额外数学完备性要求或新增正式用例的要求只作建议。

启用分组策略时，以下任一情况会触发分组评审。需求超过 24 条，计划任务超过 4 个，研发与激活用例合计超过 12 个，或快照文件超过 8 个。触发后，需求每组最多 24 条，用例每组最多 6 例，代码每组最多 8 个文件，另有接口组。[分组条件与分配](../src/development/development-review-dispatch.mts)

每组报告先保存，再由本组JEV复核阻断意见，程序汇总生效结论。任务评审只要求当前及已完成任务的实现。检查点一波最多纳入3组，保存的并发标记仍是3，已有波次不用改写。任务进程每次只启动一个分组模型会话，本组结束后再启动下一组；同一波仍对照同一基底。请求只记用量；重启只继续未完成组或未完成评分，已收报告和评分不重做。

#### 验收证据与适配器

开发自测与任务验收共用当前任务和所有已通过任务的冻结用例范围，未来任务缺文件不提前算失败；正式验收后再进行独立评审；全部任务完成后，对同一最终快照重新执行完整用例及整体评审。自测、单任务曾经通过和模型报告完成都不能代替这两级门槛。持久状态方案按冻结顺序复用本轮全新测试范围，普通用例保持独立；不同验收轮次重新建立范围，不借用真实用户文件。

| 证据类型 | 实际能证明的内容 |
|---|---|
| `action` | 在选定输入、精确匹配并逐次消费的能力替身下，实际隔离执行代码与输出断言；不证明真实外部连接 |
| `node-check` | 隔离 Node 通过私有入口检查托管页面资源及共享纯 ESM。已启用助手时，检查完整信封的 UTF-8 字节数、revision 与过期事件处理。 |
| `input-rejection` | 同源准入校验器确实拒绝动作值或任务信封；不运行代码、能力或流程，明确 `actionExecuted:false` |
| `host-business` | 按冻结启用用例在真实宿主能力及隔离 Node/Python 环境执行选定业务；未执行部分仍待验证 |
| `delivery-review` | 与当前计划、代码和真实报告绑定的独立评审；不能替代业务执行 |
| HTTP/MCP 目录、环境或文件探针 | 各自的配置、访问或往返事实；不能外推整套业务已通过 |
| 对话验收 | 当前活动交付的实际对话及工具回执，由无执行权限的独立会话核对；不以一次回复覆盖全部场景 |

断言路径由[共享路径规则](../src/development/development-assertion-path.mts)规范：使用 `error`、`result.items.0` 等点路径，空字符串代表整个输出；无歧义的 `/error`、`/result/items/0` 自动转换。含特殊字符或不安全属性的路径不猜测，转换后重复路径仍需修正。分组、完整计划、文件诊断及快照组装保持一致；只保存规范化的执行视图，原提交和材料文件保留，不改变输入和预期。错误反馈精确到 `cases[i].assertions[j].path` 或对应激活用例位置；这类写法错误按[研发退回计数](#研发退回计数)中的格式错误处理。工具说明和分组指南同时给出这条规则，旧分组身份不因新增说明而改变。

程序测试区分 `passed`、`failed`、`not_run`、`error`。超时、环境异常、未处理崩溃和无关失败不能算负例通过；负例必须匹配冻结的拒绝行为、错误码及业务断言。输入结构合法但业务应拒绝的场景仍由真实动作执行，不能改成平台结构拒绝来规避实现。

`input-rejection` 的目标区分 `action-value` 和 `task-envelope`。动作输入与服务输入分别遵守原协议额度；信封拒绝只检查固定合法验证信封的 128 KiB JSON 边界，不证明任意元数据、HTTP 或 MCP 传输。报告由 [input-rejection-contract.mts](../src/verification/input-rejection-contract.mts) 统一描述实际目标、字节、限额和未执行事实，不冒充动作输出。

普通样本直接写简短字面量。动作输入、预期及模拟回执可用只解析一次的业务值 JSON 文本。仅明确检验长度或体积上限时，才用声明式 `{fixture:节点}` 生成大文本。`files.write` 等模拟回执只填写业务使用或验收要求的字段，提供的长度、摘要等元数据须与实际材料一致。当前配方支持固定的 value、object、array、repeat、index、text、json、concat、join、measure，不执行脚本、文件、网络或业务答案推导。配方最多 12,000 UTF-8 字节、256 节点、12 层；repeat 最多 10,000，展开最多 100,000 节点；普通结果最多 1 MiB，输入拒绝样本最多 1 MiB + 64 KiB；每用例合计 4 MiB、每计划/验收合计 16 MiB，文本合成与测量另共用 16 MiB 工作额度。正式 Node 动作 128 KiB、受管服务 1 MiB 输入限制不会因夹具扩大。

`caseFacts` 和 `materialChecks` 只报告当前输入、规范 JSON、内嵌文本及明确材料的实际测量，不把模拟写入回执当真实文件。预期值需要独立依据，不能用被测输出倒填；容量上限不等于所有单项边界都可同时达到。需求侧留下的后续验证义务必须继续进入研发、激活或运行期对应台账，模拟、推迟和资料齐全都不表示已经执行。

启用前业务用例可以独立保存在 `activationCases`，不计入研发通过数。`activationChecks` 引用既有研发用例或本项专用用例；输入、替身、断言、范围及顺序随计划冻结。缺省 `executionScope="isolated"`；显式 `shared` 按冻结顺序复用数据和文件范围，受管服务同时复用后台进程，内置 Node 动作仍每次启动新隔离进程，不能证明常驻内存行为。

对话复核最多三次模型调用，能力已核实时单次请求该模型最高输出，保持精确引用与真实版本绑定；未触发、故障或证据不足继续待验，不相关后续对话不抹掉既有证据。完整适配器与逐项台账由 [acceptance-contract.mts](../src/verification/acceptance-contract.mts)、[启用前真实业务验证](../src/verification/activation-business-verification.mts) 定义。

实现：[Node 执行与验收](../src/development/development-executor.mts)、[受管服务验收](../src/development/managed-verification.mts)、[夹具与额度](../src/development/development-fixtures.mts)、[原始测试材料审查](../src/development/development-test-material-audit.mts)、[独立对话验收](../src/verification/conversation-verification.mts)。

夹具和输入拒绝的边界见 [development-fixtures.test.mts](../test/development/development-fixtures.test.mts) · [development-input-admission.test.mts](../test/development/development-input-admission.test.mts)。

<a id="研发-jev-v6-逐条取材"></a>
#### 研发 JEV 逐条取材

新评分使用 v10（缺省模型 `jev-1.16.0`）。控制器按阻断意见分别组装 `state`，在 v6 基础上收紧直接锚点与间接扇出：仅在评语顺带提及的已通过用例不再拉入无关任务及源码文件；未指明代码文件的 `environment` 阻断不扇出任务源码；已通过用例的 `input`/`stdout`/`stderr` 精简为短摘录（带原字节数标记）；若整体仍超出普通 JEV 28,000 token / 64 KiB 预算，按固定优先级仅收缩间接补充材料并写入 `omittedIndirectEvidence`；当批量失败用例仍导致材料超限时，仅对未达到首次请求的超限包追加分级兜底（先剥离跨组未直接引用失败用例的大段定义与重复输入/替身明细，仍超限时将非 `candidatePaths` 精确指向的批量失败用例压为骨架摘要并安全重建 `repeatedValues`），不破坏已签发 v10 回执的哈希校验，也不静默截断直接引用的 `candidatePaths`（直接引用本身超限时仍在发送前返回 `review_judgment_material_capacity`）。下表两处 4,096 字节限制均按相应字段序列化为 JSON 后的 UTF-8 字节数计算。

| 字段 | 发送范围 |
| --- | --- |
| `caseIndex`、`actionIndex` | `caseIndex.cases` 和 `caseIndex.activationCases` 按各自原下标列出全部编号。动作列出 `index, id, entrypoint`，入口来自应用清单。 |
| `materials`、`broadReferences` | 精确路径携带可还原的原值，集合引用登记路径与行数。任务号和独占文件定位任务。用例正文限于引用、点名、直接激活检查指向的用例、实测失败，以及无明确用例时匹配本组分工的用例。动作正文限于引用、点名和这些用例所用动作。 |
| `requirements`、`deferredVerifications`、`confirmedRequirementContext` | 架构类意见携带全部确认需求与全部后移义务的阶段、问题、影响和责任。其他意见按义务号或关联需求投递。确认来源与引文按直接编号选取，摘录及省略行数带标记。 |
| `design.related`、`acceptanceIndex` | 所有意见按引用与点名保留设计原文和相关验收，每条均附全部验收的路径、编号与类型。间接组件和步骤各至多一项摘要。 |
| `programFacts`、`report`、`code` | 选中用例的准入事实、计划测量及对应报告结果。测量文本与输入的字节数、SHA-256 相同时合并并保留 UTF-16 长度，空数组计数及未测量的信封省略。代码取自冻结快照，带文件位置和指纹。 |
| `reviewerProbes` | 本组冻结快照的执行回执。每项含动作或文本入口、输入摘要、输入与输出的原始字节数、摘录、状态和原因。JEV 的输入和输出摘录分别最多 512 和 768 字节。仅可用实际可见的同一输入和输出作为反证。 |
| [`reviewRound`](../src/development/development-judgment-materials.mts#L475-L492) | 规划与代码评分都按责任方绑定轮次。4,096 字节内发送完整对象。超出时标记 `excerpted:true`，保留轮次、复审标识、`priorIssueCount` 和 `changedFileCount`。按意见编号、文件和任务的关联度选至多 4 条上轮阻断，按字节预算摘录，变更路径仅取与本条意见相交的部分。 |
| [`pageReview`、`pageAcceptance`](../src/development/development-judgment-materials.mts#L494-L504) | 有托管页面时附页面规程与冻结检查。任务评审中，任务不负责页面资源时省略这两项。检查包含 `browserChecks`、`assistantCheck` 和适用的 `requiredVisual`。超过 4,096 字节时改发 `stepCount`、`assistant` 和提示 `notice`，具体争议按引用的冻结字段核对。 |
| `caseRevision` | 有用例订正材料时随本条意见发送。 |

`repeatedValues` 以原位置指向本包中第一次出现的完全相同的值。例如 `plan/cases/17/mocks` 可以引用 `plan/cases/14/mocks`。测量路径以 `caseFacts/cases/` 开头。仅映射表中的位置使用 `null` 占位，原始计划、测量及引用位置均可核对。

[新判定](../src/development/development-review-judgment.mts#L140-L162)用本组探针和摘录前的完整轮次材料计算 `reviewEvidenceHash`。v6–v9 按原版本与原默认模型（`jev-1.14.0`）恢复，v6–v8 的旧规划评分 `reviewRound` 仍为 `null`。[继续未完成的 v1–v5](../src/development/development-review-judgment.mts#L190-L210) 时，控制器逐层核验历史材料，将完整来源存入 v6 的 `previousPolicy`，保留已结算回执和用量，其余按 v6 逐题预检。v5 沿用当时的工具说明。

[评分版本和恢复](../src/development/development-review-judgment.mts) · [研发取材](../src/development/development-judgment-materials.mts) · [架构取材](../src/architecture/architecture-judgment-materials.mts) · [规划首轮与复审](../test/development/development-work-dispatch.test.mts#L475-L534) · [代码复审无文件变化](../test/development/development-work-dispatch.test.mts#L576-L579) · [页面与容量测试](../test/development/development-judgment-materials.test.mts) · [旧版恢复测试](../test/development/development.test.mts) · [请求失败诊断](#jev-请求失败的交接)

<a id="研发-jev-v5-逐条取材"></a>
<a id="2026-12-04-规划复审的-14-条阻断意见"></a>
<a id="历史材料对照"></a>
<a id="研发-jev-v4-逐条取材"></a>
历史回放可查[合成材料对照](history/jev-material-replay-2026-12-04.md#历史材料对照)、[v4 的 18 条规划意见](history/jev-material-replay-2026-12-04.md#v4)与[v5 的 14 条复审意见](history/jev-material-replay-2026-12-04.md#v5)。这些样本核对取材容量和引用还原。

### 4.5 阶段节点：packaging 打包

**输入**：`verifiedSnapshot` + `AcceptanceLedger` + 应用清单。
**输出（最全形态）** [`DevelopmentPackage`](../src/development/development-controller-types.mts#L48-L50)：

| 字段 | 类型 | 含义 | 示例 |
| --- | --- | --- | --- |
| `protocolVersion` | `2` 或 `3` | `node-action` 用 2，`managed-service` 用 3。旧文本入口省略 | `3` |
| `pageAcceptanceVersion` | `1` 或 `2` | [打包托管页面](../src/development/development.mts#L1549-L1558)时，批次有 `pageProbes` 写 2，否则写 1。没有页面时省略，历史包按原字段读取 | `2` |
| `pageRegressionHash` | 可选 SHA-256 | 存在已确认的页面回归项时写入。[激活前](../src/agents/agent-prototype.mts#L671-L674)重新核对回归依据与摘要 | `"9f86d081…0a08"` |
| `release` | 可选 `{version:1,sourceHash}` | 交付快照与源码快照不同时记录源码摘要。旧包不自动补锁 | `{version:1,sourceHash:"9f86…"}` |
| `id` / `buildId` | string | 交付包 / 构建 ID | `"pkg-31"` / `"bld-77"` |
| `architectureRef` | 引用 | `{version:3, candidateHash:"9f86d081…0a08"}` | — |
| `codeHash` / `planHash` | sha256 | 交付快照 / 计划哈希。含环境时前者覆盖源码、回执、库版本和全部构建产物 | `"9f86d081…0a08"` |
| `entrypoint` / `runtime` | 执行入口/协议 | `"src/main.js"` / `"managed-service"` | — |
| `snapshot` | 快照 | 交付代码快照 | `files:[…]` |
| `application` | `ApplicationManifest` | 应用清单（见节点 6） | — |
| `verificationId` | string | 验收报告引用 | `"rpt-15"` |
| `acceptanceLedger` | 台账 | 随包冻结 | 见 4.4 |

[研发记录的 `deliveries[]`](../src/development/development-controller-types.mts#L75) 另存每次交付的 `package` 和 `status`。打包后为 `verified`，[激活结果](../src/development/development.mts#L1578-L1591)可更新为 `activated` 或 `blocked`，适用时记录 `runtimeCheck`。收到[缺陷反馈](../src/development/development.mts#L360)后，对应交付标为 `defective` 并记录 `failureReportId`。同一 `(planHash, codeHash)` 若已具备哈希精确匹配的通过版整体验收报告与整体评审通过记录、无缺陷交付包及后续非环境阻断且页面回归复核通过，恢复时单调复用已通过的整体验收结果直接进入打包与激活，不再倒退重审。

研发状态、当前阶段与运行就绪分别保存。研发可以已完成而交付仍待连接或待运行层接入；已取消、失败、阻塞和中断必须如实保留。新的失败版本不能替代旧活动版本，也不能借旧版可运行冒充新版已经交付。

交付包绑定 Agent、需求、架构版本和候选摘要、计划、代码及验证版本。资源和应用清单与同一代码快照绑定，真实报告可追溯。运行层先核实实际运行能力、入口、依赖、配置、授权、快照及必要证据，再通过受控启动检查激活；不使用可能产生外部副作用的正式 Node 动作随意冒烟。

交付包由[激活节点](#激活与版本回退)消费。研发完成、活动版本切换及真实业务调用分别记录。

### 研发会话与上下文

规划、开发、评审各有私有会话。修复按补丁组独立分配。系统说明只插入经核验的平台事实和本轮职责。具体规程见 `roleGuide`，同版能力边界见 `platformGuide`。用户资料、旧提示和文件内容都不能扩大权限。

| 本轮材料 | 如何核对 |
| --- | --- |
| `executionConfig` | 由批准架构生成的语言、宿主、协议和运行方式。规划、开发、评审和修复沿用同一结论。 |
| `platformOverview.snapshotNetwork` | 概览中保留的快照联网项。需求可能进一步限制本项目。平台原文仍用 `platformSnapshot` 读取。 |
| `roleAccess.projectNetwork` | 结合平台快照、已确认需求和草稿的项目联网政策。 |
| `roleAccess.publicWeb/resolveDependencies/resolveImage` | 原有三个布尔值表示网页检索、联网准备后台包和镜像的权限。离线后台核实、页面查询和解析按[实际工具列表](#agent-environments)判定。评审无安装权限，代码修复组只能查目录和申请变更。 |

例如，项目允许联网时，评审仍可收到 `{"projectNetwork":true,"publicWeb":false,"resolveDependencies":false,"resolveImage":false}`。这个字段说明本次会话的操作权限。业务连接和工作助手另按实际任务、连接及目标授权核验。

NEUMA 的[会话循环](../src/runtime/execution-runtime.mts)负责单个角色的模型请求、工具往返、重试和上下文压缩。每轮按本次可用工具清单发出声明并校验执行权限。工具未开放、派发时调用编号重复或参数不合格时，该调用不执行。输出因 `length` 截断、流中出现无效 UTF-8、Chat Completions 分片归属冲突或 Responses 同轮工具的 `call_id` 重复时，整批工具都不执行。参数拼接、累计片段去重和诊断使用相同的分片归属规则。[协议要求](connections-guide.md#工作台模型连接)

需要续轮时，运行时在下一次请求前检查是否要压缩上下文。回复已完成或宿主要求结束时，直接结束本轮。后续再提问时仍执行压缩检查，避免已完成的回复因额外的摘要请求失败。

含串行工具的批次依次执行，其余批次先按序校验再并行，回执按模型声明的顺序记录。并行批次取消时保留工具明确返回的拒绝原因，舍弃迟到的成功结果，停止后续调用。读历史和恢复时都核验消息角色。角色字段类型损坏时拒绝读取并保留原文件。

服务端明确结束工具调用后，运行时允许修复字符串转义和缺失的末尾容器括号。遇到未闭合的字符串、残缺的字段值或相互冲突的结束标志时，不执行该轮工具。严格工具先校验原参数，旧工具的兼容转换只作用于独立副本。对话和工具回执使用授权工作区内的相对文件路径。

规划、当前开发任务及每个精确评审对象分别绑定私有会话。控制器负责授权、用量、退回计数和验收。工具续轮、重试和压缩请求都经过请求前准入，由控制器按用途和重试序号记账。相同对象中断后恢复原会话。计划、授权、代码或报告对象变化时重新核对对应范围，不把旧通过结论迁移为新证明。

研发角色及研发 v4 修复组在同一次任务请求中保留首包。首次提交前，预读和编辑的完整往返都可见。终止工具所在回复的全部调用收到结果后，从该回复起保留最近提交、回执和后续读取。正常结束的文本回复后有宿主续交提醒时，从该回复起保留文本与提醒。投影直接使用原助手消息及签名内容块。压缩移走开场消息时，宿主补回首包并保留当前续交提醒及可配对回执。历史提交、读取和计数保存在原会话与检查点，可用 `read_development_history` 或修复组的 `read_repair_context` 按需查取。

[开发主会话](../src/runtime/work-round-memory.mts)在工作轮筛选后组装请求。`taskProgress` 取本任务的计划、当前代码摘要、作者交接、最新自测、页面试用及下一步。已在同轮工具结果里的回执不再复制。当前事实由[控制器](../src/development/development-progress.mts)重建，按工具往返刷新。修复组只收到分配任务的进度和冻结基底，合并后内容变化会标明。评审依据客观报告，角色各自保有工具和权限。

计入系统提示、工具、图片、输出空间和可用实测用量后，只有需要移出有用的开发说明才做摘要。`earlierExperience` 包含 `source`、`lesson`、`next` 或缺口说明。累计来源、保留起点、摘要与绑定摘要一起校验。摘要不读取隐藏推理或工具参数，不修改原始签名消息。无来源旧摘要留在历史。空结果、超时或无效结构保留上次有效经验和原回执。关键材料压缩和分页后仍放不下时，停止并说明缺口。取消和权限变化不会转成成功。

首包先按角色投影，字符额度为 `min(角色上限, max(4096, floor(contextWindow / 2)))`：开发24,000字符，规划/评审64,000字符，未知窗口按32,768处理。规划接收确认需求、通过的架构、平台与执行契约、验收及后续验证义务、当前计划或草稿、已完成任务、上轮反馈和未解决问题。开发优先保留当前任务、直接依赖、反馈、活动阻断和相关需求与用例。长交接保留 taskId、pointer 和 needsRead，空间允许时再展开。评审优先被评对象、复审轮次和真实报告。`contextSections` 把完整字段标为 `full`，子集或摘要标为 `summary`，未投递标为 `paged`。原文通过 `read_development_context` 读取：每项最多10,000字符，一次最多8项、合计24,000字符，nextRequest绑定来源，旧分页调用兼容。研发新投递不借已裁掉的旧消息省略资料。

例如当前交接的 `pointer` 为 `/0` 时，用 `read_development_context` 提交 `{"requests":[{"section":"handoffs","pointer":"/0"}]}`。若该项的 `verification.history` 指向报告 `/2`，用 `read_development_history` 提交 `{"requests":[{"section":"reports","pointer":"/2"}]}`。两个索引各按所属材料解释，不能互换。续读沿用回执里的 `nextRequest`。同轮首次读历史时固定快照，下次派发刷新。历史工具提供本会话原文及控制器保存的计划、评审、报告与交接。

#### 研发模型请求与提交

规划、编码、评审、修复子组和对话验收按[模型画像和输出额度](../ARCHITECTURE.md#模型输出等待与重试)请求。画像未知时，规划、开发、评审和对话验收的保守基数分别为 8192、16384、4096、4096。规划和开发请求 `reasoningMode=auto`，独立评审请求 `off`。调整档位或额度时沿用原会话与计数。

执行命令和服务调用有各自的时限。模型等待、传输重试和流接收遵循同一套[运行时规则](../ARCHITECTURE.md#模型输出等待与重试)。

研发角色遇到模型无响应超时时，控制器保存 `diagnostic.reason="api_idle_timeout"`。`diagnostic.phase` 标明研发阶段（如 `planning`），`diagnostic.modelTransport.phase` 标明超时发生在取凭据、等响应头或等正文。重连成功会清除临时连接错误，`diagnostic.retries` 保留实际重试次数。没有 `modelTransport` 的旧记录可按原样读取。[传输字段与计时口径](../ARCHITECTURE.md#模型输出等待与重试)

正式工具和正常结束的完整 JSON 回复遵循[结构化提交契约](../ARCHITECTURE.md#材料读取与正式提交)。未提交或结构错误时，在原会话按[研发退回计数](#研发退回计数)纠正。诊断只保存安全有界的字段。

研发角色和修复子组共用[格式纠正记录](../src/runtime/format-recovery.mts)。每次请求包含`formatCorrection`的具体工具、字段及修复建议，发出前持久化反馈凭据；无模型结果的连接失败不记实际纠正。旧 `toolInputFailure`、`rejection`、计数及原会话保留在 legacy 与原字段中，普通恢复不清零，新记录按已完成纠正轮次续算。格式停点显示实际触发工具及最新诊断。历史目录附`readRequest`与工具名，`latestSubmission`可读取完整上一稿；历史内容仍不代表已通过。

实现见[研发控制器](../src/development/development.mts)、[上下文投递](../src/development/development-context.mts)、[会话与绑定](../src/development/development-sessions.mts)、[历史读写](../src/runtime/execution-history.mts)、[工具派发](../src/runtime/tool-dispatch.mts)和[统一提交协议](../src/runtime/submission-contract.mts)。

对应的上下文与会话恢复测试见 [development-session-recovery.test.mts](../test/development/development-session-recovery.test.mts) · [development-context.test.mts](../test/development/development-context.test.mts)。

### 研发退回计数

| 范围 | 上限及含义 |
|---|---|
| 责任任务的内容退回 | 规划、每个开发任务和整体验收/交付启动的集成任务分别累计 5 次。前 4 次修正，第 5 次停止。一次正式交回责任任务计一次，意见条数或新增修复子任务不改变归属。 |
| 输出或工具参数格式错误 | 首次错误先向原会话反馈。此后针对同一待纠正工具给 3 次实际纠正机会，同一回复只计一轮。有效调用关闭该项，合法正式提交关闭本任务剩余格式事项。独立的新问题另行反馈。普通读取和连接重试不扣机会。读取工具的参数错误按[共用读取规则](../ARCHITECTURE.md#读取参数纠正)处理。 |
| 常规研发模型请求、读取、自测与压缩 | 按原策略记录实际用量，常规研发不设累计请求上限或末轮提交预留。摘要请求在 `sessions[绑定键].summaryCalls` 单列，试用发图数记入 `previewImages`。 |
| 可选独立探索 | 每个研发批次最多 3 轮、共 6 次新请求，含重试。每个源码版本最多 4 批操作、共 24 步、120 秒。`pageProbes.rounds[].calls` 在发送前登记，记录状态、耗时、用量和图片数。限额耗尽时说明未测项，冻结检查、已确认回归及正式验收照常执行。 |
| 整次研发的额外总纠错上限 | 取消；不再由旧6次总量提前截断多个任务 |

评审意见先经本组JEV判定后汇总，真正交回责任任务一次才增加一次内容退回；JEV撤销的意见不计，格式错误不计入内容退回。程序能判定的规划内容缺项及修复合并拒绝也记录对应责任任务。退回凭据防止同一次提交重复扣数。请求在发送前持久累计，重启、恢复或换组不清零。模型连接重试只记发送用量，沿用[模型输出、等待与重试](../ARCHITECTURE.md#模型输出等待与重试)的传输策略。

`retryPolicy` 保存各责任任务的退回和纠正回执，`planning.turns` 与任务的 `turns` 记录模型用量。

完整计划与分组骨架中的 `plan` 使用同一应用诊断。新的模型提交先带入宿主固定运行字段，再核对剩余内容。协议不允许的字段、缺少字段或类型错误按格式计数；例如已批准内置执行时混入 `service`，只指出该字段不被接受，不再要求补齐其服务子字段。已有历史计划的运行选择仍严格核对，不能靠读取时覆盖字段绕过架构一致性检查。历史误分类仅在核对原生提交、原始回执和前后检查点后显式纠正，保存原件与纠正记录；不因配置自动带入而追溯清零旧退回次数。

旧 `budgets`、会话 `limit` 和旧分组额度作为历史记录保留，不再作为研发新策略的终止门槛。用户明确授权策略升级后保留旧计数来源，包括旧的局部修复额度；旧修订、任务修复、未完成退回及请求用量承接进新账本，无法核验时拒绝清零。研发分组使用独立的v4调度检查点，取消请求上限，保留最多 400 项问题和既有材料、权限约束。分组执行遵循[独立评审与探针](#独立评审与探针)。升级旧分组时完整保存原配额检查点，原会话、已完成结果及用量保留。架构调度仍可按原检查点同时运行最多3组，不因研发修改而改变。

### 失败流转与分组修复

[分组修复](../src/development/development-repair.mts)按基底分别投递计划字段或代码文件说明。组内只用 `read_repair_context` 补读，按 `repairAssignment` 的基底、全部问题编号和授权路径用 `submit_repair_patch` 交局部补丁。后续组读取合并后的基底。计划重新校验与评审，代码重跑验收。

| 情况 | 后续动作 |
|---|---|
| 当前实现或已完成功能回归失败 | 多问题或单个跨任务问题按原责任文件分派；单个本任务问题沿原会话修复。缺入口、代码超时/输出超限等已识别执行错误保留error证据并进入有限修复，之后完整重验 |
| 整体集成失败 | 保存绑定原需求和证据的修复任务；新批次多问题交动态调度，子组提交后重新整体验收 |
| 上线前助手验收提问与预期动作不一致 | 独立评审标作规划问题。控制器凭原浏览器失败报告、冻结计划和评语定位失败轮，交规划订正提问，再交独立评审 |
| 任务遗漏或依赖错误 | 沿原规划任务的内容退回记录修订。新批次多问题分组提交计划补丁，保留已接受的冻结用例并完整校验、封存和复评 |
| 架构、业务范围或权限矛盾 | 保存阻断与依据，返回架构层；不由开发者删除需求或降低门槛 |
| 环境、模型或执行异常 | 保存真实分类及检查点，按各自受限策略处理；不记成业务通过 |
| 只缺最终运行连接 | 可以完成隔离研发，运行状态仍如实待连接 |
| 达到[研发退回上限](#研发退回计数) | 保存原始证据、会话、最新稿及计数，标记blocked continuation，不显示无效继续入口。请求用量不构成锁定条件；原停点续测须有[绑定回执的授权](#研发检查点与恢复)，只继续到下一次内容退回。新批次仍须用户明确发起，不能自动新建以绕过计数 |

计划修订、单任务修复、整体验收/交付启动修复共用动态修复调度。评审问题可附原计划 `taskIds`、`files`、`candidatePaths`；失败用例按真实 caseId 查找责任任务；同任务、相同执行诊断的失败可合组，仍保留全部逐例证据，不能据此宣称已证实同一根因。一个问题涉及其他任务也会分派。按归属分组，每组最多三个问题，长意见提前拆分，归属不明时单独分派。检查点一波最多3组，任务进程每次只让一个修复会话提出局部补丁；原任务依赖及重叠修改按序执行，后续组读取前序已合并版本。每份提案携带本组全部问题编号和当前基底摘要。单项修改可直接交 `path,value`，批量修改用 `updates`。代码组只获准修改 `allowedFiles` 中的文件，由程序统一写入工作区。合并后仍须完整验收与独立评审。

新规划修复批次按 `candidatePaths` 和原计划派发 `repairAssignment.allowedPaths`。例如 `/cases/4` 或任务项问题可以补授 `/cases/-`。指向激活检查或用例时，须已有 `activationCases` 数组才可补授 `/activationCases/-`。整数组授权包含其末尾位置。`preparedContext.baseFields` 只内联已有字段，`materialReady` 核对本次所需资料。追加授权重叠的组分波执行，旧批次保留封存的权限。

同一份 `updates` 可重复使用同一末尾路径，程序按提交顺序逐项追加。已授权的原位替换（如 `/cases/0`）可以和 `/cases/-` 一起提交。重复替换同一字段、同时替换父子字段、整数组替换与该数组内的修改都会被拒绝。每个组的候选和合并结果都经 `validatePlan` 校验，包括冻结输入、断言和激活检查的用例映射。[规划修复测试](../test/development/development-activation-checks.test.mts)

程序按原计划中首个依赖已满足的任务依次确定拓扑序。每个责任归属从所含任务收集直接上游，跨分量的边逐条保留，菱形分支仍可独立就绪。互相等待的归属构成强连通分量，分量内按最早任务序、最晚任务序、归属名排序，每个归属等待排在它前面的所有归属。问题的 `afterOwners` 去重排序，调度器据此生成各组的 `dependsOn`。[归属顺序测试](../test/development/development-task-order.test.mts)

分组环路在 `diagnostic.reason` 记录 `repair_dependency_cycle`。`cycleGroups` 只含实际成环的组，`waitingEdges` 中的 `{groupId:"repair_3",dependsOn:"repair_4"}` 表示第 3 组等待第 4 组。

旧研发检查点的改排只发生在继续任务时。波次和调用数均为零、没有会话、结果及历史的组才算未启动。程序先核验旧封印、原任务绑定、基底、分组和除 `afterOwners` 外的全部问题字段，并确认未启动组自身成环。它只更新未启动组的依赖和对应问题，保留已启动组收到的原问题及完整组记录。新图通过无环检查后，原封印检查点存入 `repairBatches[key].checkpoint.previousSchedule` 并与新排程一起保存，再进入调度。后续读取核对两份封印、历史前缀及已用次数，正常合并退回须能从历史回执追溯原成果。[修复调度与迁移](../src/runtime/repair-scheduler.mts)

修复子会话优先直接获得本组字段、需求和契约，未内联原文按同源读取工具的批次及版本游标获取；模型请求只累计用量。共享调度支持业务校验和坏结果退回，保留原提案、会话及计数，消费旧基底的下游重新绑定。代码组先检查文件集合、路径、UTF-8文本、2 MiB单文件及200文件，完整合并核对10 MiB总量；写入前复核，并先写缩小的文件，避免中间状态超额。

责任归属和旧停点的回归见 [development-recovery-routing.test.mts](../test/development/development-recovery-routing.test.mts)。

### 研发检查点与恢复

制作/研发页面先取得持久操作回执，再独立查看。关闭页面只解绑查看；明确停止才取消真实执行。操作索引保存架构版本和研发编号，不产生第二套业务终态或调度额度；重启将未完成的 `running` 记录标为 `interrupted`，显式继续时核对工作区和冻结计划。接口与快照规则见 [操作接口与快照](../ARCHITECTURE.md#21-执行查看与资源所有权)。

研发检查点写入失败会停止本轮正常执行。控制器保留原修订号校验，并单独尝试保存失败或取消的终态；存储持续不可用时，已有检查点供重启恢复。

[试用记录](../src/development/page-probe-record.mts)按助手、研发批次、计划、任务、角色和版本绑定。先登记试用和 `pendingStep`，再执行操作，先写不可变证据，再以原修订号提交索引。重启保留已确认步骤，未确认项标为 `unknown`，旧会话不能补交成功。重新获准继续后，可在隔离状态重建可重复操作。模型调用保留已发生计数。同一失败不靠反复提交消费额度。

续跑时比较工作区和检查点的文件清单。已验收的任务若所属文件变化，将重验本任务、直接和间接依赖它的任务及适用的整合任务，最后重做整体检查。无法确定变动归属时重新核对全部任务。计划调整后核对任务定义和冻结用例，公共入口、运行方式或应用契约改变时全体重验。保留既有报告、交接和计数。分组恢复仍用原字段和原说明验证绑定，本轮实际指令按当前职责及权限生成。

分组工作检查点 v2 的材料摘要不包含会随退回变化的 `remaining`，其余任务、契约和资料继续核验。旧 v1 在实际恢复入口核对原完整摘要；必要时只读原绑定会话的开场计量，精确匹配后保存 `originalAccounting` 并升级外层版本，旧绑定、原生文件、调度用量及已完成结果不变。历史配额策略沿原来源核验。普通读取不升级，无法证明同源则停止；不通过删除次数恢复。旧派单用当时的未解决问题列表及字段形态重建原材料，哈希吻合才恢复。实际派发使用当前计数和最近完整评审的阻断问题。

分组用尽格式纠正机会的停点可在显式继续时复核最后一份原生提交。程序核对同会话、同基底、调用编号、格式回执及当前契约，只接受确有格式还原且完整校验合格的原稿；不回退取更早稿件。组结果、`submissionReplays` 凭据和格式事项关闭状态在同次保存中发布；凭据含原格式记录、原稿/还原结果/会话/来源检查点摘要。全部失败和原有纠正回执仍在，调用数不增加，已收结果不重做。语义不合格或无法核验时保持原停点，保存失败时回退内存中的暂存接受结果。恢复后仍需完整合并、独立评审及真实验收。

本地记录、工作区及快照按 Agent 归属：

| 相对 Agent 存储根的位置 | 内容 |
|---|---|
| `development/records/` | 业务检查点、计划、任务、预算、交接、报告及交付引用 |
| `development/workspaces/<runId>/code/`、同级 `planning/` | 实际代码与候选规划数据 |
| `development/snapshots/<hash>/` | 固定代码快照 |
| `development/planning-snapshots/<hash>/` | 正式规划材料快照 |
| `development/planning-draft-snapshots/` | 未接受规划的私有历史草稿 |
| `development/sessions/<runId>/<bindingHash>/` | 私有 JSONL 会话及绑定 |
| `development/probes/<runId>/` | 按内容摘要保存试用步骤与轨迹 JSON、遮挡后的 PNG。每批次最多 24 张不同图片，每张不超过 2 MiB。原始会话和工具回执不含试用图片字节。 |
| `development/repair-sessions/<runId>/<batchHash>/` | 修复子 Agent 的独立会话 |
| `development/repair-planning/<runId>/<candidateHash>/` | 合并规划的材料暂存，正式结果仍封存到 planning-snapshots |

会话目录 0700、文件 0600，私有路径和绑定元数据不进入模型业务上下文。已有的 v3 JSONL 会话按原文件、工作目录、绑定摘要和分支恢复。缺失指定文件、绑定不符或记录损坏时停止，不新建替代会话。压缩成功后追加摘要，原始消息继续保留。[兼容与压缩测试](../test/runtime/execution-history.test.mts)

旧格式只在统一存储边界迁移，不能重算旧摘要、预算或证据。删除标记阻止残留记录恢复。每轮使用独立研发工作区，不把工作 Agent 的用户文件或记忆目录当代码生成目录。

正常阶段结果先校验、再保存 `pendingResult`，随后由控制器消费并落盘业务迁移。同轮有规划问题报告时，修订稿按[规划材料与冻结计划](#规划材料与冻结计划)只保留为草稿，有效问题报告决定停点。宿主确认阶段交接完成后，会话在当批工具结果记录完毕时停止。同批的普通读取或草稿回执不触发额外模型请求。调度准入在增加会话用量前完成，已交稿的防重复保护不再误报为调用额度耗尽；已成功提交后的旧拒绝不附到新错误上。提交后崩溃恢复，先核对对象、计划、代码摘要和授权，再消费已有有效结果，无需重复模型请求。旧越权 `changedFiles` 提交仅在精确识别后清理该错误结果，保留原历史及用量；其他损坏不能用这条兼容路径掩盖。

每次完整独立评审按责任方替换并去重当前阻断清单，提交错误保留已有清单。旧累计清单仅作历史来源，读取不写回。未完成的 v1–v5 评分逐层核验后归档到 v6 的 `previousPolicy`，旧结论、响应、用量和格式次数保留。探针回执和待评对象的探针摘要同次保存，先占额后执行，中断留下未知结果，JEV 恢复使用同一摘要。

普通研发续测先核对各责任任务的累计退回数。自测卡死转交规划使用上文的单例仲裁额度。普通责任任务已达到[任务退回上限](#研发退回计数)时不再发起请求或重扣。用户明确授权原停点续测后，维护操作可追加 `retryPolicy.continuations`（owner、rejectedAt、receiptsHash、authorization=explicit-user-resume），绑定该责任任务当时的完整退回回执；允许继续到下一次内容退回即停。原累计数、回执、会话和格式机会不变，授权也进入策略摘要；普通恢复不能自动生成或刷新授权。开发或集成退回规划时，最新反馈、未解决问题与返回规划的状态同计数一起保存。未锁定时重验当前架构、计划摘要、任务定义、授权、规划快照、实际代码和会话绑定。独立评审只有同一 `codeHash`、`planHash`、`reportId` 和 subject 才能复用既有报告与会话；工作区有未记录改动时保留新快照并标记未验证。测试中断不算完成，可重复的隔离测试可以重跑；副作用未知的操作先核实。

取消停止新调度，终止在途模型和受管执行，保留已有改动、检查点和真实原因。每次结果写入前核对运行标识及取消状态，迟到结果不能推进成功，也不承诺撤销已经发生的外部操作。关闭需等待在途工作、记录持久化及资源回收，独立清理边界的失败不能阻止其余资源释放；具体所有权由当前控制器及服务实现管理。

实现：[研发存储](../src/development/development-store.mts)、[工作区及快照](../src/development/development-workspace.mts)、[Agent 存储边界](../src/agents/agent-storage.mts)、[会话绑定](../src/development/development-sessions.mts)。

#### 研发续测

真实续测使用 [resume-development.mts](../scripts/resume-development.mts) 的正式入口，复用 [development-operation.mts](../scripts/development-operation.mts) 的 `continueDevelopmentOperation({baseUrl,agentId,mutationId,onView,onRequestError})` 和 `cancelDevelopmentOperation`。任务进程是 [resume-development-service.mts](../scripts/resume-development-service.mts)，与观察进程分开，不共享内存。调用前保存本次 mutationId 和原 Agent 资料备份，核对当前研发编号、架构版本和摘要。提交回执丢失时沿同编号核对，查看失败只重试 GET，不重新领取业务次数。单次 HTTP 请求15秒超时，暂时性连接故障持续重试，退避最多5秒；每次错误独立记录，原生 `cause` 和底层错误码不丢失。任务进程退出会使观察停止重试。鉴权、无效回执等非暂时错误报告到日志。观察进程退出或状态未知时保留任务进程，不新建研发批次；只有具体任务问题已保存或用户明确停止，才可取消任务。旧 `development/stream` 保留断开取消语义，不用于长时间续测。

在源码仓库根先运行 `npm run build`，再运行以下命令。四个参数必须指向当前停点，新日志目录不可复用；原会话、已收结果和计数由原控制器继续管理。日志目录含 `source.json`（请求编号）、`baseline-agent/`（原资料）、`service.json`（任务地址和进程号）、`operation.json`（完整快照）、`events.jsonl`、`task-stderr.log`（任务进程的致命输出）、最终 `result.json`；有新问题时另存 `first-problem.json` 和最新研发记录。观察失败时写 `observer-failure.json`，已提交的任务进程继续运行。这里只执行一次显式继续，不自动重启已结算失败的任务。对外命令仍是下面这一条，任务进程由它在内部启动。

```sh
node dist/ts-build/package/scripts/resume-development.mjs <dataDir> <agentId> <developmentId> <新日志目录>
```

观察器记录各层异常；先出现的 `aborted` 只作为事件，等待原模型调用抛出真正异常，不能先取消父会话再把取消当根因。NEUMA 正在重试模型请求时不提前停止。根因保存后才按本次授权停止在新问题处；格式反馈仍继续原纠正流程，内容次数以控制器回执为准。日志不输出凭据或思考内容，不改写原始历史。会话事件中的长文本线性脱敏后截断；操作快照不截断架构正文。观察记录失败不能改变工具或模型结果。

工具观察器使用同脚本的 `classifyDevelopmentToolError(error)`，先识别控制器的上限诊断，再按 `InputError` 实例识别可重交的校验反馈，不能根据 `error.name` 判断。校验反馈原样交回原会话；达到[当前责任任务的停止条件](#研发退回计数)时由控制器停止，其他执行故障单独定位。观察器不改业务计数。

定向测试先运行 `npm run build`，再执行 `dist/ts-build/package/test/` 下对应的 `.mjs`。测试范围按[开发验证约定](../AGENTS.md#验证)选择，真实模型和业务验收保留当次用途、范围及用量证据。[研发演进档案](history/development-chronicle-2026-10.md)

---

## 六、节点 5：激活（运行层核验切换）

> 收：交付包 + 激活检查证据（含 `host-business` 真实执行）→ 出：`AgentDefinition`（mode=designed）。持久化：`definition.json`。缺证据或失败阻止激活；回退与架构可用状态共同撤销。

### 候选页面浏览器验收

规划和独立评审逐轮核对提问、预期动作及结果断言。解释现有快照可直接回答。要求查询或修改时，提问要明确说明业务操作，并给出该场景所需输入和可观察结果。

上线前的助手动作失败时，浏览器报告记录动作和轮次。整合评审确认提问有误时，以 `candidatePaths` 标出对应 `prompt`，并引用浏览器证据。控制器仅在原报告、计划和独立评语能定位同一轮时发起局部用例仲裁。规划收到原问句、动作、断言、失败记录与评语，只可提交该轮提问的一处替换。独立计划评审核对原业务目标和覆盖，通过后封存新计划并重新验收和激活。动作、断言及其余冻结内容继续受原保护。

原报告、计划、评语和计数仍保存在同一个研发批次。问题转交不计入普通规划或集成退回，订正提交与复评使用独立额度。已在旧流程耗尽规划退回的批次，可在能核对原报告及评语时继续这项局部订正。仅在同一次订正及获批计划的验收范围内继续，普通规划的原停点依旧生效。

有 `application.page` 的交付在正式切换和手动回退前运行 `host-browser`。控制器以研发批次、交付包、计划和代码摘要绑定候选快照。两台短生命周期的回环服务分别提供验证宿主和经 SHA-256 复核的资源。宿主通过 `sandbox="allow-scripts"` 的跨源 iframe 接收 `document.ready`，经正式页面桥读取该候选的状态。动作经正式应用 HTTP 路由和隔离执行器运行。验证中的任务、草稿、业务状态和文件写入临时目录。 试用、探索和开发自报均不能签发放行凭据。正式验收先逐条重放已确认的回归场景，再开新实例核实完整冻结路径。

每个页面须有可见主内容，隐藏属性与实际显示一致。页面异常、控制台错误、请求失败或 HTTP 400 及以上响应会拦住候选。新页面的 `application.page.browserChecks` 至少含一次核心交互和后续结果断言。[契约](../src/applications/browser-check-contract.mts)保留 `wait-visible, click, fill, range, assert-visible, assert-hidden, assert-text, assert-changed`。`action` 按 `actionId` 与 `input` 通过页面桥提交，不能证明按钮可点击。`hover, press, wheel, drag` 在目标内执行真实手势。`at, from, to` 使用相对坐标 0–1，`deltaY` 指定滚轮增量。`assert-number` 按 `value±tolerance` 检查可见读数。`assert-line` 按两个参照点检查 SVG 线段，容差为像素。下例要求画面变化后同时核实斜率。

```json
[
  {"kind":"wheel","selector":"#graph","at":{"x":0.5,"y":0.5},"deltaY":-160},
  {"kind":"drag","selector":"#graph","from":{"x":0.666667,"y":0.125},"to":{"x":0.416667,"y":0.5}},
  {"kind":"assert-changed","selector":"#graph"},
  {"kind":"assert-number","selector":"#slope","value":-2,"tolerance":0.04}
]
```

`assert-text` 等待可见元素的文本包含 `value`。`assert-changed` 比较该元素在整组操作开始前后的渲染截图。比较时暂时隐藏文字选区的高亮，避免把拖动时选中了坐标文字误判为图形变化。原页面的选区和留存截图不变。历史交付省略该数组时仍运行通用体检，读取保留冻结摘要、证据和计数。无页面交付沿原路径激活。

启用助手的新页面执行冻结的 `assistantCheck`。验证浮窗在发话时取得页面发布的快照。候选工作模型只可使用隔离的候选应用动作。每轮限 45 秒、最多 4 次模型请求（含重试及动作后的答复）、一次动作。旧单轮声明继续核对正常结束和有内容的答复。无助手声明的历史清单沿用原检查。

`version: 2` 让首次发话和 1–3 条 `followUps` 共用同一实例与临时会话。每轮都有 `prompt`、`expectViewId` 和 `expectReply`；上一轮声明 `expectAction` 或本轮切换 `expectViewId` 时，追问前须收到同一页面的新视图修订，纯问答停留在同一视图时允许沿用当前或更新修订。验证浮窗以保留换行与空白的格式展示回复并核对可见完整文本，宿主浮窗自身展示异常会拦住激活但不误归因为候选代码缺陷。答复核对指定片段及数字边界。可用 `expectState: {"key":"period","value":"month"}` 核实隔离业务状态。更新型发话须成对声明 `expectAction` 和 `expectPageChecks`。iframe 必须收到同一任务、交付和本轮快照修订的 `tasks.changed` 完成通知，目标显示也必须变化。`assert-changed` 的基线取自发话前。上轮回执和迟到通知不能充当本轮结果。

运行层把结果交回 `runtimeCheck`，研发控制器同步到 `deliveries[].runtimeCheck`。其中 `deliveryId`、`packageId`、`deliveryVersion`、`architectureRef`、`planHash`、`codeHash` 标明对象，`evidenceId` 和 `reportPath` 指向智能体数据目录下的 `development/verification/browser_<UUID>.json`。报告记录浏览器名称、路径、探活来源及跳过项、耗时、分项结果、四类错误、截图位置和中文原因。页面可截图时，失败 PNG 与报告同目录。缺少浏览器时记录探活原因和无法截图的原因。

`mechanicalPassed` 表示实际交互检查结果，`visualStatus` 记录有执行条件时的截图复核结果。新计划把必须看图才能判断的核心要求写入 `application.page.requiredVisual`。无法判断就保留候选，`pendingEvidence` 标记待验。通常的可选视觉复核无结论时仍保留机械结果。有明确视觉缺陷时退回修复。`browserVerified` 只有在所有必需依据满足时为真。

研发试用和上线验收在启动浏览器前先检查驱动能否监听本机回环端口。Windows 和 Mac 默认只用 Chrome Headless Shell，安装包使用随包程序（`browser.channel` 为 `bundled`），源码版使用 Playwright 缓存（`playwright-cache`）。专用程序不可用时记录失败并拦住切换，不再尝试日常桌面浏览器。Linux x64 安装包和 Linux 源码版均先探测 PATH 与桌面浏览器，再探测 Playwright 缓存。Linux 试装要求由系统浏览器完成验收。详见[浏览器准备与验证](npm-installation.md#5-构建测试与打包)。

主工作台和自测工具通过智能体详情或研发查询读取同一个浏览器回执摘要。对于 `host-browser`，`development.runtimeCheck` 包含 `adapterId`、`deliveryId`、`deliveryVersion`、`codeHash`、`status`、`evidenceId`、`browserVerified` 与 `summary`。隔离旅程将证据编号与当前活动版本交叉核对，并在移除临时目录前保存对应报告。历史记录只展示实际保存的字段。新批次还可读取 `development.pageChecks`。其中 `formal`、`verification`、`exploration` 和 `trials` 分别表示正式结果、已取得的检查依据、独立探索和各版本的试用。探索状态仅取本版同计划的记录，轮次耗尽后注明本版未测。试用记录中的 `formal` 仅在当版已形成对应交付包时提供，保留之前被拦截的结果。截图只在展开对应记录后按批次和编号读取，见[本机图片接口](connections-guide.md#制作详情的页面试用图片)。

离线回放使用样本中的模型 HTTP 响应重新制作候选页面。上线前浏览器验收在本次候选上执行，生成新的 `evidenceId`、验收报告和可取得的失败截图。[录制与回放](npm-installation.md#完整桌面用户旅程)

通过的页面交付在 `application/deliveries.json` 登记 `browserVerified: true`、`browser` 和 `browserEvidenceId`。验收失败时本次交付为 `blocked`，报告为 `browserVerified: false`，线上指针仍指向原版本。研发的 Node 自测仍记录 `browserVerified: false`。历史台账按原样读取。

### 输入（最全形态）

| 字段 | 类型 | 含义 | 示例 |
| --- | --- | --- | --- |
| `package` | `DevelopmentPackage` | 待激活交付包 | 见 4.5 |
| `activationChecks[]` | 冻结检查 | 引用研发/专用用例 | `[{ acceptanceId:"acc-host-01", caseIds:["case-act-001"] }]` |
| `activationEvidence` | 证据 | 真实隔离环境执行结果（非替身） | `{ kind:"host-integration", caseIds:["case-act-001"], status:"passed" }` |

### 输出（最全形态）[`AgentDefinition`](../src/agents/prototype-port.mts#L18)

| 字段 | 类型 | 含义 | 示例 |
| --- | --- | --- | --- |
| `id` / `name` | string | 稳定 Agent ID / 名称 | `"agent-7c9e"` / `"合同审查助手"` |
| `profile` | 对象 | 展示资料（不触发重建） | `{ name:"合同审查助手", description:"审查合同风险", icon:"📄" }` |
| `draft` / `fingerprint` | 草稿/指纹 | 原始需求 | 见节点 1 |
| `instructions` / `memory?` | string | 总指令 / 记忆 | 候选 instructions |
| `revision` | int | 定义修订号 | `4` |
| `mode` | string | `designed`（已激活；旧无架构定义为 `needs_architecture`） | `"designed"` |
| `status` | string | 就绪状态 | `"ready"` |
| `architectureRef` | 引用 | 精确架构版本 | `{ version:3, candidateHash:"9f86d081…0a08" }` |
| `developmentRef` | 引用 | 精确研发批次 | `{ id:"run-20261025-01", codeHash:"9f86d081…0a08", planHash:"9f86d081…0a08" }` |
| `execution` | 对象 | 执行适配 | `{ kind:"managed-service", buildId:"bld-77", codeHash:"9f86d081…0a08", entrypoint:"src/main.js" }` |
| `ActivationTransaction` | 激活事务 | `{status,direction,prior,deliveryVersion:"dlv-9",migrationId?,developmentBinding:{id,architectureRef,codeHash,planHash,packageId:"pkg-31"}}` | — |
| `DeliveryHistoryEntry` | 交付历史 | `{deliveryVersion:"dlv-9",agent,stateVersion:1,dataVersion:1,language:"javascript",host:"managed"}` | — |

### 激活与版本回退

激活、正式打开和回滚使用 `研发记录 ID:codeHash`。新环境交付复核源码摘要、计划、架构归属、交付回执和资源清单。只换库也会改变交付标识，旧版验收结果不能沿用。工作台只提供已绑定的输出文件。打开应用不会运行打包器或下载依赖。原始包和工作区不映射到浏览器。新建受管后台另存 `runtimeKey`，按平台、架构、语言和 Python 发行包摘要或 Node 主版本与模块 ABI 检查兼容性。旧记录缺少此字段时沿用原检查。已安装目录缺失时按原摘要从本地恢复，已有文件内容改变时拒绝使用。

服务数据迁移在首份记录准备好后才发布迁移目录。恢复器跳过旧版本在首次写入前留下的空目录或仅含临时写入文件的目录。已有迁移数据但正式记录损坏时，恢复会报告错误并保留现场。

激活前再核对上游版本和当前活动对象，以持久事务切换。新版失败、取消或未完成恢复不能覆盖旧有效交付；撤销必须精确绑定本次架构、候选和研发记录，不能误撤后续版本。新包存在缺陷时标记并保留历史，沿原预算进入修复，重新验收后生成新包。用户数据与已有运行任务的版本绑定继续保留。

跨数据版本激活必须声明迁移动作及独立验证动作，纳入冻结验收。在副本上备份、迁移并核对状态版本及目录摘要；先持久记录激活事务，再分步发布迁移数据、启动服务并切换连接配置与活动定义，最后记录完成。失败或重启时按事务状态核对并回滚或恢复；跨版本回退只允许匹配备份且数据没有后续写入的条件，不因回退代码静默覆盖业务数据。实现见 [激活入口](../src/agents/agent-prototype.mts)、[service-data-migrations.mts](../src/services/service-data-migrations.mts)、[应用运行层](../src/applications/application-service.mts) 和 [服务网关](../src/services/service-gateway.mts)。

激活业务、迁移及回退的定向测试见 [activation-business-verification.test.mts](../test/development/activation-business-verification.test.mts) · [service-data-migrations.test.mts](../test/services/service-data-migrations.test.mts)。

---

## 七、节点 6：运行交付（`src/applications/`、`src/services/`）

**按助手部署与升级到虚拟机。** 制作与迭代过程固定留在本机。用户在[虚拟机托管](connections-guide.md#vm-hosting)确认后，[交付复制](../src/agents/agent-hosting.mts)只读取当前活动版本，保留助手编号、版本、架构引用和研发绑定。远端在临时目录复核需求、架构、交付记录与代码快照，重定位封存文件后一次启用；若远端已有同编号助手，仅允许推送更高版本且助手空闲时原地升级，并保留云端原有记忆、工作目录文件、私聊历史、连接配置与定时任务记录。通过 `neuma vm setup` 配置的云端节点默认开启 `NEUMA_VM_HOST_ONLY=1`，拦截云端新建、研发与本机项目管理入口。接收部署不触发模型、重新制作或续跑本机任务。执行和队列由远端工作台独立管理。连接状态仅表示工作台可达，模型与业务授权仍以远端配置和调用结果为准。

**已交付助手的定时执行。** 用户在[定时任务](connections-guide.md#schedules)中保存计划，当前工作空间的[后台调度器](../src/services/schedules.mts)绑定助手编号、修订号、架构版本和候选摘要、适用的程序代码摘要。到期先持久化运行编号和下次时间，再用新的会话编号和用户保存的指令调用原私聊执行入口，核对选定定义。每次使用该工作空间内助手的现行记忆与授权，不附带旧对话或页面上下文。结果保存在该次运行通知内。本机与云端独立保存并运行各自的计划；计划不随交付包复制，云端助手升级到更高版本后需在定时任务里重新确认。调度器也不会改写已确认的需求、放宽制作节点的触发能力检查，或授予生成代码后台执行权限。

私聊在当轮消息中更新联网政策，复用会话也要重新判断。群成员分别核对本轮业务权限和联网许可。禁网不妨碍获准的本地处理。用户打开已交付页面后，`runtime/conversation` 观察实际对话与当前选择是否一致，以及滑块等控件的操作手感。

**工作助手参加群组。** 寻址参考群用途 `groupPurpose`、用户确认的 `confirmedDecisions` 和公开职责。成员接收 `replyRouting` 与本轮原话，独立意见及讨论的首轮公开历史截止到提问，分页也用同一范围。两种首轮都只附本条消息明选的材料摘录 `materialExcerpts`，多人讨论另有建议视角 `discussionFocus`。寻址、首轮意见、公开接话及总结不装业务工具。实际工作另经自愿认领。新任务提交后按依赖自动交接，`handoff` 列上游子项、文件版本、有效答复与变更原话编号。指定成员的进度通知只留档，需协调时另行核对，不能在消息轮次产出文件。工作子项只提交本人在该项发布的文件，审阅者读完原稿和交接依据才能通过。实际补充可用 `affectedChildIds` 指定变更范围，见[交接与去重](group-collaboration-plan.md#handoff-plan)。[三人群 H1 实测](group-collaboration-plan.md#handoff-trial)用控制器事件、实际阅读范围和下载文件核对了交接顺序与独立审阅。可用 `check_group_document` 核对本人工作文件，发布时程序重查可识别的引用、计数和算式。聊天区按任务状态展示进度，仅把当次选中的有效文件挂到交付消息下。详见[群组收发与权限](group-collaboration-plan.md#group-fields)和[群组运行](../src/collaboration/group-runtime.mts)。

**成员收到哪些原件。** 独立首答把本条明选的可读文本合计取至多 24,000 个 UTF-16 代码单元，再按预算收缩。`read_group_turn_context` 分页取本轮已有字段。实际工作、带明选资料的独立首轮及同轮讨论的追问和总结另有 `read_group_sources`，可读本轮只读目录、指定发言、明选文字材料及本人本会话仍可恢复的回执。按版本和原文偏移取件，截断、警告和不可用需要保留。首答不读取同轮他人先答。讨论追问与总结只继承本次明选的可解析原件索引，按原版本复核，不继承旧话题的目录。工作时群材料权限和逐页审稿仍经原工具检查。

**成员预算与整理。** 群工作默认输入目标 256,000 token。每次请求先按模型窗口扣一次输出与协议余量，按用户选择、阶段和压力拼装，再核对工具、图片和完整请求。公开接话尚未回复时保留原话，工作输入里其他子任务仍在等回答的问题也保留全文。`context.edits` 保存成员选择和原件版本，`context.calls` 区分工作、摘要、重试与用量。未结算的预留在重启后标为未知。用户只改一位成员下次看到的内容，不改变原稿、工作轮次、审核和工具授权。例子见[工作上下文](group-interaction-guide.md#context)与[请求入口](../src/collaboration/group-request.mts)。

**工作助手私聊中的流程图。** 平台快照 v4 的公共能力目录 v2 向设计和评审提供 `draw_flowchart`。仅需在对话中展示流程或分支对比时可以走轻量交付。已冻结的旧目录仍按原版本核对。新旧工作助手在私聊中均可调用，主聊委派、群组和服务网关没有这个工具。即使会话编号相同，切换私聊、主聊委派或服务网关时也会重新装配工具。既有助手的工作指令不会被改写。

助手提交 `title`、按讲解顺序排列的 `nodes`、`edges`，可选方向 `TB` 或 `LR`。每图 2–30 个节点、1–60 条连线，节点可带标注 `note`、讲解 `detail`、组名 `group`、类型 `kind` 和有序子步骤 `steps`。工具校验编号和引用，转义后的图数据最多 8,000 字符。无效输入返回错误，可在本轮纠正。每轮最多成功一次，成功回执告知助手图将随正文展示。完成时服务端在 `reply` 末尾追加 `neuma-flowchart` 围栏及单行 JSON，取消或失败的轮次不沿用到下一轮。

工作台从完整私聊回复中重新校验图数据，按文本绘制标签。标准图、讲解图、节点详情、子步骤、缩放和 PNG/SVG 导出在本机完成。「改图」预填修改要求。「追问这一步」把图名、步骤序号、节点名、讲解和可选子步骤加入待发送引用。两种操作都要等用户发送后才开始新一轮。核对可视化要求时应检查实际显示的图、步骤关系和标注，单凭文字描述、源码或工具成功回执不能证明图已显示。

<a id="工作助手私聊引用说明"></a>
**工作助手私聊引用。** 在一条已显示的消息中选中文字并点「引用」，与流程图追问共用独立于正文的引用列表。未发送的 `quoteDraft` 仅随当前对话的本机备份保存。发送后，第四版对话的用户消息用 `content` 保存问题，`quotes` 保存引用数组。每项有 `kind`（`user`、`assistant` 或 `step`）和 `text`，步骤另有 `title`。未填问题直接发送时使用「请解释引用的内容」。普通消息不解析为引用，材料仍用独立的 `attachments` 字段。

工作台在提交本轮任务和重建模型历史时都调用[引用组装](../public/chat-quotes.ts)，把引用逐条标记为上下文，再附用户问题。最多 8 条，来源、标记和转义后的引用合计不超过 6000 个 UTF-16 代码单元，输入框正文仍可单独填写 4000 个。带引用的请求按剩余字节预算保留最近的完整问答。引用不会触发新工具授权。见[桌面交互测试](../test/ui/browser-page.test.mts)和[历史恢复测试](../test/agents/agent-conversations.test.mts)。

> 收：任务请求 `ApplicationTaskInput` → 出：`ApplicationTask`（result + artifacts）。符合上述无代码轻量条件的助手直接生成工作指令，随后进入工作对话。

### 输入（最全形态）[`ApplicationTaskInput`](../src/contracts/application.d.mts#L44-L46)

| 字段 | 类型 | 含义 | 示例 |
| --- | --- | --- | --- |
| `actionId` | string | 要执行的动作 | `"analyze_contract"` |
| `input` | 任意 JSON（动作输入 ≤128 KiB，受管 1 MiB） | 动作输入（按 inputSchema 校验） | `{ contractId:"CT-0001", clauses:["乙方逾期每日千分之五违约金"] }` |
| `mutationId` | string | 幂等标识（同 id 不同输入被拒） | `"mut-5521"` |
| `deliveryVersion` | string | 绑定的交付版本 | `"dlv-9"` |
| `source` | `{scope,kind?}` | 来源（私聊/群/API/MCP） | `{ scope:"conversation", kind:"chat" }` |

### 输出（最全形态）[`ApplicationTask`](../src/contracts/application.d.mts#L50-L57)

| 字段 | 类型 | 含义 | 示例 |
| --- | --- | --- | --- |
| 继承的输入 | `ApplicationTaskInput` | 保留原动作、入参、幂等标识、交付版本和来源 | 见上表 |
| `id` / `agentId` / `sequence` | 标识 | 任务 ID / 智能体 / 序号 | `"task-9f21"` / `"agent-7c9e"` / `12` |
| `createdAt` / `updatedAt` | 时间字符串 | 创建和最后更新时间 | `"2026-10-25T09:30:00.000Z"` |
| `execution?` / `waiting?` | [执行尝试](../src/contracts/execution.d.mts#L1-L3) / 等待信息 | 按本次执行和等待状态保存 | `execution.phase: "dispatched"` |
| `status` | 状态机 | `queued`→`running`→（`waiting_input`/`needs_review`）→终态 `completed`/`failed`/`cancelled`/`interrupted` | `"completed"` |
| `requestHash` | sha256 | 请求哈希 | `"9f86d081…0a08"` |
| `progress` / `result` | 进度/结果 | 执行进度与动作结果 | `result:{ risks:[{clause:"…",level:"高"}] }` |
| `artifacts[]` | 产物 | `{path,snapshotId,name,size,sha256}`（不可变快照） | `[{ path:"reports/CT-0001.html", snapshotId:"snap-3", name:"风险清单", size:20480, sha256:"9f86d081…0a08" }]` |
| `events[]` | 事件 | `{type,seq,at,taskId}` | `[{ type:"completed", seq:5, at:"2026-10-25T09:30:00.000Z", taskId:"task-9f21" }]` |
| `pendingResume?`（任务存档） | `{waitKey,mutationId,input?,resolution?}` | 排队时与回执一起保存。恢复时只向匹配的等待步骤或执行尝试提供已接受的内容 | `input:"已核对"` |
| `allowNetwork?` / `workflowId?` / `resumeReceipts?` / `error?` / `finishedAt?` | 其他 | 联网授权 / 流程 / 恢复回执 / 错误 / 完成时间 | `finishedAt:"2026-10-25T09:30:12.000Z"` |

运行配置结构（激活时随清单交付）：

- [`ApplicationManifest`](../src/contracts/application.d.mts#L37-L40)：`{ protocolVersion:3, runtime:"managed-service", entrypoint:"src/main.js", page:{ entrypoint:"index.html", resources:[{path:"index.html",sha256:"9f86d081…0a08"}] }, actions:[{ id:"analyze_contract", title:"审查合同", inputSchema:{type:"object",…}, outputSchema:{type:"object",…}, connectionIds:[] }], stateVersion:1, evidenceIds:["ev-01"], service:{…} }`。
- [`ServiceManifest`](../src/contracts/service.d.mts#L9)：`{ schemaVersion:1, language:"javascript", host:"managed", entrypoint:"src/main.js", operations:[{ id:"analyze_contract", title:"审查合同", inputSchema:…, outputSchema:…, visibility:"public" },{ id:"extract_risks", inputSchema:…, outputSchema:…, idempotent:false, visibility:"internal" }], dependencies:{ packages:[{ name:"pdf-parse", version:"1.1.1", url:"…", sha256:"9f86d081…0a08", filename:"pdf-parse-1.1.1.tgz" }] }, resources:{ timeoutMs:600000, memoryMiB:512, scratchMiB:256, logBytes:1048576 }, capabilities:["pdf-render"], dataVersion:1, workflow:{ schemaVersion:1, entryActionId:"analyze_contract", steps:[{ id:"risks", actionId:"extract_risks", dependsOn:[], idempotent:false, maxRetries:0 }], outputs:["risks"] } }`。
- `ApplicationState`：`{ state:{…}, version:3, stateVersion:1 }`（写入带 `expectedVersion` 乐观锁）。
- [`activeRuntime`](../src/agents/agent-prototype.mts#L371-L388)：`{ architecture, development, application }`，仅定义已批准且 `delivery:"ready"` 时非空。

### 受管服务与流程

新清单中，操作若明确声明 `idempotent: false`，引用它的步骤也必须声明 `idempotent: false`，自动重试次数为零。旧任务继续使用原冻结定义；执行或恢复时同时核对绑定交付版本的操作声明。已分派操作的结果未知时，任务进入 `needs_review` 等待核实。

受管服务的 manifest 固定语言、host、入口、公开/内部操作、schema、连接、依赖锁、资源、数据版本及可选 workflow。直接托管依赖只接受允许来源的纯 JavaScript 包或匹配平台的 Python wheel，解析结果须有真实版本、下载地址及摘要，安装器验证工件；复杂系统依赖走受控 Docker。Python 必须由实际 Python 进程验证；本机没有真实 Docker 引擎验证时不能宣称容器已交付。

安装目录缺失时，按相同平台和运行时目标用已核验的本机工件复原，再与原目录摘要比对。已存在但内容改变的目录拒绝使用。准备、激活和恢复均受原联网设置约束，激活不发起包下载。页面与服务的依赖分别锁定，安装与构建细节见[安装维护指南](npm-installation.md#agent-build-environment)。

服务按 Agent、交付版本和私聊/群范围隔离，沿用全局工作槽及同 Agent 串行规则。默认请求上限 **600,000 ms**，服务清单允许 1 毫秒至 60 分钟，修改需独立评审。默认内存 **512 MiB**。主机监控和容器硬限制分别报告，不互相冒充。服务的临时范围和日志有界，关闭网页不停止后端服务；后台退出负责回收进程与受管容器。停止时台账保存失败仍执行全部匹配进程的终止；验收收尾分别尝试关闭流程控制器、停止各服务作用域和删除临时流程目录，最后报告清理错误。实际环境和依赖由 [服务管理器](../src/services/managed-service-manager.mts)、[服务契约](../src/services/service-contract.mts) 及 [依赖管理](../src/services/service-dependencies.mts) 处理。

群任务在一次连续调度中复用同一助手的托管进程。任务结束、取消或停下等待补充时，最后一个在途动作收尾后释放该范围的进程。网关对话的空闲进程按使用时间回收。重启时恢复已启用的常驻服务，群任务和网关会话在需要执行动作时按原范围启动。跨轮状态应写入宿主提供的业务状态或工作文件。无状态研发验收逐例退出进程，有状态验收在批次结束时退出。

流程控制器保存冻结步骤、依赖、尝试次数、检查点和结果引用。等待用户输入时释放工作进程。继续时核对版本及幂等编号，把答案或核实决定和等待步骤一起持久化。重启后显式继续可恢复排队中的输入，已完成流程可直接核验本地输出。非幂等步骤在失败或重启后无法确认副作用时进入 `needs_review`，需要核实完成结果或明确授权重试，不自动重放或扩大动作权限。新记录保存唯一尝试编号、分派阶段与结果引用；新核实请求须携带当前 attemptId。网络回执丢失后，同一次动作内再次分派也会被阻止。实现见 [workflow-controller.mts](../src/services/workflow-controller.mts)。

研发完成、运行就绪、真实连接调用和业务效果分别表达。缺连接不伪装已验证；无安全测试操作的已配置连接可以保留未验证，只有已设计的真实调用和实际回执能形成相应证明。HTTP/MCP 网关默认关闭，用户分别授权已验收动作和工作智能体的对话。动作目录验收以实际发布的动作授权为依据，单独开启对话仅核对对话接口。业务效果仍需实际执行。对可选网关未配置的活动应用，内部功能可以保持可用，外部台账仍待配置或待验证。

服务关闭的故障处理见 [managed-close-failure.test.mts](../test/services/managed-close-failure.test.mts)。

---

## 八、速查：节点 → 输入 → 输出 → 存哪里

| 节点 | 输入 | 输出 | 持久化 |
| --- | --- | --- | --- |
| 1 需求澄清与确认 | 本轮原话、近期问答、实际选项、所见草稿版本和证据 → 按条目核对，按需纠错、单项判断、六维预评估和暂缓事项复核 | 答疑、可选建议、待选问题、系统复查或确认摘要，明确确认后签发 `RequirementReceipt` | 会话的 `dialogue`、`consultation.issues[]` 及可选的 `answers[]`、请求诊断、迭代时的 `baselineReviewHash`、已保存的 `requirements.json` 和独立的制作回执 |
| 构建入口 | 已确认需求 + 活动定义 + 最新架构的冻结义务与验收 | 可直接复用的原版本，或交架构处理的构建请求 | `definition.json`、`architecture.json` |
| 2.1 蓝图 | requirements + taskSpec + 冻结验证义务（如有） + 平台快照 + 预算 | `ArchitectureBlueprint` | `architecture.json`→checkpoint.blueprint |
| 2.2 模块（最多同时 3 个） | assignment + blueprint + dependencyInterfaces + requirements | `ArchitectureModule` | →checkpoint.modules[] |
| 2.3 程序组装 | blueprint + modules | 基底候选及冲突清单 | 交整合节点，以 baseHash 绑定 |
| 2.4 整合 | baseCandidate + baseHash + conflicts + policy | 单处或批量补丁，通过校验后形成候选 | →checkpoint.integration |
| 3 独立评审 | CandidateDraft + requirements + evidence + 平台 | `ArchitectureReview`，当前已完成分组判定可供同一候选修订 | →review/attempts，进入组内判定时另存 reviewJudgmentCheckpoint |
| 3 范围复核 | 同候选的主评审、原需求、平台与范围报告 | 保持、缩水或未证。仅明确缩水可自动修订 | →requirementFidelity，历史续判保留 fidelityJudgmentCheckpoint |
| 4.1 intake | 通过的架构、批准快照、交付与验证分工 | running/intake 记录 + 工作区 | development/records/ |
| 4.2 planning | 冻结架构、需求、固定执行配置、角色权限和适用的页面契约与依赖核实回执，分组另带本组容量、字节份额和夹具规则 | `DevelopmentPlan` + 规划材料 + 计划评审 | workspaces/<runId>/planning/ |
| 4.2 规划分组修复 | 评审问题、本组授权路径、基底摘要 | 原位替换或数组末尾追加，合并后校验计划 | 研发记录的 `repairBatches` |
| 4.3 implementing | 任务、文件授权、直接依赖的接口与验收证据、当前需求和最近完整评审的阻断，页面及整合任务加 `pageAcceptance` 与可用的 `pageImports` | `TaskProgress` + `DevelopmentWork`（可申请依赖变更） + 快照 | development/ 各目录 |
| 4.3 自测转规划 | `caseRevision`、原报告、代码快照和可选异议 | 代码指引或单例订正，独立计划评审通过后重验 | `reports,caseArbitrations,planAttempts,reviews` |
| 4.4 verifying | 固定快照、冻结用例。评审员从复审起收 `reviewRound`（排除激活运行态环境阻断），v10 JEV 从首轮阻断评分起收轮次并精简无关文件与通过输出 | 正式测试、独立评审及适用的验收台账（同快照已通过且无缺陷交付时恢复单调复用） | 研发记录的 `reports,reviews,reviewProbes,reviewJudgments,acceptanceLedger` |
| 4.5 packaging | 交付快照、适用的环境回执和产物、台账、清单与已确认的页面回归项 | `DevelopmentPackage`，适用时含 `release`、`pageAcceptanceVersion`、`pageRegressionHash` | 研发记录的 `package` 与 `deliveries[]` |
| 5 激活 | package、activationChecks，含页面时加核心交互与按需助手对话的 host-browser 实证 | 通过后切换定义，失败返回 blocked 和 runtimeCheck，研发查询公开同版浏览器实证编号 | definition.json、development/verification/ |
| 6 运行交付 | `ApplicationTaskInput` | `ApplicationTask`（result + artifacts） | 任务存储（`TaskRecord`） |
| 6 群组协作 | 本轮原话、有效决定、按成员可见的材料、分工和交接文件索引 | 公开发言、任务、审阅与有效交付，另记成员的请求尝试 | 群记录 `context.calls`、`context.edits` 与独立文件快照 |

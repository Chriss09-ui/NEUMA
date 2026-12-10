# NEUMA 节点流程与字段说明

- 本文给出各节点的收发字段和示例。初稿依据 2026-10-25 的 `6570f2b`。2026-11-28 按本地工作树（HEAD `f0fbe0d`）复核了阶段化设计的顺序、检查点与计数、独立评审的材料交接，以及研发恢复规则。
- 全文示例统一使用同一个贯穿场景——**客户合同审查助手**（custom 路径，3 个模块、托管服务 + 页面 + 动作），这样各节点的示例值前后衔接，可以当一条完整数据流读下来。
- 示例中的哈希缩写为 `9f86d081…0a08`，时间以 `2026-10-25T09:30:00.000Z` 为例。查具体字段可沿各节链接核对类型、运行校验和测试。[架构基线](../ARCHITECTURE.md)

## 一、总览：节点数量与主流程

主链路共 **6 个主节点**。“架构设计”内部有蓝图、模块、程序组装及整合，模块最多同时运行 3 个。蓝图可按需咨询专项顾问。“研发”内部含 5 个阶段节点。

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

## 二、节点 1：需求澄清与确认（`src/requirements/`）

> 收：用户消息 + 材料 + 业务澄清后的技术预评估 → 出：需求草稿 `RequirementDraft` + 任务规格 `TaskSpecV1` + 确认回执 `RequirementReceipt`。主对话草稿和请求保存在 `.neuma/main/conversations/<id>.json`，确认后的正式需求保存在 `.neuma/agents/<id>/requirements.json`。流向：确认后把 `draft` + `requirements[]` + `deferredVerifications` 交给架构层。

草稿和原话校验通过后，控制器先执行 `decideNext`，综合结构化 `unresolved`、模型建议和回答复核得出当前追问。例如 `unresolved=["task"]` 且用户尚未决定在哪里输入公式，控制器直接返回问题，`confirmationGate.allowed=false`。业务选择明确后才做技术预评估。系统核实在当轮请求内完成。读取失败可回复“重试”立即复查。纯进度追问复用原草稿；已有业务取舍时返回原问题。只有真正改变业务要求的回答才参与改稿。旧稿的唯一缺口为 `boundary` 时，只有去掉它能精确还原最近系统阻断评估的业务哈希、原决定与证据绑定有效且之后只有进度消息，才使用恢复后的副本复评。通过后仍需明确确认。

候选提交 `issues[].question` 和 `issues[].impact`。同编号修订保留仍有效的需求引用，复核收到当前正文和有改动的原义务 `knownIssues[].revisedFrom`，控制器以同一正文核验并交接。当有修订的旧问题在本轮被独立关闭时，服务商通过内部字段 `candidateRevisions` 将候选正文交给控制器登记。托管页面激活时核对清单和资源哈希，并在真浏览器中检查页面桥、渲染和已声明的交互。滑块手感、用户主观体验或实际对话仍由运行期观察。把这些观察指定为系统激活义务时，`activation_live_page_check` 指出需要修订的字段。对没有托管页面的交付，研发或激活义务指定页面适配器会触发 `page_adapter_incompatible`。[平台与验证边界](../ARCHITECTURE.md#42-平台契约与能力目录)

独立复核只提交 `decisions[]`。决定理由由复核者修正，问题正文退给候选后重新独立复核。遇到宿主专有字段或剩余额度不足时停止。拒绝事件记录 `reason`、`paths`、可定位的 `issueIds`、`startedAt` 和 `durationMs`。旧评估、回执和诊断按原版本读取。[实盘回放与测试记录](history/requirements-preflight-replay-2026-12-07.md)

### 1.1 输入（最全形态）

| 字段 | 类型 | 含义 | 示例 |
| --- | --- | --- | --- |
| `message` | string（≤12000 字符） | 用户当前消息正文 | `"帮我做一个合同审查助手，每次上传合同 PDF，提取关键条款并输出风险清单"` |
| `attachments[]` | 材料引用（≤10 项） | 本条消息引用的上传材料 ID | `["mat-8f3a2b"]` |
| `evidenceMessages[]` | `{id,role,content}` | 主对话本轮原话和近期成功请求的消息，可另附实际测量；失败、被拒、取消及偏好回合保留在审计历史 | 用户回复“每次最多 20 份” |
| `assessment` | `PreflightAssessment`（服务端生成） | 本轮交付前评估，见 1.2 输出表 | `verdict:"sufficient"` |
| `systemChecks[]` | `SystemCheck` | 当轮读取的宿主事实。`verified` 表示读取成功，`unavailable` 表示冻结版本未声明能力，`unknown` 表示未取得所需事实 | `{id:"page_activation_check",status:"verified",message:"已核对托管入口",evidence:[{source:"platform",reference:"platform.deliveryRoutes.hostedApplication",detail:"支持托管页面"}]}` |

当前 v4 的 `platform.deliveryRoutes.hostedApplication` 同时返回 `platform.applicationExperience`。页面用 `assistant.setContext` 提供快照。浮窗或仍持有快照的私聊调用已验收动作后，同实例页面可订阅 `tasks.changed`，检查版本及过期标记，再按任务编号读取结果并绘制。单独的聊天回复只进入对话。没有页面绑定的私聊任务，以及旧实例的任务，都不会向新实例发送当前视图事件；页面可主动选取本助手的私人任务。文档重载会清快照，关闭实例会释放当前视图。已提交的任务仍绑定原实例，可继续执行；任务与对话记录可以跨会话保留。宿主没有打开即投递一次、用后自动清理的机制。

### 1.2 输出（最全形态）

需求草稿 `RequirementDraft`（`src/contracts/requirements.d.mts:6`）。九个核心字段均为 `RequirementField = { value, source }`，`source` 取 `user`（用户说明）/ `inferred`（推导）/ `default`（缺省）/ `unknown`（未知）：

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
| `capabilityDependencies[]` | 能力依赖 | `["pdf-render"]` |
| `unresolved[]` | 当前待澄清的业务字段 | `["deliverable"]` |
| `conflict` | 需求冲突 | `null` |
| `taskSpec` | 任务规格 | 见下表 |

任务规格 `TaskSpecV1`（`src/contracts/versions.d.mts:11`）：

| 字段 | 类型 | 含义 | 示例 |
| --- | --- | --- | --- |
| `version` | `1` | 结构版本 | `1` |
| `items[].id` | string | 稳定条目编号 | `"req-001"` |
| `items[].dimension` | 六维度枚举 | 输入规模 `input_scale` / 处理要求 `processing` / 交付标准 `delivery` / 工作过程 `workflow` / 数据生命周期 `data_lifecycle` / 外部条件 `external_conditions` | `"input_scale"` |
| `items[].content` | string（≤25112 字符） | 需求正文 | `"单次最多 20 份合同，单份 PDF ≤20 MiB"` |
| `items[].applicability` | 枚举 | 适用性 | `"applies"` |
| `items[].critical` | boolean | 关键程度（关键项不可静默删除/降级） | `true` |
| `items[].source.kind` | 枚举 | 来源：`user` 用户说明 / `accepted` 接受建议 / `measured` 实际测量 / `inferred` 直接推导 / `unknown` 未知 | `"user"` |
| `items[].source.evidence[]` | `{messageId,quote}` | 原文证据（服务端消息 ID + 逐字摘录） | `[{ messageId:"msg-1024", quote:"每次上传合同 PDF" }]` |
| `items[].source.reason` | string? | 推导理由（inferred 时） | `"由 20 MiB 上传上限推导"` |
| `retired[]` | `{id,reason,evidence}` | 撤回记录 | `[{ id:"req-007", reason:"用户改口不需要 Word", evidence:[…] }]` |

主对话提前确认会返回 `requirement_not_ready`。请求和对应回复保留失败状态与可读提示，后台快照标记 `inputRejected=true`。当轮和重新打开历史时均在对应消息下显示提示。

独立需求会话在保存时核对本次编辑的正式需求基线，过期保存返回 HTTP 409 和 `requirement_version_conflict`。主对话后台确认完成后，服务端向制作控制器提交绑定本次确认的请求，界面收到 `open_agent` 打开对应助手。同步兼容入口的 `build_agent` 仍由客户端处理。

确认与评估输出：

| 字段 | 类型 | 含义 | 示例 |
| --- | --- | --- | --- |
| `RequirementReceipt.version` | `1` | 回执版本 | `1` |
| `RequirementReceipt.requestId` | string | 确认请求编号 | `"req-9c41"` |
| `RequirementReceipt.requirementHash` / `platformHash` / `draftHash` | sha256 | 需求/平台/草稿绑定哈希 | `"9f86d081…0a08"` |
| `RequirementReceipt.assessmentId` / `confirmedAt` | string | 评估 ID / 确认时间 | `"asm-31"` / `"2026-10-25T09:30:00.000Z"` |
| `RequirementState.confirmed` | boolean | 是否已确认 | `true` |
| `RequirementState.question` / `lastQuestion` / `confirmationQuestion` | string \| null | 当前追问 / 上一追问 / 确认提问 | `null` / `"报告需要 Word 格式吗？"` / `"这份需求可以确认吗？请回复“确认”，或直接说需要修改的地方。"` |
| `PreflightAssessment.verdict` | 枚举 | `sufficient` / `needs_input` / `blocked` | `"sufficient"` |
| `PreflightAssessment.dimensionChecks[]` | 数组 | 每维度 `sufficient/not_applicable/unknown` | `[{ dimension:"input_scale", status:"sufficient", reason:"用户给出上限", requirementIds:["req-001"] }]` |
| `RequirementIssue.owner` | 枚举 | `user` 处理业务取舍，`system` 处理仍可核实的条件，`runtime` 处理使用时的检查 | `"user"` |
| `RequirementIssue.blocking` | boolean | 阻断性（阻断则不能创建） | `false` |

当前问题的引用都已读取，独立复核仍无法支持原交付方式且没有新的核实步骤时，保留问题编号、需求引用及 `systemChecks`，将问题和决定交给 `user`，保持 `open`、`blocking=true`，结论为 `needs_input`。回复列出可支持的方式和保留原要求暂停的选项。

---

## 三、节点 2：阶段化架构设计（`src/architecture/`）

构建入口先核对活动定义、最新就绪架构及其交付路径。需求指纹和后续义务摘要均相同、原方案仍能承接其冻结义务和验收时，直接返回原版本。旧无代码方案若含研发义务或依赖交付包的验收，宿主把当前确认需求交给新版蓝图，旧版已完成的设计阶段保存在原记录。

使用模拟模型在 `4cdb835` 发布的三份记录回放构建。带冻结研发义务和仅带研发验收的两个样本都保存了新版蓝图，在模块开始时取消后，旧版仍可使用且落盘记录一致。普通对话样本直接返回原版本，模型调用为零。[构建入口回归](../test/architecture/architecture-deferred-verification.test.mts)

> 蓝图派单后，各模块按依赖提交。宿主先组装候选并核验，再由整合节点处理允许修改的字段，通过程序检查后进入独立评审。新设计在 `architecture.json` 的 `designProgressCheckpoint` 保存 v7 检查点，蓝图派单协议为 `module-handoff-v3`，交付的候选为 schema 3。这三个版本分别标识恢复格式、节点交接和候选结构。历史检查点按各自版本读取。[设计管线](../src/architecture/architecture-design-pipeline.mts) · [架构基线](../ARCHITECTURE.md)

架构节点等待主模型超时时，运行时把阶段与收包统计交给宿主，宿主写入失败记录的 `diagnostic.modelTransport`。`phase` 的 `auth` 表示 Vertex 正在取 Google 本机凭据，`headers` 表示已调用模型 HTTP 传输并在等响应头，`body` 表示已收到响应头并在等正文。默认连续等待上限为 300 秒（5 分钟）。旧记录保留原阶段与数值，早期 Vertex 记录的 `headers` 也可能包含取凭据等待。[字段与计时口径](../ARCHITECTURE.md#41-角色与预算)

架构 v4 的托管页面节点收到浏览器桥契约和三阶段分工，按实际打开页面安排浮窗验证。蓝图、模块与整合共用平台的文件回执和降级交付规则。轻量文件工具与 `ctx.files` 均按原文件返回 `integrity.sha256/bytes/utf16Units`。同一文件读写摘要及字节数匹配即可交付，即使读取预览标记为脱敏。输入已提供但无法解析、含糊或无法求解时，当轮交付需求已约定的降级产物。必需输入完全缺失或需求明确要求先问时先澄清。[平台边界](../src/runtime/platform-boundaries.mts)

### 2.1 子节点：蓝图（blueprint）

蓝图按设计者额度发请求，未知模型为 8192 tokens。模块和专项咨询按模块额度、整合按评审额度，三者均回退至 4096。精确绑定官方 Vertex Hydrogen 时，四个阶段都使用画像的 65,536 tokens 上限，匹配的显式画像可覆盖此值。选用官方 OpenAI Terra 时，四个阶段按 128,000 tokens 的输出上限申请。实际请求受当轮剩余上下文约束。这些额度属于模型请求参数，投递给节点的 `designModelBudget` 记录轮次和退回计数。[架构角色与预算](../ARCHITECTURE.md#41-角色与预算)

截断时，架构失败记录保存 `requestedMaxOutputTokens` 和 `modelStopReason="length"`。可选的 `providerOutputTokens` 是该条回复的服务端输出总数，`reasoningTokens` 是其中的思考用量。模型画像摘要独立于检查点和原生会话绑定。一次跨版本回归用 `0404b9d9c081` 的编译代码和模拟 Vertex 回复生成蓝图停点。升级后，同一原生 Pi 会话的申请额度从 4096 变为 65,536，蓝图累计请求从一次增至两次，原检查点和会话的绑定哈希一致。[阶段派发与恢复测试](../test/architecture/architecture-design-integration.test.mts)

**输入（最全形态）**：

| 字段 | 类型 | 含义 | 示例 |
| --- | --- | --- | --- |
| `requirements[]` | `{id,text}` | 已确认正式需求 | `[{ id:"req-001", text:"单次最多 20 份合同…" }]` |
| `draft.taskSpec` | `TaskSpecV1` | 任务规格 | 见节点 1 |
| `deferredObligations[]`（存在时） | 冻结义务摘要 | `stage="development"` 要求蓝图选择研发路径。冲突反馈指出 `blueprint.global.profile` 和原义务位置 | `{requirementId:"verification_…",stage:"development",…}` |
| `platformSnapshot` | 平台快照 v4 | 公共工具、能力目录、验收适配器指南 | `platformHash:"9f86d081…0a08"` |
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

模块按业务职责提交组件和步骤，一份场景可承担多条主责需求。模块、完整候选及评审补丁按同一交付路径核对验收。无代码轻量方案只可显式填写 `{stage:"runtime",owner:"conversation",adapterId:"conversation"}`。研发或激活适配器冲突会指出该行的 `verification.adapterId`。选择 `page-resources` 还须有托管页面。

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
| `components[].id/purpose/necessity/inputs/outputs` | 组件 | 内部组件 | `{ id:"risk-classifier", purpose:"条款风险分级", necessity:"分级是交付标准", inputs:"条款文本", outputs:"{level:'高|中|低'}" }` |
| `steps[].id` | string | 步骤编号（局部唯一） | `"step-score"` |
| `steps[].componentId` | `StageReference` | 所属组件（跨模块用 `{moduleId,id}`） | `"risk-classifier"` 或 `{ moduleId:"contract-ingest", id:"step-parse" }` |
| `steps[].input` / `output` / `completion` | string | 步骤输入/输出/完成判据 | `"条款文本数组"` / `"分级结果数组"` / `"每条条款均有 level"` |
| `steps[].dependsOn[]` | `StageReference[]` | 步骤依赖（无环） | `[{ moduleId:"contract-ingest", id:"step-parse" }]` |
| `capabilities[].id/status/reason` | 能力声明 | status：`available`/`needs_connection`/`needs_development`/`unverified` | `{ id:"pdf-render", status:"available", reason:"平台公共材料工具已具备" }` |
| `failureHandling[].scenario/response` | 失败处理 | `{ scenario:"扫描件无文本层", response:"标记需 OCR，不入风险统计" }` | — |
| `decisions[].*` | 决策；模型可省略补充疑点，程序保存 `uncertainties:[]` | `{ id:"dec-01", problem:"分级规则", choice:"三级", alternatives:[{option:"五级",reason:"过细"}], reason:"用户只要高/中/低", evidenceIds:["ev-01"], uncertainties:[] }` | — |
| `coverage[].requirementId/componentIds/verification` | 规范覆盖或旧格式输入 | 新格式由明确组件关联生成，与主责编号相等，每条另有验收 | `{ requirementId:"req-003", componentIds:["risk-classifier"], verification:"对照冻结用例核对分级输出" }` |
| `acceptance[].*` | 验收场景 | `{ id:"acc-01", kind:"success", requirementIds:["req-003"], input:"含违约条款的样例合同", expected:"输出 level=高 的风险项", verification:{ stage:"development", owner:"generated-code", adapterId:"action" } }`；kind 另有 `missing_input`/`boundary`/`tool_failure` | — |
| `unknowns[].question/blocking/resolution` | 未知项 | `{ question:"扫描件占比未知", blocking:false, resolution:"运行期统计" }` | — |
| `platformClaims[]` | 平台声明 | 关联平台事实字段 | `[{ id:"claim-01", source:"runtimeCapabilities", path:"/tools/pdfRender", expected:true, decisionIds:["dec-01"], acceptanceIds:["acc-01"] }]` |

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
| `capabilities[]` | 能力 | 最终路径实际依赖 | `[{ id:"pdf-render", status:"available", reason:"…" }]` |
| `state` | 状态模式 | `{ mode:"task", reason:"每次任务独立" }` | — |
| `failureHandling[]` | 失败处理 | `{ scenario:"扫描件无文本层", response:"标记需 OCR" }` | — |
| `decisions[]` | 决策 | 各模块 decisions 合并，evidenceIds 引用记录层证据 | — |
| `coverage[]` | 需求覆盖 | 覆盖全部正式需求 | `{ requirementId:"req-003", componentIds:["m2-risk-classifier"], verification:… }` |
| `acceptance[]` | ≥3 项验收 | 必含 success/missing_input/boundary，用工具另含 tool_failure | `[{ id:"acc-01", kind:"success",… },{ id:"acc-02", kind:"missing_input",… },{ id:"acc-03", kind:"boundary",… },{ id:"acc-04", kind:"tool_failure",… }]` |
| `unknowns[]` | 未知项 | `{ question:"扫描件占比", blocking:false, resolution:"运行期统计" }` | — |
| `interaction` | 对象 | 沿用蓝图的交互交付 | `{ defaultEntry:"application", page:true, operations:true, inputs:…, results:…, persistentData:… }` |
| `connections[]` | 连接（0–40） | 本例为空 | `[]` |
| `execution` | 执行选择 | `{ language:"javascript", hosting:"managed", reason:"…" }` | — |
| `selectionBasis` | 选型依据 | `{ capacity:…, process:…, quality:…, requirementIds:[…], assumptions:[…] }` | — |
| `platformClaims[]` | 平台声明 | expected 与公开平台材料逐字相同 | `[{ id:"claim-01", source:"runtimeCapabilities", path:"/tools/pdfRender", expected:true, … }]` |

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

子组按 `assignment.ids` 提交自己负责的结果行。若某组对同一主题同时提交通过和阻塞意见，程序退回该组。当其他组的 `issues[].checkId` 指向主责组已通过的主题且 `blocking:true` 时，分派汇总将副本中对应的 `checks[].passed` 置为 `false`，`evidence` 列出来源组。逐组 JEV 从 `groups[*].parts` 的原稿取意见。主责组原判通过时，相关阻塞全部撤销则该项通过，保留任一条则未通过。[分组评审](../src/architecture/architecture-review-dispatch.mts) · [JEV 判定](../src/architecture/architecture-review-judgment.mts)

分组评审按 `sourceFingerprint`、`candidateHash` 和当前蓝图的 `pipelineId` 续接。新蓝图生成相同候选时，按本轮配置分派评审。旧分组结果和 JEV 判定留在原版本。[同候选跨蓝图回归](../test/architecture/architecture-design-integration.test.mts)

进入局部修订时，控制器核对原分组检查点的策略版本、候选、材料、分组、模型、逐条回执和完成摘要。与原评审一致的现行终判直接提供待改意见。原来源没有 JEV、未完成或使用旧策略时沿原修订复判流程，已有 `reviewRevisionJudgment` 时优先恢复它。分组修订可按需读取原 `deferredVerifications.json`，补丁合并后重新校验交付路径。[架构修订与恢复](../ARCHITECTURE.md#45-修订路径)

本机模拟一条 JEV 打回意见时，首次评审发出 1 次评分请求，进入原候选局部修订后累计仍为 1 次。[控制器定向回归](../test/architecture/architecture-design-integration.test.mts)

评审的 `modelBudget` 使用 `policy:"task_rejections"`、`limit:null` 和累计请求数 `used`。格式、类型、字段和数量错误连续三轮时暂停，即使每轮错在不同字段也累计。其他可诊断的正式提交退回按同因三次处理。读取工具另记纠正机会。中断恢复沿用原分项、会话和已用次数。

架构 JEV v5 的 `state.materials` 提供本条引用的来源、路径和原值，并补充相关组件、步骤、失败响应与验收。已提供正文的验收从 `acceptanceIndex` 去重，确认引文和待验证义务按需附带。两层的 `previousPolicy` 保存升级来源，已用请求次数和格式失败计数继续累计。

### 独立范围复核与局部修订

范围复核将 `contextHash,verdict,checks,restrictions` 提交给架构控制器。启用 JEV 或已有本次裁决检查点时，控制器逐条处理非 `preserved` 报告中的限制。

| 交接 | 字段与用途 |
| --- | --- |
| 控制器 → 范围 JEV | `requirement` 和与其关联的 `confirmedRequirementContext,deferredVerifications`。另有 `materials[{source,path,value}]` 中的候选引用原值、`design` 顶层选择、`platformBoundaries` 和单条 `objection`。 |
| JEV → 控制器 | `necessity,strictness` 两题有效评分换算为百分制。必要分 ≥75 且过严分 <50 为 `revise`，其余为 `pass`。每题独立预检 28,000 估算 tokens 与 64 KiB。 |
| 控制器 → 修订或交付 | 可选的 `fidelityJudgmentCheckpoint` v1 保存 `bindingHash,original,receipts,effective,hash`。回执按限制原序保存材料摘要、模型、每次请求计数、各响应及对应尝试序号、`transportFailures` 中的传输失败、格式失败数与评分。全部撤销时 `requirementFidelity.verdict=preserved`。有保留项时，仅生效限制的 `candidatePath` 进入修订。 |

普通制作共用三轮自动技术修订。每轮从已保存的 `needs_changes` 评审授权或 `scope_not_preserved` 生效限制建立下一版。修订后的候选重走完整程序检查、独立评审和范围复核。相同候选与原因重复、来源无效、需用户输入、不可行、证据不足、取消、连接失败或额度用尽时保留停点。模型会话与各责任节点的内容、格式退回独立累计。[范围裁决](../src/architecture/architecture-fidelity-judgment.mts) · [修订与恢复](../ARCHITECTURE.md#45-修订路径)

### 研发 JEV v6 逐条取材

每条研发阻断意见的 `state` 含以下字段。

| 字段 | 发送范围 |
| --- | --- |
| `caseIndex`、`actionIndex` | `caseIndex.cases` 和 `caseIndex.activationCases` 按各自原下标列出全部编号。动作列出 `index, id, entrypoint`，入口来自应用清单。 |
| `materials`、`broadReferences` | 精确路径携带可还原的原值，集合引用登记路径与行数。任务号和独占文件定位任务。用例正文限于引用、点名、直接激活检查指向的用例、实测失败，以及无明确用例时匹配本组分工的用例。动作正文限于引用、点名和这些用例所用动作。 |
| `requirements`、`deferredVerifications`、`confirmedRequirementContext` | 架构类意见携带全部确认需求与全部后移义务的阶段、问题、影响和责任。其他意见按义务号或关联需求投递。确认来源与引文按直接编号选取，摘录及省略行数带标记。 |
| `design.related`、`acceptanceIndex` | 所有意见按引用与点名保留设计原文和相关验收，每条均附全部验收的路径、编号与类型。间接组件和步骤各至多一项摘要。 |
| `programFacts`、`report`、`code` | 选中用例的准入事实、计划测量及对应报告结果。测量文本与输入的字节数、SHA-256 相同时合并并保留 UTF-16 长度，空数组计数及未测量的信封省略。代码取自冻结快照，带文件位置和指纹。 |
| `reviewerProbes` | 本组冻结快照的执行回执。每项含动作或文本入口、输入摘要、输入与输出的原始字节数、摘录、状态和原因。JEV 的输入和输出摘录分别最多 512 和 768 字节。仅可用实际可见的同一输入和输出作为反证。 |
| `reviewRound` | 代码评审的责任轮次、上一轮阻断与变更文件。规划为 `null`。较大轮次材料按本条意见摘录并标出原数量。 |

`repeatedValues` 以原位置指向本包中第一次出现的完全相同的值。例如 `plan/cases/17/mocks` 可以引用 `plan/cases/14/mocks`。测量路径以 `caseFacts/cases/` 开头。仅映射表中的位置使用 `null` 占位，原始计划、测量及引用位置均可核对。

新判定把本组探针和完整轮次材料的摘要纳入绑定。继续未完成的研发 v1–v5 时，控制器逐层重建历史材料哈希，完整来源存于 `previousPolicy`。已结算分项保留原回执，其余按 v6 逐题预检。[架构逐条取材](../src/architecture/architecture-judgment-materials.mts) · [研发逐条取材](../src/development/development-judgment-materials.mts)

架构和研发分组的普通 JEV 输入超过估算 28,000 tokens 或 64 KiB 时，逐题预检在发送前返回 `review_judgment_material_capacity`。服务商报告超限的 HTTP 400 保留 `providerReason=max_tokens_exceeded`。HTTP 回执保存 `httpStatus`、脱敏摘要或跳过原因，400 另附 `judgmentStateBytes` 与 `judgmentStateShape`。

等待响应头或正文连续 45 秒没有数据时，逐项评分至多再发送两次。每次发送前累计本条回执的 `attempts`。最终请求失败保存 `providerReason`、累计次数及可用的白名单 `code`、`modelTransport`。传输失败保留原报告与格式计数，用户取消立即结束。

| 节点 | 请求失败原因 | 待判位置 |
| --- | --- | --- |
| 架构分组评审 | `review_judgment_request`，分组外层通过 `causeReason` 保留 | `groupId`、`objection` |
| 架构范围裁决 | `fidelity_judgment_request` | `index`，从 0 起算的限制条目 |
| 研发评审 | `review_judgment_request` | `groupId`、`issueId` |

<a id="研发-jev-v5-逐条取材"></a>

#### 2026-12-04 规划复审的 14 条阻断意见

只读重放 `dev_a53537fe12084590990b866e5c3d6ffc` 的第二次分组规划评审。核对冻结计划及分组绑定，逐条重建 `state`，以生产预检计算三个单题信封，表中取 UTF-8 字节数及估算 tokens 的最大值。14 条均由必要性题取得最大值。v4 有 2 条超限，v5 的 42 处直接引用均能按原位置还原，14 条全部通过。当前复审的 5 条 v4 评分均通过原材料验签，已结束组的 2 条沿用原版本，未完成组的 3 条在内存升级后与原回执完全一致。

| 组 | 意见 | UTF-8 字节 | 估算 tokens |
| ---: | --- | ---: | ---: |
| 1 | `req_session_lifecycle` | 28,170 | 14,495 |
| 1 | `req_snapshot_support` | 30,208 | 15,510 |
| 4 | `precision_action_oracle` | 22,196 | 12,059 |
| 4 | `dense_html_boundary` | 27,858 | 14,959 |
| 4 | `guard_isolation_and_delivery` | 22,386 | 11,676 |
| 4 | `delivery_mock_unique_names` | 40,599 | 21,988 |
| 4 | `singularity_alternative` | 25,342 | 13,542 |
| 5 | `file_failure_mock_name_unsupported` | 35,321 | 18,870 |
| 6 | `g5_host_evidence_unavailable` | 29,571 | 15,714 |
| 7 | `iface_filename` | 43,348 | 23,555 |
| 7 | `iface_dense` | 31,349 | 16,699 |
| 7 | `iface_missing_action_cases` | 37,340 | 20,453 |
| 7 | `iface_snapshot` | 29,567 | 15,200 |
| 7 | `iface_host_audit` | 34,132 | 18,087 |

#### 历史材料对照

2026-12-01 用同一份合成输入对照旧版与新版组包，统计紧凑 JSON 的 `state` UTF-8 字节数。逐题预算检查另计问题本身。

| 合成争议 | 旧版字节数 | 新版字节数 |
| --- | ---: | ---: |
| 架构接口争议，含 24 组无关归档材料和一条 1,600 个整数的相关验收 | v4 · 95,902 | v5 · 19,303 |
| 研发代码争议，含大型无关架构决策、平台资料及位于文件中段的争议符号 | v2 · 366,832，触发原 128 KiB 本地上限 | v3 · 7,520 |

架构样本核对了未被意见引用的流程、异常反证和确认引文。研发样本核对了真实测试快照的代码位置、关联用例和对应的模拟执行报告。[架构样本](../test/architecture/architecture-review-judgment.test.mts) · [研发样本](../test/development/development.test.mts)

#### 研发 JEV v4 逐条取材

2026-12-04 离线核对研发记录 `dev_a53537fe12084590990b866e5c3d6ffc` 中 7 组已提交的 18 条规划阻断意见。按冻结计划重建评审与分组哈希、准入和用例测量，用同一套评分问题逐题计算紧凑 JSON 的 UTF-8 字节数与估算 tokens。v3 有 13/18 条通过预检，v4 为 18/18。每条保留全部 28 个用例索引，52 处直接引用均能还原原值或对应集合行数。`req_node_check_missing` 与 `INT-3` 均含 `sys_001` 及其需求原文。最大单题为 `INT-4` 的 41,481 字节、24,085 tokens，含 4 条完整用例。引用 6 条用例的 `INT-5` 为 40,681 字节、22,502 tokens。此次仅核对发送前材料。[取材与容量回归](../test/development/development-judgment-materials.test.mts) · [历史回执与恢复](../test/development/development.test.mts)

### JEV 中文材料预检校准

2026-12-01 离线核对 `jev-1.14.0`。实测列取每份成功回包的 `usage.input_tokens`。本地按原始 `state` 配上每一道单题，分别计算紧凑 JSON 的字节数和估算 token，表中列各次请求的单题最大值。历史四组共 17 份，按本机 `.neuma/test-runs/` 中同号的 `jev-input-*` 和 `jev-response-*` 配对。[预检公式与上限](../ARCHITECTURE.md#41-角色与预算)

| 样本 | 单题字节数 | 实测输入 token | 旧估算 | 新估算 |
| --- | ---: | ---: | ---: | ---: |
| 历史分组评审（4 份） | 33,890–35,615 | 15,200–15,867 | 26,537–27,975 | 18,325–19,231 |
| 历史阶段范围复核（2 份） | 36,626–36,772 | 16,206–16,308 | 29,050–29,121 | 19,684–19,798 |
| 历史二元判定（5 份） | 39,566–49,081 | 17,460–21,847 | 31,646–37,969 | 21,203–26,562 |
| 历史读取纠正后恢复（6 份） | 42,077–51,767 | 18,394–22,724 | 34,257–40,974 | 22,463–27,906 |
| v49 第 1 条 | 30,447 | 12,942 | 25,424 | 15,821 |
| v49 第 2 条 | 24,418 | 10,711 | 20,291 | 12,767 |
| v49 第 3 条 | 35,986 | 原预检拦截，无回包 | 30,035 | 18,677 |
| v46 超大请求 | 96,998 | HTTP 400，无用量 | 83,337 | 49,713 |

19 份成功回包的新估算均高于实测，单题最大值高出 19.2%–22.8%。v49 前两条重建材料的 `stateHash` 与原回执一致，第三条按新公式通过本地预检。v46 的 98,623 B 是含模型名和全部三题的完整请求，按现行单题口径重算时同时超过 token 和字节上限。

### 宿主绑定的评审材料

| 字段 | 类型 | 含义 | 示例 |
| --- | --- | --- | --- |
| `candidate` | `CandidateDraft` | 经过组装、整合和校验的候选，可读取 `candidate.json` 中的具体位置 | `/components` |
| `reviewEvidenceIndex.candidateSections` | 名称到 `{source,pointer}` 的目录 | 主评审和分组评审可直接选择设计稿中存在的项目 | `"能力清单": {"source":"candidate","pointer":"/capabilities"}` |
| `requirements[]` | `{id,text}` | 正式需求清单 | `[{ id:"req-001", … }]` |
| `evidence[]` | `EvidenceItem` | 证据目录（decisions 引用） | `[{ id:"ev-01", … }]` |
| `platformSnapshot` | 平台快照 v4 | 能力目录与适配器指南 | `platformHash:"9f86d081…0a08"` |
| `acceptanceAdapterGuide` | 指南 | 九类适配器能力边界 | — |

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

> 研发从已通过的架构生成交付包 `DevelopmentPackage`。记录、工作区、快照和会话分别保存在 `.neuma/agents/<id>/development/` 下的 `records/`、`workspaces/<runId>/`、`snapshots/`、`sessions/`。记录通过 `architectureRef` 绑定架构，通过 `planHash`、代码快照和验收台账绑定交付对象。

当前 `retryPolicy` 按责任任务累计内容退回，默认第 5 次停止。格式错误先向原会话反馈，再给 3 次实际纠正机会。`planning.turns` 和任务的 `turns` 是累计用量。旧预算和退回回执保存在记录中，恢复沿用已用次数。首次提交前保留本轮读取和编辑。研发角色及研发 v4 修复组重试时，首包之后只投递最近一次已配齐工具结果的提交及后续消息。正常文本结束后收到续交提醒时，保留该回复及后续提醒。原会话保留签名消息和历次回执，旧计划和会话可按需查取。[研发计数](../src/development/development-policy.mts) · [会话恢复测试](../test/development/development-session-recovery.test.mts)

研发角色遇到模型无响应超时时，控制器保存 `diagnostic.reason="api_idle_timeout"`。`diagnostic.phase` 标明研发阶段（如 `planning`），`diagnostic.modelTransport.phase` 标明超时发生在取凭据、等响应头或等正文。重连成功会清除临时连接错误，`diagnostic.retries` 保留实际重试次数。没有 `modelTransport` 的旧记录可按原样读取。[传输字段与计时口径](../ARCHITECTURE.md#41-角色与预算)

规划、任务及整体验收进入分组修复时，研发控制器从冻结计划生成问题的 `owner` 和 `afterOwners`。调度器将上游归属转换为 `groups[].dependsOn` 的组编号。互等的归属按所含任务的首末拓扑序及归属名定序，跨分量依赖沿用原方向。检测到环路时，控制器保存 `diagnostic.reason="repair_dependency_cycle"`、`cycleGroups` 和 `waitingEdges`。例如 `{groupId:"repair_3",dependsOn:"repair_4"}` 表示第 3 组等待第 4 组。仅被环路阻塞的下游不计入 `cycleGroups`。

规划评审用 `candidatePaths` 指向已有字段。例如问题指向 `/cases/4` 时，新修复组收到的 `repairAssignment.allowedPaths` 包含 `/cases/4` 和 `/cases/-`。任务项问题同样可补研发用例。问题指向激活检查或激活用例的子路径，且计划已有激活用例数组时，组内可用 `/activationCases/-`。末尾位置没有原文，`preparedContext.baseFields` 只内联已有字段，`materialReady` 核对这些字段及必要材料。同一份 `submit_repair_patch.updates` 可包含多条相同的末尾路径，每条的 `value` 是一个完整用例，按顺序追加。两个组的追加授权重叠时分波执行。

继续旧研发批次时，问题沿用封存的路径授权。若未启动组之间存在环路且仅依赖关系需要修正，`repairBatches[key].checkpoint.previousSchedule` 保存原封印检查点。调度器在派发前保存新依赖，并完整保留已启动组的原问题、会话、结果和计数。[研发层设计](development-layer-design.md) · [控制器诊断测试](../test/development/development-recovery-routing.test.mts)

### 4.1 阶段节点：intake 接收设计

**输入（最全形态）** `PassedDevelopmentArchitecture`：`agentId:"agent-7c9e"`、`version:3`、`candidateHash:"9f86d081…0a08"`、`requirements:[…]`、`design`（含 `execution:{language:"javascript",hosting:"managed"}`、`acceptance:[…]`）、`deferredVerifications`（需求阶段保留义务）、平台快照。
**输出**：status=`"running"`、phase=`"intake"` 的研发记录 + 独立工作区 `workspaces/<runId>/`。

### 4.2 阶段节点：planning 规划

**输入**包括冻结架构、正式需求和已有的历史规划失败参考。已批准托管页面时，规划、用例组、开发与评审在系统提示中直接收到同一份 `window.neuma` 签名、回执、信封限额和验证分工。规划将资源与共享逻辑交给 `page-resources`，纯页面可用空动作数组。分组规划者收到 `caseAssignments`、本组任务与验收、当前接口及已有的 `testFixtureLimits`、`jsonValueSchemaGuide`、`testFixtureSchema`。`fullDesign`、`fullRequirements`、`acceptanceAdapterGuide` 通过 `read_development_context` 按需分页。

`caseAssignments.rows` 指定任务、验收和必须实际执行的动作。新组的 `capacity` 按最低覆盖量分配，最低 1、2、3、4、5 项分别最多 3、4、6、8、10 例，6 项及以上最多 12 例。全部组共用 200 例。`expandedBytes`、`materialBytes` 是按实际容量计算的份额。必要边界可使用计划余量，分组材料总限 8 MiB，夹具展开与文本工作量各限 16 MiB。已派发的旧组沿原份额恢复。

分组工具同时接收原生 JSON 数组 `cases` 和 `activationCases`，空的一项填 `[]`。每验收点通常 1～2 例，每例通常 2～6 条关键断言。普通样本用简短字面量，明确检验长度或体积的边界用夹具生成大文本。评审核对核心正常、必要异常和安全边界的证据。

`submit_development_plan_part` 返回的用例诊断最多 12 项。`path` 定位到 `plan.cases[i]`、`plan.activationCases[i]` 的字段或 `caseAssignments.rows[i]` 的缺项，单例封存文件超过 2 MiB 时指向对应的用例下标，超出累计字节额度时指向 `caseAssignments` 相应额度字段。误传坏 JSON 容器文本时，`remedy` 先指明所需的原生数组或对象，`location` 给出零基字符偏移及一基行列，不附材料原值。例如 `plan.cases[0].input.fixture.fields.html.items[1]` 可定位到 `concat` 收到了数组。
开发自测触发仲裁时，规划接收 `caseRevision` 中的原用例、失败差异、原计划与代码哈希、报告编号、连续次数、相关代码摘录和已有的研发说明。可读取同一快照的代码文件及 `caseResult` 原始结果。规划通过 `submit_case_arbitration` 返回 `kind,reason,guidance,updates`。例如用例订正可提交 `{"kind":"case","reason":"补齐默认字段增加 29 字节","guidance":"","updates":[{"path":"/assertions/0/expectedJson","value":"16413"}]}`。路径相对于这一条原用例。独立计划评审核对订正依据、原需求和覆盖标准。该评审的 `subjectVersion=3`，`caseRevisionHash` 绑定订正证据。通过后控制器保存新计划哈希，保留旧稿和评审记录。

**输出（最全形态）** `DevelopmentPlan`（`src/contracts/development.d.mts:33`）：

| 字段 | 类型 | 含义 | 示例 |
| --- | --- | --- | --- |
| `schemaVersion` | `2 \| 3` | 计划版本（旧 v1 无此字段，runtime 固定 `node-json`） | `3` |
| `runtime` | 枚举 | `node-json` / `node-action` / `managed-service` | `"managed-service"` |
| `summary` | string | 计划摘要 | `"三个任务：解析、分析、报告"` |
| `entrypoint` | string | 入口 | `"src/main.js"` |
| `tasks[].id/title/description` | 任务 | 编号/标题/描述 | `{ id:"task-2", title:"条款风险分析", description:"实现分级器" }` |
| `tasks[].requirementIds[]` / `acceptanceIds[]` | 引用 | 覆盖需求 / 验收项 | `["req-003"]` / `["acc-01"]` |
| `tasks[].dependsOn[]` / `files[]` | 依赖/文件 | 前置任务 / 涉及文件 | `["task-1"]` / `["src/classify.js"]` |
| `cases[].id` | string | 全局唯一用例编号（研发+激活共 ≤200） | `"case-cls-001"` |
| `cases[].taskId/acceptanceId` | 引用 | 所属任务/验收项 | `"task-2"` / `"acc-01"` |
| `cases[].kind` | 枚举 | `action`（真实动作）/ `node-check`（只读检查）/ `input-rejection`（输入拒绝） | `"action"` |
| `cases[].input` | `TestJson` | JSON 字符串或 `{fixture:FixtureNode}` 声明式夹具 | `'{"contractId":"CT-0001","clauses":["乙方逾期每日千分之五违约金"]}'` |
| `cases[].assertions[]` | `{path,expectedJson}` | 输出断言 | `[{ path:"/risks/0/level", expectedJson:"\"高\"" }]` |
| `cases[].actionId` / `entrypoint` / `inputTarget` | 定位 | 动作 / node-check 入口 / 拒绝目标（`action-value`/`task-envelope`） | `"analyze_contract"` |
| `cases[].mocks[]` | 能力替身 | `{capability,argsJson,resultJson}`，回执只填业务或验收用到的字段 | `[{"capability":"files.write","argsJson":"{\"file\":\"report.txt\",\"content\":\"OK\"}","resultJson":"{\"saved\":true}"}]` |
| `cases[].materialChecks[]` | 材料度量 | `{source:"input",pointer,measure,encoding?,expected}` | `[{"source":"input","pointer":"/clauses/0","measure":"utf8-bytes","encoding":"text","expected":39}]` |
| `activationChecks[]` | 启用前检查 | `{acceptanceId,executionScope:"isolated"\|"shared",caseIds[]}` | `[{ acceptanceId:"acc-host-01", executionScope:"isolated", caseIds:["case-act-001"] }]` |
| `application.page.browserChecks[]` | 可选的候选页面交互，依次执行 | `{"kind":"assert-visible","selector":"#chart"}` |
| `activationCases[]` | 启用前专用用例 | 绑定 host-business 验收，不计研发覆盖 | `[{ id:"case-act-001", acceptanceId:"acc-host-01", input:…, assertions:… }]` |
| `application` | `DevelopmentApplication` | 应用清单（见节点 6） | `{ protocolVersion:3, runtime:"managed-service", entrypoint:"src/main.js", page:{…}, actions:[…], stateVersion:1, evidenceIds:["ev-01"], service:{…} }` |

规划材料目录（v2/v3）：`index.json`（`PlanIndex:{caseFiles:["cases-batch-1.json"],activationCaseFiles:["activation-batch-1.json"]}`）+ 用例批次文件；冻结快照 `PlanningSnapshot:{agentId,runId,path,hash,files[],indexPath}`。计划经独立评审 `DevelopmentReview`：`{subjectHash:"9f86d081…0a08", verdict:"pass", summary:"覆盖完整", issues:[{id,blocking,kind:"plan",description,remedy}]}`（verdict：`pass`/`revise`/`blocked`；issue kind：`code`/`plan`/`architecture`/`environment`）。

### 4.3 阶段节点：implementing 开发（每任务一个会话）

**输入**：当前任务（按依赖选择）+ 精确文件授权 + 上游交接。
**输出（最全形态）**：

| 字段 | 类型 | 含义 | 示例 |
| --- | --- | --- | --- |
| `TaskProgress.status` | string | 任务状态 | `"passed"` |
| `TaskProgress.attempts/repairs/turns` | int | 已发生的尝试、修复和模型轮次，内容退回另记在 `retryPolicy` | `1` / `0` / `6` |
| `TaskProgress.taskHash` / `verifiedCodeHash` | sha256 | 任务/已验证代码哈希 | `"9f86d081…0a08"` |
| `TaskProgress.nextAction` / `summary` | string | 下一步 / 摘要 | `"等待验收"` / `"分级器已实现并自测"` |
| `handoffs[].summary/changedFiles/knownIssues/nextAction/continue` | `DevelopmentWork` 交接（`development.d.mts:39`） | 给下一任务的接口与未决问题 | `{ summary:"分级器完成", changedFiles:["src/classify.js"], knownIssues:["长合同截断待观察"], nextAction:"接入报告组装", continue:true }` |
| `handoffs[].caseObjection` / `selfTestReportId` | 可选异议与程序绑定的自测报告 | 开发引用本任务最新自测中的失败用例并说明依据 | `{"caseId":"snapshot_defaults","reason":"补齐的两个字段应计入总字节数"}` |
| `snapshot` | `DevelopmentSnapshot` | 代码快照 files 清单 | `[{ path:"src/classify.js", hash:"9f86d081…0a08", … }]` |

#### 自测失败与规划仲裁

控制器按任务和冻结计划检查自测报告。签名取用例编号、错误类别及实际不符的断言值，忽略时刻、日志和代码版本。同一签名连续三次出现，当前开发轮立即结束。开发也可在首次失败后随交接提交异议。两种情况都由规划裁决，每任务最多两次，先保存占额再调用模型。

规划判为代码问题时，原任务收到 `caseGuidance` 的用例编号、报告编号、依据和修复指引。交接时如尚未复测，控制器执行冻结自测。原计数继续累计，再次卡在已指引的同一失败时任务结束为失败。用例订正进入完整计划校验和独立计划评审，拒绝的候选及意见保存在 `planAttempts`。通过后，用例所属任务、依赖它的任务及本次中断的任务重新验收。自测和仲裁均保留原报告。

从原研发记录继续时，控制器按已运行的用例归属和此前通过的任务测试识别未标任务编号的旧自测。普通规划的退回上限继续有效，已卡死的用例可用本任务的仲裁额度单独核对。`caseArbitrations` 保存每次裁决、来源报告和评审后的候选哈希。使用文件封存的计划另记进入仲裁时的材料哈希 `previousArtifactHash` 和通过后的 `approvedArtifactHash`。

### 4.4 阶段节点：verifying 验收

**输入**：固定代码快照 + 冻结用例（任务回归；全部完成后整体验收）。

| 代码评审交接 | 字段与用途 |
| --- | --- |
| 控制器 → 单组或分组评审 | 同一 `task:<id>` 或 `integration` 的第二轮起投递 `reviewRound:{round,isReReview,priorBlockingIssues,changedFiles}`。上一轮阻断保留 `id,kind,taskIds,files,description,remedy`。按路径排序的增删改清单来自两份快照文件哈希，空数组表示没有变化，`null` 表示缺少可比元数据。 |
| 评审 → 隔离验证器 | `probe_action({actionId,input})` 探测已声明的 Node 动作或受管服务，旧 node-json 使用 `probe_action({input:"文本"})`。限 16 KiB UTF-8，分组 3 次、单组 6 次，只使用空替身、独立临时范围和冻结入口。 |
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

### 4.5 阶段节点：packaging 打包

**输入**：`verifiedSnapshot` + `AcceptanceLedger` + 应用清单。
**输出（最全形态）** `DevelopmentPackage`（`development-controller-types.mts:36`）：

| 字段 | 类型 | 含义 | 示例 |
| --- | --- | --- | --- |
| `id` / `buildId` | string | 交付包 / 构建 ID | `"pkg-31"` / `"bld-77"` |
| `architectureRef` | 引用 | `{version:3, candidateHash:"9f86d081…0a08"}` | — |
| `codeHash` / `planHash` | sha256 | 代码 / 计划哈希 | `"9f86d081…0a08"` |
| `entrypoint` / `runtime` | 执行入口/协议 | `"src/main.js"` / `"managed-service"` | — |
| `snapshot` | 快照 | 交付代码快照 | `files:[…]` |
| `application` | `ApplicationManifest` | 应用清单（见节点 6） | — |
| `verificationId` | string | 验收报告引用 | `"rpt-15"` |
| `acceptanceLedger` | 台账 | 随包冻结 | 见 4.4 |
| `deliveries[].status/failureReportId` | 交付历史 | 状态 / 失败报告 | `"delivered"` / 无 |

---

## 六、节点 5：激活（运行层核验切换）

> 收：交付包 + 激活检查证据（含 `host-business` 真实执行）→ 出：`AgentDefinition`（mode=designed）。持久化：`definition.json`。缺证据或失败阻止激活；回退与架构可用状态共同撤销。

### 候选页面浏览器验收

有 `application.page` 的交付在正式切换和手动回退前运行 `host-browser`。控制器以研发批次、交付包、计划和代码摘要绑定候选快照。两台短生命周期的回环服务分别提供验证宿主和经 SHA-256 复核的资源。宿主通过 `sandbox="allow-scripts"` 的跨源 iframe 接收 `document.ready`，经正式页面桥读取该候选的状态。动作经正式应用 HTTP 路由和隔离执行器运行。验证中的任务、草稿、业务状态和文件写入临时目录。

每个页面都要出现有布局盒的主内容，隐藏属性与实际显示须一致。页面异常、控制台错误、请求失败或 HTTP 400 及以上响应都会拦住候选。计划可以在 `application.page.browserChecks` 依次声明 CSS 选择器的 `wait-visible`、`click`、`fill`、`range`、`assert-visible`、`assert-hidden`、`assert-text` 和 `assert-changed`。`action` 使用 `actionId` 和 `input` 通过页面桥提交并等待动作完成。例如：

```json
[{"kind":"range","selector":"#period","value":6},{"kind":"assert-changed","selector":"#chart"}]
```

`assert-text` 等待可见元素的文本包含 `value`。`assert-changed` 比较该元素在整组操作开始前后的渲染截图。旧页面省略该数组时仍运行通用检查。无页面交付沿原路径激活。

运行层把结果交回 `runtimeCheck`，研发控制器同步到 `deliveries[].runtimeCheck`。其中 `deliveryId`、`packageId`、`deliveryVersion`、`architectureRef`、`planHash`、`codeHash` 标明对象，`evidenceId` 和 `reportPath` 指向智能体数据目录下的 `development/verification/browser_<UUID>.json`。报告记录浏览器名称、路径、探活来源及跳过项、耗时、分项结果、四类错误、截图位置和中文原因。页面可截图时，失败 PNG 与报告同目录。缺少浏览器时记录探活原因和无法截图的原因。

主工作台和自测工具通过智能体详情或研发查询读取同一个浏览器回执摘要。对于 `host-browser`，`development.runtimeCheck` 包含 `adapterId`、`deliveryId`、`deliveryVersion`、`codeHash`、`status`、`evidenceId`、`browserVerified` 与 `summary`。隔离旅程将证据编号与当前活动版本交叉核对，并在移除临时目录前保存对应报告。历史记录只展示实际保存的字段。

离线回放使用样本中的模型 HTTP 响应重新制作候选页面。上线前浏览器验收在本次候选上执行，生成新的 `evidenceId`、验收报告和可取得的失败截图。[录制与回放](npm-installation.md#完整桌面用户旅程)

通过的页面交付在 `application/deliveries.json` 登记 `browserVerified: true`、`browser` 和 `browserEvidenceId`。验收失败时本次交付为 `blocked`，报告为 `browserVerified: false`，线上指针仍指向原版本。研发的 Node 自测仍记录 `browserVerified: false`。历史台账按原样读取。

### 输入（最全形态）

| 字段 | 类型 | 含义 | 示例 |
| --- | --- | --- | --- |
| `package` | `DevelopmentPackage` | 待激活交付包 | 见 4.5 |
| `activationChecks[]` | 冻结检查 | 引用研发/专用用例 | `[{ acceptanceId:"acc-host-01", caseIds:["case-act-001"] }]` |
| `activationEvidence` | 证据 | 真实隔离环境执行结果（非替身） | `{ kind:"host-integration", caseIds:["case-act-001"], status:"passed" }` |

### 输出（最全形态）`AgentDefinition`（`src/agents/prototype-port.mts:18`）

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

---

## 七、节点 6：运行交付（`src/applications/`、`src/services/`）

用户打开已交付页面后，`runtime/conversation` 观察实际对话与当前选择是否一致，以及滑块等控件的操作手感。

> 收：任务请求 `ApplicationTaskInput` → 出：`ApplicationTask`（result + artifacts）。符合上述无代码轻量条件的助手直接生成工作指令，随后进入工作对话。

### 输入（最全形态）`ApplicationTaskInput`（`src/contracts/application.d.mts:23`）

| 字段 | 类型 | 含义 | 示例 |
| --- | --- | --- | --- |
| `actionId` | string | 要执行的动作 | `"analyze_contract"` |
| `input` | 任意 JSON（动作输入 ≤128 KiB，受管 1 MiB） | 动作输入（按 inputSchema 校验） | `{ contractId:"CT-0001", clauses:["乙方逾期每日千分之五违约金"] }` |
| `mutationId` | string | 幂等标识（同 id 不同输入被拒） | `"mut-5521"` |
| `deliveryVersion` | string | 绑定的交付版本 | `"dlv-9"` |
| `source` | `{scope,kind?}` | 来源（私聊/群/API/MCP） | `{ scope:"conversation", kind:"chat" }` |

### 输出（最全形态）`ApplicationTask`（`src/contracts/application.d.mts:29`）

| 字段 | 类型 | 含义 | 示例 |
| --- | --- | --- | --- |
| `id` / `agentId` / `sequence` | 标识 | 任务 ID / 智能体 / 序号 | `"task-9f21"` / `"agent-7c9e"` / `12` |
| `status` | 状态机 | `queued`→`running`→（`waiting_input`/`needs_review`）→终态 `completed`/`failed`/`cancelled`/`interrupted` | `"completed"` |
| `requestHash` | sha256 | 请求哈希 | `"9f86d081…0a08"` |
| `progress` / `result` | 进度/结果 | 执行进度与动作结果 | `result:{ risks:[{clause:"…",level:"高"}] }` |
| `artifacts[]` | 产物 | `{path,snapshotId,name,size,sha256}`（不可变快照） | `[{ path:"reports/CT-0001.html", snapshotId:"snap-3", name:"风险清单", size:20480, sha256:"9f86d081…0a08" }]` |
| `events[]` | 事件 | `{type,seq,at,taskId}` | `[{ type:"completed", seq:5, at:"2026-10-25T09:30:00.000Z", taskId:"task-9f21" }]` |
| `pendingResume?`（任务存档） | `{waitKey,mutationId,input?,resolution?}` | 排队时与回执一起保存。恢复时只向匹配的等待步骤或执行尝试提供已接受的内容 | `input:"已核对"` |
| `allowNetwork?` / `workflowId?` / `resumeReceipts?` / `error?` / `finishedAt?` | 其他 | 联网授权 / 流程 / 恢复回执 / 错误 / 完成时间 | `finishedAt:"2026-10-25T09:30:12.000Z"` |

运行配置结构（激活时随清单交付）：

- `ApplicationManifest`（`application.d.mts:18`）：`{ protocolVersion:3, runtime:"managed-service", entrypoint:"src/main.js", page:{ entrypoint:"index.html", resources:[{path:"index.html",sha256:"9f86d081…0a08"}] }, actions:[{ id:"analyze_contract", title:"审查合同", inputSchema:{type:"object",…}, outputSchema:{type:"object",…}, connectionIds:[] }], stateVersion:1, evidenceIds:["ev-01"], service:{…} }`。
- `ServiceManifest`（`service.d.mts:9`）：`{ schemaVersion:1, language:"javascript", host:"managed", entrypoint:"src/main.js", operations:[{ id:"analyze_contract", title:"审查合同", inputSchema:…, outputSchema:…, idempotent:false, visibility:"public" }], dependencies:{ packages:[{ name:"pdf-parse", version:"1.1.1", url:"…", sha256:"9f86d081…0a08", filename:"pdf-parse-1.1.1.tgz" }] }, resources:{ timeoutMs:600000, memoryMiB:512, scratchMiB:256, logBytes:1048576 }, capabilities:["pdf-render"], dataVersion:1, workflow:{ schemaVersion:1, entryActionId:"analyze_contract", steps:[{ id:"s1", actionId:"analyze_contract", dependsOn:[], idempotent:false, maxRetries:1 }], outputs:["risks"] } }`。
- `ApplicationState`：`{ state:{…}, version:3, stateVersion:1 }`（写入带 `expectedVersion` 乐观锁）。
- `activeRuntime`（`agent-prototype.mts:321`）：`{ architecture, development, application }`，仅定义已批准且 `delivery:"ready"` 时非空。

---

## 八、速查：节点 → 输入 → 输出 → 存哪里

| 节点 | 输入 | 输出 | 持久化 |
| --- | --- | --- | --- |
| 1 需求澄清与确认 | 本轮原话、草稿、有效证据 → 业务追问或当轮技术预评估 | 原草稿和待选范围，或通过后明确确认的 `RequirementReceipt` | 主会话的 `consultation`；确认后写 `requirements.json` |
| 构建入口 | 已确认需求 + 活动定义 + 最新架构的冻结义务与验收 | 可直接复用的原版本，或交架构处理的构建请求 | `definition.json`、`architecture.json` |
| 2.1 蓝图 | requirements + taskSpec + 冻结验证义务（如有） + 平台快照 + 预算 | `ArchitectureBlueprint` | `architecture.json`→checkpoint.blueprint |
| 2.2 模块（最多同时 3 个） | assignment + blueprint + dependencyInterfaces + requirements | `ArchitectureModule` | →checkpoint.modules[] |
| 2.3 程序组装 | blueprint + modules | 基底候选及冲突清单 | 交整合节点，以 baseHash 绑定 |
| 2.4 整合 | baseCandidate + baseHash + conflicts + policy | 单处或批量补丁，通过校验后形成候选 | →checkpoint.integration |
| 3 独立评审 | CandidateDraft + requirements + evidence + 平台 | `ArchitectureReview`，当前已完成分组判定可供同一候选修订 | →review/attempts，配置 JEV 时另存 reviewJudgmentCheckpoint |
| 3 范围复核 | 同候选的主评审、原需求、平台与范围报告 | 生效范围结论，具体阻塞位置交局部修订 | →requirementFidelity，可选 fidelityJudgmentCheckpoint |
| 4.1 intake | PassedDevelopmentArchitecture | running/intake 记录 + 工作区 | development/records/ |
| 4.2 planning | 冻结架构、需求、托管页面桥契约（有页面时），分组另带本组容量、字节份额和夹具规则 | `DevelopmentPlan` + 规划材料 + 计划评审 | workspaces/<runId>/planning/ |
| 4.2 规划分组修复 | 评审问题、本组授权路径、基底摘要 | 原位替换或数组末尾追加，合并后校验计划 | 研发记录的 `repairBatches` |
| 4.3 implementing | 任务、授权、当前需求和最近完整评审的阻断 | `TaskProgress` + `DevelopmentWork` + 快照 | development/ 各目录 |
| 4.3 自测转规划 | `caseRevision`、原报告、代码快照和可选异议 | 代码指引或单例订正，独立计划评审通过后重验 | `reports,caseArbitrations,planAttempts,reviews` |
| 4.4 verifying | 固定快照、冻结用例，代码复审另收 `reviewRound` | 正式测试、独立评审及适用的验收台账 | 研发记录的 `reports,reviews,reviewProbes,reviewJudgments,acceptanceLedger` |
| 4.5 packaging | verifiedSnapshot + 台账 + 清单 | `DevelopmentPackage` + deliveries | 研发记录 |
| 5 激活 | package、activationChecks，含页面时加清单摘要与 host-browser 实证 | 通过后切换定义，失败返回 blocked 和 runtimeCheck，研发查询公开同版浏览器实证编号 | definition.json、development/verification/ |
| 6 运行交付 | `ApplicationTaskInput` | `ApplicationTask`（result + artifacts） | 任务存储（`TaskRecord`） |

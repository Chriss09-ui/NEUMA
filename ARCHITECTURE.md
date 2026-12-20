# NEUMA 架构与源码导航

<a id="1-总览"></a>
## 项目概览

NEUMA 在本机把反复要做的工作变成可复用的助手。[桌面工作台](public/app.ts)负责交互和展示，[服务端](src/server.mts)接收请求并协调各模块，跨模块类型见 [src/contracts/](src/contracts/)。

| 阶段 | 主要职责 | 排查要点 |
| --- | --- | --- |
| 确认需求 | `src/main/` 管理主对话和草稿，`src/requirements/` 负责澄清与预评估。 | 用户确认已展示的当前版本后先保存，再提交制作。按原请求核对操作回执，区分“已保存待核对”和“已提交”。 |
| 制作助手 | `src/architecture/` 负责设计和独立评审。通过后可直接生成工作指令，需要开发或研发验证的方案交给 `src/development/`。 | `src/verification/` 负责验收，`src/agents/` 负责版本切换。旧版仍能打开时，也要核对新版本的验收结果。 |
| 使用和迭代 | 已交付的助手可用于私聊、群组和应用页面。修改需求回到主对话。 | 迭代对话按助手身份复用，与助手私聊历史分开保存。 |

## 按问题找源码

### 工作台与任务

| 要改的功能 | 先看实现 | 对应测试 |
| --- | --- | --- |
| 工作台确认框、删除提示与键盘焦点 | [确认逻辑](public/confirm-dialog.ts) · [页面结构](public/index.html) · [共享样式](public/style.css) · [技能回收预览](public/skills.ts) | [键盘与实际提交](test/ui/browser-page.test.mts) · [对话删除](test/collaboration/collaboration-ui.test.mts) · [项目移除](test/projects/projects-ui.test.mts) |
| 主对话历史、请求拦截、消息显示与后台提交制作 | [主助理控制器](src/main/main-agent.mts) · [后台请求与回执](public/collaboration-api.ts) · [主对话页面](public/main-agent.ts) | [主对话与制作交接](test/collaboration/main-agent.test.mts) · [消息渲染](test/collaboration/collaboration-ui.test.mts) |
| “让 NEUMA 迭代”如何打开原对话，长期偏好与正式需求变更怎样区分 | [打开迭代对话](public/main-agent.ts) · [按助手复用会话](src/main/main-store.mts) · [偏好分流](src/main/requirement-routing.mts) · [需求版本核对](src/main/main-requirements.mts) · [正文与返需选择的差异](src/main/main-requirement-changes.mts) | [对话恢复与偏好](test/collaboration/main-agent.test.mts) · [迭代草稿与确认](test/collaboration/main-requirements.test.mts) · [跨对话确认冲突](test/collaboration/main-context-integration.test.mts) |
| 需求答疑、选项采纳、系统核实进度与需求确认 | [答复与建议记录](src/requirements/dialogue.mts) · [独立需求会话](src/requirements/requirement-sessions.mts) · [需求状态机](src/requirements/core.mts) · [回答与采纳判断](src/requirements/answer-review.mts) · [资料提供方式与旧回答恢复](src/requirements/input-methods.mts) · [逐项回答状态](src/requirements/answer-state.mts) · [要求与依据合并](src/requirements/task-spec.mts) · [候选与独立复核](src/requirements/providers.mts) · [预评估校验](src/requirements/consultation.mts) · [主对话交接](src/main/main-requirements.mts) · [需求面板](public/main-context.ts) | [回答与追问](test/requirements/core.test.mts) · [预评估](test/requirements/requirement-consultation.test.mts) · [系统续查](test/requirements/requirement-system-resume.test.mts) · [需求交接](test/collaboration/main-requirements.test.mts) · [独立会话](test/requirements/requirement-sessions.test.mts) |
| 对话结果怎样传给托管页面，哪些路径需要保留任务记录 | [页面桥](public/application-frame-bridge.ts) · [实例与事件](public/application-context.ts) · [对话动作](src/applications/application-service.mts) · [需求层宿主事实](src/agents/requirement-verification.mts) | [当轮实例绑定](test/applications/application-service.test.mts) · [宿主事实核实](test/requirements/requirement-verification.test.mts) |
| 桌面浏览器探活、跨源页面错误与 SVG 可见性 | [候选选择](src/verification/browser-discovery.mts) · [进程与超时](src/verification/browser-session.mts) · [页面执行与报告](src/verification/browser-page.mts) · [排队与隔离](src/verification/browser-queue.mts) · [渲染检查](src/verification/browser-visibility.mts) | [选择与缓存](test/build/browser-selection.test.mts) · [真实页面回归](test/ui/browser-page.test.mts) · [浏览器夹具](test/helpers/browser.mts) |
| 从主聊创建到上线页面的完整桌面旅程、实盘只读观察 | [旅程 CLI](test/journey/cli.mts) · [场景与参数](test/journey/scenario.mts) · [临时服务](test/journey/workspace.mts) · [桌面操作](test/journey/desktop.mts) · [只读查询](test/journey/observe.mts) · [白话报告](test/journey/report.mts) | [场景、诊断与清理](test/journey/contract.test.mts) · [成功、拦截与观察](test/journey/desktop.test.mts) |
| 真实模型请求怎样录制、脱敏，怎样定位离线回放漂移 | [样本 v1](test/journey/cassette.mts) · [HTTP 录制与回放](test/journey/cassette-server.mts) · [脱敏与请求绑定](test/journey/cassette-privacy.mts) · [SSE 事件](test/journey/cassette-events.mts) | [传输、泄漏与漂移](test/journey/cassette.test.mts) · [换目录回放及候选拦截](test/journey/cassette-browser.test.mts) |
| 候选托管页面怎样验收、为何拦住激活 | [规划检查契约](src/applications/browser-check-contract.mts) · [候选回环宿主](src/verification/activation-browser-host.mts) · [隔离助手对话](src/verification/activation-assistant-turn.mts) · [浏览器验收与报告](src/verification/activation-browser-verification.mts) · [页面与交互检查](src/verification/browser-page-checks.mts) · [手势与测量](src/verification/browser-gestures.mts) · [截图复核](src/verification/activation-visual-review.mts) · [版本切换](src/agents/agent-prototype.mts) | [激活台账与旧版本](test/applications/activation-browser-integration.test.mts) · [真实放行与拦截](test/applications/activation-browser.test.mts) |
| 助手列表、设置与私聊 | [助手列表](public/agents.ts) · [设置面板](public/agent-details.ts) · [私聊历史](public/agent-conversations.ts) | [助手界面](test/agents/agents-ui.test.mts) · [私聊历史](test/agents/agent-conversations.test.mts) |
| 私聊框选引用、流程图追问和消息恢复 | [选区和引用条](public/chat-quote-view.ts) · [引用校验与组装](public/chat-quotes.ts) · [发送与重试](public/agents.ts) · [模型历史](public/agent-runtime.ts) · [对话存储](src/agents/agent-library.mts) | [引用与页面交互](test/ui/browser-page.test.mts) · [上下文](test/agents/agent-runtime.test.mts) · [对话兼容](test/agents/agent-library.test.mts) |
| 私聊流程图、节点讲解与图片导出 | [绘图工具](src/agents/flowchart-tool.mts) · [数据校验](public/flowchart-data.ts) · [自动布局](public/flowchart-layout.ts) · [图形绘制](public/flowchart-graph.ts) · [交互与导出](public/flowchart.ts) | [工具权限与回执](test/agents/agent-material-runtime.test.mts) · [分支布局](test/agents/agents-ui.test.mts) · [消息恢复](test/ui/rich-text.test.mts) · [桌面交互](test/ui/browser-page.test.mts) |
| 群组问答、讨论、打断与群决定 | [群组页面](public/groups.ts) · [群组服务](src/collaboration/groups.mts) · [寻址](src/collaboration/group-routing.mts) · [讨论总结](src/collaboration/group-discussion.mts) · [群决定](src/collaboration/group-decisions.mts) | [群组控制](test/collaboration/groups.test.mts) · [接话与讨论](test/collaboration/group-replies.test.mts) · [工作台](test/collaboration/collaboration-ui.test.mts) |
| 群组分工、审阅与交付 | [协作运行](src/collaboration/group-runtime.mts) · [成员交接与版本核对](src/collaboration/group-handoff.mts) · [分工与交付核验](src/collaboration/group-work.mts) · [引用与计数核验](src/collaboration/group-evidence.mts) · [协作工具](src/collaboration/group-tools.mts) · [进度与交付](public/group-view.ts) · [文件与版本](public/group-materials.ts) | [群协作集成](test/collaboration/groups-integration.test.mts) · [分工与交付用例](test/collaboration/groups.test.mts) · [提问与恢复](test/collaboration/group-question.test.mts) |
| 群成员预算、补读与局部整理 | [桌面入口](public/group-context.ts) · [发送与记账](src/collaboration/group-request.mts) · [输入选择](src/collaboration/group-input.mts) · [目录与补读](src/collaboration/group-sources.mts) · [材料选段](src/collaboration/group-ranges.mts) · [预览与恢复](src/collaboration/group-context-history.mts) | [压力与原文](test/collaboration/group-context.test.mts) · [首轮与恢复](test/collaboration/group-replies.test.mts) · [请求验证](test/runtime/session-state.test.mts) |
| 主聊确认制作、群组认领材料、交付文件和中途取消 | [主对话](src/main/main-agent.mts) · [群组服务](src/collaboration/groups.mts) | [工作台自检](test/helpers/unified-workspace-fixture.mts) · [运行命令](docs/npm-installation.md#5-构建测试与打包) |
| <a id="21-执行查看与资源所有权"></a>后台任务提交、续看与停止 | [HTTP 路由](src/server.mts) · [操作回执](src/agents/agent-operations.mts) · [查看游标](src/runtime/operation-view.mts) | [任务操作](test/agents/agent-operations.test.mts) |
| 材料上传、解析与产物下载 | [材料存储](src/materials/material-store.mts) · [解析入口](src/materials/material-runner.mts) · [产物快照](src/applications/task-artifacts.mts) | [上传](test/agents/agent-attachments-api.test.mts) · [下载](test/applications/application-artifact-download.test.mts) |

<a id="4-架构层"></a>
### 架构设计与模型调用

| 要查的问题 | 先看实现 | 对应测试 |
| --- | --- | --- |
| 单角色如何发起模型请求、执行工具、接收回执和停止 | [运行契约](src/runtime/execution-port.mts) · [会话循环](src/runtime/execution-runtime.mts) · [工具派发](src/runtime/tool-dispatch.mts) · [参数诊断](src/runtime/request-diagnostics.mts) | [模型与工具往返](test/runtime/agent-loop.test.mts) · [运行接口](test/runtime/execution-runtime.test.mts) · [会话状态](test/runtime/session-state.test.mts) |
| 旧会话如何核对绑定、恢复分支、压缩和保留原始证据 | [历史读写](src/runtime/execution-history.mts) · [上下文压缩](src/runtime/history-compaction.mts) | [旧记录与压缩恢复](test/runtime/execution-history.test.mts) · [研发恢复](test/development/development-session-recovery.test.mts) |
| 长任务压缩后开发者收到什么，如何排除过期经验 | [工作轮与来源校验](src/runtime/work-round-memory.mts) · [请求组装与记账](src/runtime/execution-runtime.mts) · [当前任务进度](src/development/development-progress.mts) | [连续压缩与请求边界](test/runtime/session-state.test.mts) · [恢复首包](test/development/development-session-recovery.test.mts) |
| 模型协议、消息转换、流式工具参数及结束标记 | [协议适配](src/runtime/model-adapter.mts) · [消息转换](src/runtime/model-messages.mts) · [分片归属与流限制](src/runtime/model-stream-bounds.mts) · [流解析](src/runtime/model-stream.mts) · [传输](src/runtime/model-transport.mts) | [协议与签名](test/runtime/model-adapter.test.mts) · [流限制](test/runtime/model-stream-bounds.test.mts) · [实际工具入参](test/runtime/agent-loop.test.mts) |
| 蓝图如何拆分、模块怎样组装 | [架构控制器](src/architecture/architecture.mts) · [设计管线](src/architecture/architecture-design-pipeline.mts) | [设计管线](test/architecture/architecture-design-pipeline.test.mts) |
| <a id="42-平台契约与能力目录"></a>可用能力、验证边界与研发分流 | [平台契约](src/architecture/platform-contract.mts) · [能力与验证边界](src/runtime/platform-boundaries.mts) · [分流语义](src/architecture/architecture-stage-semantics.mts) | [平台契约](test/architecture/platform-contract.test.mts) · [构建复用与分流](test/architecture/architecture-deferred-verification.test.mts) |
| <a id="47-模型输入投影与提交通道"></a><a id="材料读取与正式提交"></a>各角色收到哪些材料、怎样正式提交 | [模型上下文](src/architecture/architecture-model-context.mts) · [证据读取](src/architecture/architecture-evidence-reader.mts) · [提交契约](src/runtime/submission-contract.mts) · [动态规则编译](src/runtime/schema-compiler.mts) | [上下文](test/architecture/architecture-model-context.test.mts) · [正式提交](test/runtime/submission-contract.test.mts) |
| <a id="44-独立评审与范围复核"></a><a id="范围复核与评审报告的提交"></a>独立评审、报告校验与范围复核 | [分组与评分准入](src/architecture/architecture-review-dispatch.mts) · [报告协议](src/architecture/architecture-review-protocol.mts) · [范围复核](src/architecture/requirement-fidelity.mts) | [评审分项](test/architecture/architecture-review-parts.test.mts) · [范围复核](test/architecture/requirement-fidelity.test.mts) |
| <a id="jev-评分规则"></a>JEV 怎样取材和评分 | [需求单项判断](src/requirements/answer-review.mts) · [架构评审](src/architecture/architecture-review-judgment.mts) · [历史范围裁决](src/architecture/architecture-fidelity-judgment.mts) · [架构分类题离线对照](src/architecture/architecture-review-choice.mts) · [研发评审](src/development/development-review-judgment.mts) · [研发分类题离线对照](src/development/development-review-choice.mts) | [回答分流](test/requirements/core.test.mts) · [架构评分](test/architecture/architecture-review-judgment.test.mts) · [分类题与准入](test/architecture/architecture-review-choice.test.mts) · [研发取材](test/development/development-judgment-materials.test.mts) · [研发分类与证据](test/development/development-review-choice.test.mts) |
| <a id="阶段设计的退回计数"></a><a id="45-修订路径"></a>设计退回、局部修订与检查点恢复 | [阶段退回计数](src/architecture/architecture-design-rejections.mts) · [评审后修订](src/architecture/architecture-review-revision.mts) · [恢复](src/architecture/architecture-stage-recovery.mts) | [设计退回](test/architecture/architecture-design-integration.test.mts) · [修订恢复](test/architecture/architecture-revision-recovery.test.mts) |
| <a id="读取参数纠正"></a>读取工具报错、反馈与纠正 | [架构读取纠正](src/architecture/architecture-read-recovery.mts) · [纠正记录](src/runtime/format-recovery.mts) | [架构工具诊断](test/architecture/architecture-tool-diagnostics.test.mts) · [研发工具输入](test/development/development-tool-inputs.test.mts) |
| 模型设置与连接测试 | [设置页](public/settings.ts) · [模型连接](src/model-connection.mts) | [模型连接 API](test/runtime/model-connection-api.test.mts) |
| <a id="模型输出等待与重试"></a>模型输出额度、超时与重试 | [本机能力目录](src/runtime/model-catalog.mts) · [模型画像](src/runtime/model-profile.mts) · [空闲超时](src/runtime/model-idle-timeout.mts) · [会话重试](src/runtime/execution-runtime.mts) · [需求服务商请求](src/requirements/providers.mts) · [JEV 单题容量](src/runtime/jev-material.mts) | [模型画像](test/runtime/model-profile.test.mts) · [等待超时](test/runtime/model-idle-timeout.test.mts) · [重试与计数](test/runtime/session-state.test.mts) |

### 研发、交付与本机运行

| 要改的功能 | 先看实现 | 对应测试 |
| --- | --- | --- |
| 研发节点怎样核对平台、取得直接依赖与原始报告 | [平台与授权](src/development/development-platform.mts) · [角色提示](src/development/development-prompts.mts) · [交接与重验](src/development/development-handoff.mts) · [首轮材料](src/development/development-context.mts) · [历史读取](src/development/development-history.mts) | [节点与上下文](test/development/development-context.test.mts) · [控制器与跨任务验收](test/development/development.test.mts) |
| 研发如何选页面库、核实新组件并变更依赖 | [选择与复评](src/development/development-dependencies.mts) · [单次准入](src/development/page-library-admission.mts) · [目录](src/services/page-catalog.mts) · [锁](src/services/page-dependencies.mts) | [上下文](test/development/development-context.test.mts) · [审批与激活](test/applications/activation-browser.test.mts) |
| 托管页面如何离线构建、封存和打开 | [清单](src/applications/page-build-contract.mts) · [隔离入口](src/applications/page-bundle.mts) · [模块与资源](src/applications/page-compiler.mts) · [交付复核](src/development/development-release.mts) | [锁、并发与构建](test/applications/page-bundle.test.mts) · [实例资源](test/applications/application-resources.test.mts) |
| 包与后台环境如何按需准备及恢复 | [工件缓存](src/services/dependency-cache.mts) · [后台解析](src/services/service-dependencies.mts) · [安装与复用](src/services/service-runtime.mts) · [服务记录](src/services/service-records.mts) | [依赖来源与恢复](test/services/service-dependencies.test.mts) · [服务生命周期](test/services/managed-services.test.mts) |
| 研发分组规划、用例与修复派单 | [规划派单](src/development/development-planning-dispatch.mts) · [用例容量](src/development/development-planning-capacity.mts) · [修复调度](src/development/development-repair.mts) | [研发派单](test/development/development-work-dispatch.test.mts) |
| 规划、草稿与代码快照的只读封存和校验 | [规划材料](src/development/development-artifacts.mts) · [快照写入与代码工作区](src/development/development-workspace.mts) | [规划快照](test/development/development-artifacts.test.mts) · [快照权限与失败清理](test/development/development-workspace.test.mts) |
| 规划草稿和代码如何按授权读写、多处编辑与分页 | [受限文件工具](src/runtime/file-tools.mts) · [研发工作区接入](src/development/development-file-tools.mts) | [文件工具](test/development/development-file-tools.test.mts) · [规划索引约束](test/development/development-index-contract.test.mts) |
| 新页面的规划检查、字段反馈和冻结步骤怎样交给开发与评审 | [规划契约](src/development/development-contract.mts) · [清单诊断](src/development/application-manifest-diagnostics.mts) · [节点投递](src/development/development-context.mts) · [角色提示](src/development/development-prompts.mts) | [新旧计划契约](test/development/development-contract.test.mts) · [任务上下文](test/development/development-context.test.mts) |
| 开发时如何试用页面，谁能把缺陷交给正式验收 | [试用工具](src/development/page-probe.mts) · [离线构建](src/development/development-release.mts) · [隔离预览](src/verification/page-preview.mts) · [独立探索与复现](src/development/page-exploration.mts) · [证据与恢复](src/development/page-probe-record.mts) · [详情](public/agent-details-view.ts) | [额度、中断与隔离](test/development/page-probe.test.mts) · [微积分夹具](test/helpers/calculus-page.mts) · [真实试用、复测与多轮联动](test/applications/activation-browser.test.mts) · [按需看图](test/development/development-ui.test.mts) |
| 研发任务停点、退回与续测 | [研发控制器](src/development/development.mts) · [退回策略](src/development/development-policy.mts) · [续测入口](scripts/resume-development.mts) | [会话恢复](test/development/development-session-recovery.test.mts) |
| 自测反复失败、用例异议与规划订正 | [失败签名和历史归属](src/development/development-self-test.mts) · [规划仲裁与订正](src/development/development-case-arbitration.mts) | [控制器与续跑回归](test/development/development.test.mts) |
| 验收、交付与版本激活 | [验收契约](src/verification/acceptance-contract.mts) · [激活验证](src/verification/activation-business-verification.mts) · [助手构建与启用](src/agents/agent-prototype.mts) | [激活](test/development/activation-business-verification.test.mts) · [交付](test/development/development-delivery.test.mts) |
| 工作助手怎样接收私聊和应用页面信息 | [工作助手](src/agents/agent-prototype.mts) · [应用上下文](src/applications/application-context.mts) | [助手运行](test/agents/agent-prototype.test.mts) · [应用上下文](test/applications/application-context.test.mts) |
| 助手连接外部 HTTP/MCP 服务 | [连接配置](src/agents/agent-connections.mts) · [协议适配与认证](src/connections/) | [连接协议](test/services/connections-protocols.test.mts) |
| Codex 或本机程序调用助手 | [服务网关](src/services/service-gateway.mts) · [对话委派](src/services/gateway-turns.mts) | [网关授权与调用](test/services/service-gateway.test.mts) |
| 专属服务启停与流程恢复 | [服务管理器](src/services/managed-service-manager.mts) · [流程控制器](src/services/workflow-controller.mts) | [服务启停](test/services/managed-services.test.mts) · [流程恢复](test/services/workflow-crash-recovery.test.mts) |
| <a id="11-跨领域不变量"></a>历史数据、请求授权与执行隔离 | [数据存储](src/agents/agent-storage.mts) · [请求准入](src/runtime/model-admission.mts) · [隔离入口](src/runtime/isolation-native.mts) | [存储边界](test/collaboration/controller-storage-boundaries.test.mts) · [隔离](test/isolation-native.test.mts) |
| 本机项目识别、启停与端口 | [项目助手与检查会话](src/projects/project-agent.mts) · [项目管理器](src/projects/projects.mts) · [启动方案检查](src/projects/project-inspection.mts) · [端口快照](src/projects/project-runtime.mts) | [识别启动方式](test/projects/project-inspection.test.mts) · [项目管理](test/projects/projects.test.mts) · [项目助手](test/runtime/agent-loop.test.mts) |
| 本机 Skill 扫描、导入与编辑 | [管理页](public/skills.ts) · [技能管理](src/skills/skill-manager.mts) · [元数据解析](src/runtime/skill-parser.mts) | [技能管理](test/installation/skills.test.mts) · [资源隔离](test/installation/skills-boundaries.test.mts) |
| 启动、安装、数据迁移与随包浏览器 | [安装入口](src/installation/) · [构建引导](scripts/build.mjs) · [安装包组装](scripts/package-artifact.mts) · [包清单](package.json) | [安装](test/installation/installation.test.mts) · [迁移](test/installation/installation-migration.test.mts) · [实际包启动浏览器](scripts/smoke-package.mts) |
| Windows 隔离启动失败或远端试装 | [Windows 隔离程序](native/isolation/windows.cpp) · [失败诊断](.github/scripts/diagnose-isolation.mts) | [手动检查](.github/workflows/native-check.yml) · [Windows x64 云端试装](docs/npm-installation.md#windows-x64-云端试装) |
| Linux 隔离启动失败或远端试装 | [Linux 隔离程序](native/isolation/linux.c) · [子进程参数](src/runtime/isolation-native.mts) · [桌面门户](native/projects/linux-portal.c) | [原生隔离测试](test/isolation-native.test.mts) · [Linux 与 Windows 云端试装](docs/npm-installation.md#linux-与-windows-云端试装) |
| 文档链接检查与测试登记 | [引用检查范围](scripts/hygiene-docs.mts) · [分层测试清单](scripts/run-tests.mts) · [登记检查](scripts/hygiene-tests.mts) | [链接检查](test/build/hygiene-docs.test.mts) · [测试登记](test/build/hygiene-tests.test.mts) |
| 改动影响哪些测试、失败是否重复 | [依赖图](scripts/hygiene-graph.mts) · [Git 改动与业务规则](scripts/test-impact.mts) · [结果分组与历史对照](scripts/test-impact-report.mts) | [选测与失败复验](test/build/test-impact.test.mts) · [使用指南](docs/test-maintenance.md#自动选测与失败分析) |

<a id="12-文档地图"></a>
## 文档地图

| 文件 | 什么时候用 |
| --- | --- |
| [AGENTS.md](AGENTS.md) | 查开发约定、[未完成任务交接](AGENTS.md#开发任务交接)、[验证要求](AGENTS.md#验证)和[文档同步范围](AGENTS.md#文档同步是完成条件)。 |
| [README.md](README.md) | 查首次启动和工作台主要入口。 |
| [节点协作与收发字段](docs/node-flow-and-fields.md) | 节点行为改动后核对职责、字段和恢复说明。 |
| [架构层改造与 JEV 使用方案](docs/architecture-jev-plan.md) | 查[实施记录](docs/architecture-jev-plan.md#implementation)、共用平台事实、角色提示词、已生效的评分限制和待校准的分类题。 |
| [研发层改造方案](docs/development-agent-plan.md) | 查[实施记录](docs/development-agent-plan.md#implementation)、[平台一致性](docs/development-agent-plan.md#platform)、[上下文交接](docs/development-agent-plan.md#handoff)、[节点提示词及理由](docs/development-agent-plan.md#prompts)与[研发 JEV 离线对照](docs/development-agent-plan.md#jev)。 |
| [群组交互与多智能体协作改进方案](docs/group-collaboration-plan.md) | 查[群聊示例](docs/group-collaboration-plan.md#experience)、[寻址与分工](docs/group-collaboration-plan.md#design)、[实施和验收记录](docs/group-collaboration-plan.md#rollout)、[自动交接与去重](docs/group-collaboration-plan.md#handoff-plan)、[交接实测](docs/group-collaboration-plan.md#handoff-trial)及[调研依据](docs/group-collaboration-plan.md#research)。 |
| [群组 Agent 交互参考](docs/group-interaction-guide.md) | 查[常用说法](docs/group-interaction-guide.md#quick)、[讨论和打断](docs/group-interaction-guide.md#discussion)、[成员协作](docs/group-interaction-guide.md#coordination)、[交付](docs/group-interaction-guide.md#delivery)和[续聊与恢复](docs/group-interaction-guide.md#recovery)。 |
| [群组上下文与局部压缩执行计划](docs/group-context-plan.md) | 查[成员预算](docs/group-context-plan.md#budget)、[共享资料](docs/group-context-plan.md#sharing)、[局部压缩](docs/group-context-plan.md#compression)、[验收](docs/group-context-plan.md#acceptance)、[实测和回退](docs/group-context-plan.md#rollout)与[研究资料](docs/group-context-plan.md#reading)。 |
| [连接与接口指南](docs/connections-guide.md) | 查业务连接和本机 API/MCP 的配置、授权与调用。 |
| [安装与发布维护](docs/npm-installation.md) | 查支持版本、安装、迁移、打包与发布验证。 |
| [测试维护指南](docs/test-maintenance.md) | [按改动选测试](docs/test-maintenance.md#按改动选测试)，查[审计发现](docs/test-maintenance.md#本轮审计结论)、统计口径和精简前的验证方法。 |
| [neuma-e2e 自测技能](.agents/skills/neuma-e2e/SKILL.md) | 运行桌面旅程、只读观察、录制回放或浏览器回归，定位失败。 |

追溯以前的方案和验收结果可查[历史档案](docs/history)。

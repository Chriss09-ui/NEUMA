# NEUMA 研发层改造前核对与首轮验证（2026-12-15）

摘自[研发层改造方案](../development-agent-plan.md#implementation)。流程和模拟结果对应改造前基线，修复、验证和文件清单对应 12 月 15 日的 `codex/development` 本地工作区。保留原节号。

## 阅读基线

- 研发与架构分支当时从 [a3154bd](https://github.com/Chriss09-ui/NEUMA/commit/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e) 开始。改造前的源码链接固定到该提交。验证用例以[研发交接改动](https://github.com/Chriss09-ui/NEUMA/commit/9bc4fc34df1993d71ef7edf91447bb6a8afe3c7b)和[授权修正后](https://github.com/Chriss09-ui/NEUMA/commit/7c553337b7373404310a28177d50a7c22c05a56f)的主线版本定位。
- 本次基于已有工作区的[平台短说明](../../src/runtime/platform-boundaries.mts)、[研发控制器](../../src/development/development.mts)和[修复接入](../../src/development/development-repair.mts)继续修改，复用[架构层方案](../architecture-jev-plan.md#implementation)的同版平台事实。独立移植时需要这些上游依赖。

<a id="baseline"></a>
## 1. 改造前流程与问题

[角色类型](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/development/development-controller-types.mts)只有规划、开发、独立评审三种。另有[按需修复子会话](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/runtime/repair-agent.mts)。自测用例仲裁由规划角色处理。JEV 做可选的逐条判断。接收、调度、实际执行、保存证据和打包由程序负责。

```text
架构通过 → 程序核对版本、执行环境和隔离
         → 规划 → 程序校验候选及材料 → 独立计划评审 → 接受计划
         → 选第一个依赖已通过的任务 → 开发、自测、交接
         → 程序验收当前任务和已通过任务 → 独立任务评审 → 下一任务
         → 全部研发用例重验 → 整体评审 → 台账核对、打包 → 激活验收
```

每个评审对象独立绑定会话。若启用 JEV，在评审组内逐条处理阻断意见，再由控制器汇总。任务验收和整体验收都要求程序报告通过且有效评审通过。研发完成、激活成功和真实业务已执行分别记录。

- **会话数。** 无分组、无返工且一次通过时，N 个开发任务对应 `2N + 3` 个会话。已有[单任务测试](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/test/development/development-integration.test.mts#L253-L268)验证 5 个，[双任务测试](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/test/development/development.test.mts#L426-L431)验证 7 个。会话内可有多次模型请求。
- **工作量分组。** 新 v2/v3 批次的[初始规划](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/development/development-planning-dispatch.mts)超过 24 条需求或 10 项验收时拆为骨架与用例组。[评审](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/development/development-review-dispatch.mts)在需求超过 24、任务超过 4、研发及激活用例合计超过 12 或快照文件超过 8 时分组。按相关需求每组 24 条、用例 6 条、文件 8 个，另加接口组。[研发调度器](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/runtime/repair-scheduler.mts#L366-L369)每批最多排 3 组，同一时间运行一组。此处记录现状，不提议扩大分组。
- **责任退回。** 单个本任务代码问题通常沿用原会话。多问题、跨任务或回归可派修复组。计划问题交规划或计划修复组，架构与环境阻断保存原证据并停止。整体代码问题和可修的激活失败可追加整合修复任务。修复仍要重新验收。

### 改造前核对发现

| 位置 | 可复核现象 | 对设计的影响 |
|---|---|---|
| [平台短说明与网页工具](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/development/development.mts) | 架构工作区的 `platformTaskBrief` 读取快照联网位，普通规划和开发的工具执行还检查需求。禁网时入口仍可能注册，`webTools.length` 仍可触发网页使用说明 | 提示里的“本轮可用”要按实际政策生成。已有执行拒绝防线继续保留 |
| [角色开场与分组指南](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/development/development-prompts.mts) | 同为 `planner` 的用例组和仲裁可能先读到拆任务、读完整规划文件或提交技术阻断的通用要求，随后才收到本组限制 | 先确定具体节点，再组装提示。只发本轮可执行的指令 |
| [上下文压缩](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/development/development-context.mts#L191-L202) | 先[筛出自身和直接依赖](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/development/development-context.mts#L256-L259)的 `handoffs`，超长时的摘要和优先补回清单却没有它 | 先留下短交接和原文位置，再分配长用例的空间 |
| [开发交接](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/development/development.mts)与[分组补丁](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/development/development-repair.mts) | 开发先交接，验收通过后才有 `verifiedCodeHash`。修复组可以直接应用补丁再验收，无需开发者另写一份交接 | 不能把最近一份文字总结等同于最新已验实现 |
| [研发 JEV 取材](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/development/development-judgment-materials.mts) | JEV 有自己的能力摘录与页面处理逻辑，无法主动读取完整材料。不同角色拿到平台短说明不能证明 JEV 也收到了同一条件 | 对平台类争议单独核对最终发送的 `state`。缺失决定性前提就不自动改判 |

<a id="handoff"></a>
## 3.1 改造前的交接长度对照

**为什么先改这里。** 在本轮对 `a3154bd` 的[上下文组装函数](https://github.com/Chriss09-ui/NEUMA/blob/a3154bd1c0db9fd1c774bd82a8003ec02dd88c8e/src/development/development-context.mts)做了内存模拟。B 依赖 A，仅改变一条合成用例的附加文本长度。下表为 `developmentContextMessage` 在开发首轮、24,000 字符预算下的结果，计量单位为字符，未调用模型。

| 用例附加文本 | 发出的消息长度 | 211 字符的 A 交接 | 按需读取核对 |
|---:|---:|---|---|
| 64 | 1,190 | 全文可见 | 原文一致 |
| 5,000 | 6,127 | 全文可见 | 原文一致 |
| 25,000 | 798 | 只剩 `paged` 入口 | 原文一致 |

原记录完整，最后一组有剩余空间却没投递短交接。先改 `developmentNodeContext`、`compactDevelopmentContext` 与摘要选择，再用相同输入验证。分别覆盖 4,096、16,384 和 24,000 字符预算。短交接能放下时直接可见，长用例仍可按原路径读完。不要求消息恰好等于某个长度。这里没有测量真实任务的成功率或 Token 收益。

<a id="results"></a>
## 6.4 首轮本地验证

**交接和回归。** [长用例测试](https://github.com/Chriss09-ui/NEUMA/blob/7c553337b7373404310a28177d50a7c22c05a56f/test/development/development-context.test.mts#L144)在 4,096、16,384 和 24,000 字符三档预算下都保留了直接依赖的短交接。另在 4,096 字符的合成输入中核对 12 条长交接均有可用原文路径。[三任务测试](https://github.com/Chriss09-ui/NEUMA/blob/7c553337b7373404310a28177d50a7c22c05a56f/test/development/development.test.mts#L494)使用模拟模型和真实隔离执行器。输入 `0,,2` 经解析得到 `[0,null,2]`。统计首次错误地过滤了 0，实际均值 2，验收失败。改为只忽略空值后均值 1，展示输出 `"1"`，最后整体通过。五份正式报告依次覆盖 1、2、2、3、3 条用例。重试时上游文件发生改动，程序标记原说明需复核，下一任务只收到统计任务的直接交接和匹配的通过证据。[续跑实验](https://github.com/Chriss09-ui/NEUMA/blob/7c553337b7373404310a28177d50a7c22c05a56f/test/development/development.test.mts#L969)用模拟执行器核对重验范围、历史和计数。这些结果验证了收发和恢复，尚未测出真实模型轮数、成本或耗时的变化。

**授权变更。** [模型回复期间收紧授权的测试](https://github.com/Chriss09-ui/NEUMA/blob/7c553337b7373404310a28177d50a7c22c05a56f/test/development/development.test.mts#L1939)用模拟会话先在批准状态下写入原文件，再保持架构版本和候选摘要不变，分别模拟需求禁网、范围复核改为未证实、历史裁决显示原判未证实。合并时发现后两种情况仍可写入、自测和提交。[来源检查](https://github.com/Chriss09-ui/NEUMA/blob/7c553337b7373404310a28177d50a7c22c05a56f/src/development/development-platform.mts)补上范围报告和历史裁决比对后，三个样本均拒绝这三项操作，保留原文件且不保存阶段提交、不增加内容退回。派单还会拒绝为用例组混装其他角色的提交工具。

[配对测试](https://github.com/Chriss09-ui/NEUMA/blob/7c553337b7373404310a28177d50a7c22c05a56f/test/development/development-review-choice.test.mts)固定同一计划的 5 条意见，其中 3 条应由规划纠正，1 条重复检查可降为建议，1 条执行报告由开发阶段提供。v9 通过现有请求构造与回执校验，网络由测试替身接管。[两道分类题](../development-agent-plan.md#jev)也用预设回答。以下特意选择边界值来核对分流，不能据此估计模型准确率或决定上线。

| 合成路径 | 误撤 / 应保留 | 误拦 / 当前无须阻断 | 错撤 / 解除当前阻断 | 后续义务误派给规划 | 放弃改判 |
|---|---|---|---|---|---|
| 保留原审 | 0/3 | 2/2 | 未解除 | 1/1 | 不适用 |
| v9 预设评分 | 3/3 | 2/2 | 3/3 | 1/1 | 不适用 |
| 两题预设分类 | 0/3 | 0/2 | 0/2 | 0/1 | 1/5，证据不足，保留原审 |

两题在本例纠正了原审的两处过度阻断，v9 在特设边界下额外放过三处。仅记录该样例的程序结果。实际验收失败另由[原有控制器测试](https://github.com/Chriss09-ui/NEUMA/blob/7c553337b7373404310a28177d50a7c22c05a56f/test/development/development.test.mts#L1389)核验，不能被评语撤销覆盖。尚无真实失败的误派率或人工留出集。[原方案第 6.3 节](../development-agent-plan.md#63-怎样判断改动有用)的脱敏样本、独立标注及校准仍待单独安排。第 5 步未启用。

**验证范围。** 本机严格构建通过。研发层 578 项、平台与协作等跨层回归 426 项、候选浏览器和录制回放 22 项、分层与登记 6 项均通过，以上各组无跳过。研发组使用临时验证过的 Python 运行环境。含真实隔离执行的控制器文件列入集成组，离线分类留在单元组。补齐授权检查后重新跑了研发组与以下三条桌面路径。未运行本地全量测试、付费模型或真实业务任务。

| 本机 Chrome 验证 | 结果和证据范围 |
|---|---|
| 默认模拟旅程 | 通过。候选页面 22 项检查，核对交付版本、绘制变化和截图复核。 |
| [放行回放](https://github.com/Chriss09-ui/NEUMA/blob/7c553337b7373404310a28177d50a7c22c05a56f/test/journey/samples/hosted-page-pass.sample.json) | 消费 23/23，零上游请求。候选通过，实际绘制变化与交付版本相符。该回放未执行额外截图评审。 |
| [拦截回放](https://github.com/Chriss09-ui/NEUMA/blob/7c553337b7373404310a28177d50a7c22c05a56f/test/journey/samples/hosted-page-blocked.sample.json) | 消费 28/28，零上游请求。按预期退出 1。上线前浏览器验收发现 `#plot` 应隐藏却仍可见。失败报告和截图已核实，未切换版本。 |

三条路径的页面错误、控制台错误、请求与 HTTP 错误均为空。旧样本首次漂移在第 6 条请求，原因是共用联网说明开始区分项目授权与角色权限。只用仓库本机模拟模型重录，核对场景、角色、工具顺序和响应均未变化，差异仅在请求摘要。

<a id="changed-files"></a>
## 6.5 首轮文件清单

相对接手时的本机工作区共涉及 36 个文件。已有的架构改动保留，未修改在线评分函数与取材版本。架构方案仅同步代码定位链接。

| 范围 | 文件 |
|---|---|
| 平台、角色与修复权限 | [agent-prototype.mts](../../src/agents/agent-prototype.mts) · [development-execution-config.mts](../../src/development/development-execution-config.mts) · [development-prompts.mts](../../src/development/development-prompts.mts) · [platform-boundaries.mts](../../src/runtime/platform-boundaries.mts) · [repair-agent.mts](../../src/runtime/repair-agent.mts) · [development-platform.mts](../../src/development/development-platform.mts) |
| 控制器与任务交接 | [development-context.mts](../../src/development/development-context.mts) · [development-controller-types.mts](../../src/development/development-controller-types.mts) · [development-history.mts](../../src/development/development-history.mts) · [development.mts](../../src/development/development.mts) · [development-handoff.mts](../../src/development/development-handoff.mts) |
| 规划、评审、仲裁与分组修复 | [development-case-arbitration.mts](../../src/development/development-case-arbitration.mts) · [development-dispatch.mts](../../src/development/development-dispatch.mts) · [development-planning-dispatch.mts](../../src/development/development-planning-dispatch.mts) · [development-repair.mts](../../src/development/development-repair.mts) · [development-review-dispatch.mts](../../src/development/development-review-dispatch.mts) |
| 离线 JEV 与测试登记 | [run-tests.mts](../../scripts/run-tests.mts) · [development-review-choice.mts](../../src/development/development-review-choice.mts) · [development-review-choice.test.mts](../../test/development/development-review-choice.test.mts) |
| 研发测试 | [development-context.test.mts](../../test/development/development-context.test.mts) · [development-diagnostics.test.mts](../../test/development/development-diagnostics.test.mts) · [development-recovery-routing.test.mts](../../test/development/development-recovery-routing.test.mts) · [development-tool-inputs.test.mts](../../test/development/development-tool-inputs.test.mts) · [development-work-dispatch.test.mts](../../test/development/development-work-dispatch.test.mts) · [development.test.mts](../../test/development/development.test.mts) |
| 运行权限和桌面回放 | [agent-prototype.test.mts](../../test/agents/agent-prototype.test.mts) · [agent-web-runtime.test.mts](../../test/agents/agent-web-runtime.test.mts) · [agent-collaboration-runtime.test.mts](../../test/collaboration/agent-collaboration-runtime.test.mts) · [hosted-page-blocked.sample.json](../../test/journey/samples/hosted-page-blocked.sample.json) · [hosted-page-pass.sample.json](../../test/journey/samples/hosted-page-pass.sample.json) |
| 使用说明、维护与方案 | [ARCHITECTURE.md](../../ARCHITECTURE.md) · [README.md](../../README.md) · [node-flow-and-fields.md](../node-flow-and-fields.md) · [test-maintenance.md](../test-maintenance.md) · [architecture-jev-plan.md](../architecture-jev-plan.md) · [development-agent-plan.md](../development-agent-plan.md) |

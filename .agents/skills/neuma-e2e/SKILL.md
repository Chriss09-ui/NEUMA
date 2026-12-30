---
name: neuma-e2e
description: >-
  NEUMA 端到端自测、跑完整旅程、真浏览器验收、录制回放、只读观察试跑、排查托管页面报错或元素不显示、研发自测卡死诊断。
  Use for a full desktop journey (e2e:journey), real-browser acceptance (test:browser), read-only observation of a live run,
  sanitized recording and offline replay, hosted page errors or missing elements, and stalled development self-tests.
---

# NEUMA 桌面端到端自测

从已安装依赖的源码仓库根目录执行。根据要回答的问题选一条路。

| 要回答的问题 | 路径 |
| --- | --- |
| 从主聊提需求到上线后的页面操作能否跑通？ | ① 默认免费旅程 |
| 本机已有的助手跑到哪一步，当前页面能否打开？ | ② 严格只读观察 |
| 能否保留模型交互或重现上次的放行、拦截？ | ③ 隔离录制或离线回放 |
| 桌面布局、跨源页面与候选激活的浏览器回归是否通过？ | ④ 浏览器测试层 |

① 至 ③ 的示例共用一个仓库外目录。在同一终端先执行一次。

```sh
e2e_dir=$(mktemp -d /tmp/neuma-e2e.XXXXXX)
```

## ① 默认免费旅程

源码改动是否需要在交付前自动运行本旅程，见[仓库验证要求](../../../AGENTS.md#验证)。

```sh
npm run e2e:journey -- --out "$e2e_dir/default"
```

回环 HTTP 假模型费用为零。默认看板在上线前先验证核心页面交互，再向候选助手发话一次，把全年切回月度。对照候选报告中的助手回复、动作与 iframe 通知的同一 `taskId`，以及 `phase=assistant` 的绘制变化。真实工作台完成多轮澄清、需求预审、确认制作、架构、研发、候选激活和已上线页面的交互断言。
工作台和模型各用一个临时端口，业务数据写到新建的系统临时目录，结束后清理。整个过程与现有 `.neuma/` 隔离。
省略 `--out` 时，从终端最后的“报告”一行取实际路径。

## ② 严格只读观察已有试跑

将 `agent_id` 设为实际助手编号（只知道助手名称时，先按下方[本机数据与原会话定位](#本机数据与原会话定位)反查编号），服务地址换成正在运行的本机 HTTP 根地址。默认端口为 3000。

```sh
npm run e2e:journey -- --live --observe --url http://127.0.0.1:3000 \
  --agent "${agent_id:?请先设置实际助手编号}" --out "$e2e_dir/observe"
```

- `--operation` 选择一次制作回执，`--dev` 选择一个研发批次。两者同时使用须指向同一次制作。
- 默认先读草稿、回执、研发与活动版本。有已激活页面才在独立本机宿主加载该版本，检查只读页面桥和可见性。
- 只查记录时加 `--no-page-check`。下例使用从回执取得的 `op_id` 和 `dev_id`。

```sh
npm run e2e:journey -- --live --observe --agent "$agent_id" \
  --operation "${op_id:?}" --dev "${dev_id:?}" --no-page-check --out "$e2e_dir/records"
```

观察器对原服务只发 GET。旧服务缺少查询接口时，按实例锁匹配本机数据目录，只读核对留存记录或活动快照。
旧版页面可以正常显示，同时所选新批次已失败。这时保留报告中的两个事实，观察命令按失败批次返回 1。

### 本机数据与原会话定位

NEUMA 无统一 `server.log`，创建与运行记录按 `.json` / `.jsonl` 持久化在数据根（源码运行为工作区 `.neuma/`，安装版默认为 `~/.neuma/` 或 `--data-dir` 指定目录）。全过程只读，禁止读取 `.env` 与 `private/credentials/`。

- **从助手名称找 `agentId`**：按名称或最新修改时间查 `.neuma/agents/*/requirements.json`、`definition.json`，或查 `.neuma/main/conversations/*.json` 中的草稿记录。
- **推荐排查顺序**：先看 `operations/current.json` → `operations/<opId>.json` 拿当前阶段、顶层错误、`architectureVersion` 和 `developmentId`；再看 `architecture.json` 或 `development/records/<devId>.json`；需要核对模型原始输入、工具入参和返回时，按总账中的会话文件名 / `bindingHash` 打开对应 `.jsonl`。

| 阶段 | 路径（相对数据根 `.neuma/`） | 说明 |
| --- | --- | --- |
| 需求与主对话 | `main/conversations/<main_id>.json`、`requirement-sessions/<req_id>/session.json`、`agents/<id>/requirements.json` | 主对话全记录、独立需求会话、已确认正式需求快照 |
| 后台制作回执 | `agents/<id>/operations/current.json`、`agents/<id>/operations/<opId>.json` | 当前任务指针、各次制作/研发的 `phase`、`label`、`error` 及关联版本号 |
| 架构总账与材料 | `agents/<id>/architecture.json`、`agents/<id>/architecture-materials/<sha256>/<section>.json` | 架构版本、检查点、退回计数、评审结论、JEV 判定与投递给模型的只读材料 |
| 架构原会话 | `agents/<id>/architecture-design/sessions/*.jsonl`、`architecture-review-dispatch/sessions/*.jsonl`、`architecture-review-revision/sessions/*.jsonl`、`architecture/fidelity/*.jsonl`、`architecture-read-recovery/<hash>.json` 与 `architecture-read-recovery/sessions/*.jsonl` | 设计、分组评审、评审修订、需求范围复核与读取参数纠错的完整模型交互 |
| 研发总账 | `agents/<id>/development/records/<devId>.json` | 批次状态、阶段、预算、失败诊断、`sessions` 索引、`pageProbes` 摘要与 `acceptanceLedger` |
| 研发原会话 | `agents/<id>/development/sessions/<devId>/<bindingHash>/*.jsonl`、`development/repair-sessions/<devId>/<key>/*.jsonl` | 规划、开发、代码评审与修复派单的完整模型交互 |
| 工作区与快照 | `agents/<id>/development/workspaces/<devId>/{planning,code}/`、`planning-snapshots/<hash>/`、`planning-draft-snapshots/<hash>/`、`repair-planning/<devId>/<hash>/`、`snapshots/<codeHash>/` | 当前可写规划/源码，以及只读规划与代码快照 |
| 页面隔离试用 | `agents/<id>/development/probes/<devId>/<sha256>.json`、`<sha256>.png` | 开发与独立探索试用每步轨迹、回执及截图 |
| 验收报告与截图 | `agents/<id>/development/verification/browser_<uuid>.json` 及对应 `.png`（失败为 `browser_<uuid>.png`，通过为 `browser_<uuid>/{page,assistant}.png`）；`evidence_<uuid>.json`、`conversation_<uuid>.json` | 真浏览器候选验收（含错误数组与 `visualReview`）及宿主文件/运行/业务/对话验收证据 |
| 交付、活动与服务 | `agents/<id>/definition.json`、`application/{activation,deliveries,tasks}.json`、`activities.json`；`services/logs/<serviceKey>.json` | 当前激活定义、激活事务、历史交付、任务与活动摘要；专属后台服务退出日志（运行中可调 `GET /api/agents/<id>/service/logs`） |

## ③ 脱敏录制与零费用离线回放

修改旅程使用的模型协议、消息、工具声明、提示词或样本后，按[仓库验证要求](../../../AGENTS.md#验证)运行下面两份样本。默认旅程检查当前流程，离线回放还会比对留存的请求摘要和预期停点。

**重现仓库样本**可直接运行下列命令。每次都从空白工作台重走控制器与浏览器。

```sh
npm run e2e:journey -- --replay test/journey/samples/hosted-page-pass.sample.json --out "$e2e_dir/pass"
npm run e2e:journey -- --replay test/journey/samples/hosted-page-blocked.sample.json --out "$e2e_dir/blocked"
```

第一份应通过。第二份应返回 1，在上线前验收指出 `#plot` 应隐藏却仍可见。用该节点、失败断言和候选截图核对是否重现。其他原因造成的退出码 1 仍算回归失败。
`--replay` 只可搭配 `--out`。核对 `observed.cassette` 的 `upstreamRequests` 为 0，预期停点的 `consumed` 等于 `total`。 2026-12-18 的放行和拦截样本分别有 24、28 条交互。复查时以当次样本为准，勿跳过工具声明、短进度或平台快照的差异。

**录制自己的样本**时，准备 `$e2e_dir/live.json`，设 `mode` 为 `live`，写入 2–20 轮话术，页面检查至少含一次交互和一次 `assert-changed`。可复制[场景 JSON 示例](../../../docs/npm-installation.md#完整桌面用户旅程)。 `hover`、`press`、`wheel` 和 `drag` 可作为交互。用 `assert-number` 核对可见读数及容差，`assert-line` 核对 SVG 线段。只看绘制摘要不能判定计算正确。
使用可公开的业务话术和页面内容。录制会调用当前进程配置的上游，付费服务按实际请求计费。需要凭据时，请用户通过环境变量提供。

```sh
npm run e2e:journey -- --live --scenario "$e2e_dir/live.json" \
  --record-sample "$e2e_dir/my-run.sample.json" --out "$e2e_dir/record"
npm run e2e:journey -- --replay "$e2e_dir/my-run.sample.json" --out "$e2e_dir/replay"
```

录制代理保存有序请求的匹配摘要和脱敏的 JSON/SSE 响应，写盘前再检查敏感值。样本目标必须是尚不存在的普通 `.json` 文件。
若要用场景文件驱动回放，复制录制时的场景为 `$e2e_dir/replay.json`，保留话术与页面检查，设 `mode` 为 `mock` 并添加 `"replaySample": "my-run.sample.json"`。相对引用从场景文件所在目录解析。

```sh
npm run e2e:journey -- --scenario "$e2e_dir/replay.json" --out "$e2e_dir/scenario-replay"
```

## ④ 只跑浏览器测试层

```sh
npm run test:browser
```

驱动启动浏览器前先检查本机回环监听权限。遇到 `listen EPERM` 或 `EACCES` 时先核对执行环境的监听限制。每个候选默认限时 7 秒，须无头打开 `about:blank`、执行脚本并退出。
Mac 与 Windows 源码版默认只查 Playwright 缓存内的 Chrome Headless Shell（`playwright-cache`）。缺失或探活失败时不要改用日常桌面浏览器，以免系统弹出崩溃提示。Linux 源码版优先探测 PATH 和系统安装位置，再查 Playwright 的 Chromium、无头程序和 Firefox 缓存。
从当前源码构建的 Windows x64 和 Apple 芯片 Mac 安装包默认使用自带的 Chrome Headless Shell，报告的 `browser.channel` 为 `bundled`。随包浏览器探活失败时，可查看跳过原因并重新安装同一发行包。

Linux x64 的试用包优先使用系统版 Google Chrome 或 Chromium。检查 `browser.channel` 和 `skippedCandidates`，独立试装只接受 `path` 或 `desktop`。若 Ubuntu 报 `No usable sandbox`，核对系统浏览器及其 AppArmor 支持，保持浏览器沙箱开启。核对原生隔离用 `neuma doctor`。手动 CI 的回环旅程只记录有限的原次失败状态和错误号，另一次探测的结果不能代替原次结果。

Windows 请在普通用户桌面会话中使用 x64 Node.js 26+，先运行 `node dist/ts-build/package/bin/neuma.cjs doctor`。服务会话的加载结果和桌面可能不同。Windows 隔离旅程在启动服务和模型前预检临时目录的锁端口，只有回环监听返回 `EACCES` 才换用另一个空目录，最多检查五个。已有服务的只读观察不换目录。隔离失败时确认临时目录为当前用户可完全控制的 NTFS 目录，再检查两份原生程序和 `node dist/ts-build/package/.github/scripts/diagnose-isolation.mjs` 输出的各项结果。
要复核某个浏览器，把 `browser_exe` 设为已安装浏览器的可执行文件绝对路径。显式指定只试该路径，专测自动回退的用例会跳过。

```sh
NEUMA_TEST_BROWSER="${browser_exe:?请先设置浏览器路径}" npm run test:browser
```

源码测试的本机候选均不可用时，可运行 `npx playwright-core install chromium --only-shell` 安装缓存浏览器，再用自动探活命令复测。

## 读取报告与截图

先打开 `<out>/journey-report.json`。复用同一输出目录会更新顶层报告，每次的截图仍在各自的 `run-*` 目录。按报告给出的路径取证。

```sh
node -e 'const r=require(process.argv[1]); console.log(r.ok, r.diagnostic ?? r.observation, r.ids, r.evidence)' \
  "$e2e_dir/default/journey-report.json"
```

| 读哪个字段 | 如何核验 |
| --- | --- |
| `mode`、`ok`、`steps[]` | 核对所选模式、结果和最后一步的 `label`、`status`。失败看 `diagnostic`，成功的只读观察看 `observation`。两者均含 `layer`、`node`、`problem`、`action`。 |
| `browser` | 已选中时看 `browserName`、`channel`、`executablePath`、`probeMs` 和 `skippedCandidates`。未选中时可为 `null`，探活失败可在顶层 `skippedCandidates` 查各候选的 `reason`。 |
| `observed` | 按模式取字段。隔离旅程看 `preflight`、`confirmation`、`progress`、`activation`。只读观察看 `draft`、`operation`、`development`、`activation`、`pageCheck`。录制回放另看 `cassette`。 |
| `checks[]`、`errors` | 找 `status` 为 `failed` 的检查，核对 `selector`、`detail`。`assert-changed` 通过时应有不同的 `observed.beforeSha256`、`observed.afterSha256`。检查 `errors.pageErrors`、`consoleErrors`、`requestFailures`、`httpErrors` 四个数组。 |
| `evidence`、`ids` | `screenshots[]` 是工作台或观察截图。隔离旅程若已取得候选证据，打开 `activationReport` 指向的 JSON，核对 `browserVerified`、失败检查及 `evidenceId`。放行时比对 `ids.deliveryVersion` 与候选报告的 `deliveryVersion`。 |

- 画面没变或元素不显示时，对照 `page-before.png`、`page-after.png` 与目标区域的绘制摘要。
- 候选被拦时先看 `activation.json` 中的错误数组和 `checks`，再打开 `evidence.activationScreenshot` 指向的 `activation.png`。无图时查候选报告的 `screenshotUnavailableReason`。
- 看 `mechanicalPassed`、`visualStatus`、`pendingEvidence` 与 `visualReview` 分辨操作失败和缺少视觉依据。`requiredVisual` 仍待验时保留候选。`checks[].sceneId` 标识经独立确认的回归，正式放行看 `browserVerified` 和对应活动版本。
- 制作详情里的 `pageChecks.trials` 是隔离试用记录。先对照批次、版本、已确认步骤、失败与修复后重放，再核对正式报告。旧记录没有这些字段就按原证据解释。试用图仅通过[本机受控入口](../../../docs/connections-guide.md#制作详情的页面试用图片)按需读。
- 工作台中途失败看 `failure.png`。只读加载活动页面看 `observed.png`。只读且无活动页面、关闭页面检查或浏览器未启动时可能没有截图。

## 故障速查

| 现象 | 核对与处理 |
| --- | --- |
| 缺可用浏览器 | 看跳过原因，确认指定的是可执行文件。修正路径或安装 Chromium 缓存后重试。 |
| 回放报告第 N 条交互漂移 | 比较诊断中的期望与实际摘要、角色和工具。提示词、[模型消息转换](../../../src/runtime/model-messages.mts)和[请求参数](../../../src/runtime/model-adapter.mts)的改动都可能改变请求。先在样本对应的干净提交回放，确认有意变更后才另录新样本。 |
| 候选 SVG 隐藏失败或白屏 | 对照候选截图和失败选择器。`SVGElement.hidden` 赋值可能未改变绘制，核实实际 CSS、可见内容和像素变化，修复候选页面。 |
| 助手回答了但画面没更新 | 对照 `activation.json` 的 `checks[].turn`。按轮查同一实例、更新的视图修订、预期回复与状态、本轮动作任务编号、`tasks.changed` 完成通知及变化后的读数。上一轮通知不能证明本轮更新。 |
| 候选资源 404 或控制台报错 | 按 `activation.json` 的 `httpErrors`、`pageErrors`、`consoleErrors`、`requestFailures` 定位资源或脚本。候选验收失败会拦住激活，原活动版本继续保留。 |
| 研发自测反复同因失败 | 同任务、同冻结计划下，同用例连续 3 次同签名失败，或开发提出有效用例异议，可进入规划仲裁。代码错按指引修复，用例错由规划订正并独立评审。按指引仍同因失败或仲裁额度耗尽时，查原报告和裁决。 |

## 向用户汇报

按[仓库试跑说明](../../../AGENTS.md#例子试跑时怎么向用户说明)回答。浏览器验收失败时，候选页面代码有误归研发，宿主程序出错归程序自身，缺少浏览器归运行环境。

最后按需附 `ids.agentId`、`conversationId`、`operationId`、`developmentId`、`evidenceId` 或 `deliveryVersion`，并给出对应的报告或截图路径。

## 操作边界

- `--out` 和 `--record-sample` 都指向仓库外。禁止读取或输出 `.env`、密钥和凭据。
- 禁止手改或清零 `.neuma/` 历史。未经用户批准，不取消或续跑真实业务任务。
- 除非用户明确要求，不运行全量 `npm test`。

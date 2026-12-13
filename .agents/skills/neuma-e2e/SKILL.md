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

修改 NEUMA 源码涉及桌面工作台、主聊到制作交接、托管页面桥接或资源、研发规划或开发提示词、激活浏览器验收时，交付前默认自动运行一次 `npm run e2e:journey`。全量 `npm test` 仍须用户明确要求。

```sh
npm run e2e:journey -- --out "$e2e_dir/default"
```

回环 HTTP 假模型费用为零。默认看板在上线前先验证核心页面交互，再向候选助手发话一次，把全年切回月度。对照候选报告中的助手回复、动作与 iframe 通知的同一 `taskId`，以及 `phase=assistant` 的绘制变化。真实工作台完成多轮澄清、需求预审、确认制作、架构、研发、候选激活和已上线页面的交互断言。
工作台和模型各用一个临时端口，业务数据写到新建的系统临时目录，结束后清理。整个过程与现有 `.neuma/` 隔离。
省略 `--out` 时，从终端最后的“报告”一行取实际路径。

## ② 严格只读观察已有试跑

将 `agent_id` 设为实际助手编号，服务地址换成正在运行的本机 HTTP 根地址。默认端口为 3000。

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

## ③ 脱敏录制与零费用离线回放

**重现仓库样本**可直接运行下列命令。每次都从空白工作台重走控制器与浏览器。

```sh
npm run e2e:journey -- --replay test/journey/samples/hosted-page-pass.sample.json --out "$e2e_dir/pass"
npm run e2e:journey -- --replay test/journey/samples/hosted-page-blocked.sample.json --out "$e2e_dir/blocked"
```

第一份应通过。第二份应返回 1，在上线前验收指出 `#plot` 应隐藏却仍可见。用该节点、失败断言和候选截图核对是否重现。
`--replay` 只可搭配 `--out`。核对 `observed.cassette` 的 `upstreamRequests` 为 0，预期停点的 `consumed` 等于 `total`。

**录制自己的样本**时，准备 `$e2e_dir/live.json`，设 `mode` 为 `live`，写入 2–20 轮话术，页面检查至少含一次交互和一次 `assert-changed`。可复制[场景 JSON 示例](../../../docs/npm-installation.md#完整桌面用户旅程)。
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

源码测试默认探测 PATH、桌面安装位置，再查 Playwright 的 Chromium 和 Firefox 缓存。每个候选默认限时 7 秒，须无头打开 `about:blank`、执行脚本并退出。探活失败会记录原因并试下一项。
从当前源码构建的 Windows x64 和 Apple 芯片 Mac 安装包默认使用自带的 Chrome Headless Shell，报告的 `browser.channel` 为 `bundled`。随包浏览器探活失败时，可查看跳过原因并重新安装同一发行包。

Windows 请在普通用户桌面会话中使用 x64 Node.js 26+，先运行 `node dist/ts-build/package/bin/neuma.cjs doctor`。服务会话的加载结果和桌面可能不同。隔离失败时确认临时目录为当前用户可完全控制的 NTFS 目录，再检查两份原生程序和 `node dist/ts-build/package/.github/scripts/diagnose-isolation.mjs` 输出的各项结果。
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
- 工作台中途失败看 `failure.png`。只读加载活动页面看 `observed.png`。只读且无活动页面、关闭页面检查或浏览器未启动时可能没有截图。

## 故障速查

| 现象 | 核对与处理 |
| --- | --- |
| 缺可用浏览器 | 看跳过原因，确认指定的是可执行文件。修正路径或安装 Chromium 缓存后重试。 |
| 回放报告第 N 条交互漂移 | 比较诊断中的期望与实际摘要、角色和工具。工作区未提交的提示词改动若改变请求，触发保护是正常结果。先在样本对应的干净提交回放，确认有意变更后才另录新样本。 |
| 候选 SVG 隐藏失败或白屏 | 对照候选截图和失败选择器。`SVGElement.hidden` 赋值可能未改变绘制，核实实际 CSS、可见内容和像素变化，修复候选页面。 |
| 助手回答了但画面没更新 | 在 `activation.json` 的 `checks` 依次查助手页面快照、助手回复、助手动作、同实例任务通知和结果断言。按 `instanceId`、`taskId`、快照修订号及断言前后的摘要定位，并查看失败截图。 |
| 候选资源 404 或控制台报错 | 按 `activation.json` 的 `httpErrors`、`pageErrors`、`consoleErrors`、`requestFailures` 定位资源或脚本。候选验收失败会拦住激活，原活动版本继续保留。 |
| 研发自测反复同因失败 | 同任务、同冻结计划下，同用例连续 3 次同签名失败，或开发提出有效用例异议，可进入规划仲裁。代码错按指引修复，用例错由规划订正并独立评审。按指引仍同因失败或仲裁额度耗尽时，查原报告和裁决。 |

## 向用户汇报

按[仓库试跑说明](../../../AGENTS.md#例子试跑时怎么向用户说明)依次回答，再附实际报告和必要编号。

1. **出在哪一层**。按证据只点一层。候选页面代码有误归研发，宿主程序出错归程序自己，缺少浏览器归运行环境。
2. **出在哪个节点**。用“研发规划”“上线前浏览器验收”等能对上界面的名称。
3. **到底错了什么**。一句话说清模型交错了什么、哪项评审未过，或程序因何中断。观察仍在运行时报告当前停点。
4. **建议怎么处理**。按证据给出修正提示、校验反馈、程序或从原记录继续的建议。

最后按需附 `ids.agentId`、`conversationId`、`operationId`、`developmentId`、`evidenceId` 或 `deliveryVersion`，并给出对应的报告或截图路径。

## 操作边界

- `--out` 和 `--record-sample` 都指向仓库外。禁止读取或输出 `.env`、密钥和凭据。
- 禁止手改或清零 `.neuma/` 历史。未经用户批准，不取消或续跑真实业务任务。
- 除非用户明确要求，不运行全量 `npm test`。

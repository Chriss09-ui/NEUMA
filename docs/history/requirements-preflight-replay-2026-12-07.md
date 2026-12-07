# 需求澄清与确认回放记录（2026-12-07）

## 实盘样本与方法

样本为主对话 `main_0a3d3088-14ca-4680-ab9a-8dc518f1e2e3` 及助手 `agent_3e933f6d6de8426d8f49bd4357f4d8b5` 的正式需求。原草稿留有业务缺口 `task`；旧诊断显示第 3 至第 6 个模型回合均在独立复核拒绝 `issues[].question`。随后的“确认”有失败请求回执。

回放使用本次编译产物。Node 权限模式只允许读取两份指定 JSON、产物与依赖，文件写入和网络权限均关闭。模型答复和澄清后的新用户输入由固定样本提供，宿主核实使用记录已有的同问题回执。主对话控制器使用内存存储。下表记录的是控制器、校验器和证据选择的行为。

| 检查 | 回放结果 |
| --- | --- |
| 预评估正文与义务交接 | 原激活问题的现场探测要求被拒。事件精确指向 `page_activation_check` 的 `issues[].question`，含开始时间和毫秒耗时。4 个模型回合依次为候选、独立复核、修订候选、独立复核。3 个原需求引用保留，修订正文在评估、问题台账和激活交接中一致。原免责句通过，现场交互交给 `runtime_delivery_check`。原评估和确认回执逐项相同。 |
| 业务决定先行 | 对带 `unresolved=["task"]` 的原草稿，控制器展示输入位置的具体追问，技术预评估 0 次。模拟用户选定入口后进入技术预评估 1 次。将此次评估设为失败，草稿保持 `needs_input`，确认回执数量没有增加。 |
| 确认被拦截 | 原先只有 `invalid_request` 的失败确认在只读历史视图中获得提示。在内存中再次提前确认，返回 `requirement_not_ready`。后台快照、相同请求重读及重新打开对话均显示该次确认未生效，工作草稿与调用前相同。桌面渲染测试另外核对发送后与重新加载后的消息位置。 |
| 后续需求证据 | 原记录中的失败确认与回放生成的失败确认均留在内存审计历史，进入下一轮证据 0 条。此前成功请求和本轮有效澄清均按各自消息编号进入证据。 |

回放前后，两份文件的 SHA-256 分别为 `cd160c4c5a92e7639dfca9e302987a1862c57795482e955881ed9a5acd25e67a`（主对话）和 `3f3c31102ebb58bb80aaf8413d1bb3612e3924f820665f509e4bf124dc978f0c`（正式需求）。另对 `.neuma/` 全树 26,420 个条目的路径、设备、inode、模式、大小、修改及状态变更时间取摘要，两次结果均为 `8244e77ba1e666f39e0476f4687fae1e7d9dab3006a6465335ecfbbcc7f2ca66`。

## 针对性测试

基线 `6e630bdd` 上，五项初始回归检查复现故障。独立的证据筛选用例也在断言被拒消息不应进入证据时失败。本次使用 `npm run build` 后的产物，对下列文件分别执行 `node --test`。共 27 个文件、579 项通过，失败、取消、跳过均为 0。未运行全量 `npm test`。

| 测试文件 | 通过 | 失败 |
| --- | ---: | ---: |
| [architecture/architecture-deferred-verification.test.mts](../../test/architecture/architecture-deferred-verification.test.mts) | 12 | 0 |
| [collaboration/collaboration-api.test.mts](../../test/collaboration/collaboration-api.test.mts) | 10 | 0 |
| [collaboration/collaboration-ui.test.mts](../../test/collaboration/collaboration-ui.test.mts) | 151 | 0 |
| [collaboration/controller-storage-boundaries.test.mts](../../test/collaboration/controller-storage-boundaries.test.mts) | 2 | 0 |
| [collaboration/main-agent.test.mts](../../test/collaboration/main-agent.test.mts) | 57 | 0 |
| [collaboration/main-context-focus.test.mts](../../test/collaboration/main-context-focus.test.mts) | 8 | 0 |
| [collaboration/main-context-integration.test.mts](../../test/collaboration/main-context-integration.test.mts) | 7 | 0 |
| [collaboration/main-requirements.test.mts](../../test/collaboration/main-requirements.test.mts) | 9 | 0 |
| [requirements/core.test.mts](../../test/requirements/core.test.mts) | 40 | 0 |
| [requirements/input-framing-integration.test.mts](../../test/requirements/input-framing-integration.test.mts) | 6 | 0 |
| [requirements/requirement-calculation-diagnostics.test.mts](../../test/requirements/requirement-calculation-diagnostics.test.mts) | 10 | 0 |
| [requirements/requirement-calculation-integration.test.mts](../../test/requirements/requirement-calculation-integration.test.mts) | 15 | 0 |
| [requirements/requirement-calculations.test.mts](../../test/requirements/requirement-calculations.test.mts) | 9 | 0 |
| [requirements/requirement-capacity-guidance.test.mts](../../test/requirements/requirement-capacity-guidance.test.mts) | 4 | 0 |
| [requirements/requirement-consultation.test.mts](../../test/requirements/requirement-consultation.test.mts) | 66 | 0 |
| [requirements/requirement-consultation-history.test.mts](../../test/requirements/requirement-consultation-history.test.mts) | 5 | 0 |
| [requirements/requirement-facts.test.mts](../../test/requirements/requirement-facts.test.mts) | 10 | 0 |
| [requirements/requirement-platform-binding.test.mts](../../test/requirements/requirement-platform-binding.test.mts) | 5 | 0 |
| [requirements/requirement-routing.test.mts](../../test/requirements/requirement-routing.test.mts) | 6 | 0 |
| [requirements/requirement-sessions.test.mts](../../test/requirements/requirement-sessions.test.mts) | 7 | 0 |
| [requirements/requirement-system-notes.test.mts](../../test/requirements/requirement-system-notes.test.mts) | 6 | 0 |
| [requirements/requirement-system-resume.test.mts](../../test/requirements/requirement-system-resume.test.mts) | 9 | 0 |
| [requirements/requirement-verification.test.mts](../../test/requirements/requirement-verification.test.mts) | 8 | 0 |
| [requirements/requirements-ui.test.mts](../../test/requirements/requirements-ui.test.mts) | 27 | 0 |
| [requirements/task-spec-schema.test.mts](../../test/requirements/task-spec-schema.test.mts) | 4 | 0 |
| [runtime/providers.test.mts](../../test/runtime/providers.test.mts) | 57 | 0 |
| [server.test.mts](../../test/server.test.mts) | 29 | 0 |

`npm run typecheck`、`npm run check:hygiene`、`npm run build` 和 `git diff --check` 均通过。

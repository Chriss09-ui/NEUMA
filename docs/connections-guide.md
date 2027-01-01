# NEUMA 连接配置与验证

本文以 Apple 芯片 Mac 为例，虚拟机托管使用 Linux x64 作为远端。业务连接部分的核对基线为 2026-10-25 的 `e4f1974`。本机对话委派和虚拟机托管对应当前工作区源码。具体业务服务的可用性以该服务的授权和实际调用结果为准。

连接是智能体访问外部服务的入口。数据库、知识库和业务系统均通过已设计的 HTTP API 或 MCP 连接使用；不会自动安装数据库驱动，也不会因发现某个工具就授权执行它。

## 配置流程

1. 在智能体设置的“连接与模型”中打开该助手需要的业务服务、知识库或专属模型连接卡片。
2. 填写服务地址，按服务要求选择匿名、访问令牌、请求头密钥、账号密码或登录授权。密钥填在当前连接的专用输入框。
3. 登录授权使用服务商页面。完成后返回 NEUMA，点击“刷新连接状态”。需要客户端注册的服务填写官方客户端编号；支持公开客户端动态注册的服务可以自动注册。
4. MCP 点击“发现工具与资源”；HTTP 可以导入 OpenAPI 3 JSON。资源选择项由已经评审的只读操作读取，选择完成后保存。
5. 点击“测试连接”。只有明确定义为无副作用的操作会执行测试；只读 POST 检索也支持。没有安全测试接口时显示“已配置，尚未验证”，正常任务的真实调用成功后再记录验证状态。 回到原助手继续工作，已配置与已验证的状态都在该连接卡片查看。

配置表单只使用平台支持的字段，不执行外部说明或模型生成的脚本。没有未保存修改时，“刷新连接状态”同步最新配置；已有草稿时保留输入及其原始版本，其他窗口已更新的配置会阻止旧草稿保存。可以点击“放弃修改并刷新”丢弃本机草稿、清空凭据输入并读取最新配置。切换智能体和迟到请求不会覆盖未保存的输入；成功保存后清空本次已提交的凭据输入，保存期间的新输入继续保留。

当前运行版本与已经通过评审的新方案分别显示。新方案初次查看继承当前配置，但修改和清除只作用于该候选配置；正式激活后才切换活动指针。任务保存启动时的配置方案，版本回退可以恢复旧指针。当前活动授权被撤销后，继承同一授权的历史方案也不能继续使用它。

托管页面和浮窗助手都通过 NEUMA 的公开动作调用后端。使用受管服务时，候选验收调用隔离的候选版本，激活后页面才调用该活动版本。页面无需配置服务地址或另开本机 API。依赖由平台核实和安装，业务连接仍按各动作的授权使用。

启用浮窗助手时，候选工作模型在隔离环境中按冻结计划回答。单轮声明仍只发话一次。`assistantCheck.version=2` 在同一实例和会话连续发话 2–4 轮。每轮限 45 秒，最多请求模型 4 次，含自动重试和动作后的回复，最多执行一次已交付的应用动作。查看浏览器验收报告 `checks[]` 的 `turn`、`detail` 和失败项中已有的 `requestTrace`，逐轮核对回复、动作、状态、通知和页面。这些限制适用于候选验收。

托管页面通过浏览器交互检查后，支持图片输入的候选工作模型可收到一至两张遮挡敏感区域的页面截图、冻结目标和预期结果。截图复核使用独立的无工具会话，最多请求一次。纯文本模型跳过截图复核。若计划明确要求 `requiredVisual` 且缺少有效判定，保留原活动版本和候选待验。查看正式报告里的 `mechanicalPassed`、`visualReview`、`pendingEvidence` 和 `browserVerified`。[候选页面浏览器验收](node-flow-and-fields.md#候选页面浏览器验收)

新批次的开发试用使用离线构建和隔离动作，不调用实际页面助手。复杂页面的可选探索使用当前研发模型。开发和探索可在模型支持图片输入、允许取图且请求预算足够时按需附上本次一张图或前后两张图。开发控制器的 `explorePages`、`previewImages` 可分别关闭额外探索、试用图投递。它们不改变冻结检查、候选助手和正式复核的授权。截图留在本机证据目录，原始开发会话保存文字和引用。

## 工作台模型连接

在「设置 → 模型服务」点击「测试连接」会通过 `POST /api/settings/test-model` 检查基础响应。排查能对话却无法执行工具的问题时，`POST /api/settings/test-agent-model` 会创建独立的 NEUMA 会话，只开放无副作用的 `check_agent_connection`。成功需要收到流式增量、恰好一次工具调用和携带对应回执的最终答复。两种测试均会请求所选模型，费用按服务商规则计算。[连接检查](../src/model-connection.mts) · [接口测试](../test/runtime/model-connection-api.test.mts)

NEUMA 按接口地址和模型名在本机匹配能力。内置 OpenAI Terra 会话使用 Responses，兼容接口及 Vertex 使用 Chat Completions。Vertex 沿用本机应用默认凭据，工具调用签名按原项目核对。在设置页切换接入方式时，兼容接口的地址和模型会单独保留，切回时自动填回；已保存的 API Key 只显示是否设置及末尾 4 位，不会回显到页面。模型能力目录随源码提供，启动时不联网更新。[模型画像](../src/runtime/model-profile.mts) · [协议适配](../src/runtime/model-adapter.mts) · [流式响应与签名测试](../test/runtime/model-adapter.test.mts)

遇到流式工具调用格式不兼容时，检查网关返回的事件流是否为有效 UTF-8。Chat Completions 的工具分片按 `index` 和 `id` 匹配。只有已知调用唯一时，后续分片才可同时省略两者。同一帧出现重复编号、编号绑定冲突或分片归属不明时，整轮工具都不执行。

Responses 在同一轮中用 `call_id` 匹配回执，两个调用即使有不同的输出项 `id`，也不能共用一个 `call_id`。NEUMA 用竖线分隔这两个编号，编号本身不能含竖线。上述协议错误会阻止该轮工具执行。

<a id="vm-hosting"></a>
## 虚拟机托管

适用于自己管理的单用户虚拟机。两端需要支持托管协议 v1 的 NEUMA。已发布的旧包不能据此认定具备托管功能。一个本机工作区可绑定一台虚拟机，逐个部署多个助手。

1. 在虚拟机上按[常驻服务步骤](npm-installation.md#linux-vm)运行 NEUMA。只允许可信用户访问这台机器和 SSH 转发端口。工作台拥有远端账号的本机管理权限，回环接口没有多用户认证，不要把它暴露到公网或共享主机。
2. 打开本机 **设置 → 虚拟机托管**，选择登录方式。SSH 端口用于连接服务器，远端 NEUMA 端口填写该工作台监听的端口，默认 3000。
   - **系统 SSH 密钥 / 代理** 适合已能免交互登录的用户。填 `用户名@主机` 或 SSH 别名，SSH 端口留空沿用系统配置。首次使用先在终端用 `ssh my-vm` 核实主机指纹，再用 `ssh -o BatchMode=yes my-vm true` 确认免交互登录。将 `my-vm` 换成实际目标。已有绑定沿用此模式。跳板机也请使用此模式。
   - **密码登录** 填服务器 IPv4 地址或域名、Linux 登录用户名、SSH 端口（默认 22）和该账户的密码。服务器需要允许 SSH 密码认证。
   - **私钥文件** 填上述地址、用户名和端口，选择与服务器授权公钥配对的 OpenSSH 或 PEM 私钥，最大 64 KiB。加密文件需填私钥口令，未加密就留空。请勿选择 `.pub` 公钥。
3. 点「连接并绑定」。密码和私钥方式会先显示主机 SHA256 指纹。请通过云服务商控制台或管理员独立核对，一致后再登录。重连时会校验已保存的指纹，变化时停止登录。直连不使用系统 SSH 别名或跳板机。连接失败时会按层提示具体卡点：主机指纹或认证失败、SSH 账号被禁止端口转发（`administratively prohibited`）、远端回环端口无服务监听、端口上运行的是非 NEUMA 服务、远端版本不支持托管协议 v1，或远端 NEUMA 未开启接收部署（可在远端普通用户下运行 `neuma vm setup` / `neuma vm status` 配置和复查）。如果远端没有模型，点「打开远端工作台」在虚拟机上单独配置。
4. 绑定后可通过三处入口日常操作：**设置 → 虚拟机托管** 负责服务器连接与总览；单个智能体的 **运行与接口** 面板直接完成该助手的部署、原地升级（保留云端记忆、对话历史、工作文件、连接配置和定时任务；运行中需等待任务完成）、检查云端模型状态以及快捷创建云端定时任务（**我的智能体** 列表卡片同步显示云端版本与可升级角标）；**定时任务** 页统一管理本机与云端计划及通知。所需的 HTTP、MCP、模型和本机 API 授权仍在远端单独配置。
5. 托管面板与定时任务页在线时自动同步连接状态、模型配置状态、助手版本、当前活动和云端计划与通知；断开连接或电脑重启后，本机从 `vm-cache.json` 保留上次同步的只读快照，不丢失云端视图，重连后恢复实时同步与修改。解绑会一并清理本地快照。

**登录信息与同机配对锁。**
- 密码、私钥及口令默认仅供当次连接使用。请在本机工作台操作，选择的文件内容会交给当前工作台的 NEUMA 后台处理。在远端工作台内发起另一层绑定时，该后台位于远端。Mac 用户可在绑定时勾选「记住登录信息」，用本机钥匙串保护的凭据仓库加密保存登录信息，密文位于数据根的 `vm-login-<绑定编号>.json`。未保存时重连需重新输入密码或选择文件。解绑会移除该绑定保存的密文，换登录方式或换密码可解绑后重新绑定。请勿把密码或私钥粘贴到对话、支持工单或日志中。
- **同机配对锁（防同服务器其他账号通过 `127.0.0.1` 越权）**：通过 `neuma vm setup` 配置的远端默认在数据根以 `0600` 权限生成 256 位节点配对密钥（`vm-host-auth.json`，可用 `neuma vm status --show-secret` 查看、`neuma vm setup --rotate-secret` 轮换）。开启后，远端 `/api/vm/peer` 强制校验 `x-neuma-host-secret` 请求头，其他所有远端 `/api/*`（除只读 `/api/health`）强制校验该请求头或一次性会话票据换取的 `HttpOnly; SameSite=Strict` Cookie；共享服务器上的其他普通账号（如网站运行账号）即使访问 `127.0.0.1:<端口>` 也会被 `401 host_unauthorized` 拦截。本机在绑定时填入一次配对密钥，macOS 通过钥匙串 AES-256-GCM 加密保存在 `vm-pair-<绑定编号>.json`（非 macOS 使用 `0600` 私有文件），解绑时自动删除；已绑定节点未连上或远端轮换密钥后，也可在「设置 → 虚拟机托管」直接点击「填写配对密钥 / 更新配对密钥」原位保存并重连，无需解绑。从本机点击「打开远端工作台 / 打开云端 / 去配置云端模型」均走 `GET /api/vm/open?target=...`，经 SSH 隧道签发 30 秒一次性票据并跳转到远端 `/api/vm/session` 换取会话 Cookie 后清掉 URL 票据。

**分工与纯托管模式。** 助手的需求澄清、架构设计、研发、验收与迭代固定留存在本机 NEUMA，不再把主工作空间切到云端。通过 `neuma vm setup` 配置的远端默认开启 `NEUMA_VM_HOST_ONLY=1`（纯托管运行节点），只运行已部署的成品助手、定时任务与站内通知，服务端和界面都会拦截云端主聊新建、需求会话、研发制作、本机项目管理与本机 Skill 目录管理。旧版绑定记录中若残留 `primary: true`，本机启动仍停留在本地工作台，可在托管面板一键清理旧标记。

**复制与升级范围。** 每次发送当前已交付版本的需求、匹配的确认回执、展示资料、工作指令、架构及其必要前序版本。有程序的助手还发送对应研发记录、验收信息和封存的应用文件。内容可能包含业务样例和内部路径，请先确认适合存放在目标机。单次请求上限 64 MiB。支持对话助手、内置 Node 动作与页面以及兼容的旧版 Node 流程。依赖专属后台的助手暂不支持。不会自动传输模型设置、连接凭据、记忆、私聊历史、附件、工作目录或运行中的任务。云端已有同编号助手时，仅允许推送更高版本进行原地升级，拒绝同版本覆盖或降级，并保留云端原有记忆、工作目录、私聊历史、连接配置与定时任务记录。

**断开与解绑。** 两端各自运行，本机后续修改需通过「升级」显式推送。远端存在未激活残留目录或冲突研发批次时拒绝覆盖。解绑仅清除本机绑定并关闭隧道。需要停止远端工作时在远端操作。虚拟机关机或后台重启可能中断当前执行，请先核对任务状态，避免重复提交。

**接口与排查。** 本机 `POST /api/vm` 的 `action` 支持 `status`、`fingerprint`、`bind`、`reconnect`、`primary`、`deploy`、`gateway_configure`、`gateway_revoke` 和 `unbind`。`primary: true` 会被拒绝（主工作空间与制作过程固定留在本机），`primary: false` 仅用于清理旧版绑定残留的标记。离线时 `status` 会附带 `cachedOnline` 上次同步快照。绑定使用 `host`、`port`（NEUMA）、`sshPort`（可选）和 `auth`（`system`、`password` 或 `key`）。直连时 `host` 使用 `用户名@主机`，先以 `fingerprint` 操作获取指纹，由用户核对后随 `bind` 提交 `fingerprint`、`login`（含 `password` 或 `privateKey` 与可选 `passphrase`）和可选的 `remember`。未记住登录信息的直连绑定重连时需再次提供 `login`。后续变更需要 `bindingId`，部署或升级还要 `id` 和 `revision`（已存在同编号助手时仅接受更高 `revision` 且远端空闲时原地升级）。`gateway_configure` 传 `id`、`actionIds` 与 `includeConversation`，经隧道在远端签发一次性 256 位 Bearer Token（仅响应返回一次，不写入本地缓存）；`gateway_revoke` 传 `id` 立即作废远端 Key。目标端 `/api/vm/peer` 默认关闭，开启后供 SSH 隧道内的 NEUMA 服务读取状态（含 `hostOnly`、`publicUrl`、各助手网关摘要与远端定时任务视图）、提交交付包、代理云端定时任务变更以及签发/撤销远端对外接口，不接受带 Origin 的浏览器请求。

**云端统一 API / MCP 网关（供本机或其他机器的 Coding Agent 凭 Key 调用）。**
- 远端主服务内置统一调用入口：REST API 为 `/gateway/v1/agents/<agentId>/*`，Streamable HTTP MCP 为 `/gateway/mcp/<agentId>`。两者强制校验 `Authorization: Bearer <API Key>`，支持随时轮换或撤销，并内置多层护栏：
  - **防爆破限流**：按反代末尾真实来源 IP（取 `X-Forwarded-For` 最右侧项）计数，每 60 秒连续认证失败 20 次触发 `429 gateway_rate_limited`（满桶时优先淘汰未封禁桶，不清空已生效封禁）。
  - **已认证调用与并发护栏**：统一网关单助手每 60 秒最多 240 次请求、30 次任务/对话提交（超限返回 `429 gateway_rate_limited`）；对话网关同时最多运行 2 路单助手并发 / 4 路节点总并发（超限返回 `429 gateway_busy`，同 `mutationId` 幂等重试不受影响）。
- **本机 Coding Agent 免公网调用**：本机 NEUMA 暴露回环代理 `/cloud/gateway/v1/agents/<agentId>/*` 与 `/cloud/gateway/mcp/<agentId>`，自动复用现有 SSH 隧道透明流式转发至云端 `/gateway/*`（无需暴露任何公网端口），并在本地前置校验 256 KiB 请求体上限（`413 request_too_large`）与 60 秒上游空闲超时（`504 vm_gateway_timeout`）。
- **其他机器跨网凭 Key 调用**：在远端运行 `neuma vm setup --public-url https://<你的域名>` 设置 `NEUMA_GATEWAY_PUBLIC_URL`（仅允许 `https://` 域名根地址），并在 Nginx / Caddy 或 Cloudflare Tunnel 中**仅反代 `/gateway/` 路径**并透传 `Host` 与 `X-Forwarded-For`（单层反代建议使用 `$remote_addr` 覆写客户端伪造头）。NEUMA 服务端自身也会严格校验 `Host` 头（拒绝非回环、畸形或带 `@` 等 userinfo 的 `Host`），对非回环来源拦截 `/`、`/api/*` 与 `/cloud/gateway/*`（返回 403），确保管理面永不暴露到公网。
- 在本机单个智能体的 **运行与接口 → 云端托管** 中可直接勾选开放能力、签发/轮换一次性 API Key、一键复制本机或跨机 MCP 配置以及随时停用接口。

绑定信息保存在数据根的 `vm-binding.json`，节点配对密钥（加密保存）位于 `vm-pair-<绑定编号>.json`，远端配对锁文件位于远端数据根的 `vm-host-auth.json`（`0600`），离线状态与云端计划快照保存在 `vm-cache.json`（解绑时删除），工作区身份保存在 `vm-workspace.json`。重连时保持原转发端口，端口占用时先释放该端口。若工作区编号变更，先核对 SSH 目标和数据目录，再决定是否重新绑定。部署回执丢失时先查看远端列表。不要直接编辑绑定记录或复制整个本机数据目录。

<a id="schedules"></a>
## 定时任务与站内通知

1. 打开本机左侧「定时任务 → 新建计划」。已绑定 Linux 虚拟机时，可直接选择运行位置为 **云端托管（关机不中断）** 或 **本机运行**，无需切换浏览器标签页。选择云端托管时，如果挑中的助手尚未部署上云，可在弹窗内一键确认部署后继续保存。关闭网页和解除绑定都不会停止远端已保存的计划。
2. 选择已交付助手，填写名称和指令。例如选择周报助手，设置每周五 17 点、时区 `Asia/Shanghai`，指令为“从你的工作目录读取本周项目记录，整理进展和待跟进事项”。请先确保目标端（本机或云端）已配置模型且助手能访问所需资料。每次会单独发起一轮对话，沿用对应工作空间中助手的记忆、模型和工具权限，可能产生模型费用。请勿把凭据填进指令。
3. 选择仅一次、每天、周一至周五或每周。每周按开始日期的星期几执行，默认时区来自浏览器。保存后立即启用，可按「全部 / 云端 / 本机」筛选，并在同一列表中暂停、恢复、编辑、删除计划或停止正在进行的一次运行。云端离线时以只读快照展示上次同步的计划与通知，重连后恢复编辑与同步。助手版本变化后请编辑计划并重新确认。
4. 启动或回到本机工作台时，侧栏未读数与顶部站内提醒自动汇总本机与云端的新结果。点击提醒或打开「定时任务 → 通知与记录」，展开查看结果并标为已读（云端通知在在线时同步回写已读状态）。记录时间按查看设备的时区显示。没有外部消息或系统推送。执行完成表示助手已回复，涉及业务操作时仍需核对实际回执。

**离线与重启。** 后台每 10 秒检查到期计划，每个工作空间最多同时执行两次，同一计划不重叠。错过不超过 15 分钟会补跑一次，超时跳过并通知，周期计划继续安排未来时间。重启发现未结束记录时标记中断，不重复执行。夏令时跳过不存在的当地时刻，重复时刻只用第一次。工作空间最多保存 50 个计划和最近 60 次运行，每次结果最多显示 12000 个 UTF-16 代码单元。删除计划保留近期执行通知。

**本机接口。** 记录位于对应数据根的 `schedules.json`。当前工作台的 `GET /api/schedules` 返回本机助手、计划和通知（追加 `?summary=1` 仅返回未读数和最新未读编号）；当本机已绑定虚拟机时，自动附带 `cloud` 字段提供云端在线状态、计划、可选目标与通知（离线时回落到 `vm-cache.json` 快照）。`POST /api/schedules` 使用 JSON，默认操作本机计划，传入 `location: "cloud"` 与 `bindingId` 时通过 SSH 隧道代理到远端执行。创建时传 `action=create`、选中助手的 `agentId` 和 `delivery`、`title`、`message`、`frequency`（`once`、`daily`、`weekdays`、`weekly`）、`date`（YYYY-MM-DD）、`time`（HH:mm）、`zone`。编辑用 `edit` 并带原计划 `id`，后续以回执中的新编号为准。`pause`、`resume`、`delete` 使用计划编号，`cancel` 使用运行编号，`read` 带本次已查看的运行编号数组 `ids`。

## HTTP 与 MCP 支持范围

HTTP 操作绑定已评审的请求方法、相对路径模板和输入输出格式。查询参数、请求头、JSON、表单和文件上传可以按定义映射。文件上传仅通过宿主提供的当前任务材料或产物引用读取，不接受任意本地路径。服务地址与认证目标不能被运行参数覆盖，带凭据请求不跟随重定向。

MCP 使用官方 TypeScript SDK v2 的 Streamable HTTP，支持工具发现、工具调用、资源目录和固定资源读取。只有架构列出的工具或资源能够调用。工具的输入输出契约变化会停止对应操作；再次发现仅记录待核验信息，仍需更新评审后的定义。第三方任意 stdio 命令不会被自动安装执行。 官方 MCP 同样受账号在服务商处的资源授权约束。工作台会分别提示尚未授权、缺少适配、需要开发或当前无法支持。

OpenAPI 导入产生候选操作，不直接改变智能体权限。支持文档内部引用；远端引用和循环引用需要提供独立操作说明。

## 授权与凭据

从源码版迁移到新数据目录后，连接卡保留服务地址和普通设置。原本使用已保存凭据的连接会提示重新填写，在原卡片补填并保存即可。OAuth 连接先保存配置，再重新登录。无凭据的匿名连接仍可直接使用。旧任务继续绑定原授权。

登录采用授权码、PKCE 和独立本机回调，核对回调地址、状态、服务商身份及连接版本。初始化期间取消、断开登录请求或关闭连接池同样终止本次授权，迟到的发现响应和回调不能继续提交凭据。没有云端中转。服务商必须支持本机原生应用或公开客户端；需要其他认证方案的服务保留待接入状态，不会伪造授权成功。

macOS 钥匙串保存主密钥，具体凭据保存在每个智能体的私有加密仓库中。业务配置只保存引用。旧明文连接在首次使用或更新时迁移；钥匙串不可用或保存失败时停止操作并保留原配置。凭据不返回页面、模型和生成代码，也不进入交付快照。

撤销连接会立即阻止旧任务继续调用。登录换账号或授权范围收紧会增加授权版本；刷新响应省略 scope 时保留已有授权范围，正常令牌刷新不会无故使任务失效。外部操作已经完成后发生本地状态保存失败时，不会自动重复发送操作。应用/流程在分派前持久保存尝试编号，HTTP/MCP 在真正调用前再次检查该屏障及取消信号。调用发出后超时、断线、解析或结果校验失败保守视为结果未知，不凭通用 HTTP 状态码猜测未生效；该尝试后续分派被阻断。流程进入待核实，核实请求绑定当前 attemptId；取消同样不能证明外部操作未发生。

## 大结果与作用范围

单次 HTTP 接收最多 20 MiB。JSON 结果超过 128 KiB 时保存为私有结果引用，可按分页读取。结果与授权元数据采用紧凑 JSON，整份最多 25 MiB。读取旧版缩进文件时，格式空白不会占用紧凑记录的容量。结果绑定智能体、连接以及私聊或具体群任务范围，其他范围不能读取。运行中不会把结果引用当作文件路径使用。

## 实现入口和测试

- `AgentConnectionStore` 提供 `call`、`test`、`discover`、`authorize`、授权状态/取消、`readResult` 和 `close`，实现位于 [agent-connections.mts](../src/agents/agent-connections.mts)。
- HTTP、MCP、OAuth、凭据仓库与设计契约位于 `src/connections/`。
- [连接协议测试](../test/services/connections-protocols.test.mts)通过显式的 `credentialKeySource` 提供固定测试密钥，不访问真实钥匙串；OAuth 与 MCP 使用本机模拟服务。它们覆盖只读 POST、授权、凭据、发现与配置版本等协议行为，不证明正式业务账户的权限或数据检索质量。

健康检查 `GET /api/health` 通过 `runtime.engine="neuma"` 标识当前执行器，`runtime.configured` 表示是否配置模型。保留旧键 `pi` 指向同一组信息。新项目检查结果的 `source` 与项目对话的 `engine` 使用 `neuma`，历史记录中的旧标记保持原样。

## 从 Codex 调用智能体

打开已就绪智能体的“运行与接口”，在“本机接口”勾选“允许与智能体对话”，点击“开启接口”。调用方可以给这个智能体派任务，它会使用自己的工作指令、记忆、模型和可用业务工具。若只需某个已交付动作，可以单独勾选该动作。纯对话助手也可以单独授权对话。接口默认关闭，每个助手只在本机回环地址提供独立端口。开启或点击“更新接口”都会生成新令牌，令牌只显示一次，NEUMA 只保存其摘要。启用后分别复制设置页给出的 MCP 或 API 地址，离开面板后令牌即从界面清除。更新后同步替换调用方的令牌，点“停用接口”可撤销后续访问。

在这台 Mac 的 zsh 终端执行下面的命令，在相应提示处粘贴设置页的 **MCP 地址** 和 **访问令牌**。令牌输入时不回显。为多个智能体接入时，分别给每个服务器和令牌变量取名。

```zsh
read -r 'NEUMA_MCP_URL?MCP 地址：'
read -rs 'NEUMA_AGENT_TOKEN?接口令牌：'
export NEUMA_AGENT_TOKEN
codex mcp add neuma_agent --url "$NEUMA_MCP_URL" --bearer-token-env-var NEUMA_AGENT_TOKEN
codex
```

在 Codex 中可以说“请用 neuma_agent 整理这些记录，等它完成后把周报给我”。Codex 调用 `ask_agent` 拿到 `taskId` 和 `conversationId`，用 `get_task` 查询到终态，成功回复在 `result.reply` 中。追问时传回同一个 `conversationId` 并使用新的 `mutationId`。新终端需要重新提供令牌。使用桌面端时，在 MCP 服务器设置中选 Streamable HTTP，使用同一地址，并确保运行 Codex 的进程能读取令牌环境变量。[OpenAI MCP 配置说明](https://learn.chatgpt.com/docs/extend/mcp)

如果本机 API 可访问，但 Codex 在初始化 MCP 时提示连接失败，请检查启动 Codex 的进程所用的代理。将 `127.0.0.1` 和 `localhost` 加入该代理的绕过列表。通过终端环境变量配置代理时，在现有的 `NO_PROXY` 和 `no_proxy` 列表中追加这两个地址。若已发现工具而调用时提示需要批准，请在 Codex 的交互会话里确认本次委派。

2026-11-22 使用本机 Codex CLI 0.171.0-alpha.13 实测了 Streamable HTTP 接入。CLI 发现 `ask_agent`，向临时看板助手提交任务，再通过 `get_task` 取得全年数据的回复。两端模型使用本机测试替身，看板动作、MCP 通信、任务执行和结果读取使用实际实现。

### 从程序使用 REST

从界面复制 **API 地址** 作为基础地址。所有请求都带 `Authorization: Bearer <接口令牌>`，提交使用 `Content-Type: application/json`。先 `GET /actions` 获取当前 `deliveryVersion` 和动作列表，响应含 `conversationVersion` 时可发起对话。向基础地址下的 `/turns` 发送 POST 请求，例如：

```json
{
  "message": "把这些记录整理成周报：完成客户访谈，周五交付初稿。",
  "mutationId": "weekly-report-round-01",
  "deliveryVersion": "<从 GET /actions 取得的完整值>"
}
```

接受后返回 HTTP 202。以 `GET /tasks/<taskId>?deliveryVersion=<URL 编码后的版本>` 查询进度，以 `POST /tasks/<taskId>/cancel` 和含 `deliveryVersion` 的 JSON 停止任务。重试同一份请求时沿用原编号，换输入或开始下一轮使用新编号。同一会话的上一轮仍在运行时提交新轮次会收到 409。

REST 和 MCP 均可通过可选字段 `files: [{"name":"材料.md","data":"<base64>"}]` 附上小文件，每轮最多十个。任务文字为 1 至 12000 字，含 base64 和协议元数据的完整请求最多 256 KiB。文件名、格式按 NEUMA 材料规则校验。对话材料保存在该授权的会话目录，追问可以继续使用。发起新会话时省略 `conversationId`。

已授权的应用动作仍可通过 `POST /tasks` 或 MCP 工具 `run_<动作编号>` 提交。两类任务都支持 `get_task`、`cancel_task` 和 `read_artifact`。只按该授权任务登记的产物索引读取不可变快照，使用 `nextOffset` 续读并核对完整的 `sha256` 与 `size`。API 也支持 `GET /tasks/<taskId>/artifacts/<索引>?deliveryVersion=<URL 编码后的版本>`。[网关实现](../src/services/service-gateway.mts) · [对话任务](../src/services/gateway-turns.mts)

支持 HTTP MCP 的客户端直接使用设置页的 MCP 地址。只接受 stdio 的客户端可使用工作台管理接口 `GET /api/agents/<智能体编号>/gateway` 返回的 `bridge.command` 和 `bridge.args` 启动 NEUMA 本地桥接，并通过子进程环境变量 `NEUMA_MCP_TOKEN` 提供令牌。桥接使用官方 MCP SDK 连接该智能体的本机回环地址（同样兼容本机云端代理路径 `/cloud/gateway/mcp/<智能体编号>` 与主端口路径 `/gateway/mcp/<智能体编号>`）。若助手部署在云端虚拟机，可在单个智能体的「运行与接口 → 云端托管」直接签发云端一次性 API Key 并复制本机或跨机 MCP 配置，详见[虚拟机托管](#vm-hosting)。

工作台私聊任务的“下载产物”会在发送文件前选定一个快照并校验大小和 SHA-256。下载期间即使任务重新登记同名文件，本次响应的全部字节仍来自已选快照。

接口随 NEUMA 后端运行，关闭网页后任务可以继续。后端重启时恢复原端口，已完成的任务和会话可以继续查询和追问，未完成的轮次记为中断。原端口被占用时界面会显示失败。重新发布会更换令牌并中断旧授权下运行中的对话，新授权只能查询自身任务。更新智能体版本后，请在设置中重新发布所需权限。

网关对话使用托管动作时，NEUMA 按会话启动进程。每个 NEUMA 后台最多保留四个空闲进程，空闲两分钟后回收。后续追问按需启动进程，跨轮业务数据通过原会话范围的 `ctx.state` 或工作文件读取。

## 工作台对话队列

桌面端随首轮请求带上 `queue`。主聊使用 `POST /api/main/conversations/{id}/operations` 的 `mutationId` 作为首轮编号。工作助手使用 `POST /api/agents/turn`，同时传入 `agentId`、`sessionId`、`queue.id` 和 `queue.conversationId`。项目助手使用 `POST /api/projects/turn`，以 `sessionId` 区分会话，首轮编号为 `queue.id`。普通调用可以省略 `queue`，原流式接口继续可用。

通过 `POST /api/conversation-queue` 读取进度、回复和待处理消息。示例查询主聊队列。

```json
{ "domain": "main", "conversationId": "main_example", "action": "view" }
```

- `domain` 支持 `main`、`agent`、`project`。工作助手还需要 `agentId`。返回的 `queue` 为当前记录或 `null`。
- 修改时携带查询所得的 `generation`、最后一个 `runs` 条目的 `id` 作为 `target`，以及本次操作独立的 `mutationId`。相同修改重试复用原编号。过期操作不能修改下一轮。
- `enqueue` 传 `mode`（`steer` 或 `follow_up`）、`message` 和可选的 `attachmentIds`。项目助手不接收附件。仅在 `canSteer` 允许时可以引导。排队项按 `id` 执行 `edit`、`withdraw` 或 `promote`。未应用的引导可用 `defer` 改回排队。`stop` 仅停止目标轮次并暂停队列。
- 本机数据根下的 `conversation-queues/` 保存当前队列、消息正文、附件编号和执行结果。运行中的增量文本仅用于实时展示。刷新后读取原队列，后台重启后不会重新执行未完成的操作。删除主聊、工作助手对话或工作助手时清除对应记录。

## 工作台私聊引用

工作台通过 `GET /api/agents/<智能体编号>/conversations/<对话编号>` 读取私聊，通过同一路径的 `POST` 保存。第四版记录的用户消息可带 `quotes`，续写时保留原消息的引用。旧客户端若丢弃已有引用，服务端会返回 `conversation_schema_upgrade_required`。刷新工作台并重新读取对话后再保存。引用草稿只保存在本机浏览器中。

工作台调用 `POST /api/agents/turn` 时，将引用与本轮问题一并组装到 `message`。外部服务网关和 MCP 的参数保持不变。详见[私聊引用字段](node-flow-and-fields.md#工作助手私聊引用说明)。

## 工作台群组删除

工作台在用户确认后，逐个向 `POST /api/groups/<群编号>/remove` 提交 `confirm: true`、所见群资料的 `expectedVersion` 和本次删除的 `mutationId`。普通群和归档群使用同一入口。版本冲突后重新读取并核对，相同版本请求的结果未知时沿用原操作编号重试。

删除先持久化回执，再停止本群执行并清理群记录及材料文件。返回 `removed`、`groupId` 和 `cleanupPending`。若部分文件暂时无法清理，重复原请求或重启服务会再次清理。已删除群组从列表移除，旧链接及迟到请求返回 `group_deleted`。见[本机路由](../src/collaboration/collaboration-api.mts)、[存储与复查](../src/collaboration/group-store.mts)和[接口用例](../test/collaboration/collaboration-api.test.mts)。

## 工作台群决定

工作台用 `GET /api/groups/<群编号>` 读取 `group.version`、公开消息及 `decisions`。在群设置里单独向同一路径提交 `POST`，请求体包含刚读到的 `expectedVersion`、本次操作的 `mutationId` 和一项 `decision`。相同请求重试沿用操作编号，版本冲突后重新读取。主助理和群成员没有设置决定的工具。

| `decision.action` | 其他字段 | 行为 |
| --- | --- | --- |
| `confirm` | `sourceMessageId`、`text`、可选 `expiresAt` | 来源须为本群用户自己的公开发言。同一来源仅存一条，每群最多 12 条，每条 1～500 字 |
| `edit` | `id`、`text`、可选 `expiresAt` | 保留来源，更新内容与确认时间。省略到期时间会清除原来的到期日 |
| `revoke` | `id` | 撤回后不再向后续轮次提供该条决定，保留历史发言 |

`expiresAt` 使用带毫秒和 `Z` 的未来 UTC 时间，工作台将本地所选日期的日末转换后提交。过期项仍可管理，删除来源话题时一并删除对应决定。决定不改变文件、联网或工作权限。见[工作台路由](../src/collaboration/collaboration-api.mts)、[决定校验](../src/collaboration/group-decisions.mts)和[接口测试](../test/collaboration/collaboration-api.test.mts)。

## 工作台群上下文

这些是本机工作台的用户操作。主助理、群成员和业务工具没有代改群预算或他人记录的入口。与[群决定](#工作台群决定)一样，先读群的当前版本。单独向 `POST /api/groups/<群编号>` 发送 `expectedVersion`、`mutationId`，再带一个或两个设置字段。不可混入名称、成员或决定。

| 字段 | 可选值 | 旧记录缺省行为 |
| --- | --- | --- |
| `contextBudget` | 数字 `64000`、`128000`、`256000`、`512000`，或字符串 `"model"` | 256,000 token，受单次有效窗口约束 |
| `contextPolicy` | `auto` 自动，`extract` 无新增模型摘要，`select` 手动，`legacy` 旧版读取 | `auto`。兼容策略仍核对窗口、权限和记账 |

成员记录使用 `/api/groups/<群编号>/tasks/<任务编号>/members/<成员编号>/context`。任务成员还须在群内。读取、预览和应用沿用同一路径。

1. `GET` 返回 `revision`、`target`、`policy`、`items`、`materials`、`directory`、`calls` 和可能存在的 `undo`。逐次记录分开返回有效输入预算 `input`、发送前估算 `estimated` 和可选的 `usage`。本项目归一化后的实际输入合计为 `usage.input + cacheRead + cacheWrite`。没有用量时显示未知，旧任务不推算。
2. `POST` 预览时带刚读取的 `revision`、`action` 和不重复的 `ids`，一次 1～500 项。操作有 `compact`、`restore`、`lock`、`unlock`。`undo` 取当前成员该任务最后一次编辑，不需要 `ids`。预览返回 `count`、`skipped`、`savings`、`temporary`、`samples` 和 `confirmation`，不会修改记录。
3. 用户确认后原样重发预览请求并加上 `confirmation`。服务端再次校验并串行写入，返回 `applied` 和 `count`。若成员、任务、原件或选择已变化，重新读取和预览。已应用的确认不能重复使用，响应丢失时先读取核实。归档群只读。
4. 发言和工具组使用 `items[].id`。新增材料锁定只接受本任务可读原件的 `range:<材料编号>:<start>:<end>`，使用 UTF-16 从零起算的左闭右开区间，单段至多 24,000，每人每任务至多 32 段。旧版本、越界和拆分代理对的选择会被拒绝。长期记录仅存编号和版本。临时回执正文随会话释放。

见[接口实现](../src/collaboration/collaboration-api.mts)、[成员记录校验](../src/collaboration/group-context-history.mts)及[桌面示例](group-interaction-guide.md#context)。

## 工作台群交付

新建任务的 `handoffVersion` 为 `1`。正式工作启动时在 `jobs[].inputVersion` 记录本次输入指纹。工作文件的 `childId` 对应产出子任务，整合者直接发布的汇总文件可以没有该字段。用子任务的 `artifactIds` 查其已提交产出，用整个任务的 `artifactIds` 查最终引用。旧记录缺少版本字段时沿用原规则。无需在发消息时传这些字段，详见[交接规则](group-collaboration-plan.md#handoff-plan)。

工作台沿用 `GET /api/groups/<群编号>` 读取任务、公开消息和文件清单。用户发言的 `attachmentIds` 记录这条消息主动选中的附件，可与任务中继承的材料区分。旧消息没有该字段时，首轮讨论不自动带入历史附件正文。

- 以当前话题、交付消息的 `taskId` 和该任务的 `artifactIds` 共同确认文件，剔除子任务的 `supersededArtifactIds`。文件总表也保留过程稿。部分交付仍按实际状态展示。
- 用 `GET /api/groups/<群编号>/artifacts/<成果编号>` 读取 `content` 和 `artifact`。工作台将返回正文按 UTF-8 下载。文件校验用 `artifact.sha256`，原有 `hash` 是内部序列化指纹。
- 新成果可含 `verification`，展示核对到的引文或位置次数、未核验的编号及可识别的口播段落汇总。缺失时不推断已核验。见[核验范围与工具](group-collaboration-plan.md#group-fields)和[工作台接口](../src/collaboration/collaboration-api.mts)。

## 托管页面的单次组件准入

该入口仅用于工作台本机的研发控制。它不属于已交付助手的 REST 动作或 MCP 工具。研发记录中的 `pageProposal` 给出 `digest`、包名、精确版本、目的、试打包字节数和全部包的来源及许可。目录外的第三方代码与页面共用执行环境，可能接触本页数据和已授权动作。探测只在断网、无真实材料和页面桥的独立浏览器中运行。

在原助手的研发详情上作出决定后，工作台向 `POST /api/agents/{id}/development/page-library` 提交 `{runId,digest,approved}`。前两项从当前研发记录与提案原样取值，最后一项是布尔值。当前制作仍在运行、审批对象已变、架构不一致或重复提交时拒绝。批准时重查原提案及核实清单，只对这次研发有效。拒绝后规划可以选择兼容方案。接口返回更新后的 `development`，继续制作仍走原研发恢复入口。

此决定不增加业务联网、材料、凭据或新动作权限。[工作台请求](../public/agent-runtime.ts)和[控制器](../src/development/development.mts)使用同一个研发编号。参考[研发选库规则](node-flow-and-fields.md#agent-environments)。

## 工作台需求与制作回执

主聊展示需求后，澄清和确认请求都带上当前 `context.agentId` 和 `context.version`，对应字段为 `expectedRequirementAgentId` 和 `expectedRequirementVersion`。当前助手或版本不匹配、待确认时缺少整组版本信息，后台提交接口会在受理前返回 HTTP 409 和 `conversation_conflict`。若只提供一个字段或值无效，请先修正请求。重新读取原对话，展示最新差异，等用户核对后再发送新请求。若另一对话已保存不同的正式需求或返需选择，主聊会展示冲突并暂停制作。

独立会话 `POST /api/requirements/turn` 沿用服务端的 `requirementSessionId` 与 `requirementVersion`。普通响应的 `reply`、NDJSON 的 `text-delta` 拼接结果和 `done.result.reply` 展示同一份答复。保留 `draft`、`summary`、`question`、`confirmationQuestion` 和 `status` 等字段，旧记录缺少 `reply` 时仍可按原方式展示。`systemReviewPending=true` 表示系统仍需核实。纯答疑可以只有解释，`question=null` 不表示已确认。每轮成功后沿用最新会话版本，重试同一请求复用原 `requestId`。

主聊的 `context.discussing=true` 表示当前可继续讨论，面板暂时隐藏此前的追问。两个入口可用 `displayFields.task` 和 `displayFields.deliverable` 展示已核实的具体内容。确认、保存和版本校验仍使用原 `draft`。近期对话、候选选项和证据由服务端维护，客户端无需回填。

主聊后台确认时先保存，再提交制作。若上下文 `buildSubmission.submitted=false`，用对应的 `operationId` 读取原操作回执。核对所属助手、操作编号和代次后再显示已提交。确认需求、提交制作、验收通过是三个不同结果。[需求与交接规则](node-flow-and-fields.md#二节点-1需求澄清与确认srcrequirements)

### 制作详情的页面试用图片

工作台从 `GET /api/agents/{id}/development?runId={runId}` 的研发摘要读取 `pageChecks`。`trials[]` 按时间记录试用版本、已确认步骤、失败位置、后续复测及 `images` 张数。`pageChecks.formal` 是当前候选的正式检查结果，`verification` 可补充视觉待验原因。已形成对应交付包时，`trials[].formal` 显示当版正式结果。匹配时核对架构、批次、计划、源码、构建和交付包编号。已通过试用不触发版本切换。

展开有图片的记录时，工作台按需访问 `GET /api/agents/{id}/development/{runId}/{trialId}/{index}.png`。`runId` 和 `trialId` 取原记录的 `dev_…` 与 `trial_…`，索引从 0 开始且仅可为 0 或 1。服务端先核对助手、批次、轨迹、逐步回执和文件摘要，返回 `image/png` 并禁止缓存与跨源嵌入。所有权不符、图片不存在或证据改变时返回 404。该入口不接受文件路径，不对工作助手开放。[路由](../src/server.mts) · [证据读取](../src/development/page-probe-record.mts)

## 桌面旅程的本机只读查询

在源码检出中运行 `npm run e2e:journey -- --live --observe --url http://127.0.0.1:3000 --agent <agentId>`。观察器通过工作台本机 HTTP 接口读取已保存的状态。以下路径均以 `/api/agents/<agentId>` 为前缀。

| GET 路径 | 读取结果 |
| --- | --- |
| `/requirements` | 该智能体最新的主聊需求摘要和对话编号。查询只读已提交文件。 |
| `/operations/<operationId>`、`/development?runId=<developmentId>` | 指定操作回执或属于该智能体的研发批次摘要。 |
| `/application`、`/application/state?deliveryVersion=<版本>` | 活动清单和绑定该版本的页面状态。 |
| `/application/page-resource?deliveryVersion=<版本>&path=<资源路径>` | 当前清单列出的单个页面资源，返回版本、路径、SHA-256 和 Base64 内容。 |

观察页的独立回环宿主只转发指定智能体的只读查询。浏览器中的写入请求在观察器本地被拒绝。[命令及场景格式](npm-installation.md#完整桌面用户旅程)

隔离旅程的 `--record-sample` 会创建独立的回环模型代理，按当前进程配置转发到选定上游。代理的监听端口和访问凭据仅在本次运行有效。`--replay` 从样本启动本机模型服务，重新运行控制器与浏览器验收，无需配置供应商密钥。[模型录制、脱敏与回放](npm-installation.md#完整桌面用户旅程)

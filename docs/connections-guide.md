# NEUMA 连接配置与验证

本文适用于 Apple 芯片 Mac。业务连接部分的核对基线为 2026-10-25 的 `e4f1974`。本机对话委派部分对应当前工作区源码。具体业务服务的可用性以该服务的授权和实际调用结果为准。

连接是智能体访问外部服务的入口。数据库、知识库和业务系统均通过已设计的 HTTP API 或 MCP 连接使用；不会自动安装数据库驱动，也不会因发现某个工具就授权执行它。

## 配置流程

1. 在智能体设置的“连接与模型”中打开架构要求的连接卡片。
2. 填写服务地址，并选择匿名、访问令牌、请求头密钥、账号密码或登录授权。
3. 登录授权使用服务商页面。完成后返回 NEUMA，点击“刷新连接状态”。需要客户端注册的服务填写官方客户端编号；支持公开客户端动态注册的服务可以自动注册。
4. MCP 点击“发现工具与资源”；HTTP 可以导入 OpenAPI 3 JSON。资源选择项由已经评审的只读操作读取，选择完成后保存。
5. 点击“测试连接”。只有明确定义为无副作用的操作会执行测试；只读 POST 检索也支持。没有安全测试接口时显示“已配置，尚未验证”，正常任务的真实调用成功后再记录验证状态。

配置表单只使用平台支持的字段，不执行外部说明或模型生成的脚本。没有未保存修改时，“刷新连接状态”同步最新配置；已有草稿时保留输入及其原始版本，其他窗口已更新的配置会阻止旧草稿保存。可以点击“放弃修改并刷新”丢弃本机草稿、清空凭据输入并读取最新配置。切换智能体和迟到请求不会覆盖未保存的输入；成功保存后清空本次已提交的凭据输入，保存期间的新输入继续保留。

当前运行版本与已经通过评审的新方案分别显示。新方案初次查看继承当前配置，但修改和清除只作用于该候选配置；正式激活后才切换活动指针。任务保存启动时的配置方案，版本回退可以恢复旧指针。当前活动授权被撤销后，继承同一授权的历史方案也不能继续使用它。

## HTTP 与 MCP 支持范围

HTTP 操作绑定已评审的请求方法、相对路径模板和输入输出格式。查询参数、请求头、JSON、表单和文件上传可以按定义映射。文件上传仅通过宿主提供的当前任务材料或产物引用读取，不接受任意本地路径。服务地址与认证目标不能被运行参数覆盖，带凭据请求不跟随重定向。

MCP 使用官方 TypeScript SDK v2 的 Streamable HTTP，支持工具发现、工具调用、资源目录和固定资源读取。只有架构列出的工具或资源能够调用。工具的输入输出契约变化会停止对应操作；再次发现仅记录待核验信息，仍需更新评审后的定义。第三方任意 stdio 命令不会被自动安装执行。

OpenAPI 导入产生候选操作，不直接改变智能体权限。支持文档内部引用；远端引用和循环引用需要提供独立操作说明。

## 授权与凭据

登录采用授权码、PKCE 和独立本机回调，核对回调地址、状态、服务商身份及连接版本。初始化期间取消、断开登录请求或关闭连接池同样终止本次授权，迟到的发现响应和回调不能继续提交凭据。没有云端中转。服务商必须支持本机原生应用或公开客户端；需要其他认证方案的服务保留待接入状态，不会伪造授权成功。

macOS 钥匙串保存主密钥，具体凭据保存在每个智能体的私有加密仓库中。业务配置只保存引用。旧明文连接在首次使用或更新时迁移；钥匙串不可用或保存失败时停止操作并保留原配置。凭据不返回页面、模型和生成代码，也不进入交付快照。

撤销连接会立即阻止旧任务继续调用。登录换账号或授权范围收紧会增加授权版本；刷新响应省略 scope 时保留已有授权范围，正常令牌刷新不会无故使任务失效。外部操作已经完成后发生本地状态保存失败时，不会自动重复发送操作。应用/流程在分派前持久保存尝试编号，HTTP/MCP 在真正调用前再次检查该屏障及取消信号。调用发出后超时、断线、解析或结果校验失败保守视为结果未知，不凭通用 HTTP 状态码猜测未生效；该尝试后续分派被阻断。流程进入待核实，核实请求绑定当前 attemptId；取消同样不能证明外部操作未发生。

## 大结果与作用范围

单次 HTTP 接收最多 20 MiB。JSON 结果超过 128 KiB 时保存为私有结果引用，可按分页读取。结果与授权元数据采用紧凑 JSON，整份最多 25 MiB。读取旧版缩进文件时，格式空白不会占用紧凑记录的容量。结果绑定智能体、连接以及私聊或具体群任务范围，其他范围不能读取。运行中不会把结果引用当作文件路径使用。

## 实现入口和测试

- `AgentConnectionStore` 提供 `call`、`test`、`discover`、`authorize`、授权状态/取消、`readResult` 和 `close`，实现位于 [agent-connections.mts](../src/agents/agent-connections.mts)。
- HTTP、MCP、OAuth、凭据仓库与设计契约位于 `src/connections/`。
- [连接协议测试](../test/services/connections-protocols.test.mts)通过显式的 `credentialKeySource` 提供固定测试密钥，不访问真实钥匙串；OAuth 与 MCP 使用本机模拟服务。它们覆盖只读 POST、授权、凭据、发现与配置版本等协议行为，不证明正式业务账户的权限或数据检索质量。

## 从 Codex 调用智能体

打开已就绪智能体的“运行与接口”，在“本机接口”勾选“允许与智能体对话”，点击“开启接口”。调用方可以给这个智能体派任务，它会使用自己的工作指令、记忆、模型和可用业务工具。若只需某个已交付动作，可以单独勾选该动作。每个智能体使用独立本机端口，接口默认关闭。开启或点击“更新接口”都会生成新令牌，令牌只显示一次，NEUMA 只保存其摘要。更新后请同步替换调用方使用的令牌。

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

已授权的应用动作仍可通过 `POST /tasks` 或 MCP 工具 `run_<动作编号>` 提交。两类任务都支持 `get_task`、`cancel_task` 和 `read_artifact`。按任务返回的产物索引读取不可变快照，使用 `nextOffset` 续读并核对完整的 `sha256` 与 `size`。API 也支持 `GET /tasks/<taskId>/artifacts/<索引>?deliveryVersion=<URL 编码后的版本>`。[网关实现](../src/services/service-gateway.mts) · [对话任务](../src/services/gateway-turns.mts)

支持 HTTP MCP 的客户端直接使用设置页的 MCP 地址。只接受 stdio 的客户端可使用工作台管理接口 `GET /api/agents/<智能体编号>/gateway` 返回的 `bridge.command` 和 `bridge.args` 启动 NEUMA 本地桥接，并通过子进程环境变量 `NEUMA_MCP_TOKEN` 提供令牌。桥接使用官方 MCP SDK 连接该智能体的本机回环地址。

接口随 NEUMA 后端运行，关闭网页后任务可以继续。后端重启时恢复原端口，已完成的任务和会话可以继续查询和追问，未完成的轮次记为中断。原端口被占用时界面会显示失败。重新发布会更换令牌并中断旧授权下运行中的对话，新授权只能查询自身任务。更新智能体版本后，请在设置中重新发布所需权限。

## 桌面旅程的本机只读查询

在源码检出中运行 `npm run e2e:journey -- --live --observe --url http://127.0.0.1:3000 --agent <agentId>`。观察器通过工作台本机 HTTP 接口读取已保存的状态。以下路径均以 `/api/agents/<agentId>` 为前缀。

| GET 路径 | 读取结果 |
| --- | --- |
| `/requirements` | 该智能体最新的主聊需求摘要和对话编号。查询只读已提交文件。 |
| `/operations/<operationId>`、`/development?runId=<developmentId>` | 指定操作回执或属于该智能体的研发批次摘要。 |
| `/application`、`/application/state?deliveryVersion=<版本>` | 活动清单和绑定该版本的页面状态。 |
| `/application/page-resource?deliveryVersion=<版本>&path=<资源路径>` | 当前清单列出的单个页面资源，返回版本、路径、SHA-256 和 Base64 内容。 |

观察页的独立回环宿主只转发指定智能体的只读查询。浏览器中的写入请求在观察器本地被拒绝。[命令及场景格式](npm-installation.md#完整桌面用户旅程)

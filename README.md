<div align="center">

<h1>NEUMA</h1>

<p><strong>简体中文</strong> &nbsp;|&nbsp; <a href="./README.en.md" lang="en">English</a></p>

<p><strong>纽玛 · 本机智能体工作台</strong><br>把反复要做的工作，变成可以复用的助手</p>

<p>
  <a href="#源码开发"><img src="https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&amp;logo=typescript&amp;logoColor=white" alt="TypeScript" height="24"></a>
  &nbsp;
  <a href="#快速开始"><img src="https://img.shields.io/badge/Node.js-339933?style=flat-square&amp;logo=nodedotjs&amp;logoColor=white" alt="Node.js" height="24"></a>
  &nbsp;
  <a href="#快速开始"><img src="https://img.shields.io/badge/macOS-Apple%20Silicon-black?style=flat-square&amp;logo=apple&amp;logoColor=white" alt="macOS · Apple Silicon" height="24"></a>
  &nbsp;
  <a href="https://github.com/Chriss09-ui/NEUMA/stargazers"><img src="https://img.shields.io/github/stars/Chriss09-ui/NEUMA?style=flat-square&amp;logo=github&amp;label=Stars" alt="GitHub Stars" height="24"></a>
</p>

<p>
  <a href="#快速开始"><strong>快速开始</strong></a>
  &nbsp; · &nbsp;
  <a href="#工作台入口">工作台入口</a>
  &nbsp; · &nbsp;
  <a href="#数据与运行范围">数据与运行范围</a>
  &nbsp; · &nbsp;
  <a href="#源码开发">源码开发</a>
</p>

</div>

<p align="center">
  <strong>下个周五，不用从头说</strong> · 90 秒产品演示 · 建议开启声音
</p>

https://github.com/user-attachments/assets/a2ce0a3c-3229-4dd3-ae2c-f1924bbbc089

你可以在主对话里描述一项反复要做的工作，比如把每周的零散记录整理成周报。NEUMA 会和你一起确认需要哪些材料、按什么规则整理、最后交付什么，再制作一个可以反复使用的助手。

需要表单、筛选或导出时，NEUMA 还可以生成配套应用。多个助手也能组成群组，共享材料、分工并汇总结果。

<details>
<summary>查看工作台截图</summary>

![在主对话里创建周报助手，右侧核对需求](docs/images/readme-workspace.jpg)

*主对话和右侧的需求说明，使用演示数据。*

</details>

## 快速开始

### 1. 安装并启动工作台

[试用包](https://www.npmjs.com/package/@chrissliu/neuma)按平台发布。先核对[系统要求](docs/npm-installation.md#1-当前支持与发布状态)，再运行对应平台的命令。

**Windows x64** · 需要 x64 版 Node.js 26+。登录 Windows 桌面后，打开 PowerShell 运行。

```powershell
npm.cmd install -g @chrissliu/neuma@windows
neuma.cmd doctor
neuma.cmd
```

**Apple 芯片 Mac** · 需要 macOS 14+，推荐 ARM64 版 Node.js 26+。

```sh
npm install -g @chrissliu/neuma@preview
neuma
```

**Linux x64** · 需要 glibc，推荐 Ubuntu 24.04 桌面版和 x64 版 Node.js 26+。页面验收使用支持沙箱的系统版 Chrome 或 Chromium。

```sh
npm install -g @chrissliu/neuma@linux
neuma doctor
neuma
```

首次使用可运行 `neuma doctor`（Windows 用 `neuma.cmd doctor`）检查本机运行和隔离能力。启动后请保持终端运行。如果浏览器没有自动打开，访问终端显示的地址，默认是 `http://127.0.0.1:3000`。

更新时先按 Ctrl+C 停止服务，再重复安装和启动命令。[启动参数与更新说明](docs/npm-installation.md#2-安装启动与更新)

### 2. 连接模型

打开左下角 **设置 → 模型服务**，选择服务商，填好配置后可点「测试连接」再保存。测试和日常请求都可能产生模型费用。

| 服务 | 需要准备 |
| --- | --- |
| OpenAI | 填写 OpenAI API Key，或在启动前设置 `OPENAI_API_KEY` |
| Google Cloud · Vertex AI | 启用 Vertex AI API，填写项目 ID，首次使用时运行 `gcloud auth application-default login` |
| 兼容接口 | 填写以 `/chat/completions` 结尾的接口地址、模型名和 API Key。模型需支持流式回复和工具调用 |

### 3. 创建第一个智能体

在左侧打开 **NEUMA**，试着输入这句话。

> 帮我做个周报助手，把工作记录和周会纪要整理成一份周报。同一件事只写一次，先写本周成果，再列下周安排。

1. 在右侧 **需求说明** 中核对草稿。材料从哪来、重复事项怎样合并，都可以在确认前继续讨论。按次使用且数量不影响交付时，NEUMA 核实后可以保留“规模未约定”。如果要求批量完整处理，仍会核对影响交付的数量范围。
2. 看到「等你确认」后，点 **确认需求并开始制作**。NEUMA 会设计并评审方案。能用现有工具完成的任务可直接生成助手的工作指令，需要开发应用时则继续[研发和验收](docs/node-flow-and-fields.md#研发五阶段)。
3. 助手就绪后，从 **我的智能体** 打开周报助手，粘贴工作记录或上传文件。下周打开同一个助手，换上新材料即可。

### 4. 在原助手上迭代

想跟进下周的任务时，在「我的智能体」里找到周报助手，点 **让 NEUMA 迭代**。

> 原来的周报照常生成。把下周安排另列成跟进清单，显示负责人、事项和截止时间，能按负责人筛选并导出。

核对变更后点「确认本次修改并开始制作」。如果交付内容包含页面，可以在「应用」和「对话」之间切换，也可以在页面里展开「助手」。

## 工作台入口

| 入口 | 常用操作 |
| --- | --- |
| **NEUMA** | 创建或修改助手，向群组派发任务，查询进度 |
| **我的智能体** | 打开助手和应用，查看历史记录、记忆和产物，复用已上传的材料。可批量删除智能体 |
| **我的群组** | 让多个助手共享材料、分工处理、互相审阅并汇总结果。可批量删除群组 |
| **管理项目** | 添加已有的本机项目，配置启动方式，查看运行状态和端口 |
| **Skill 管理** | 搜索、导入本机技能，查看配套文件，编辑可写的 `SKILL.md` |

主聊、工作助手私聊和项目助手正在回复时，按 Enter 或点「排队发送」（Follow-up），可以等这一轮完成后再做下一件事。想调整当前任务，按 ⌘ / Ctrl + Enter 或点「立即引导」（Steer）。助手会在下一次判断时读到补充，已经开始的操作会保留。Shift + Enter 换行。

排队消息可以编辑、撤回或改为引导。停止、失败或需要确认时，剩余消息会暂停。核对结果后，点「取回」放回输入框再发送。群聊仍按原来的发言和接话规则处理。

在助手对话里，可以选中文字引用追问，也可以让助手把步骤画成流程图，逐步查看或下载 SVG、PNG。未发送的文字和附件可以在「草稿」里找回。

### 多个助手一起工作

在「我的群组」点「创建群组」，填写群名，选择成员。发送消息时选中要共享的材料，用 `@` 指定成员，也可以让成员自行分工。

例如，让资料助手整理本周成果、纪要助手核对负责人和时间，最后由周报助手合稿。在「任务」查看分工和进度，在「材料与成果」查看或下载定稿。[群组协作指南](docs/group-interaction-guide.md#quick)

### 管理已有本机项目

打开「管理项目」，点「＋ 添加项目」，选择项目文件夹后点击「添加并自动配置」。识别启动方式后，点「打开项目」即可使用。「运行与端口」可以查看哪些项目正在运行。

<details>
<summary>查看项目管理截图</summary>

![在项目管理页查看并启动周报看板](docs/images/readme-projects.jpg)

</details>

### 外部连接与本机接口

- **设置 → 虚拟机托管** 用于绑定和管理自己的 Linux 虚拟机（支持系统 SSH 密钥/代理、密码登录、私钥文件；在远端普通用户下运行 `neuma vm setup` 自动配置常驻服务、内存上限与纯托管模式）。绑定后可在各智能体的 **运行与接口** 面板直接部署或一键升级云端版本，**我的智能体** 卡片同步展示云端状态与可升级徽章。[虚拟机准备与绑定](docs/connections-guide.md#vm-hosting)
- 助手的需求、设计、研发与迭代固定留存在本机；云端作为纯托管运行节点，仅运行已部署的成品助手、定时任务与通知。本机迭代出更高版本后可一键升级云端版本，并保留云端记忆、工作文件与计划记录。密码和私钥默认不保存，Mac 可勾选「记住登录信息」以便重连。
- **定时任务** 统一管理本机与云端的单次、每天、周一至周五或每周计划。创建时可选择「云端托管（关机不中断）」或「本机运行」，选择尚未上云的助手时可在弹窗内一键部署并继续；云端执行结果和未读提醒自动汇总到本机「通知与记录」，离线时保留上次同步快照。[安排计划与查看通知](docs/connections-guide.md#schedules)
- 在「连接与模型」里为单个助手配置模型、搜索服务以及 HTTP 或 MCP 业务连接。[配置指南](docs/connections-guide.md#配置流程)
- 要从本机或任意外部 Coding Agent（如 Codex、Claude Code）调用助手，可在「运行与接口」中开启本机接口或**云端对外接口（API / MCP）**，按需勾选对话或指定动作并签发一次性 API Key：本机调用自动走 SSH 隧道代理（零公网暴露），跨机器调用可配合 `neuma vm setup --public-url https://...` 与仅反代 `/gateway/` 的 HTTPS 入口接入。[Codex 与 REST 接入](docs/connections-guide.md#从-codex-调用智能体)

## 数据与运行范围

- 可上传文档、表格、演示文稿、PDF、图片和代码等。每条消息最多关联 **10 个文件**，单个文件上限 **20 MiB**。读取图片和扫描件需要支持图片输入的模型。
- 主对话里，点发送后文字和附件一起移入消息区，输入框随即清空。点击文件卡片可下载原件。刚从电脑上传的常见图片会显示本地缩略图，重新打开对话后显示文件类型图标。
- **安装版**默认把设置、对话和助手工作目录保存在 `~/.neuma/`。**源码版**的工作数据在仓库内的 `.neuma/`，模型设置在根目录的 `.env`。
- **模型请求**会发送给所选服务商。助手默认可以搜索和读取公开网页，你可以在任务中明确要求不使用网络搜索。
- 只要对应工作台的服务还在运行，**关闭浏览器后后台任务仍可继续**。回到原对话即可查看进度。本机与虚拟机的任务和文件相互独立。计划由各自的后台执行，暂不支持外部事件触发。
- **生成的程序**在隔离环境中运行，已有本机项目按当前用户权限启动。受管 JavaScript 和 Python 服务仅支持 Apple 芯片 Mac，使用容器还需要本机 Docker 引擎。[运行环境与数据迁移](docs/npm-installation.md#3-数据与运行环境)

## 源码开发

以下以 Apple 芯片 Mac 为例。Windows 和 Linux 还需按[构建指南](docs/npm-installation.md#5-构建测试与打包)编译原生辅助程序。

```sh
git clone https://github.com/Chriss09-ui/NEUMA.git neuma
cd neuma
npm ci --ignore-scripts
cp .env.example .env
npm start
```

`npm start` 会先编译 TypeScript，再启动工作台。改用 `npm start -- --open` 可自动打开浏览器。服务端在 `src/`，桌面界面在 `public/`，测试在 `test/`。

Mac 和 Windows 的后台页面试用与验收默认只用专用的 Chrome Headless Shell。安装包自带此程序。源码开发时如本机尚未安装，可运行 `npx playwright-core install chromium --only-shell`。

| 命令 | 用途 |
| --- | --- |
| `npm run check:hygiene` | 检查模块依赖、测试登记和文档链接 |
| `npm run typecheck` | 检查 TypeScript 类型 |
| `npm run test:impact` | 根据工作区改动选择并运行相关测试 |

## 文档

[安装与更新](docs/npm-installation.md) · [群组协作](docs/group-interaction-guide.md) · [外部连接与 API](docs/connections-guide.md) · [架构与源码导航](ARCHITECTURE.md) · [节点协作](docs/node-flow-and-fields.md) · [测试指南](docs/test-maintenance.md) · [开发约定](AGENTS.md)

NEUMA 读作「纽玛」，名字取自中世纪音乐记谱中用来指示旋律走向的记号 [*neuma*](https://www.treccani.it/vocabolario/neuma/)。

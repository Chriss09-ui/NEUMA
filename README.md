<div align="center">

<h1>NEUMA</h1>

<p><strong>纽玛 · 本机智能体工作台</strong><br>把反复要做的工作，变成可以复用的助手。</p>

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
  <a href="#源码开发">源码开发</a>
</p>

</div>

你可以在主对话里描述一项反复要做的工作，例如把每周的零散记录整理成周报。NEUMA 会和你一起确定输入和交付格式，再制作一个可以反复使用的助手。已有的助手可以组成群组，共享材料、分工并汇总结果。

![NEUMA 主对话与右侧需求说明，示例为待确认的周报助手](docs/images/readme-workspace.jpg)

*周报需求在右侧整理，确认后即可开始制作。两张图取自源码版，使用演示数据（2026-11-15）。*

## 快速开始

试用版提供 **Windows x64** 和 **Apple 芯片 Mac（macOS 14+）** 两个安装包。Windows 需要 x64 Node.js 26+ 和已登录的桌面会话。Mac 建议使用 ARM64 Node.js 26+。详见[安装支持范围](docs/npm-installation.md#1-当前支持与发布状态)。

### 1. 启动工作台

**Windows x64** 请在桌面 PowerShell 中运行。第一次使用建议先检查隔离能力。

```powershell
npm.cmd install -g @chrissliu/neuma@windows
neuma.cmd doctor
neuma.cmd
```

Windows 试用版支持内置 Node 操作。受管 JavaScript 和 Python 服务仍限 Apple 芯片 Mac。若 `doctor` 失败，生成程序会停止执行。请确认使用的是桌面会话和当前用户可完全控制的 NTFS 临时目录。

**从源码运行**时，Windows 开发者还要按[构建指南](docs/npm-installation.md#5-构建测试与打包)编译两份原生程序。Mac 可在终端运行以下命令，再打开终端显示的本机地址，默认是 `http://127.0.0.1:3000`。

```sh
git clone https://github.com/Chriss09-ui/NEUMA.git neuma
cd neuma
npm ci --ignore-scripts
cp .env.example .env
npm start
```

源码启动时也可以运行 `npm start -- --open`，服务就绪后会自动打开浏览器。

**Apple 芯片 Mac** 使用 `preview` 标签。更新时先按 Ctrl+C 关闭服务，再执行对应平台的安装命令。运行 `neuma --version`（Windows 用 `neuma.cmd --version`）可核对安装版本。[查看 npm 试用包](https://www.npmjs.com/package/@chrissliu/neuma)

```sh
npm install -g @chrissliu/neuma@preview
neuma
```

### 2. 连接模型

打开左下角「设置 → 模型服务」，选择服务商后可以先测试连接，再保存。模型请求由所选服务商计费。

- **OpenAI · GPT-6.1 Terra** 会预填官方接口和 `gpt-6.1-terra`。填写 OpenAI API Key，或在启动 NEUMA 时提供环境变量 `OPENAI_API_KEY`。切回兼容接口时可继续使用原来的 MiMo 配置。
- **Google Cloud · Vertex AI** 需要已启用 Vertex AI API 的 Google Cloud 项目 ID，默认模型为 Gemini 4 Hydrogen。首次在本机运行 `gcloud auth application-default login` 完成登录。
- **兼容接口 · API Key** 需要接口地址、模型名和服务商的 API Key。接口地址以 `/chat/completions` 结尾，模型需支持流式回复和工具调用。

需求澄清时，NEUMA 会逐项记住已明确的选择。比如你已选好资料提供方式，若处理量会影响交付，接下来只问还缺的数量或篇幅。你也可以单独改掉其中一项。

可在设置中单独启用 JEV。需求澄清中，只有影响交付的回答仍有歧义才核对，每轮最多一项。架构只对满足条件的轻量对话方案核对单条评审异议。独立范围复核保留原判，未证实的交付条件不能靠评分变成通过。研发评审沿用自己的规则。见[独立评审与范围复核](docs/node-flow-and-fields.md#独立范围复核与局部修订)。

### 3. 创建第一个智能体

在左侧打开「NEUMA」，输入：

> 帮我创建一个周报助手，把工作记录整理成本周进展、待解决问题和下周计划。

1. 在右侧「需求说明」查看草稿，先回答会改变交付的业务问题。按次校对粘贴的文字，能在使用时说明处理边界的，可以先不约定字数。要求整批核对且不能漏项时，需说清大致数量。若要求文件阅后即删或定时清理，NEUMA 会在首轮说明工作目录的限制，请你确认可接受的保存方式。核实交付条件时，可以直接问“核实完了吗”。NEUMA 会复查原草稿，或说明哪项限制需要你取舍。
2. 「等你选择」表示还有业务问题。「系统待复查」时可回复“重试”，无须重写草稿。技术预评估通过，看到「等你确认」后，核对新建摘要或本次修改，点击确认制作按钮或回复“确认”。新建也可回复“确认需求”，迭代可回复“确认修改”或“确认本次修改”。单说“可以”不会开工。
3. 后台先保存需求，再提交制作。「已保存待核对」表示尚未核对到制作回执，请先查看原请求。「已提交」表示已收到本次制作回执，切换页面后仍可查看进度。
4. 就绪后从「我的智能体」打开，贴入工作记录即可使用。

如果另一窗口更新了草稿，点「重新加载」核对最新版。刚才输入的文字和选中的材料会保留，不会自动重发。如果制作过程中请你补充取舍，即使正文没有变，确认前也请核对这次选择和重新评估的结果。

只需已有工具的助手可以在架构通过后直接生成工作指令。需要开发应用或做研发验证时，制作面板会继续显示研发与验收进度。[研发五阶段](docs/node-flow-and-fields.md#研发五阶段)

研发沿用已批准的交付方式和运行环境。每个任务只写自己获准的文件，并能查到直接依赖的接口、未决问题和验收报告。中断后若发现工作区文件已变，NEUMA 会重新验证受影响的任务、依赖它们的任务和整体交付。[研发交接和恢复](docs/development-agent-plan.md#implementation)

研发自测中，同一用例连续三次出现相同失败，NEUMA 会停下开发并交规划核对。用例算错时，订正要经过独立评审和重新验收。代码有错时，开发会收到具体指引，复测仍卡在同一问题会显示失败原因。[自测失败与规划仲裁](docs/node-flow-and-fields.md#自测失败与规划仲裁)

## 工作台入口

| 入口 | 可以做什么 |
| --- | --- |
| **NEUMA** | 创建或迭代助手，也可以给群组派发任务或查询进度。原创建对话可继续修改需求。助手就绪后，说「以后叫我 Chriss」即可保存称呼。修改正式要求时，只核对本次改动。 |
| **我的智能体** | 打开专属对话、历史记录、记忆和产物。点卡片上的「让 NEUMA 迭代」或智能体设置面板左上角的「迭代」，可打开该助手的独立迭代对话。首次为空，再次打开接着上次的修改。已就绪的助手可以复用上传材料，回复支持列表、代码和数学公式。 |
| **我的群组** | 点击分区标题，再点「创建群组」选择成员。群里可以上传共享材料，也可以用 `@` 点名成员。就绪成员可认领任务、互相求助，由本轮的整合者汇总成果。 |
| **Skill 管理** | 搜索本机技能，查看来源与配套文件，编辑可写的 `SKILL.md`。从文件夹导入时，可以选择通用、Codex、Claude、Pi 或项目目录。 |

侧栏里的「我的智能体」和「我的群组」标题分别打开管理页。点具体条目可展开或收起它的历史。鼠标悬停或用键盘聚焦条目时，右侧会出现方框加笔图标，可以为该助手开启新对话，或在群里开启新话题。

切换助手私聊时，未发送的文字或附件可以从该助手侧栏的「草稿」返回。上传失败的文件可在本次打开的工作台中重试。要释放待发送附件，可在草稿的更多操作里选择「放弃草稿」。

左侧「NEUMA」下的主对话历史一次最多显示三条，在列表内向下滚动可查看更早的对话。点击某条对话右侧的垃圾桶，确认后即可删除。

### 管理已有本机项目

打开「管理项目」，点「＋ 添加项目」，选中项目文件夹或粘贴路径，再点「添加并自动配置」。模型识别启动方式后，项目就会出现在列表里。选择项目后点「打开项目」即可使用。要查正在运行的项目或端口占用，点右上角「运行与端口」。

高级配置可保留项目自己的 Python 虚拟环境入口，也可以停用启动。若保存提示登记库已满，可先移除旧项目的登记。[旧项目库恢复方法](docs/npm-installation.md#项目登记库容量与恢复)

![NEUMA 项目管理页，左侧列出示例项目，右侧展示周报看板的启动配置](docs/images/readme-projects.jpg)

*「周报看板」已配置启动方式，点击「打开项目」即可在本机预览。*

### 使用应用与外部连接

如果任务需要表单、筛选或导出，在创建时说明希望怎样操作。例如，把周报需求改为「在工作台里按周查看记录，勾选本次要导出的条目」。交付了页面的智能体可以切换「应用」和「对话」，也可以在应用里展开「助手」。页面和对话共用已验收的操作。浮窗可以调用应用动作，由当前页面读取结果并更新显示。普通聊天回复只显示在聊天区。私聊创建的动作任务可以在页面里选取，任务记录会保留。只想当次展示时，可以把输入和绘制都放在页面内。

托管页面上线前，NEUMA 会在隔离的真实浏览器中检查渲染、页面桥和声明的交互。启用页面助手时，还会带着页面快照与候选助手对话一次。若支持通过对话更新页面，助手须实际执行动作，让同一页面收到结果并改变显示。浏览器不可用或验收失败时会保留诊断，原活动版本继续可用。[激活与验证记录](docs/node-flow-and-fields.md#候选页面浏览器验收)

正式智能体默认可以搜索和读取公开网页，也可以在任务中明确要求不联网。专属搜索、模型、HTTP 或 MCP 业务连接在该智能体的「连接与模型」中按需配置。需要连接的操作会提示缺少的配置。

要让本机 Codex 或其他程序使用已交付的助手，在“运行与接口”中按需授权对话或指定动作。[Codex 与 REST 接入指南](docs/connections-guide.md#从-codex-调用智能体)

## 数据与运行范围

- **材料和产物。** 支持常见文档、表格、演示文稿、PDF、图片和文本代码文件。单个材料最多 20 MiB，每条消息最多关联 10 个。读取图片和扫描件需要支持图片输入的模型。同一智能体的不同对话可复用材料，分享给群组时由你选择具体文件。
- **本机数据。** npm 安装版默认把设置、对话和智能体工作目录保存在 `~/.neuma/`。源码版使用仓库内的 `.neuma/` 存储工作数据，使用仓库根目录的 `.env` 保存模型设置。
- **验收环境。** Windows x64 和 Apple 芯片 Mac 安装包自带 Chrome Headless Shell，页面验收使用独立会话。
- **任务进度。** 本机服务运行时，主对话、智能体制作、群任务和应用操作可以在切页或关闭浏览器后继续。重新打开原对话或智能体即可查看进度。服务重启后可查看原任务记录。流程在排队期间已接受的补充答案和核实结果会保留，点击“继续执行”即可恢复原步骤。
- **执行环境。** 生成的程序在隔离环境中运行。根据已评审的方案，工作台可以执行内置 Node 操作。Apple 芯片 Mac 还支持受管 JavaScript 和 Python 服务。选择容器时还需要可用的本机 Docker 引擎。当前支持用户主动发起的工作，暂不支持后台定时、外部事件触发或公有云部署。

## 源码开发

`npm start` 先严格编译 TypeScript，再从 `dist/ts-build/package/` 启动。服务端在 `src/`，桌面网页在 `public/`，测试按领域放在 `test/`。

当前源码由 NEUMA 自行管理模型请求、工具调用、会话历史和上下文压缩，运行时无需安装 Pi SDK。旧版已绑定的会话仍按原任务核验，Skill 管理保留 `.pi` 目录支持。[运行时与模型调用](ARCHITECTURE.md#架构设计与模型调用)

```sh
npm run check:hygiene        # 检查模块边界、测试登记和文档引用
npm run typecheck            # 严格类型检查
npm run test:unit            # 模块、界面和 API 单元测试
npm run test:integration     # 本机模拟模型、进程和隔离执行测试
npm run test:browser         # 自动探活本机浏览器，验桌面布局、页面错误和 SVG 显示
npm run e2e:journey          # 在空白临时工作台，从主聊澄清一直跑到上线页面的真实交互
npm test                     # 全量回归，外部浏览器与托管 Python 用例需显式启用
npm run release:preview:check
npm run package:pack         # 准备好随包浏览器后，生成试用安装包到 dist/npm/
npm run test:package:install # 在临时目录安装刚打出的包，检查生产依赖、工具往返、Skill 解析与工作台
```

测试分层、托管 Python 环境和群组工作台自检见[构建与测试](docs/npm-installation.md#5-构建测试与打包)。桌面旅程默认使用本机模拟模型和真实浏览器，免费运行。只读观察已有任务、回放验收通过或被拦的样本、查看报告和截图，见 [neuma-e2e 自测技能](.agents/skills/neuma-e2e/SKILL.md)。录制自己的场景前请看[模型费用、脱敏和场景示例](docs/npm-installation.md#完整桌面用户旅程)。

安装版可用 `neuma --no-open` 手动打开网页、`neuma --port 3010` 指定端口、`neuma doctor` 检查运行和隔离能力。其他启动参数见 `neuma --help`。独立安装、数据迁移和打包验证见 [安装指南](docs/npm-installation.md)。

## 文档

修改代码先读[开发约定](AGENTS.md)。首次接手可从[项目概览](ARCHITECTURE.md#项目概览)了解主线，按[具体问题](ARCHITECTURE.md#按问题找源码)查实现与测试。专题见[文档地图](ARCHITECTURE.md#文档地图)。

NEUMA 读作「纽玛」，名字取自中世纪音乐记谱中的 *neuma*，指示旋律走向的记号。这个词源自古希腊语 **νεῦμα**，意为「示意、手势」。[Treccani 词典](https://www.treccani.it/vocabolario/neuma/)

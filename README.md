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
  &nbsp; · &nbsp;
  <a href="docs/user-guide.md">详细使用指南</a>
</p>

</div>

你可以在主对话里描述一项反复要做的工作，例如把每周的零散记录整理成周报。NEUMA 会和你一起确定输入和交付格式，再制作一个可以反复使用的助手。已有的助手可以组成群组，共享材料、分工并汇总结果。

![NEUMA 主对话与右侧需求说明，示例为待确认的周报助手](docs/images/readme-workspace.jpg)

*周报需求在右侧整理，确认后即可开始制作。两张图取自源码版，使用演示数据（2026-11-15）。*

## 快速开始

试用版支持 **Apple 芯片 Mac（M 系列）、macOS 14 或更新版本**。请使用 ARM64 版 Node.js，推荐 26+，也支持 22.x 的 22.22.2+ 和 24.x 的 24.15.0+。

### 1. 启动工作台

**从源码运行**可以使用截图里的界面。在终端执行以下命令，然后打开终端显示的本机地址，默认是 `http://127.0.0.1:3000`。

```sh
git clone https://github.com/Chriss09-ui/NEUMA.git neuma
cd neuma
npm ci --ignore-scripts
cp .env.example .env
npm start
```

源码启动时也可以运行 `npm start -- --open`，服务就绪后会自动打开浏览器。

**使用 npm 试用包**时，先安装，再运行 `neuma` 启动服务并打开浏览器。npm 的 `preview` 标签单独发布，例如 `0.1.0-preview.2` 的「新对话」按钮位于主聊天区顶部。更新时先按 Ctrl+C 关闭服务，再执行同一组命令。[npm 试用包](https://www.npmjs.com/package/@chrissliu/neuma)

```sh
npm install -g @chrissliu/neuma@preview
neuma
```

### 2. 连接模型

打开左下角「设置 → 模型服务」，选择服务商后可以先测试连接，再保存。模型请求由所选服务商计费。

- **OpenAI · GPT-6.1 Terra** 会预填官方接口和 `gpt-6.1-terra`。填写 OpenAI API Key，或在启动 NEUMA 时提供环境变量 `OPENAI_API_KEY`。切回兼容接口时可继续使用原来的 MiMo 配置。
- **Google Cloud · Vertex AI** 需要已启用 Vertex AI API 的 Google Cloud 项目 ID，默认模型为 Gemini 4 Hydrogen。首次在本机运行 `gcloud auth application-default login` 完成登录。
- **兼容接口 · API Key** 需要接口地址、模型名和服务商的 API Key。接口地址以 `/chat/completions` 结尾，模型需支持流式回复和工具调用。

通过本机 Google 登录连接项目的官方全球端点时，默认 Hydrogen 支持文本和图片，内置上下文为 1,048,576 tokens，单次输出上限为 65,536 tokens。主模型默认在连续 5 分钟没有收到响应数据时停止等待。收到响应头或非空正文块就重新计时，Vertex 获取本机凭据单独计时。[模型设置、等待时间与输出额度](docs/user-guide.md#源码版启动)

可在设置里另行连接 Jev，用于架构和研发的逐项评审，也会核对范围复核提出的每一条限制。每条争议按关联原文和反证复核。研发代码评审可用隔离快照核实具体输入，复审时核对上轮问题和改动文件。评分接口暂时无响应时会自动重试。连续超时或普通上下文超限时，工作台会显示原因，并保留这条意见的进度。[模型连接与失败提示](docs/user-guide.md#源码版启动)

### 3. 创建第一个智能体

在左侧打开「NEUMA」，输入：

> 帮我创建一个周报助手，把工作记录整理成本周进展、待解决问题和下周计划。

1. 在右侧「需求说明」查看草稿，先回答会改变交付的业务问题。若要求文件阅后即删或定时清理，NEUMA 会在首轮说明工作目录的限制，请你确认可接受的保存方式。核实交付条件时，可以直接问“核实完了吗”。NEUMA 会复查原草稿，或说明哪项限制需要你取舍。
2. 技术预评估通过后，点「确认需求并开始制作」。提前发送“确认”时，主对话在这条消息下说明原因，草稿可继续补充。后台保存需求并提交制作任务，切换页面后仍会继续。
3. 就绪后从「我的智能体」打开，贴入工作记录即可使用。

制作时，主评审的修改意见和范围复核确认的技术缺陷最多触发三轮自动修订。像这样只用已有工具整理记录的助手，可以在架构通过后直接生成工作指令。若确认需求时约定了研发验证，或验收需要生成的应用，制作流程会进入研发与验收。再次制作同一需求时，符合交付条件的就绪助手可直接复用。如果旧版把需要研发验证的任务当作纯对话交付，NEUMA 会保留旧版，为新版重新设计。[使用指南](docs/user-guide.md)

研发自测中，同一用例连续三次出现相同失败，NEUMA 会停下开发并交规划核对。用例算错时，订正要经过独立评审和重新验收。代码有错时，开发会收到具体指引，复测仍卡在同一问题会显示失败原因。[自测失败与规划仲裁](docs/node-flow-and-fields.md#自测失败与规划仲裁)

## 工作台入口

| 入口 | 可以做什么 |
| --- | --- |
| **NEUMA** | 创建或迭代助手。点「让 NEUMA 迭代」打开这位助手独立的迭代对话，首次为空，再次打开可继续上次的修改。也可以在原创建对话里继续。助手就绪后，说「以后叫我 Chriss」即可保存称呼。修改正式要求时，只核对本次改动。也可以给群组派发任务，或问「编辑小组的周报做到哪一步了」。 |
| **我的智能体** | 打开专属对话，继续历史记录，编辑这个助手的记忆或查看产物。已就绪的助手可以复用自己的上传材料，回复支持列表、代码和数学公式。 |
| **我的群组** | 点击分区标题，再点「创建群组」选择成员。群里可以上传共享材料，也可以用 `@` 点名成员。就绪成员可认领任务、互相求助，由本轮的整合者汇总成果。 |
| **Skill 管理** | 搜索本机技能，查看来源与配套文件，编辑可写的 `SKILL.md`。从文件夹导入时，可以选择通用、Codex、Claude、Pi 或项目目录。 |

侧栏里的「我的智能体」和「我的群组」标题分别打开管理页。点具体条目可展开或收起它的历史。鼠标悬停或用键盘聚焦条目时，右侧会出现方框加笔图标，可以为该助手开启新对话，或在群里开启新话题。

左侧「NEUMA」下的主对话历史一次最多显示三条，在列表内向下滚动可查看更早的对话。点击某条对话右侧的垃圾桶，确认后即可删除。

### 管理已有本机项目

打开「管理项目」，点「＋ 添加项目」，选中项目文件夹或粘贴路径，再点「添加并自动配置」。模型识别启动方式后，项目就会出现在列表里。选择项目后点「打开项目」即可使用。要查正在运行的项目或端口占用，点右上角「运行与端口」。

![NEUMA 项目管理页，左侧列出示例项目，右侧展示周报看板的启动配置](docs/images/readme-projects.jpg)

*「周报看板」已配置启动方式，点击「打开项目」即可在本机预览。*

### 使用应用与外部连接

如果任务需要表单、筛选或导出，在创建时说明希望怎样操作。例如，把周报需求改为「在工作台里按周查看记录，勾选本次要导出的条目」。交付了页面的智能体可以切换「应用」和「对话」，也可以在应用里展开「助手」。页面和对话共用已验收的操作。浮窗可以调用应用动作，由当前页面读取结果并更新显示。普通聊天回复只显示在聊天区。私聊创建的动作任务可以在页面里选取，任务记录会保留。只想当次展示时，可以把输入和绘制都放在页面内。

正式智能体默认可以搜索和读取公开网页，也可以在任务中明确要求不联网。专属搜索、模型、HTTP 或 MCP 业务连接在该智能体的「连接与模型」中按需配置。需要连接的操作会提示缺少的配置。

想让本机 Codex 使用做好的助手，打开助手的「运行与接口」，勾选「允许与智能体对话」并开启接口。将 MCP 地址和接口令牌配置给 Codex，就能用自然语言派任务、继续追问并取回文件。纯对话助手也适用。只需要调用某项已交付操作时，可单独勾选该操作。普通程序可以用同一授权访问 REST API。[Codex 与 REST 接入指南](docs/connections-guide.md#从-codex-调用智能体) · [智能体能力与服务](docs/agent-capabilities-and-services.md)

## 数据与运行范围

- **材料和产物。** 支持常见文档、表格、演示文稿、PDF、图片和文本代码文件。单个材料最多 20 MiB，每条消息最多关联 10 个。读取图片和扫描件需要支持图片输入的模型。同一智能体的不同对话可复用材料，分享给群组时由你选择具体文件。
- **本机数据。** npm 安装版默认把设置、对话和智能体工作目录保存在 `~/.neuma/`。源码版使用仓库内的 `.neuma/` 存储工作数据，使用仓库根目录的 `.env` 保存模型设置。
- **应用上线。** 有托管页面的助手在启用新版前会自动查找本机可用浏览器，打开候选页面，核对渲染、页面桥和已声明的交互。页面报错或找不到可用浏览器时会显示原因，已有版本继续可用。[激活与验证记录](docs/node-flow-and-fields.md#候选页面浏览器验收)
- **任务进度。** 本机服务运行时，主对话、智能体制作、群任务和应用操作可以在切页或关闭浏览器后继续。重新打开原对话或智能体即可查看进度。服务重启后可查看原任务记录。流程在排队期间已接受的补充答案和核实结果会保留，点击“继续执行”即可恢复原步骤。
- **执行环境。** 生成的程序在隔离环境中运行。根据已评审的方案，工作台可以执行内置 Node 操作或启动受管 JavaScript/Python 服务。选择容器时还需要可用的本机 Docker 引擎。当前支持用户主动发起的工作，暂不支持后台定时、外部事件触发或公有云部署。

## 源码开发

`npm start` 先严格编译 TypeScript，再从 `dist/ts-build/package/` 启动。服务端在 `src/`，桌面网页在 `public/`，测试按领域放在 `test/`。

```sh
npm run check:hygiene        # 检查模块边界、测试登记和文档引用
npm run typecheck            # 严格类型检查
npm run test:unit            # 模块、界面和 API 单元测试
npm run test:integration     # 本机模拟模型、进程和隔离执行测试
npm run test:browser         # 自动探活本机浏览器，验桌面布局、页面错误和 SVG 显示
npm run e2e:journey          # 在空白临时工作台，从主聊澄清一直跑到上线页面的真实交互
npm test                     # 全量回归，外部浏览器测试需显式启用
npm run release:preview:check
npm run package:pack         # 编译并生成试用安装包到 dist/npm/
```

桌面旅程默认使用本地 HTTP 假模型和自动探测的真浏览器。运行 `npm run e2e:journey -- --replay test/journey/samples/hosted-page-pass.sample.json` 可在全新工作台免费回放完整看板旅程。将文件名中的 `pass` 换成 `blocked` 可重现候选页面被验收拦截，终端给出报告和截图位置。源码版支持只读观察，也能用 `--live --scenario <文件> --record-sample <仓库外新文件.json>` 录制自己的模型上游。[桌面旅程命令、脱敏和场景示例](docs/npm-installation.md#完整桌面用户旅程)

在源码检出中选自测命令、读报告和核对截图，见仓库内置的 [neuma-e2e 自测技能](.agents/skills/neuma-e2e/SKILL.md)。

安装版可用 `neuma --no-open` 手动打开网页、`neuma --port 3010` 指定端口、`neuma doctor` 检查运行和隔离能力。其他启动参数见 `neuma --help`。独立安装、数据迁移和打包验证见 [安装指南](docs/npm-installation.md)。

## 文档

| 想了解的内容 | 文档 |
| --- | --- |
| 创建助手、共享材料、管理项目和本机技能 | [使用指南](docs/user-guide.md) |
| 各层的职责、状态、数据流与中断恢复 | [架构基线](ARCHITECTURE.md) · [节点与字段](docs/node-flow-and-fields.md) |
| 代码型智能体怎样从任务拆分走到验收与交付 | [研发层设计](docs/development-layer-design.md) |
| 修改代码时需要同步的文档和提交前检查 | [开发约定](AGENTS.md) |

NEUMA 读作「纽玛」，名字取自中世纪音乐记谱中的 *neuma*，指示旋律走向的记号。这个词源自古希腊语 **νεῦμα**，意为「示意、手势」。[Treccani 词典](https://www.treccani.it/vocabolario/neuma/)

<div align="center">

<h1>NEUMA</h1>

<p><a href="./README.md" lang="zh-CN">简体中文</a> &nbsp;|&nbsp; <strong>English</strong></p>

<p><strong>An AI agent workspace that runs on your computer</strong><br>Turn recurring tasks into reusable assistants</p>

<p>
  <a href="#development"><img src="https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&amp;logo=typescript&amp;logoColor=white" alt="TypeScript" height="24"></a>
  &nbsp;
  <a href="#quick-start"><img src="https://img.shields.io/badge/Node.js-339933?style=flat-square&amp;logo=nodedotjs&amp;logoColor=white" alt="Node.js" height="24"></a>
  &nbsp;
  <a href="#quick-start"><img src="https://img.shields.io/badge/macOS-Apple%20Silicon-black?style=flat-square&amp;logo=apple&amp;logoColor=white" alt="macOS · Apple Silicon" height="24"></a>
  &nbsp;
  <a href="https://github.com/Chriss09-ui/NEUMA/stargazers"><img src="https://img.shields.io/github/stars/Chriss09-ui/NEUMA?style=flat-square&amp;logo=github&amp;label=Stars" alt="GitHub Stars" height="24"></a>
</p>

<p>
  <a href="#quick-start"><strong>Quick start</strong></a>
  &nbsp; · &nbsp;
  <a href="#workspace-guide">Workspace guide</a>
  &nbsp; · &nbsp;
  <a href="#data-and-limits">Data and limits</a>
  &nbsp; · &nbsp;
  <a href="#development">Development</a>
</p>

</div>

<p align="center">
  <strong>Next Friday, pick up where you left off</strong> · 90-second demo · Chinese on-screen text · Sound recommended
</p>

https://github.com/user-attachments/assets/a2ce0a3c-3229-4dd3-ae2c-f1924bbbc089

Describe a task you do regularly, like turning work logs and meeting notes into a weekly report. NEUMA asks what to include, how to organize it, and what the finished report should look like. Once you confirm the plan, NEUMA builds an assistant you can use again next week.

If you need a form, filters, or an export button, NEUMA can build a companion app. You can also put several assistants in a group to share files, divide up the work, and deliver a single result.

<details>
<summary>See the workspace</summary>

![A conversation about creating a weekly report assistant, with a draft of the requirements on the right](docs/images/readme-workspace.jpg)

*The main chat and requirements panel, shown with sample data.*

</details>

## Quick start

### 1. Install and start NEUMA

Choose the [preview package](https://www.npmjs.com/package/@chrissliu/neuma) for your platform. The [system requirements](docs/npm-installation.md#1-当前支持与发布状态) list all supported Node.js versions.

**Windows x64** requires the x64 build of Node.js 26 or later. Sign in to the Windows desktop and run these commands in PowerShell.

```powershell
npm.cmd install -g @chrissliu/neuma@windows
neuma.cmd doctor
neuma.cmd
```

**Mac with Apple silicon** requires macOS 14 or later. We recommend the ARM64 build of Node.js 26 or later.

```sh
npm install -g @chrissliu/neuma@preview
neuma
```

**Linux x64** requires glibc. We recommend Ubuntu Desktop 24.04 and the x64 build of Node.js 26 or later. To test generated apps, NEUMA uses a system installation of Chrome or Chromium with sandboxing enabled.

```sh
npm install -g @chrissliu/neuma@linux
neuma doctor
neuma
```

Run `neuma doctor` (`neuma.cmd doctor` on Windows) to check your runtime and sandbox. Keep the terminal open while NEUMA is running. If the browser doesn't open automatically, visit the address printed in the terminal. The default is `http://127.0.0.1:3000`.

To update NEUMA, press Ctrl+C to stop the service, then repeat the installation and startup commands for your platform. [Startup options and updates](docs/npm-installation.md#2-安装启动与更新)

### 2. Connect a model

Open **Settings → Model services** (设置 → 模型服务) in the lower left. Select a provider and enter its details. You can use **Test connection** (测试连接) before saving. Your provider may charge for both tests and regular requests.

| Provider | What you need |
| --- | --- |
| OpenAI | Enter an OpenAI API key or set `OPENAI_API_KEY` before starting NEUMA. |
| Google Cloud · Vertex AI | Enable the Vertex AI API and enter your project ID. Run `gcloud auth application-default login` the first time you connect. |
| Compatible API | Enter an endpoint ending in `/chat/completions`, a model name, and an API key. The model must support streaming and tool calls. |

### 3. Create your first assistant

Open **NEUMA** in the sidebar and try this request.

> Build a weekly report assistant. Combine my work logs and meeting notes into a single report. Mention each item only once. Start with this week's results, then list next week's plans.

1. Review the draft in **Requirements** (需求说明) on the right. You can still discuss which sources to use and how to merge duplicate entries. For on-demand tasks, NEUMA can leave the input volume unspecified after checking that it won't affect the result. For complete batch processing, it still checks what volume the assistant needs to handle.
2. When you see **Awaiting confirmation** (等你确认), select **Confirm and start building** (确认需求并开始制作). NEUMA designs and reviews a plan. For tasks that use existing tools, NEUMA can write the assistant's instructions directly. For custom apps, it continues through [development and acceptance testing](docs/node-flow-and-fields.md#研发五阶段).
3. Once the assistant is ready, open it under **My agents** (我的智能体). Paste your notes or upload files. Next week, open the same assistant and give it the new material.

### 4. Improve an existing assistant

Under **My agents**, find your weekly report assistant and select **Revise with NEUMA** (让 NEUMA 迭代). Try asking for a way to track next week's tasks.

> Keep the weekly report as it is. Also turn next week's plans into a separate task list with an owner, a task description, and a due date for each item. Let me filter by owner and export the list.

Review the changes and select **Confirm changes and start building** (确认本次修改并开始制作). If the assistant includes an app, you can switch between **App** (应用) and **Chat** (对话) or open the **Assistant** (助手) panel inside the app.

## Workspace guide

| Where to go | What you can do |
| --- | --- |
| **NEUMA** | Create or revise assistants, assign tasks to groups, and check progress. |
| **My agents** (我的智能体) | Open assistants and apps, review past conversations, memories, and outputs, and reuse uploaded files. Delete several assistants at once. |
| **My groups** (我的群组) | Let assistants share files, divide up tasks, review each other's work, and combine their results. Delete several groups at once. |
| **Manage projects** (管理项目) | Add local projects, configure how they start, and check their status and ports. |
| **Manage skills** (Skill 管理) | Find and import local skills, inspect supporting files, and edit writable `SKILL.md` files. |

While the main assistant, a work assistant in a private chat, or the project assistant is replying, press Enter to queue a **Follow-up** (排队发送). Press ⌘ / Ctrl + Enter to **Steer** (立即引导) the current task at its next decision point. Actions already underway can finish. Shift + Enter inserts a line break.

You can edit, withdraw, or promote a queued message to a steering instruction. If work stops, fails, or requires confirmation, the queue pauses. Review the result and use **Retrieve** (取回) to return a message to the composer before sending it again. Group chats keep their existing turn-taking rules.

In a chat, select text to quote it in a follow-up question. Ask the assistant to draw a flowchart, then explore it step by step or download it as an SVG or PNG. Find unsent messages and attachments in **Drafts** (草稿).

### Work with several assistants

Under **My groups**, select **Create group** (创建群组), name the group, and select its members. Attach the files you want to share when you send a message. Use `@` to assign work to specific members or let the group decide who handles each part.

For example, one assistant can collect the week's results, another can check the meeting notes for owners and deadlines, and the report assistant can assemble the final draft. Check **Tasks** (任务) for assignments and progress. Open **Materials and results** (材料与成果) to view or download the finished report. [Group collaboration guide](docs/group-interaction-guide.md#quick)

### Run an existing local project

Open **Manage projects** and select **Add project** (＋ 添加项目). Choose the project folder, then select **Add and configure automatically** (添加并自动配置). Once NEUMA detects how to start the project, select **Open project** (打开项目). Use **Running projects and ports** (运行与端口) to see what's running.

<details>
<summary>See the project manager</summary>

![The project manager showing the launch settings for a weekly report dashboard](docs/images/readme-projects.jpg)

</details>

### External services and local access

- In **Settings → VM hosting** (设置 → 虚拟机托管), bind and manage your own Linux VM using system SSH keys or an agent, a password, or a private key file (run `neuma vm setup` as a non-root user on Linux to configure the background service, memory cap, and host-only mode). Once bound, deploy or upgrade assistants directly from each assistant's **Runtime and interfaces** (运行与接口) panel, with cloud version and upgrade badges shown on **My assistants** (我的智能体) cards. [VM setup and binding](docs/connections-guide.md#vm-hosting)
- Assistant creation, architecture, development, and iteration always stay on your local machine; the cloud VM acts as a runtime-only hosting node for delivered assistants, schedules, and notifications. After iterating locally to a newer revision, upgrade the hosted copy in place while preserving cloud memory, workspace files, and schedule records. Passwords and private keys are not saved by default; on Mac, opt in to remember them for reconnection.
- **Scheduled tasks** (定时任务) unifies local and cloud schedules (once, daily, Monday through Friday, or weekly). Choose cloud hosting (continues when your computer is off) or local execution, deploy an unhosted assistant inline from the dialog, and receive cloud run results and unread alerts in the same 通知与记录 inbox (with cached snapshots when offline). [Schedules and in-app notifications](docs/connections-guide.md#schedules)
- In **Connections and models** (连接与模型), choose a model and search service for an assistant or connect it to an HTTP or MCP service. [Connection setup](docs/connections-guide.md#配置流程)
- To call an assistant from Codex, Claude Code, or other coding agents, enable its local API or **Cloud API / MCP gateway** in **Runtime and interfaces** (运行与接口), grant chat and/or specific actions, and copy the one-time API key: local coding agents connect over the SSH tunnel proxy (`/cloud/gateway/...`, zero public exposure), while other machines can connect over HTTPS with `neuma vm setup --public-url https://...` behind a reverse proxy that forwards only `/gateway/`. [Codex and REST guide](docs/connections-guide.md#从-codex-调用智能体)

## Data and limits

- You can upload documents, spreadsheets, presentations, PDFs, images, and code. Each message can include up to **10 files**, with a limit of **20 MiB per file**. Images and scanned documents require a model that accepts images.
- In the main chat, sending moves your text and attachments into the conversation and clears the composer immediately. Select a file card to download the original. Common image formats show a local thumbnail until you reopen the conversation, then a file type icon.
- **Storage** depends on how you installed NEUMA. The npm package keeps settings, conversations, and assistant workspaces in `~/.neuma/` by default. When you run from source, working data lives in `.neuma/` and model settings in `.env` at the repository root.
- **Model requests** go to your chosen provider. Assistants can search and read public web pages by default. You can ask them to skip web searches for a task.
- As long as the workspace service is running, **background tasks can continue after you close the browser**. Reopen the conversation to check progress. Local and VM workspaces keep separate tasks and files. Each workspace runs its own schedules. External event triggers are currently unsupported.
- **Generated programs** run in isolation. Existing local projects run with your user account's permissions. Managed JavaScript and Python services currently require a Mac with Apple silicon. Containers require a local Docker engine. [Runtime and data migration](docs/npm-installation.md#3-数据与运行环境)

## Development

The example below is for a Mac with Apple silicon. On Windows and Linux, also follow the [build guide](docs/npm-installation.md#5-构建测试与打包) to compile the native helpers.

```sh
git clone https://github.com/Chriss09-ui/NEUMA.git neuma
cd neuma
npm ci --ignore-scripts
cp .env.example .env
npm start
```

`npm start` compiles TypeScript and starts the workspace. Use `npm start -- --open` to open the browser automatically. Server code lives in `src/`, the desktop interface in `public/`, and tests in `test/`.

On macOS and Windows, background page previews and acceptance checks use only Chrome Headless Shell by default. The installation package includes it. When running from source, install it with `npx playwright-core install chromium --only-shell` if needed.

| Command | Purpose |
| --- | --- |
| `npm run check:hygiene` | Check module dependencies, test registration, and documentation links. |
| `npm run typecheck` | Check TypeScript types. |
| `npm run test:impact` | Select and run tests based on your working tree changes. |

## Documentation

The following guides are in Simplified Chinese.

[Installation and updates](docs/npm-installation.md) · [Group collaboration](docs/group-interaction-guide.md) · [Connections and APIs](docs/connections-guide.md) · [Architecture and source guide](ARCHITECTURE.md) · [Agent workflows](docs/node-flow-and-fields.md) · [Testing](docs/test-maintenance.md) · [Contributing](AGENTS.md)

NEUMA (纽玛) takes its name from the [*neuma*](https://www.treccani.it/vocabolario/neuma/), a sign in medieval musical notation that indicated the direction of a melody.

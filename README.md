<div align="center">

<h1>NEUMA</h1>

<p><strong>纽玛 · 本机智能体工作台</strong><br>把反复要做的工作，变成可以复用的助手</p>

<p>
  <a href="ARCHITECTURE.md"><img src="https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&amp;logo=typescript&amp;logoColor=white" alt="TypeScript" height="24"></a>
  &nbsp;
  <a href="#快速开始"><img src="https://img.shields.io/badge/Node.js-339933?style=flat-square&amp;logo=nodedotjs&amp;logoColor=white" alt="Node.js" height="24"></a>
  &nbsp;
  <a href="https://github.com/Chriss09-ui/NEUMA/stargazers"><img src="https://img.shields.io/github/stars/Chriss09-ui/NEUMA?style=flat-square&amp;logo=github&amp;label=Stars" alt="GitHub Stars" height="24"></a>
</p>

<p>
  <a href="#快速开始"><strong>快速开始</strong></a>
  &nbsp; · &nbsp;
  <a href="#工作台入口">工作台入口</a>
  &nbsp; · &nbsp;
  <a href="#文档">文档</a>
</p>

<p><strong>下个周五，不用从头说</strong> · 90 秒产品演示 · 建议开启声音</p>

</div>

https://github.com/user-attachments/assets/a2ce0a3c-3229-4dd3-ae2c-f1924bbbc089

## 快速开始

Windows 需要 x64 版 Node.js 26+，Mac 和 Linux 推荐使用 Node.js 26+。[查看系统要求](docs/npm-installation.md#1-当前支持与发布状态)

| 平台 | 安装试用版 | 启动 |
| --- | --- | --- |
| Windows x64 · PowerShell | `npm.cmd install -g @chrissliu/neuma@windows` | `neuma.cmd` |
| macOS 14+ · Apple 芯片 | `npm install -g @chrissliu/neuma@preview` | `neuma` |
| Linux x64 · glibc | `npm install -g @chrissliu/neuma@linux` | `neuma` |

启动后，在 **设置 → 模型服务** 中连接模型。回到 **NEUMA** 说出需求，确认方案后即可制作助手。

> 把工作记录和周会纪要整理成周报，合并重复事项，先写本周成果，再列下周安排

## 工作台入口

- **我的智能体**　使用已有助手，或点「让 NEUMA 迭代」添加新功能
- **我的群组**　让多个助手共享材料、分工协作、汇总结果
- **管理项目**　启动本机项目，查看运行状态和端口
- **Skill 管理**　导入、查看和编辑本机技能

<details>
<summary>查看工作台截图</summary>

![在主对话里创建周报助手，右侧核对需求](docs/images/readme-workspace.jpg)

![在项目管理页启动周报看板](docs/images/readme-projects.jpg)

*截图来自源码版，使用演示数据。*

</details>

工作数据默认保存在本机。模型请求会发给你选择的服务商，可能产生费用。

## 文档

[安装与更新](docs/npm-installation.md) · [群组协作](docs/group-interaction-guide.md) · [外部连接与 API](docs/connections-guide.md) · [源码开发](ARCHITECTURE.md) · [开发约定](AGENTS.md)

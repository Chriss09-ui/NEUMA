# NEUMA 历史档案

查现行规则、源码和操作命令，请从[文档地图](../../ARCHITECTURE.md#文档地图)进入。这里按主题收录旧方案、实施记录和验证结果。档案中的“当前”、源码行号、发布标签和测试数量均以记录时的版本为准。

旧稿中已迁移的源码入口按当时版本定位。标有“链接校订版”的档案在页首保留冻结原件，原文摘要按原件核对。外部参考项目只记录项目内路径。

## 需求、架构与研发

| 记录时间 | 档案 | 可查内容 |
| --- | --- | --- |
| 2026-12-15 | [架构层改造前核对与首轮验证](architecture-jev-baseline-2026-12-15.md) | 旧评分路径、范围误判反例、平台说明差异、合成对照与改动清单。后续进展见[架构实施记录](../architecture-jev-plan.md#implementation)。 |
| 2026-12-15 | [研发层改造前核对与首轮验证](development-agent-baseline-2026-12-15.md) | 会话与分组、长用例挤掉交接的复现、授权回归、离线评分与回放。后续进展见[研发实施记录](../development-agent-plan.md#implementation)。 |
| 2026-12-07 | [需求澄清与确认回放](requirements-preflight-replay-2026-12-07.md) | 实盘样本、核对方法和定向测试。 |
| 2026-12-01 至 12-04 | [JEV 预检与取材回放](jev-material-replay-2026-12-04.md) | 中文材料估算、组包大小、规划评审与复审的引用还原。 |
| 2026-10 | [架构旧稿](architecture-chronicle-2026-10.md) · [研发旧稿](development-chronicle-2026-10.md) | 早期设计、职责和交接约定。 |

## 测试、安装与运行

| 记录时间 | 档案 | 可查内容 |
| --- | --- | --- |
| 2026-12-20 | [三平台试用包发布与验收](npm-preview-2026-12-20.md) | [preview.6 群组更新](npm-preview-2026-12-20.md#preview-6)与[同日早先的 preview.5](npm-preview-2026-12-20.md#preview-5)，含提交、公开包摘要、复验及未覆盖范围。 |
| 2026-12-14 | [测试审计、精简与全量回归](test-audit-2026-12-14.md) | 漏检、独立性实验、精简前后统计和验证范围。日常选测见[测试维护指南](../test-maintenance.md)。 |
| 2026-12-13 | [桌面试用包发布验证](npm-preview-2026-12-13.md) | Mac 和 Windows 两个公开包的版本、摘要、安装实测与当日标签。当前支持范围见[安装指南](../npm-installation.md#1-当前支持与发布状态)。 |
| 2026-10-26 | 运行可靠性[改进计划](runtime-reliability-improvement-plan-2026-10-26.md) · [实施记录](runtime-reliability-implementation-2026-10-26.md) | 五项运行可靠性改造的原方案和验证结果。 |
| 2026-10 | [npm 安装与发布旧稿](npm-installation-chronicle-2026-10.md) | 早期安装方式、发布摘要与跨平台检查。 |

## TypeScript 迁移与仓库整理

| 时间 | 方案与结果 | 分阶段记录 |
| --- | --- | --- |
| 2026-10-23 至 10-25 | TypeScript [迁移方案](typescript-migration-plan-2026-10-24.md) · [完成说明](typescript-migration-completion-2026-10-25.md) | [M0–M1](typescript-m0-m1-results-2026-10-23.md) · [M2–M3](typescript-m2-m3-results-2026-10-23.md) · [M4–M5](typescript-m4-m5-results-2026-10-24.md) · [M6–M8](typescript-m6-m8-results-2026-10-24.md) |
| 2026-10-24 至 10-25 | 仓库整理[实施方案](repository-organization-plan-2026-10-24.md) · [完成说明](repository-organization-completion-2026-10-25.md) | [R1 文档归位](repository-reorganization-r1-2026-10-25.md) · [R3 模块职责](repository-reorganization-r3-2026-10-25.md) · [R4 测试分区](repository-reorganization-r4-2026-10-25.md) · [R5 自动检查](repository-reorganization-r5-2026-10-25.md) · [R6 资源清理](repository-organization-r6-2026-10-25.md) |

## 早期工作台与交付验收

- 2026-10-18　[三阶段改造交付记录](three-stage-implementation-2026-10-18.md)
- 2026-10-15　[页面主交互与可选助手验收](page-first-agent-verification-2026-10-15.md)
- 2026-10-11　[统一工作区端到端验收](unified-workspace-e2e-2026-10-11.md)
- 2026-10-09　[头像与品牌图标验收](design-qa-2026-10-09.md)
- 2026-10-04　[用户 Agent 原型与临时运行说明](agent-prototype-2026-10-04.md)

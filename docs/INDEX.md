# 文档索引

`docs/` 里的文档分三类。**读之前先看状态**：有些是「现状说明」（可以照着改代码），
有些是「方案稿」（只是当时的思考过程，不代表现在的实现），还有些已被后续文档取代。

> ⚠️ 判据是「是否被 `src/` 代码引用」+ 文首自述状态。标注为「历史稿」的文档，
> 里面的文件路径、模块名可能已经不存在，**不要照着改代码**。

---

## 1. 现行说明（项目文档，随 README 一起维护）

| 文档 | 内容 |
| --- | --- |
| [../README.md](../README.md) | 项目定位、立场与取舍、5 分钟上手 |
| [overview.md](overview.md) | 功能地图（治理 / 问数 / 权限）、安全设计、后续规划 |
| [architecture.md](architecture.md) | 技术选型、目录结构、API 一览 |
| [usage.md](usage.md) | 数据持久化、结果工作区、导出、MCP 接入、验证与已知限制 |

## 2. Roadmap（未完成的工作方向）

| 文档 | 状态 | 被代码引用 |
| --- | --- | --- |
| [agent-intelligence-roadmap.md](agent-intelligence-roadmap.md) | 规划中，未实施（工具 / 语义检索 / 上下文 / 记忆 / AI 治理） | 0 处 |
| [ai-governance-design.md](ai-governance-design.md) | **已实施**（2026-12-10，Stage 0–4）：对话式 AI 辅助治理（承接 roadmap §5）；治理模式工具集 `govern_inspect` / `propose_governance`、提案落库 + 人工审批 + 整单回滚，验收结果见其 §11 | 多处（`govern/{domains,catalog-write,proposals,conflicts}.ts`、`agent/{propose-governance,pi-tools}.ts`…） |
| [metric-roadmap.md](metric-roadmap.md) | **已作废**：描述的是「指标 = 派生字段」方向，已被 `business-definitions-design.md` 取代（§5：旧指标整体迁移并删除） | 0 处 |
| [mcp-branch-roadmap.md](mcp-branch-roadmap.md) | 方案稿，待确认后实施 | 1 处（评测集 `tests.json` 的说明） |

## 3. 实现说明（描述**当前**代码，可照着改）

| 文档 | 状态 | 被代码引用 |
| --- | --- | --- |
| [mcp-tools-design.md](mcp-tools-design.md) | Phase 0–5 已实现 | 2 处（`tools/context.ts` 等） |
| [domain-and-crossdb-design.md](domain-and-crossdb-design.md) | 第一/三阶段已实现，第二阶段（按域检索）未做 | 多处（`govern/field-assets.ts`、`tools/list-datasources.ts`、`govern/join-check.ts`…） |
| [multi-step-analysis-landing.md](multi-step-analysis-landing.md) | 已实施（2026-12-02，步骤 0–10 全部落地） | **10 处**（`workspace/*`、`execute-sql.ts`、`schema.ts`…） |
| [field-entity-design.md](field-entity-design.md) | **历史稿**：其「指标 = 可执行派生字段」方向已于 2026-12-09 被 `business-definitions-design.md` 取代，公式引擎与执行期展开均已删除 | 0 处 |
| [semantic-assets-concept.md](semantic-assets-concept.md) | 概念定稿，部分落地 | 4 处 |
| [search-assets-recall-implementation-plan.md](search-assets-recall-implementation-plan.md) | 已实施（2026-12-09）。⚠️ 其中 §6.3 的 `metrics[]` 指标召回已被 `business-definitions-design.md` 取代（现为 `businessDefinitions[]`）；表召回与打分部分仍然有效 | 0 处（`tools/search-assets.ts` 注释指向它） |
| [agent-debug-breakpoints.md](agent-debug-breakpoints.md) | 现行：一次提问的全链路断点清单（提问入口 / 上下文装配 / 工具与 MCP / 核心 loop / 状态 / 持久化），行号已逐条核对 | 0 处（开发者工具文档） |
| [business-definitions-design.md](business-definitions-design.md) | **已实施**（2026-12-09，阶段 A–D）：业务口径为独立语义资产（名称 / 定义文本 / 原生字段绑定），经 `search_assets` 的 `businessDefinitions[]` 下发；旧派生字段的公式存储与执行期展开已删除 | 多处（`govern/business-definitions.ts`、`tools/search-assets.ts`、`db/schema.ts`…） |
| [ai-governance-tools-v2.md](ai-governance-tools-v2.md) | **P0 + P0.5 + P1a + P1b 已实施**（2026-12-14）：资源族工具 + 草稿/提交 + 删除（管理员）+ 关联关系 + 默认筛选/粒度 + 统一提案；执行层已按资源收口 | 多处（`govern/tool-actions.ts`、`agent/govern-tools.ts`、`govern/tags.ts`…） |

## 4. 历史稿（中间设计方案，保留备查）

这些文档记录了当时的思考过程。**不代表现在的实现**，多数模块已重构或删除。

| 文档 | 说明 |
| --- | --- |
| [recall-design.md](recall-design.md) | 召回阶段设计；其中的「宽表拉取 / 澄清确认」管线已重构 |
| [field-recall-assets.md](field-recall-assets.md) | 字段级召回 v1 方案；文首自述「本文档是方案，不是现状描述」 |
| [field-recall-assets-v2-concept.md](field-recall-assets-v2-concept.md) | v1 的修订版；v1 中「标签词表枚举」部分已作废 |
| [multi-step-analysis-design.md](multi-step-analysis-design.md) | 多步分析的**原方案**；其 §3/§4/§5/§7 已被 `multi-step-analysis-landing.md` 明确替代，以 landing 为准 |
| [wide-plan-ir-design.md](wide-plan-ir-design.md) | 「拉宽引擎（Wide Plan IR）」设计。代码 `src/server/graph/` 实现了它（`ir.ts` / `graph.ts`），但**该模块目前没有任何生产调用方**（工具层走的是 `get_table_relations` + 模型自主写 JOIN），实质等于退役；2 处引用都是该模块自身注释 |

## 5. 已归档（不在仓库内）

`docs/archive/` 下的文档描述的是**已被删除的旧问数管线**（`src/server/semantic/ask.ts` 等），
保留在本地仅作历史参考，**不随仓库公开**（见 `.gitignore`）。

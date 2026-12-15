# Agent as a Judge 分计划 04 — 固定实际检索快照与参考集指标 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 保存实际注入 agent 的检索快照，仅在参考集合有效时计算 Precision/Recall。

**Architecture:** 沿用总计划的“规则计算 + 独立 Judge + Host 入库判定”架构。本分计划只负责下面界定的模块，消费前置分计划的公开接口；共享契约以其所属分计划为准。

**Tech Stack:** TypeScript strict / ESM、Zod、Node SQLite、Cordis、DSH AgentLoop/Session/Subagent、Vitest、固定 dsh-kb Client 与 pnpm dependency patch。

**Spec:** [设计基线](../../specs/2026-12-03-agent-as-judge-design.md)。总入口：[总计划](../2026-12-03-agent-as-judge.md)。执行前阅读两者及下面列出的前置接口。

## Global Constraints

- [总计划的 Global Constraints](../2026-12-03-agent-as-judge.md#global-constraints) 全部适用，版本、预算和范围以总计划为唯一维护位置；本分计划不引入覆盖值。
- 结果/来源/完整度/一致性门槛分别为 90/90/80/90；工具与召回提醒线为 80，仅标注；差异度不设入库门槛。
- 使用隔离工作区；模型与嵌入不占项目写锁；正文或策略改变不得复用失效报告；原始 raw 不删除。
- 当前状态：主动取证代码已实现，自动验证与渲染验收分别记录；当前 Windows 锁屏阻止渲染验收。最终验收完成前，不把任务级清单标为完成；见 [总计划状态](../2026-12-03-agent-as-judge.md#合并后的实施状态)。

## Review Focus

- UTF-8 字节截断、版本不匹配、空集合、重复 ID，以及评分时重查掩盖历史事实。
- 与前置接口的字段、异常分类和预算一致；新增持久字段必须考虑重启及旧数据读取。

## 前置与交付

**前置分计划：** [分计划 01](01-policy-and-rules.md)、[分计划 02](02-storage-and-migration.md)、[分计划 03](03-tool-traces.md)

**产出契约：** searchWithSnapshot、RetrievalSnapshot、参考集读取与 measureRetrieval。

**完成标准：** 快照与实际模型输入一致；重复 ID 去重；空集合和无参考集不伪造率值。

以下详细步骤是本任务的唯一执行清单。总计划只追踪任务级状态，不复制步骤；接口变动须同时更新依赖此接口的分计划。

## Task 4 — 固定实际检索快照与参考集指标

**Files:** 新建 `src/evaluation/retrieval.ts`、`tests/evaluation-retrieval.spec.ts`；修改 `src/wiki/vector-index.ts`、`src/stages.ts`、`tests/vector-index.spec.ts`、`tests/agent-loop-prompt.spec.ts`。

**Interfaces:** `WikiIndex.searchWithSnapshot(repo: string, query: string, signal: AbortSignal): Promise<{pages: WikiPage[]; snapshot: RetrievalSnapshot}>`，第四个可选 context 参数设置 baselineSha/purpose；`currentCorpus(repo,signal)` 返回 `{corpusSnapshotDigest:string|null,model,coverage}` 并复核实际文件。保留 search 委托并只返回 pages。`RetrievalSnapshot` 含 id、query/queryDigest、baselineSha、model、topK、ranked（pageId/digest/generation/score）、injected（相同身份+实际正文+truncated）、corpusSnapshotDigest、retrievalResultDigest、coverage。新增 `recordRetrieval(store: EvaluationStore, scope: Omit<TraceScope,'sessionId'>, snapshot: RetrievalSnapshot): string`；`loadRetrievalReferences(path: string, repoId: string, policy: EvaluationPolicy, signal: AbortSignal): Promise<RetrievalReference[]>`；`measureRetrieval(snapshot: RetrievalSnapshot, reference?: RetrievalReference): {precision: number|null; recall: number|null; reason: string}`，比率范围 0–1，UI 转百分比。

`RetrievalReference {repoId,queryDigest,corpusSnapshotDigest,referenceVersion: string; baselineSha: string|null; expectedPageIds: string[]; complete: boolean}`。corpusSnapshotDigest 基于查询前有效语料的页 ID/digest/generation 和索引模型身份计算，不含 query、topK 或返回结果；分页扫描需固定一致性视图/代次，扫描中数据变化则报告 unavailable，不能形成混合语料身份。retrievalResultDigest 另绑定 query、topK、排序/注入片段及截断状态。既有 snapshotDigest 保留完整捕获身份；旧快照和旧参考条目仍可读取，缺少 corpusSnapshotDigest 时不生成新的实测率值。SQLite 变化 token 覆盖查询嵌入、分页及文件读取等待；变化时返回 unavailable，可能保守地使无关写入也要求重试。参考集匹配 repo/query/基线/语料身份，漏召回不能让参考集失效。阶段记录存 evaluation-retrievals；Judge 的 search_wiki 记 purpose=investigation 并存 observations，不混入历史过程召回。

- [ ] **1. 写失败测试。** 对 R=[a,a,b]、G=[a,c] 断言 precision=0.5、recall=0.5；R=[]/G 非空返回 precision=null、recall=0；缺参考集、不完整、基线/快照/query 不匹配、G=[] 两率均 null 并有原因。多字节片段超过 contextBytes 后，snapshot.injected 与实际 agent prompt 内容完全相同，不能拿 ranked 命中冒充已注入知识。
- [ ] **2. 验证 RED。** `pnpm exec vitest run tests/evaluation-retrieval.spec.ts tests/vector-index.spec.ts tests/agent-loop-prompt.spec.ts`。
- [ ] **3. 实现快照。** 在原向量查询同一次扫描内采集，不额外重查；保留现有 digest/generation/model 检查和有界 Top-K。参考文件有 UTF-8 字节和条目上限，Zod 校验页属于同项目。新 related 页查询用于内容对照时明确 purpose，不计入需求的过程召回指标。阶段 attemptId 在真正启动前持久化，恢复同一次检索不换随机身份。
- [ ] **4. 验证 GREEN。** 重跑测试与 typecheck；检索后页面改变仍评原快照，提交另核对版本。同语料/query 将 R=[a,c] 改为 [a] 时参考集仍有效、recall 从 1 降至 0.5；仅变结果摘要不能产生 unavailable。补测语料扫描中写页、Judge 后续补查不改变历史指标；无实际检索记录 not_applicable。
- [ ] **5. 提交。** `git commit -m "feat: record retrieval snapshots and reference based metrics"`。

## 当前验证

2026-12-10：检索与向量测试两文件 20 用例通过，typecheck 通过；包括空结果、去重、UTF-8 上限、结果变化降低 Recall、旧数据、语料变更和不重写历史指标。实际命令与集成限制见 [验证记录](../../../verification/agent-as-judge.md#retrieval-checks)。未创建提交，最终接线与整体验收仍在进行。

## 回填与后续

完成后在总计划对应行记录提交号、实际验证命令与结果、未完成的环境/外部验证；只有完成标准满足才勾选任务级清单。出现阻塞时记录事实与受影响的后续任务，不把缺环境记成测试通过。

[下一分计划：05](05-judge-service.md)

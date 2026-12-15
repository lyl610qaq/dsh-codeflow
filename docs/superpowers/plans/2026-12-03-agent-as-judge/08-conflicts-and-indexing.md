# Agent as a Judge 分计划 08 — 冲突决议重评与外部版本索引隔离 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 对自动候选冲突决议重评，并阻止未通过的外部版本提前进入索引。

**Architecture:** 沿用总计划的“规则计算 + 独立 Judge + Host 入库判定”架构。本分计划只负责下面界定的模块，消费前置分计划的公开接口；共享契约以其所属分计划为准。

**Tech Stack:** TypeScript strict / ESM、Zod、Node SQLite、Cordis、DSH AgentLoop/Session/Subagent、Vitest、固定 dsh-kb Client 与 pnpm dependency patch。

**Spec:** [设计基线](../../specs/2026-12-03-agent-as-judge-design.md)。总入口：[总计划](../2026-12-03-agent-as-judge.md)。执行前阅读两者及下面列出的前置接口。

## Global Constraints

- [总计划的 Global Constraints](../2026-12-03-agent-as-judge.md#global-constraints) 全部适用，版本、预算和范围以总计划为唯一维护位置；本分计划不引入覆盖值。
- 结果/来源/完整度/一致性门槛分别为 90/90/80/90；工具与召回提醒线为 80，仅标注；差异度不设入库门槛。
- 使用隔离工作区；模型与嵌入不占项目写锁；正文或策略改变不得复用失效报告；原始 raw 不删除。
- 当前状态：主动取证代码已实现，自动验证与渲染验收分别记录；当前 Windows 锁屏阻止渲染验收。最终验收完成前，不把任务级清单标为完成；见 [总计划状态](../2026-12-03-agent-as-judge.md#合并后的实施状态)。

## Review Focus

- 外部文件先变动、双管理员、HTTP 断连、重启丢选择以及删除后的迟到向量。
- 与前置接口的字段、异常分类和预算一致；新增持久字段必须考虑重启及旧数据读取。

## 前置与交付

**前置分计划：** [分计划 04](04-retrieval-evidence.md)、[分计划 06](06-admission-and-recovery.md)、[分计划 07](07-workflow-and-rejection.md)

**产出契约：** queueEvaluatedResolution、createConflictEvaluator、PageEligibility、canIndexRevision。

**完成标准：** 合并或基准变化重评；外部先保存后确认不提前召回；竞争决议及迟到嵌入不绕门槛。

以下详细步骤是本任务的唯一执行清单。总计划只追踪任务级状态，不复制步骤；接口变动须同时更新依赖此接口的分计划。

## Task 8 — 冲突决议重评与外部版本索引隔离

**Files:** 新建 `src/evaluation/conflicts.ts`、`src/evaluation/eligibility.ts`、`tests/evaluation-conflicts.spec.ts`；修改 `src/wiki/provider.ts`、`src/wiki/vector-index.ts`、`src/wiki/index-jobs.ts`、`src/wiki/kb-api.ts`、`src/stages.ts`、`src/index.ts`、`tests/wiki-feedback-resume.spec.ts`、`tests/wiki-index-generation.spec.ts`、`tests/wiki-scan-cancel.spec.ts`。

**Interfaces:** `queueEvaluatedResolution(request: {repoId: string; candidateId: string; operationId: string; expectedDigest: string|null; decision: {kind: 'accept'|'merge'|'reject'; text?: string; reason?: string}}, deps: {wiki: Wiki; evaluations: EvaluationStore}): Promise<{taskId: string; state: 'queued'|'completed'}>`；选择正文及身份持久保存，复用原 task 的 writing_wiki 子步骤，不新建并发调度器。`createConflictEvaluator(deps: Parameters<typeof compileWikiPage>[1])` 返回 `{resumeEvaluatedResolution(task: Task, signal: AbortSignal): Promise<KnowledgeResult>}`，使用同一个 EvaluationService。

`PageEligibility` 存 repoId/pageId、原允许 digest/generation、待决 operationId、受阻 digest 及原因；`canIndexRevision(store: SqliteStore, repoId: string, pageId: string, digest: string, generation: number): boolean` 为 index/reconcile/search/外部扫描共同调用的纯资格检查。外部自动冲突产生时即登记 hold：原版本可用，任何变动摘要需决议评测；不等外部保存完才首次登记。

重评必须复用分计划 05 的主动调查链：重新固定选择正文与旧基线、建立必查项、读取缺失证据，并验证最终 investigationDigest。旧报告复用条件同时包含完整模型选择和证据新鲜度；仅选择文本相同不足以复用。inconclusive 保持持久选择及 hold，显示待补证，不完成决议、不质量淘汰、不释放索引资格。

- [ ] **1. 写失败测试。** 原报告通过后合并正文变更为不合格，旧页保持；基准改变不得复用报告。相同 operationId 同请求重放复用结果，不同请求 409；两管理员只接受当前预期版本。外部模式先改文件、再触发扫描/reconcile/search，在确认前和质量拒绝后都不召回新摘要；旧向量迟到不得覆盖新世代资格。
- [ ] **2. 验证 RED。** `pnpm exec vitest run tests/evaluation-conflicts.spec.ts tests/wiki-feedback-resume.spec.ts tests/wiki-index-generation.spec.ts tests/wiki-scan-cancel.spec.ts`。
- [ ] **3. 实现持久决议。** 自动候选的 accept/merge 经 queueEvaluatedResolution，API 返回 202 和 taskId；独立人工冲突保持既有 200 契约。先保存选择和原始基准，再恢复 writing_wiki 作评测，不能在 provider 决议锁或 handler 中等待 Judge。接受相同内容只有完整 fingerprint 不变才复用报告；更新比较快照即重评。终态质量拒绝汇入知识淘汰，不取消已经完成的代码交付。人工明确 reject 仍保留现有行为并注明与质量淘汰不同。
- [ ] **4. 接线索引资格与恢复。** 在向量生成前、提交向量时、检索返回前、reconcile 和实际目录登记路径（finishPending、recover 的冲突分支、外部 resolveConflict 确认）共同检查 eligibility。当前仓库没有独立 scanProject 文件扫描器，不新增一套扫描服务；现有分页向量扫描也遵守资格检查。外部文件不可撤销，不覆盖用户文件；选定版本低分只阻止该摘要及未决选定版本收录，其他无关联的新人工版本按既有权限处理且未评测。决议应用与报告绑定可恢复，移除现有 resumeConflicts 直接写 compilations.written 的自动候选捷径。独占模式拒绝后终结并清理对应候选冲突文件，保留审计元数据。
- [ ] **5. 验证 GREEN。** 重跑测试与 typecheck；补测主动读到新矛盾后追加检查、预算耗尽仍 hold、取证期间再次保存、重启恢复选择与预算、删除/恢复同摘要新世代。无 matching token 不放行；HTTP 断开不取消持久决议，Host 退出取消当前执行并可恢复。
- [ ] **6. 提交。** `git commit -m "feat: reevaluate conflict resolutions and guard external indexing"`。

## 回填与后续

完成后在总计划对应行记录提交号、实际验证命令与结果、未完成的环境/外部验证；只有完成标准满足才勾选任务级清单。出现阻塞时记录事实与受影响的后续任务，不把缺环境记成测试通过。

[下一分计划：09](09-reports-and-annotations.md)

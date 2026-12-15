# Agent as a Judge 分计划 02 — 持久候选、证据和报告，并升级数据库 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 建立可恢复的候选、证据和报告存储，并提供可回滚的数据库 v5 升级。

**Architecture:** 沿用总计划的“规则计算 + 独立 Judge + Host 入库判定”架构。本分计划只负责下面界定的模块，消费前置分计划的公开接口；共享契约以其所属分计划为准。

**Tech Stack:** TypeScript strict / ESM、Zod、Node SQLite、Cordis、DSH AgentLoop/Session/Subagent、Vitest、固定 dsh-kb Client 与 pnpm dependency patch。

**Spec:** [设计基线](../../specs/2026-12-03-agent-as-judge-design.md)。总入口：[总计划](../2026-12-03-agent-as-judge.md)。执行前阅读两者及下面列出的前置接口。

## Global Constraints

- [总计划的 Global Constraints](../2026-12-03-agent-as-judge.md#global-constraints) 全部适用，版本、预算和范围以总计划为唯一维护位置；本分计划不引入覆盖值。
- 结果/来源/完整度/一致性门槛分别为 90/90/80/90；工具与召回提醒线为 80，仅标注；差异度不设入库门槛。
- 使用隔离工作区；模型与嵌入不占项目写锁；正文或策略改变不得复用失效报告；原始 raw 不删除。
- 当前状态：主动取证代码已实现，自动验证与渲染验收分别记录；当前 Windows 锁屏阻止渲染验收。最终验收完成前，不把任务级清单标为完成；见 [总计划状态](../2026-12-03-agent-as-judge.md#合并后的实施状态)。

## Review Focus

- 同页不同任务、跨项目 ID、丢失分块、备份失败及 v1/v2 升级恢复。
- 与前置接口的字段、异常分类和预算一致；新增持久字段必须考虑重启及旧数据读取。

## 前置与交付

**前置分计划：** [分计划 01](01-policy-and-rules.md)

**产出契约：** EvaluationStore、分块记录协议、v4 备份与 v5 数据库。

**完成标准：** 重启后报告完整；拒绝清除候选全文但保留 raw；升级备份有效且失败不推进版本。

以下详细步骤是本任务的唯一执行清单。总计划只追踪任务级状态，不复制步骤；接口变动须同时更新依赖此接口的分计划。

## Task 2 — 持久候选、证据和报告，并升级数据库

**Files:** 新建 `src/evaluation/store.ts`、`tests/evaluation-store.spec.ts`；修改 `src/sqlite-store.ts`、`src/index.ts`、`tests/wiki-schema.spec.ts`；新建 `docs/upgrade-guide/active-agent-judge/guide.md`。

**Interfaces:** `EvaluationStore` 构造函数为 `constructor(readonly records: SqliteStore, readonly policy: EvaluationPolicy)`，提供 `saveCandidate(candidate: Candidate): void`、`candidate(repoId: string, candidateId: string): Candidate|undefined`、`saveInput(reportId: string, input: EvaluationInput): void`、`input(repoId: string, reportId: string): EvaluationInput|undefined`、`saveReport(report: EvaluationReport): void`、`report(repoId: string, reportId: string): EvaluationReport|undefined`、`rejectCandidate(report: EvaluationReport): void`。后续专用采集模块通过 records 使用同一事务和预算，不再打开 SQLite 连接。报告写入和候选清理终态同事务，manifest/chunks 组合读取验证总摘要。

存储 collection 命名统一为 `evaluation-candidates:<repoId>`、`evaluation-inputs:<repoId>`、`evaluation-chunks:<repoId>`、`evaluation-reports:<repoId>`、`evaluation-events:<repoId>:<taskId>`、`evaluation-retrievals:<repoId>:<taskId>`、`evaluation-results:<repoId>:<taskId>`、`evaluation-page-reports:<repoId>:<pageIdDigest>`。task evidence 记录汇总，不存报告全文。

主动调查新增 `saveInvestigation(repoId: string, state: InvestigationState): void`、`investigation(repoId: string, runId: string): InvestigationState|undefined`、`appendObservation(repoId: string, runId: string, observation: EvidenceObservation): void`、`observations(repoId: string, runId: string, cursor: string, limit: number): {items:EvidenceObservation[];nextCursor?:string}`。集合为 `evaluation-investigations:<repoId>`、`evaluation-observations:<repoId>:<runId>`；输入引用 runId，报告引用调查最终摘要。按 checkId 幂等，调用预算预扣与 started 检查点同事务，结果及计费增量同事务；崩溃后未结算调用保留 unknown，不能把预算归零。正文超单条限制用已有 manifest/chunks，不往任务记录塞大对象。

CheckExecution 保存在 `evaluation-checks:<repoId>:<runId>`，`saveCheck(repoId: string, check: CheckExecution): void` 与 `checks(repoId: string, runId: string, cursor: string, limit: number): {items:CheckExecution[];nextCursor?:string}` 提供恢复入口。共享预算记录在 `evaluation-budgets:<repoId>`，键为 candidateId+policyDigest；controller 使用 records.transaction 与 saveCheck/saveInvestigation 原子更新。task evidence 不保存验证进程控制信息。

- [ ] **1. 写失败测试。** 使用真实临时 SQLite：两个任务对同页生成不同 candidateId/reportId；重开后报告保持；不同 repoId 读同 ID 得 undefined；分块缺块/错摘要报错。拒绝后 candidate 为 undefined、报告 decision.kind 为 rejected，候选及输入中的候选全文清除，raw 未动。新增调查/工具完成前后崩溃、重复 checkId、跨项目证据、累计预算及分页测试；inconclusive 保留候选和调查原因。所有记录 bytes <= maxRecordBytes。
- [ ] **2. 验证 RED。** `pnpm exec vitest run tests/evaluation-store.spec.ts tests/wiki-schema.spec.ts`。
- [ ] **3. 实现存储及升级。** SQLite user_version 从已发布的 4 提到 5；打开 v1–v4 时先保留 `<db>.vN-backup.sqlite`，核对原版本和 quick_check，再启用 v5 writer。根锁内保存 `config.v4-backup.json`；已有备份不覆盖，备份失败不启动新 writer。保留旧 records、任务及 pending 意图；旧报告保持可读，但不补造主动调查。空库直接 v5，未来版本拒绝。分块键包含 manifest 身份，清理操作幂等，拒绝报告只保存受限证据摘录。
- [ ] **4. 验证 GREEN。** 重跑两组测试与 `pnpm run typecheck`；测试 v1–v4 数据不丢、v4 备份保持原版本可回退、未来版本拒绝、备份失败原版本不变。升级指南记录停止旧 Host、备份、配置默认门槛及恢复备份回滚。
- [ ] **5. 提交。** `git commit -m "feat: persist evaluation evidence and migrate storage to v5"`。

## 回填与后续

完成后在总计划对应行记录提交号、实际验证命令与结果、未完成的环境/外部验证；只有完成标准满足才勾选任务级清单。出现阻塞时记录事实与受影响的后续任务，不把缺环境记成测试通过。

[下一分计划：03](03-tool-traces.md)

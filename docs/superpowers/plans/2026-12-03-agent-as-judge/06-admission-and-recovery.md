# Agent as a Judge 分计划 06 — 提交前授权及页面版本报告绑定 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在正式 Wiki 提交前核验评测授权，并在崩溃恢复后保持正文与报告版本一致。

**Architecture:** 沿用总计划的“规则计算 + 独立 Judge + Host 入库判定”架构。本分计划只负责下面界定的模块，消费前置分计划的公开接口；共享契约以其所属分计划为准。

**Tech Stack:** TypeScript strict / ESM、Zod、Node SQLite、Cordis、DSH AgentLoop/Session/Subagent、Vitest、固定 dsh-kb Client 与 pnpm dependency patch。

**Spec:** [设计基线](../../specs/2026-12-03-agent-as-judge-design.md)。总入口：[总计划](../2026-12-03-agent-as-judge.md)。执行前阅读两者及下面列出的前置接口。

## Global Constraints

- [总计划的 Global Constraints](../2026-12-03-agent-as-judge.md#global-constraints) 全部适用，版本、预算和范围以总计划为唯一维护位置；本分计划不引入覆盖值。
- 结果/来源/完整度/一致性门槛分别为 90/90/80/90；工具与召回提醒线为 80，仅标注；差异度不设入库门槛。
- 使用隔离工作区；模型与嵌入不占项目写锁；正文或策略改变不得复用失效报告；原始 raw 不删除。
- 当前状态：已实现；实际检查、恢复验收及外部验证缺口见 [验证记录](../../../verification/agent-as-judge.md)。以下步骤保留为复现清单，集成提交见总计划。

## Review Focus

- 评分后改正文/阈值、写入后绑定前停机、旧 pending 意图和 no_change 误增世代。
- 与前置接口的字段、异常分类和预算一致；新增持久字段必须考虑重启及旧数据读取。

## 前置与交付

**前置分计划：** [分计划 01](01-policy-and-rules.md)、[分计划 02](02-storage-and-migration.md)、[分计划 05](05-judge-service.md)

**产出契约：** EvaluationAdmission、AdmissionToken、writeEvaluated、版本报告绑定。

**完成标准：** 正文、旧版本或策略不匹配拒绝授权；提交意图可恢复；人工新版本不继承旧评分。

以下详细步骤是本任务的唯一执行清单。总计划只追踪任务级状态，不复制步骤；接口变动须同时更新依赖此接口的分计划。

## Task 6 — 提交前授权及页面版本报告绑定

**Files:** 新建 `src/evaluation/admission.ts`、`tests/evaluation-admission.spec.ts`；修改 `src/wiki/provider.ts`、`tests/wiki-recovery.spec.ts`、`tests/wiki-writeback.spec.ts`、`tests/wiki-schema.spec.ts`。

**Interfaces:** `EvaluationAdmission` 构造函数为 `constructor(store: EvaluationStore, currentPolicy: () => EvaluationPolicy)`，提供 `authorize(candidate: Candidate, reportId: string): AdmissionToken`、`assertCurrent(token: AdmissionToken, current: WikiPage|null): void`、`bind(token: AdmissionToken, written: {digest: string; generation: number}): void`；授权和锁内检查从 currentPolicy 获取当前策略，不能信任调用者提供的策略摘要。`AdmissionToken {repoId: string; taskId: string; pageId: string; candidateId: string; candidateDigest: string; reportId: string; policyDigest: string; expectedDigest: string|null; expectedGeneration: number|null}` 为 Host 构造，不能从 HTTP 直接接受。

Wiki 构造函数末尾可选 admission 依赖；新增 `writeEvaluated(candidate: Candidate, token: AdmissionToken, signal: AbortSignal): Promise<WriteResult>`，其中 `WriteResult` 是 provider 现有 written/conflict 联合类型，提升为导出。自动流程必须使用此入口。内部提交共用私有实现，旧 writeIfRevision/mutate 保持人工写入语义。pending 意图保存 token、reportId、canonicalDigest；当前页面报告查找以完整 digest+generation 为键。

- [ ] **1. 写失败测试。** 拒绝/缺失报告、候选正文或期望世代变动都不能经 writeEvaluated 入库；accepted_with_annotations 正常提交。相同正文 no_change 不新增世代、不登记新嵌入，但可关联新任务报告。人工编辑后 `expect(currentReport).toBeUndefined()`，旧报告仍可按历史版本读取。
- [ ] **2. 验证 RED。** `pnpm exec vitest run tests/evaluation-admission.spec.ts tests/wiki-recovery.spec.ts tests/wiki-writeback.spec.ts`。
- [ ] **3. 实现提交和恢复。** 写锁内校验 token 指向已保存通过报告、当前政策摘要及旧版本；生成文件前不改 title/body。语义摘要排除系统元数据，文件摘要仍取完整 Markdown；bind 与 finishPending 元数据/索引登记同事务。意图已经持久化后按意图记录策略恢复，不再查询当前阈值；尚未有意图的授权受新配置约束。恢复缺报告或错误 token 需隔离，不补造通过。
- [ ] **4. 处理升级遗留意图。** v2 pending 若目标文件已是 pending.metadata.digest，则完成原有提交恢复，记录 legacy_unassessed；若尚未发布，则自动任务候选回到评测，不按旧意图先写文件，人工写入仍按原恢复契约。无法辨明来源的未发布意图保留并阻塞，不能假定人工豁免。补测升级遇到两种意图和外部文件变更，原始数据均保留。
- [ ] **5. 验证 GREEN。** 测试注入意图持久化、文件替换、绑定报告前后停机；重启只生成一次目录/日志/索引，报告绑定最终 digest/generation。改阈值后的待提交授权失效，已提交意图可恢复；当前旧页变更仍走冲突而非自动覆盖。
- [ ] **6. 提交。** `git commit -m "feat: guard evaluated wiki commits and recover report bindings"`。

## 回填与后续

完成后在总计划对应行记录提交号、实际验证命令与结果、未完成的环境/外部验证；只有完成标准满足才勾选任务级清单。出现阻塞时记录事实与受影响的后续任务，不把缺环境记成测试通过。

[下一分计划：07](07-workflow-and-rejection.md)

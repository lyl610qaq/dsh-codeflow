# Agent as a Judge 分计划 01 — 固定评分协议、配置和确定性判定 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 建立可版本化的七维协议、默认配置与可复算的入库判定。

**Architecture:** 沿用总计划的“规则计算 + 独立 Judge + Host 入库判定”架构。本分计划只负责下面界定的模块，消费前置分计划的公开接口；共享契约以其所属分计划为准。

**Tech Stack:** TypeScript strict / ESM、Zod、Node SQLite、Cordis、DSH AgentLoop/Session/Subagent、Vitest、固定 dsh-kb Client 与 pnpm dependency patch。

**Spec:** [设计基线](../../specs/2026-12-03-agent-as-judge-design.md)。总入口：[总计划](../2026-12-03-agent-as-judge.md)。执行前阅读两者及下面列出的前置接口。

## Global Constraints

- [总计划的 Global Constraints](../2026-12-03-agent-as-judge.md#global-constraints) 全部适用，版本、预算和范围以总计划为唯一维护位置；本分计划不引入覆盖值。
- 结果/来源/完整度/一致性门槛分别为 90/90/80/90；工具与召回提醒线为 80，仅标注；差异度不设入库门槛。
- 使用隔离工作区；模型与嵌入不占项目写锁；正文或策略改变不得复用失效报告；原始 raw 不删除。
- 当前状态：已实现；实际检查、恢复验收及外部验证缺口见 [验证记录](../../../verification/agent-as-judge.md)。以下步骤保留为复现清单，集成提交见总计划。

## Review Focus

- 阈值边界、CRLF/代码空白、空内容以及核心来源损坏不能被高总分掩盖。
- 与前置接口的字段、异常分类和预算一致；新增持久字段必须考虑重启及旧数据读取。

## 前置与交付

**前置分计划：** 无前置分计划；先核对总计划中的运行时与开发依赖。

**产出契约：** Zod 类型、EvaluationPolicy、确定性规则、makeEvaluationFixture。

**完成标准：** 四项边界值逐项验证；过程低分只标注；空值、越界、伪造不适用拒绝。

以下详细步骤是本任务的唯一执行清单。总计划只追踪任务级状态，不复制步骤；接口变动须同时更新依赖此接口的分计划。

## Task 1 — 固定评分协议、配置和确定性判定

**Files:** 新建 `src/evaluation/types.ts`、`src/evaluation/policy.ts`、`src/evaluation/rules.ts`、`tests/evaluation-policy.spec.ts`、`tests/evaluation-rules.spec.ts`、`tests/helpers/evaluation.ts`；修改 `src/config.ts`、`config.example.json`。

**Interfaces:** 所有导出的持久协议同时有 Zod schema 与推导类型。

- `DimensionKey` 为 toolAccuracy/resultQuality/contentDifference/sourceCredibility/completeness/consistency/retrievalQuality；`DimensionResult {status: 'scored'|'unavailable'|'not_applicable'; score: number|null; reason: string; evidenceIds: string[]}`。
- `SourceRef {id: string; kind: 'raw'|'commit'|'wiki'; locator: string; digest: string}`；`Candidate {candidateId: string; repoId: string; taskId: string; pageId: string; title: string; body: string; sourceRefs: SourceRef[]; expectedDigest: string|null; expectedGeneration: number|null}`。
- `EvaluationPolicy` 的 `version` 为字面量 1；`thresholds` 为 `Record<'resultQuality'|'sourceCredibility'|'completeness'|'consistency', number>`；`warningBelow` 为 `Record<'toolAccuracy'|'retrievalQuality', number>`；timeoutMs、infraRetries、inputBytes、reportBytes、traceCalls、traceBytes、relatedPages、referenceBytes、referenceEntries 均为 number，取值采用 Global Constraints。Config 新增 `evaluation`，repositories 条目可选 `retrievalReferenceFile`；不增加禁用门槛的开关。
- `EvaluationInput` 固定 candidate、attemptId、baselineSha（可空）、sources（引用+正文）、rules（正文+摘要）、previous（页面快照或 null）、related（页面快照数组）、toolTraceIds、retrievalIds、coverage、rubricVersion。`JudgeIdentity {provider,model: string}`。`RuleFacts` 包含来源完整性 valid/invalid/unavailable、差异统计、相关比较对象数量和确定性过程指标。
- `JudgeAssessment` 包含七维结果、逐调用 correct/incorrect/unassessable 判断、变化类型与有效增量、引用证据的发现；发现代码包括 core_contradiction/missing_critical_citation。`EvaluationReport` 添加 schemaVersion、reportId、输入/策略摘要、模型身份、候选/任务/页面身份、ruleFacts、decision、createdAt。
- `decideEvaluation(facts: RuleFacts, assessment: JudgeAssessment, policy: EvaluationPolicy): EvaluationDecision`；`EvaluationDecision {kind: 'accepted'|'accepted_with_annotations'|'rejected'; reasons: string[]; annotations: string[]}`。无有效必需内容评分抛 `LYLFLOW_EVALUATION_INVALID`，不返回 rejected。
- `computeLineDifference(previous: string|null, next: string): {added: number; removed: number; ratio: number; identical: boolean}`；`candidateDigest(candidate: Candidate): string`；`evaluationFingerprint(input: EvaluationInput, policy: EvaluationPolicy, judge: JudgeIdentity): string`。差异以 LF 规范化行序列的最长公共子序列长度计算，使用线性内存算法并限制运行预算；保留代码空白。
- 测试工厂 `makeEvaluationFixture(): {candidate: Candidate; input: EvaluationInput; facts: RuleFacts; assessment: JudgeAssessment; policy: EvaluationPolicy; judge: JudgeIdentity}` 返回完整、有效且四项恰好达标的自包含证据样本；被后续测试复用，不隐藏默认通过的缺失字段。

- [ ] **1. 写失败测试。** `evaluation-policy.spec.ts` 使用工厂并断言：
  ```ts
  const f = makeEvaluationFixture()
  expect(decideEvaluation(f.facts, f.assessment, f.policy).kind).toBe('accepted')
  f.assessment.dimensions.toolAccuracy.score = 20
  expect(decideEvaluation(f.facts, f.assessment, f.policy).kind).toBe('accepted_with_annotations')
  f.assessment.dimensions.resultQuality.score = 89
  expect(decideEvaluation(f.facts, f.assessment, f.policy).kind).toBe('rejected')
  ```
  再用 table test 覆盖来源 89、完整度 79、一致性 89，各自拒绝；NaN、越界、必需维度 null、伪造 not_applicable 抛错；无比较对象的一致性不适用可通过。规则测试断言 CRLF 等价、代码缩进变化非 identical、空字符串无 NaN、核心来源损坏不能用高分覆盖。
- [ ] **2. 验证 RED。** `pnpm exec vitest run tests/evaluation-policy.spec.ts tests/evaluation-rules.spec.ts`。预期缺少新模块/行为；先检查 `node --version`、`pnpm --version`、package.json 的 link 目标。缺失依赖先恢复匹配版本的开发环境，不能改成任意最新版。
- [ ] **3. 实现协议和配置。** 按接口建立 Zod 边界，默认开启且配置缺省可解析，校验 `reportBytes <= limits.maxRecordBytes <= limits.pageBytes`，所有正数与额外重试非负；输入可分块，不强制 inputBytes 小于单记录。判定忽略过程低分和差异度，不产生总分门槛。参考文件路径来自部署配置，不接受 HTTP 任意路径。
- [ ] **4. 验证 GREEN。** 重跑上述测试及 `pnpm run typecheck`；断言所有默认值等于 Global Constraints，超限输入明确失败。
- [ ] **5. 提交。** 仅暂存本任务文件，`git commit -m "feat: define judge evaluation policy and deterministic metrics"`。

实施协议补充：`EvaluationInput` 同时保存 `evidenceDigest` 和有界 `evidenceRecords: {id, kind, body}[]`，让 Judge 接收实际过程事实而非仅有 ID。持久候选、评测尝试和报告 ID 通过 Zod 品牌类型区分；报告含完整任务身份、候选语义摘要、输入/策略摘要和模型身份。

## 回填与后续

完成后在总计划对应行记录提交号、实际验证命令与结果、未完成的环境/外部验证；只有完成标准满足才勾选任务级清单。出现阻塞时记录事实与受影响的后续任务，不把缺环境记成测试通过。

[下一分计划：02](02-storage-and-migration.md)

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
- 当前状态：主动取证代码已实现，自动验证与渲染验收分别记录；当前 Windows 锁屏阻止渲染验收。最终验收完成前，不把任务级清单标为完成；见 [总计划状态](../2026-12-03-agent-as-judge.md#合并后的实施状态)。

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
- `EvaluationPolicy` 的 `version` 为字面量 1；`thresholds` 为 `Record<'resultQuality'|'sourceCredibility'|'completeness'|'consistency', number>`；`warningBelow` 为 `Record<'toolAccuracy'|'retrievalQuality', number>`；timeoutMs、infraRetries、inputBytes、reportBytes、traceCalls、traceBytes、relatedPages、referenceBytes、referenceEntries、maxToolCalls、maxCheckRounds、activeEvidenceBytes、toolResultBytes、maxVerificationRuns 均为 number，取值采用 Global Constraints；verificationEnabled 默认 false。Config 新增 evaluation，repositories 可选 retrievalReferenceFile 和部署登记的 verificationProfiles；不增加禁用内容门槛的开关。
- `EvaluationInput` 固定 candidate、attemptId、baselineSha（可空）、sources（引用+正文）、rules（正文+摘要）、previous、related、toolTraceIds、retrievalIds 及 evidenceRecords（有界实际工具记录与排序/注入片段）、evidenceHandles（Host 授权的剩余分页句柄）、coverage、requiredChecks、rubricVersion。仅传工具/检索 ID 不满足输入契约。`JudgeIdentity` 保存完整 ModelSelection，至少 provider/model 及可选 reasoningEffort。`RuleFacts` 包含来源完整性 valid/invalid/unavailable、差异统计、比较范围、确定性过程指标和必查项覆盖。
- `CheckRequest {checkId,claimId,reason: string; kind: 'read_source'|'read_repository'|'read_wiki'|'search_wiki'|'read_trace'|'read_retrieval'|'run_verification'; handle: string; query?: string; cursor?: string}`；handle 是 Host 签发的项目/版本/路径或验证配置句柄，模型不能提交任意路径、URL、命令。
- `EvidenceObservation {evidenceId,checkId,repoId,locator,digest: string; kind: CheckRequest['kind']; version: string; observedAt: string; status:'available'|'unavailable'; excerpt:string; contentRef?:string; complete:boolean; errorCode?:string}`；evidenceId 由 Host 生成，覆盖及限额在 Host 侧验证。
- `ClaimCheck {claimId,text: string; dimensions:DimensionKey[]; required:boolean; status:'supported'|'refuted'|'unresolved'; supportingIds:string[]; refutingIds:string[]; reason:string}`。必查项由 Host 保留，Judge 只能补充，不能删掉关键项；未解决关键项不能变为通过。
- `InvestigationState {runId,requestFingerprint,policyDigest: string; status:'planned'|'checking'|'synthesizing'|'sufficient'|'inconclusive'|'failed'; checks:ClaimCheck[]; evidenceIds:string[]; usage:{calls,rounds,evidenceBytes,verificationRuns,elapsedMs:number; inputTokens:number|null; outputTokens:number|null}; stopReason?:'evidence_sufficient'|'quality_refuted'|'budget_exhausted'|'evidence_unavailable'|'infra_error'|'cancelled'; investigationDigest?:string}`。failed 与 inconclusive 没有质量决定，调查记录仍可查询。
- 每个检查另存 `CheckExecution {runId:string;request:CheckRequest;round:number;state:'started'|'finished'|'unknown';evidenceId?:string;verificationHandle?:string}`。请求和预算先落盘，再执行；verificationHandle 指向 Host 管理的临时检出/进程，不是可执行命令。启动预算归属固定为 candidateId+policyDigest，自动重试产生新 runId 时仍共享累计额度。
- `JudgeAssessment` 包含七维结果、逐调用 correct/incorrect/unassessable、变化类型与有效增量、ClaimCheck 及引用证据的发现；发现代码包括 core_contradiction/missing_critical_citation。`EvaluationReport` 保留历史 schemaVersion 1 的读取，新主动报告使用 schemaVersion 2，并添加 reportId、requestFingerprint、reportFingerprint、investigationDigest、runId、usage、stopReason、策略摘要、模型身份、候选/任务/页面身份、ruleFacts、decision、createdAt。详细观察分页保存，报告只存引用与受限摘录。
- `decideEvaluation(facts: RuleFacts, assessment: JudgeAssessment, policy: EvaluationPolicy): EvaluationDecision`；`EvaluationDecision {kind: 'accepted'|'accepted_with_annotations'|'rejected'; reasons: string[]; annotations: string[]}`。先校验结构与证据：缺字段/越界/伪造引用抛 `LYLFLOW_EVALUATION_INVALID`；经核验的关键反证、来源完整性错误或任一内容项低于阈值可直接 rejected，剩余项保留 unavailable/null。无充分拒收依据且合法必需内容项 unavailable/null 则抛 `LYLFLOW_EVALUATION_INCONCLUSIVE`，不触发 infra 重试；全部适用内容项充分达标才通过。
- `computeLineDifference(previous: string|null, next: string): {added: number; removed: number; ratio: number; identical: boolean}`；`candidateDigest(candidate: Candidate): string`；`evaluationFingerprint(input: EvaluationInput, policy: EvaluationPolicy, judge: JudgeIdentity): string` 返回 requestFingerprint；`reportFingerprint(requestFingerprint: string, investigationDigest: string): string` 返回最终证据身份。差异使用 LF 行序列及线性内存 LCS，并限制运行预算；保留代码空白。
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
  再用 table test 覆盖来源 89、完整度 79、一致性 89，各自拒绝；NaN/越界/伪造 not_applicable 为 INVALID；合法必需项 null 且无反证为 INCONCLUSIVE。完整检查确认无比较对象的一致性不适用可通过。补测已证实结果 20 分而其他项 unavailable 仍 rejected；无充分反证的未取证、unresolved、预算耗尽不产生质量决定。伪造/失败证据不可引用；reasoningEffort 或证据摘要改变指纹。CRLF 等价、缩进变化非 identical、空串无 NaN；来源损坏不可用高分覆盖，搜索未命中不算损坏。
- [ ] **2. 验证 RED。** `pnpm exec vitest run tests/evaluation-policy.spec.ts tests/evaluation-rules.spec.ts`。预期缺少新模块/行为；先检查 `node --version`、`pnpm --version`、package.json 的 link 目标。缺失依赖先恢复匹配版本的开发环境，不能改成任意最新版。
- [ ] **3. 实现协议和配置。** 按接口建立 Zod 边界，默认开启且配置缺省可解析，校验 `reportBytes <= limits.maxRecordBytes <= limits.pageBytes`，所有正数与额外重试非负；输入可分块，不强制 inputBytes 小于单记录。判定忽略过程低分和差异度，不产生总分门槛。参考文件路径来自部署配置，不接受 HTTP 任意路径。
- [ ] **4. 验证 GREEN。** 重跑上述测试及 `pnpm run typecheck`；断言所有默认值等于 Global Constraints，超限输入明确失败。
- [ ] **5. 提交。** 仅暂存本任务文件，`git commit -m "feat: define judge evaluation policy and deterministic metrics"`。

## 回填与后续

完成后在总计划对应行记录提交号、实际验证命令与结果、未完成的环境/外部验证；只有完成标准满足才勾选任务级清单。出现阻塞时记录事实与受影响的后续任务，不把缺环境记成测试通过。

[下一分计划：02](02-storage-and-migration.md)

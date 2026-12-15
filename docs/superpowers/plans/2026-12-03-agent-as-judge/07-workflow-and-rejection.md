# Agent as a Judge 分计划 07 — 接入自动知识流程、淘汰终态与逐页游标 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把评测接入全部自动知识来源，落实淘汰终态、逐页游标和独立评测重试。

**Architecture:** 沿用总计划的“规则计算 + 独立 Judge + Host 入库判定”架构。本分计划只负责下面界定的模块，消费前置分计划的公开接口；共享契约以其所属分计划为准。

**Tech Stack:** TypeScript strict / ESM、Zod、Node SQLite、Cordis、DSH AgentLoop/Session/Subagent、Vitest、固定 dsh-kb Client 与 pnpm dependency patch。

**Spec:** [设计基线](../../specs/2026-12-03-agent-as-judge-design.md)。总入口：[总计划](../2026-12-03-agent-as-judge.md)。执行前阅读两者及下面列出的前置接口。

## Global Constraints

- [总计划的 Global Constraints](../2026-12-03-agent-as-judge.md#global-constraints) 全部适用，版本、预算和范围以总计划为唯一维护位置；本分计划不引入覆盖值。
- 结果/来源/完整度/一致性门槛分别为 90/90/80/90；工具与召回提醒线为 80，仅标注；差异度不设入库门槛。
- 使用隔离工作区；模型与嵌入不占项目写锁；正文或策略改变不得复用失效报告；原始 raw 不删除。
- 当前状态：主动取证代码已实现，自动验证与渲染验收分别记录；当前 Windows 锁屏阻止渲染验收。最终验收完成前，不把任务级清单标为完成；见 [总计划状态](../2026-12-03-agent-as-judge.md#合并后的实施状态)。

## Review Focus

- 成功页数误作游标、拒绝后重启再编译、服务重试被 repairLimit 放大和交付状态混淆。
- 与前置接口的字段、异常分类和预算一致；新增持久字段必须考虑重启及旧数据读取。

## 前置与交付

**前置分计划：** [分计划 03](03-tool-traces.md)、[分计划 04](04-retrieval-evidence.md)、[分计划 05](05-judge-service.md)、[分计划 06](06-admission-and-recovery.md)

**产出契约：** compileWikiPage、KnowledgeResult、knowledgeSummary、importProgress、evaluationRetry。

**完成标准：** 低质候选不入库不重编译；初始化拒绝中间页仍继续；服务重试最多共三次。

以下详细步骤是本任务的唯一执行清单。总计划只追踪任务级状态，不复制步骤；接口变动须同时更新依赖此接口的分计划。

## Task 7 — 接入自动知识流程、淘汰终态与逐页游标

**Files:** 新建 `src/wiki/compile.ts`、`tests/wiki-evaluation.spec.ts`；修改 `src/stages.ts`、`src/runner.ts`、`src/index.ts`、`src/wiki/init.ts`、`tests/wiki-init.spec.ts`、`tests/default-model-route.spec.ts`、`tests/runner.spec.ts`。

**Interfaces:** `KnowledgeResult {pageId: string; candidateId: string; reportId: string; outcome: 'accepted'|'accepted_with_annotations'|'rejected'|'no_change'; written?: {digest: string; generation: number}}`。`compileWikiPage(request: {task: Task; source: string; body: string; path: string}, deps: {wiki: Wiki; index: WikiIndex; evaluations: EvaluationStore; judge: JudgePort; evidenceTools: EvidenceTools; config: Config; compile(prompt: string, signal: AbortSignal): Promise<string>; readSource(ref: SourceRef, signal: AbortSignal): Promise<string>}, signal: AbortSignal): Promise<KnowledgeResult>`；evidenceTools 按本任务的项目、固定提交和已授权句柄构造。现有来源归档由 stages 保留；冲突抛 WIKI_CONFLICT 并持久绑定 taskId。inconclusive/failed 保存 investigation 后抛分类错误，不伪造 KnowledgeResult/reportId。

`Task.evidence.knowledgeSummary` 为 `{accepted,annotated,rejected,unchanged: number; outcome: 'accepted'|'partial'|'rejected'|'unchanged'}`，逐页结果分页存于 evaluation-results；`evidence.importProgress` 固定 documents、commit、nextIndex，`evidence.evaluationRetry` 为 `{candidateId: string; attempts: number; nextAt: number; errorCode: string}`。评测重试与已有编译/检查修复 attempts 分离。

`evidence.evaluationInvestigation` 仅存候选、runId 和状态摘要；控制器同时把 `{candidateId,runId,status,stopReason?,usage}` 写入 `evaluation-task-investigations:<repoId>`，API 优先读取该检查点以展示运行中的状态，详细主张与观察从 EvaluationStore 分页读取。inconclusive 不增加 rejected 计数，不推进该页为已完成；人工补充来源/调整预算形成新输入身份或显式 retry 后恢复。基础设施重试共享原调查的累计主动工具预算；显式 retry 重置 evaluationRetry 的周期需同时保留前次审计，不只清空 Task.attempts。

- [ ] **1. 写失败测试。** 合并/上传/反馈各验证四门槛通过且工具 20 分仍入库；结果 89 分旧页和向量未变、无新历史，任务最后 completed 且 knowledgeSummary.rejected=1。初始化三个文档中第二个拒绝，断言第三个处理且 nextIndex=3；全部拒绝时正常完成并显示 0 收录。重启不按 accepted 数量重推游标。
- [ ] **2. 验证 RED。** `pnpm run build` 后执行 `pnpm exec vitest run tests/wiki-evaluation.spec.ts tests/wiki-init.spec.ts tests/default-model-route.spec.ts tests/runner.spec.ts`。
- [ ] **3. 提取并接线。** 把 stages.writePage 编译职责移入 compileWikiPage，读规则/旧页生成 Candidate 与 sourceRefs；旧 compilations 仅作候选材料，不能绕过评测。接入历史 scope/快照、任务 5 的主动调查与任务 6 的异步授权；PR 前不调用 Judge gate。default-model-route 验证编译与 Judge 两个独立会话及完整模型选择；Judge 可多轮调用，不再固定 LLM 请求总数为 1 或 2。
- [ ] **4. 实现终态与独立重试。** 拒绝先检查终态再读取候选，恢复不重生成。仅成功页进入 indexing；no_change 不重复 enqueue。初始化固定 documents/commit，持久结果后推进 nextIndex。临时故障最多 3 次尝试，waiting/nextAt 由 runner 调度；耗尽后 blocked，repairLimit 不放大次数。inconclusive、预算耗尽和输入超限直接 blocked，保留候选等待条件改变；不能每次 retry 创建全额预算。调查恢复保留检查点，未知验证进程先停止/隔离再继续。
- [ ] **5. 验证 GREEN。** 断言拒绝无 retry、临时重试不重编译、inconclusive 无自动循环；显式 retry 正确处理 evaluationRetry 与累计预算。检查“首次调查读取→进程重启→继续检查”不丢证据，不把 Judge 新查询计入历史召回。新反馈/来源版本创建新候选；取消释放资源；completed+rejected 不显示已收录，旧完成任务不重执行。
- [ ] **6. 提交。** `git commit -m "feat: gate automatic wiki compilation and finalize rejected candidates"`。

## 回填与后续

完成后在总计划对应行记录提交号、实际验证命令与结果、未完成的环境/外部验证；只有完成标准满足才勾选任务级清单。出现阻塞时记录事实与受影响的后续任务，不把缺环境记成测试通过。

[下一分计划：08](08-conflicts-and-indexing.md)

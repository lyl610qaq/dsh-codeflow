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
- 当前状态：已实现；实际检查、恢复验收及外部验证缺口见 [验证记录](../../../verification/agent-as-judge.md)。以下步骤保留为复现清单，集成提交见总计划。

## Review Focus

- 成功页数误作游标、拒绝后重启再编译、服务重试被 repairLimit 放大和交付状态混淆。
- 与前置接口的字段、异常分类和预算一致；新增持久字段必须考虑重启及旧数据读取。

## 前置与交付

**前置分计划：** [分计划 03](03-tool-traces.md)、[分计划 04](04-retrieval-evidence.md)、[分计划 05](05-judge-service.md)、[分计划 06](06-admission-and-recovery.md)

**产出契约：** compileWikiPage、KnowledgeResult、knowledgeSummary、importProgress、evaluationRetry。

**完成标准：** 低质候选不入库不重编译；初始化拒绝中间页仍继续；服务重试最多共三次。

以下详细步骤是本任务的唯一执行清单。总计划只追踪任务级状态，不复制步骤；接口变动须同时更新依赖此接口的分计划。

## Task 7 — 接入自动知识流程、淘汰终态与逐页游标

**Files:** 新建 `src/wiki/compile.ts`、`tests/wiki-admission.spec.ts`；修改 `src/stages.ts`、`src/runner.ts`、`src/index.ts`、`src/wiki/init.ts`、`tests/wiki-init.spec.ts`、`tests/default-model-route.spec.ts`、`tests/runner.spec.ts`。

**Interfaces:** `KnowledgeResult {pageId: string; candidateId: string; reportId: string; outcome: 'accepted'|'accepted_with_annotations'|'rejected'|'no_change'; written?: {digest: string; generation: number}}`。`compileWikiPage(request: {task: Task; source: string; body: string; path: string}, deps: {wiki: Wiki; index: WikiIndex; evaluations: EvaluationStore; judge: JudgePort; config: Config; compile(prompt: string, signal: AbortSignal): Promise<string>; readSource(ref: SourceRef, signal: AbortSignal): Promise<string>}, signal: AbortSignal): Promise<KnowledgeResult>`；现有来源归档由 stages 保留。冲突时抛既有 WIKI_CONFLICT 并持久绑定 taskId，不返回虚假成功。

`Task.evidence.knowledgeSummary` 为 `{accepted,annotated,rejected,unchanged: number; outcome: 'accepted'|'partial'|'rejected'|'unchanged'}`，逐页结果分页存于 evaluation-results；`evidence.importProgress` 固定 documents、commit、nextIndex，`evidence.evaluationRetry` 为 `{candidateId: string; attempts: number; nextAt: number; errorCode: string}`。评测重试与已有编译/检查修复 attempts 分离。

- [ ] **1. 写失败测试。** 合并/上传/反馈各验证四门槛通过且工具 20 分仍入库；结果 89 分旧页和向量未变、无新历史，任务最后 completed 且 knowledgeSummary.rejected=1。初始化三个文档中第二个拒绝，断言第三个处理且 nextIndex=3；全部拒绝时正常完成并显示 0 收录。重启不按 accepted 数量重推游标。
- [ ] **2. 验证 RED。** `pnpm run build` 后执行 `pnpm exec vitest run tests/wiki-admission.spec.ts tests/wiki-init.spec.ts tests/default-model-route.spec.ts tests/runner.spec.ts`。
- [ ] **3. 提取并接线。** 把 stages.writePage 的编译职责移入 compileWikiPage，读规则/实际旧页后生成 Candidate 与 sourceRefs；新输入按任务/候选 ID 存储，旧 compilations 只能作为候选材料，未提交不得直接返回已通过。接入任务 3、4 的 scope/快照、任务 5 评测和任务 6 提交；PR 之前不调用 Judge gate。default-model-route 期待编译与 Judge 两个隔离调用，分别断言模型路由，不再断言总调用数为 1。
- [ ] **4. 实现终态与独立重试。** 持久拒绝后先检查终态再读取候选全文，恢复不会重生成被删候选。本次 successfully written 页才进入 indexing；no_change 等待当前已有索引（若有）且不额外 enqueue。初始化固定 input list/commit，逐页持久 result 后推进游标，同一项幂等。基础设施失败按最多总共 3 次评测，waiting/nextAt 由现有 runner 调度，耗尽 blocked/resumeAt=writing_wiki；普通实现 repairLimit 不额外放大 Judge 重试次数。
- [ ] **5. 验证 GREEN。** 额外断言拒绝无 retry，服务重试只调用 Judge、不重跑编译；取消/退出释放资源；新反馈/来源版本创建新候选。状态接口不把 completed+rejected 显示成已收录；旧完成任务在升级后不重新执行。
- [ ] **6. 提交。** `git commit -m "feat: gate automatic wiki compilation and finalize rejected candidates"`。

实施范围补充：`tests/wiki-admission.spec.ts` 覆盖入库，原 `tests/wiki-evaluation.spec.ts` 保留离线五维算法回归。渐进 Wiki 通过 `evaluation/snapshot.ts` 逐页预评测，再以完整新快照身份提交；冲突合并正文作为持久覆盖值重新评测，质量拒绝保留原活动快照。

## 回填与后续

完成后在总计划对应行记录提交号、实际验证命令与结果、未完成的环境/外部验证；只有完成标准满足才勾选任务级清单。出现阻塞时记录事实与受影响的后续任务，不把缺环境记成测试通过。

[下一分计划：08](08-conflicts-and-indexing.md)

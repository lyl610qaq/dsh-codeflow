# Agent as a Judge 分计划 09 — 项目报告 API 与现有页面/任务标注 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在现有项目接口和 Wiki/任务详情中展示真实的七维报告与过程低分标注。

**Architecture:** 沿用总计划的“规则计算 + 独立 Judge + Host 入库判定”架构。本分计划只负责下面界定的模块，消费前置分计划的公开接口；共享契约以其所属分计划为准。

**Tech Stack:** TypeScript strict / ESM、Zod、Node SQLite、Cordis、DSH AgentLoop/Session/Subagent、Vitest、固定 dsh-kb Client 与 pnpm dependency patch。

**Spec:** [设计基线](../../specs/2026-12-03-agent-as-judge-design.md)。总入口：[总计划](../2026-12-03-agent-as-judge.md)。执行前阅读两者及下面列出的前置接口。

## Global Constraints

- [总计划的 Global Constraints](../2026-12-03-agent-as-judge.md#global-constraints) 全部适用，版本、预算和范围以总计划为唯一维护位置；本分计划不引入覆盖值。
- 结果/来源/完整度/一致性门槛分别为 90/90/80/90；工具与召回提醒线为 80，仅标注；差异度不设入库门槛。
- 使用隔离工作区；模型与嵌入不占项目写锁；正文或策略改变不得复用失效报告；原始 raw 不删除。
- 当前状态：主动取证代码已实现，自动验证与渲染验收分别记录；当前 Windows 锁屏阻止渲染验收。最终验收完成前，不把任务级清单标为完成；见 [总计划状态](../2026-12-03-agent-as-judge.md#合并后的实施状态)。

## Review Focus

- 异步响应串项目、游标过滤遗漏、HTML/Markdown 注入、未评测与淘汰状态混淆。
- 与前置接口的字段、异常分类和预算一致；新增持久字段必须考虑重启及旧数据读取。

## 前置与交付

**前置分计划：** [分计划 02](02-storage-and-migration.md)、[分计划 07](07-workflow-and-rejection.md)、[分计划 08](08-conflicts-and-indexing.md)

**产出契约：** 报告列表/详情 API、EvaluationSummary、页面与队列响应、固定客户端补丁。

**完成标准：** 跨项目访问拒绝；无数据不显示通过；切换页面不串报告；补丁源码与 bundle 一致。

以下详细步骤是本任务的唯一执行清单。总计划只追踪任务级状态，不复制步骤；接口变动须同时更新依赖此接口的分计划。

## Task 9 — 项目报告 API 与现有页面/任务标注

**Files:** 修改 `src/wiki/kb-api.ts`、`src/wiki/kb-protocol.ts`、`src/index.ts`、`patches/@weibaohui__dsh-kb@0.7.19.patch`、`patches/README.md`、`pnpm-lock.yaml`（仅补丁元数据需要时）；新建 `tests/evaluation-api.spec.ts`、`tests/evaluation-client.spec.ts`；扩展 `tests/kb-api.spec.ts`、`tests/kb-client.spec.ts`。

**Interfaces:** `GET /dsh-kb/api/evaluations?kb=repo-N&taskId=...&cursor=...` 返回有界 `{ok:true,items:EvaluationSummary[],nextCursor?:string}`；`GET /dsh-kb/api/evaluations/report?kb=repo-N&reportId=...` 返回 `{ok:true,report:EvaluationReport}`（不返回候选全文或原始轨迹）。`EvaluationSummary {reportId,pageId,taskId: string; decision: EvaluationDecision['kind']; dimensions: Record<DimensionKey,DimensionResult>; createdAt:string}`。

现有 `/doc` 的 doc 增加 `evaluation: {status:'unassessed'|'assessed'|'pending'|'rejected'; summary?:EvaluationSummary}`，只匹配当前文件 digest+generation；`/queue` items 增加 knowledgeSummary 与评测阶段诊断，保留既有字段兼容。两个 status 命令返回同一 task 汇总，详情走分页接口。KB 客户端补丁定义 `EvaluationSummaryView({kb, evaluation})` 与 `EvaluationReportView({kb, reportId})` 两个组件，现有 DocView/任务列表调用，ProjectConflicts 处理 202 决议进度。

主动调查展示与质量结论分开：`GET /dsh-kb/api/evaluations/investigation?kb=repo-N&runId=...&cursor=...` 返回 `{ok:true,kbId,runId,state:InvestigationState,items:EvidenceObservation[],nextCursor?:string}`；`GET /dsh-kb/api/evaluations/checks?kb=repo-N&runId=...&cursor=...` 分页返回实际 CheckExecution，游标分别绑定项目、runId 和列表种类，观察只返回脱敏的有界摘录，不泄露候选全文/凭据。`/queue` 增加 evaluationInvestigation 摘要，优先读取 `evaluation-task-investigations:<repoId>` 的当前检查点；inconclusive 显示“证据不足，待补充”，failed 显示“评测服务失败”，不显示“低质量淘汰”。报告展示主张→检查→证据→七维结论，以及调用/轮次/时长和停止原因；token 未知显示未知。旧页仍按旧版报告展示，候选的缺证状态仅挂在对应任务/冲突，不覆盖旧页评分。

- [ ] **1. 写失败测试。** API 测试创建 A/B 项目，B 的 reportId 在 A 查询返回 404，不泄露分数；缺 kb 拒绝；任务筛选前后游标按实际扫描记录推进。当前页改为新摘要后返回 unassessed。UI 测试断言低工具分显示“已收录，过程有低分项”，rejected 显示“知识未收录”，unavailable/not_applicable 分别显示“数据不足”/“不适用”，无报告显示“未评测”，Recall=null 不显示 0% 或 100%。
- [ ] **2. 验证 RED。** `pnpm exec vitest run tests/evaluation-api.spec.ts tests/evaluation-client.spec.ts tests/kb-api.spec.ts tests/kb-client.spec.ts`。
- [ ] **3. 实现 API。** 复用现有 Wiki access、配置项目映射、请求体/响应预算，不能以任意 reportId 绕过 repo 校验。完整报告最大 reportBytes，列表按 pageRows/pageBytes，cursor 绑定当前 query 的项目/任务。标签及原因来自持久摘要，错误服务状态与质量拒绝分开。
- [ ] **4. 实现补丁展示。** 通过 pnpm 的临时 patch 工作目录修改固定依赖的 `client/index.js` 并运行该包 build-client.mjs，同步更新 bundle patch，不手改安装后的 node_modules。在 DocView 和现有任务入口展示七维与原因、报告展开；不新增仪表盘。报告文本按普通文本渲染，证据 URL 只使用应用允许的同项目链接；切换 kb/reportId 取消旧请求并核对响应身份。202 决议显示已排队，完成后刷新页和任务。
- [ ] **5. 验证 GREEN。** 重跑测试；增加跨项目 runId、观察分页、主张/反证展开、预算耗尽与服务失败标签、unknown token 用量和旧页报告不被候选覆盖。模拟慢响应及注入文本，确保不串库、不执行。build 与 check:kb-client 预期输出 `Patched source, upstream bundle and Lylflow bundle match`。
- [ ] **6. 提交。** `git commit -m "feat: expose evaluation reports and wiki quality annotations"`。

## 当前验证

2026-12-10：API、评测客户端、既有 KB API/客户端四文件 12 用例与 typecheck 通过；patch 源码及 bundle 经临时 pnpm patch 生成，check:kb-client 验证一致。覆盖跨项目/调查游标、响应字节上限、脱敏、分页、反证、unknown token、失败类别及慢分页响应。实际命令见 [验证记录](../../../verification/agent-as-judge.md#api-and-client-checks)；组装页面渲染检查和最终集成仍在进行，未创建提交。

## 回填与后续

完成后在总计划对应行记录提交号、实际验证命令与结果、未完成的环境/外部验证；只有完成标准满足才勾选任务级清单。出现阻塞时记录事实与受影响的后续任务，不把缺环境记成测试通过。

[下一分计划：10](10-end-to-end-and-rollout.md)

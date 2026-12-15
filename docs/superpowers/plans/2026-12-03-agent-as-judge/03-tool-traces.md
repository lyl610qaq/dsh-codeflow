# Agent as a Judge 分计划 03 — 采集真实工具轨迹与覆盖信息 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 从实际 DSH 运行时采集完整范围内的工具调用事实，并如实记录覆盖缺口。

**Architecture:** 沿用总计划的“规则计算 + 独立 Judge + Host 入库判定”架构。本分计划只负责下面界定的模块，消费前置分计划的公开接口；共享契约以其所属分计划为准。

**Tech Stack:** TypeScript strict / ESM、Zod、Node SQLite、Cordis、DSH AgentLoop/Session/Subagent、Vitest、固定 dsh-kb Client 与 pnpm dependency patch。

**Spec:** [设计基线](../../specs/2026-12-03-agent-as-judge-design.md)。总入口：[总计划](../2026-12-03-agent-as-judge.md)。执行前阅读两者及下面列出的前置接口。

## Global Constraints

- [总计划的 Global Constraints](../2026-12-03-agent-as-judge.md#global-constraints) 全部适用，版本、预算和范围以总计划为唯一维护位置；本分计划不引入覆盖值。
- 结果/来源/完整度/一致性门槛分别为 90/90/80/90；工具与召回提醒线为 80，仅标注；差异度不设入库门槛。
- 使用隔离工作区；模型与嵌入不占项目写锁；正文或策略改变不得复用失效报告；原始 raw 不删除。
- 当前状态：主动取证代码已实现，自动验证与渲染验收分别记录；当前 Windows 锁屏阻止渲染验收。最终验收完成前，不把任务级清单标为完成；见 [总计划状态](../2026-12-03-agent-as-judge.md#合并后的实施状态)。

## Review Focus

- 业务工具与结构化输出工具混淆、合理失败探测、重复事件、敏感输出和轨迹截断。
- 与前置接口的字段、异常分类和预算一致；新增持久字段必须考虑重启及旧数据读取。

## 前置与交付

**前置分计划：** [分计划 01](01-policy-and-rules.md)、[分计划 02](02-storage-and-migration.md)

**产出契约：** TraceScope、ToolTraceEvent、recordTrace、attachDshTrace、runChild 采集入口。

**完成标准：** 真实 AgentLoop 同时覆盖预置与 implementationTools；凭据不落盘；取消后无监听残留。

以下详细步骤是本任务的唯一执行清单。总计划只追踪任务级状态，不复制步骤；接口变动须同时更新依赖此接口的分计划。

## Task 3 — 采集真实工具轨迹与覆盖信息

**Files:** 新建 `src/evaluation/trace.ts`、`src/evaluation/dsh-trace.ts`、`tests/evaluation-trace.spec.ts`；修改 `src/dsh-agents.ts`、`src/repository-tools.ts`、`tests/fixtures/requirement-loop-host.mjs`；新建 `docs/verification/agent-as-judge.md` 记录接口证据。

**Interfaces:** `TraceScope {repoId,taskId,attemptId,sessionId: string; phase: 'planning'|'implementing'|'wiki'|'judge'}`；`ToolTraceEvent {callId: string; sequence: number; kind: 'started'|'finished'; tool: string; arguments?: unknown; status?: 'success'|'error'|'unknown'; output?: unknown}`。`recordTrace(store: EvaluationStore, scope: TraceScope, event: ToolTraceEvent): void`；`attachDshTrace(ctx: Context, scope: TraceScope, store: EvaluationStore): () => void`。对 runChild 增加末尾可选 `trace?: {repoId: string; taskId: string; attemptId: string; phase: 'planning'|'implementing'|'wiki'; store: EvaluationStore}`，保留现有调用兼容。

参照源码 `deepseek-harness@841f76d3c5` 的 `packages/core/session/src/index.ts` / `types.ts`：session/event 中 tool/call 保存 callId/name/原始 arguments，tool/result 保存对应结果；`packages/core/tools/src/events.ts` 的 tools/result 是结果观察点。实施须在目标版本复验，不能只监听成功进入 tools/execute 的调用而漏掉 denied/unknown tool。read_trace 主动读取这些已落盘记录，Judge 自身核验调用仅进入分计划 02 的 investigation/observations，不进入业务准确率的分母。

- [ ] **1. 核对并建立运行时测试。** 阅读实际安装 DSH tools/agent-loop/session 的类型和事件实现，记录版本、事件名、调用 ID/返回结构与文件位置。以现有 `createLoopHost` 注册一个 implementationTools 工具及既有只读工具，驱动实际模型桩发起成功、失败、重复事件和取消；对缺少钩子的工具能力明确 coverage unavailable，不能捏造接口。持久 Session 读取只作补录事实，不能用重新执行工具恢复轨迹。
- [ ] **2. 验证 RED。** `pnpm run build` 后执行 `pnpm exec vitest run tests/evaluation-trace.spec.ts tests/agent-loop-prompt.spec.ts tests/repository-tools.spec.ts`；新测试断言 captured tool names 同时包含预置工具与自定义 implementationTools，且无记录时失败，不以 mock recordTrace 通过契约测试。
- [ ] **3. 实现采集。** 按已核对 API 挂载与解除监听，phase=judge 与结构化交付工具不计业务调用；同 scope/callId 幂等合并开始/结束，取消时未完成记 unknown。在落盘前脱敏 token/password/authorization/cookie 等结构键及命令中可识别凭据，输出只存摘要与受限片段；无法安全脱敏的自由文本只存摘要。1000 条/4 MiB 跨同任务所有修复尝试累计，超限记录 dropped/truncated；不能无界读整段历史。
- [ ] **4. 验证 GREEN。** 重跑上述命令；断言可识别 secret 不在数据库文本中，重复事件不增条数，多轮修复都能定位，退出后监听释放。报告明确 observed/assessable/dropped；基础设施记录失败只降低过程覆盖，不能丢弃内容合格候选。
- [ ] **5. 提交。** `git commit -m "feat: capture bounded and redacted agent tool traces"`。

## 回填与后续

完成后在总计划对应行记录提交号、实际验证命令与结果、未完成的环境/外部验证；只有完成标准满足才勾选任务级清单。出现阻塞时记录事实与受影响的后续任务，不把缺环境记成测试通过。

[下一分计划：04](04-retrieval-evidence.md)

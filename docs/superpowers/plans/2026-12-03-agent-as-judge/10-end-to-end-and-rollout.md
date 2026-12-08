# Agent as a Judge 分计划 10 — 贯通恢复验收、部署说明与最终检查 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 验证从需求到知识再到下一需求的闭环，完成恢复、资源和升级交付记录。

**Architecture:** 沿用总计划的“规则计算 + 独立 Judge + Host 入库判定”架构。本分计划只负责下面界定的模块，消费前置分计划的公开接口；共享契约以其所属分计划为准。

**Tech Stack:** TypeScript strict / ESM、Zod、Node SQLite、Cordis、DSH AgentLoop/Session/Subagent、Vitest、固定 dsh-kb Client 与 pnpm dependency patch。

**Spec:** [设计基线](../../specs/2026-12-03-agent-as-judge-design.md)。总入口：[总计划](../2026-12-03-agent-as-judge.md)。执行前阅读两者及下面列出的前置接口。

## Global Constraints

- [总计划的 Global Constraints](../2026-12-03-agent-as-judge.md#global-constraints) 全部适用，版本、预算和范围以总计划为唯一维护位置；本分计划不引入覆盖值。
- 结果/来源/完整度/一致性门槛分别为 90/90/80/90；工具与召回提醒线为 80，仅标注；差异度不设入库门槛。
- 使用隔离工作区；模型与嵌入不占项目写锁；正文或策略改变不得复用失效报告；原始 raw 不删除。
- 当前状态：已实现；实际检查、恢复验收及外部验证缺口见 [验证记录](../../../verification/agent-as-judge.md)。以下步骤保留为复现清单，集成提交见总计划。

## Review Focus

- 测试桩掩盖 Judge 缺陷、进程中断、句柄泄漏、资源超限及未实测却宣称兼容。
- 与前置接口的字段、异常分类和预算一致；新增持久字段必须考虑重启及旧数据读取。

## 前置与交付

**前置分计划：** [分计划 01](01-policy-and-rules.md)、[分计划 02](02-storage-and-migration.md)、[分计划 03](03-tool-traces.md)、[分计划 04](04-retrieval-evidence.md)、[分计划 05](05-judge-service.md)、[分计划 06](06-admission-and-recovery.md)、[分计划 07](07-workflow-and-rejection.md)、[分计划 08](08-conflicts-and-indexing.md)、[分计划 09](09-reports-and-annotations.md)

**产出契约：** 真实运行时离线验收、最终检查记录、README 与升级指南。

**完成标准：** 完整闭环、故障恢复、类型检查、全量测试与客户端再生通过；外部验证缺口如实列明。

以下详细步骤是本任务的唯一执行清单。总计划只追踪任务级状态，不复制步骤；接口变动须同时更新依赖此接口的分计划。

## Task 10 — 贯通恢复验收、部署说明与最终检查

**Files:** 修改 `tests/fixtures/requirement-loop-host.mjs`、`tests/requirement-wiki-loop.spec.ts`、`tests/runtime-compatibility.spec.ts`、`tests/lifecycle.spec.ts`、`tests/memory.spec.ts`、`README.md`、`docs/upgrade-guide/agent-as-judge/guide.md`、`docs/verification/agent-as-judge.md`；新建 `tests/evaluation-loop.spec.ts`、`tests/fixtures/evaluation-cases.json`。

**Interfaces:** 复用真实 `createLoopHost`，模型桩按 Judge 的明确角色提示返回七维结构，不靠碰巧出现某个正文短语识别评测。fixtures/evaluation-cases.json 定义 source、candidate、previous、expectedDecision、expectedReasons 和参考集合，覆盖至少一个各门槛拒绝样例及低过程高内容样例；这些是流程测试数据，不当作真实模型校准结果。

- [ ] **1. 写闭环失败测试。** A 通过编译单测并合并，工具过程低分但知识通过；B 的实际 AgentLoop 输入可见 A 的知识与项目内证据。C 合并后知识低分，D 的输入不得包含 C 候选，但可正常继续使用旧知识。初始化部分/全部拒绝、上传和反馈各自走相同 gate；PR 前流程不被 Judge 门槛阻断。
- [ ] **2. 验证 RED。** `pnpm run build` 后执行 `pnpm exec vitest run tests/evaluation-loop.spec.ts tests/requirement-wiki-loop.spec.ts`，验证失败来自接线或缺失场景，不跳过断言。
- [ ] **3. 完成故障与资源验收。** 通过 IPC/barrier 在 Judge 返回后、拒绝清理、提交意图、文件发布与索引之间中断 Host，确认最终唯一报告/正文及可恢复状态。达到轨迹/输入预算时峰值受限，评测错误不无限循环；关闭阶段无 Session/订阅/请求访问已关闭 store。更新所有受新 Judge 调用影响的模型桩，而非全局给任意输出默认高分。
- [ ] **4. 运行最终检查。** 依次执行 `pnpm run typecheck`、`pnpm test`（已包含 build 和全量 Vitest）、`pnpm run check:kb-client`、`git diff --check`，全部退出 0 才记为通过。实际支持的两个 DSH 版本分别运行 runtime/loop 兼容测试，缺任一环境则明确记录未验证，不以 peerDependencies 版本范围冒充实测。
- [ ] **5. 完善文档和人工验证记录。** README 说明七维、阈值、过程标注、淘汰终态、异常重试、无参考集不报实测 Recall、人工/历史页未评测、外部模式文件边界；升级指南验证 v2 备份恢复路径。具备部署凭据时用人工标注样本运行真实 Judge，记录模型、样本量、错误案例与阈值校准结果；未具备时仅列为未验证，不能阻碍完成离线实现，也不声称评分可靠性已验证。真实 UI 检查两项目切换、详情、拒绝任务、202 决议与刷新恢复。
- [ ] **6. 提交。** `git commit -m "test: verify judge gated knowledge lifecycle and document rollout"`；汇报最终检查和外部验证缺口，再按执行工作流进行整体代码审阅与分支集成，不自动部署。

## 回填与后续

完成后在总计划对应行记录提交号、实际验证命令与结果、未完成的环境/外部验证；只有完成标准满足才勾选任务级清单。出现阻塞时记录事实与受影响的后续任务，不把缺环境记成测试通过。

本任务为最终验收；结果回填总计划，不自动部署。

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
- 当前状态：主动取证代码已实现，自动验证与渲染验收分别记录；当前 Windows 锁屏阻止渲染验收。最终验收完成前，不把任务级清单标为完成；见 [总计划状态](../2026-12-03-agent-as-judge.md#合并后的实施状态)。

## Review Focus

- 测试桩掩盖 Judge 缺陷、进程中断、句柄泄漏、资源超限及未实测却宣称兼容。
- 与前置接口的字段、异常分类和预算一致；新增持久字段必须考虑重启及旧数据读取。

## 前置与交付

**前置分计划：** [分计划 01](01-policy-and-rules.md)、[分计划 02](02-storage-and-migration.md)、[分计划 03](03-tool-traces.md)、[分计划 04](04-retrieval-evidence.md)、[分计划 05](05-judge-service.md)、[分计划 06](06-admission-and-recovery.md)、[分计划 07](07-workflow-and-rejection.md)、[分计划 08](08-conflicts-and-indexing.md)、[分计划 09](09-reports-and-annotations.md)

**产出契约：** 真实运行时离线验收、最终检查记录、README 与升级指南。

**完成标准：** 完整闭环、故障恢复、类型检查、全量测试与客户端再生通过；外部验证缺口如实列明。

以下详细步骤是本任务的唯一执行清单。总计划只追踪任务级状态，不复制步骤；接口变动须同时更新依赖此接口的分计划。

## Task 10 — 贯通恢复验收、部署说明与最终检查

**Files:** 修改 `tests/fixtures/requirement-loop-host.mjs`、`tests/requirement-wiki-loop.spec.ts`、`tests/runtime-compatibility.spec.ts`、`tests/lifecycle.spec.ts`、`tests/memory.spec.ts`、`README.md`、`docs/upgrade-guide/active-agent-judge/guide.md`、`docs/verification/agent-as-judge.md`；新建 `tests/evaluation-loop.spec.ts`、`tests/fixtures/evaluation-cases.json`。

**Interfaces:** 复用真实 createLoopHost；Judge 模型桩根据角色及实际工具结果驱动“计划→读取→发现矛盾→追加检查→七维输出”，不能只在识别 Judge 提示后直接返回高分。fixtures/evaluation-cases.json 定义 source、candidate、previous、availableEvidence、expectedChecks、expectedStopReason、expectedDecision、expectedReasons 和参考集合；覆盖各内容门槛拒绝、低过程高内容、缺证、预算耗尽及隔离验证场景。这些是流程测试数据，不是模型校准结果。

- [ ] **1. 写闭环失败测试。** A 合并后由 Judge 主动检查代码/来源，过程低分但内容通过；B 输入可见 A 知识和证据。C 主动取证发现关键错误后拒收，D 不含 C 候选但保留旧知识。另设关键证据在初始输入外、首次观察决定第二次查询、无工具调用就输出满分、资料注入、固定 SHA 隔离验证、重启预算连续的完整用例。初始化/上传/反馈/冲突共用 gate，PR 前流程不受影响。
- [ ] **2. 验证 RED。** `pnpm run build` 后执行 `pnpm exec vitest run tests/evaluation-loop.spec.ts tests/requirement-wiki-loop.spec.ts`，验证失败来自接线或缺失场景，不跳过断言。
- [ ] **3. 完成故障与资源验收。** 通过 IPC/barrier 在 Judge 返回后、拒绝清理、提交意图、文件发布与索引之间中断 Host，确认最终唯一报告/正文及可恢复状态。达到轨迹/输入预算时峰值受限，评测错误不无限循环；关闭阶段无 Session/订阅/请求访问已关闭 store。更新所有受新 Judge 调用影响的模型桩，而非全局给任意输出默认高分。
- [ ] **4. 运行最终检查。** 依次执行 typecheck、pnpm test（含 build 与全量 Vitest）、check:kb-client、git diff --check，全部退出 0 才记通过。使用当前 DSH 0.2.3-alpha.4 / Cordis 4.2.0-alpha.3 验证 runtime/loop/schema/工具隔离契约。历史声明版本未重跑时明确记录，不以版本范围代替实测。
- [ ] **5. 完善文档和人工验证记录。** README 说明主动核验范围、可选验证配置、停止原因、七维门槛与标注、淘汰/缺证/临时故障区别，以及无参考集不报 Recall；升级指南说明 v4→v5 备份及回退。使用人工标注样本对比同模型的固定输入 Judge 与主动 Judge，记录误放行/误拒收、关键错误检出、未决比例、证据引用正确性、实际检查覆盖、调用成本和延迟；不能以“用了工具”当质量提升证明。既有离线评测计划承担校准，在线七维仍控制准入。凭据/UI环境缺失如实列明，模型桩不代表评分可靠性；实测两项目切换、调查展开、缺证任务及冲突恢复。
- [ ] **6. 提交。** `git commit -m "test: verify judge gated knowledge lifecycle and document rollout"`；汇报最终检查和外部验证缺口，再按执行工作流进行整体代码审阅与分支集成，不自动部署。

## 回填与后续

完成后在总计划对应行记录提交号、实际验证命令与结果、未完成的环境/外部验证；只有完成标准满足才勾选任务级清单。出现阻塞时记录事实与受影响的后续任务，不把缺环境记成测试通过。

本任务为最终验收；结果回填总计划，不自动部署。

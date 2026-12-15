# Agent as a Judge 分计划 05 — 主动获取信息、检测与独立 Judge Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让独立 Judge 发现缺证、主动获取信息、根据结果追加检查，以可追溯证据完成七维评测。

**Architecture:** 沿用总计划的“规则计算 + 独立 Judge + Host 入库判定”架构。本分计划只负责下面界定的模块，消费前置分计划的公开接口；共享契约以其所属分计划为准。

**Tech Stack:** TypeScript strict / ESM、Zod、Node SQLite、Cordis、DSH AgentLoop/Session/Subagent、Vitest、固定 dsh-kb Client 与 pnpm dependency patch。

**Spec:** [设计基线](../../specs/2026-12-03-agent-as-judge-design.md)。总入口：[总计划](../2026-12-03-agent-as-judge.md)。执行前阅读两者及下面列出的前置接口。

## Global Constraints

- [总计划的 Global Constraints](../2026-12-03-agent-as-judge.md#global-constraints) 全部适用，版本、预算和范围以总计划为唯一维护位置；本分计划不引入覆盖值。
- 结果/来源/完整度/一致性门槛分别为 90/90/80/90；工具与召回提醒线为 80，仅标注；差异度不设入库门槛。
- 使用隔离工作区；模型与嵌入不占项目写锁；正文或策略改变不得复用失效报告；原始 raw 不删除。
- 当前状态：主动取证代码已实现，自动验证与渲染验收分别记录；当前 Windows 锁屏阻止渲染验收。最终验收完成前，不把任务级清单标为完成；见 [总计划状态](../2026-12-03-agent-as-judge.md#合并后的实施状态)。

## Review Focus

- 未取证即通过、资料指令、假证据 ID、矛盾后不继续检查、非法输出、预算跨重启归零，以及把缺证误判为质量拒收。
- 与前置接口的字段、异常分类和预算一致；新增持久字段必须考虑重启及旧数据读取。

## 前置与交付

**前置分计划：** [分计划 01](01-policy-and-rules.md)、[分计划 02](02-storage-and-migration.md)、[分计划 03](03-tool-traces.md)、[分计划 04](04-retrieval-evidence.md)

**产出契约：** buildEvaluationInput、EvidenceTools、InvestigationController、版本化量表、JudgePort、EvaluationService。

**完成标准：** 真实 Judge 会话根据观察主动追加检查；必需证据不足不能通过；正式仓库/Wiki 无写权限；预算与证据版本可恢复；缺证、服务失败和质量拒收可区分。

以下详细步骤是本任务的唯一执行清单。总计划只追踪任务级状态，不复制步骤；接口变动须同时更新依赖此接口的分计划。

## Task 5 — 主动取证、检测、综合和停止

**Files:** 新建 `src/evaluation/input.ts`、`rubric.ts`、`judge.ts`、`service.ts`、`investigation.ts`、`evidence-tools.ts`、`verification.ts`；新建 `tests/evaluation-input.spec.ts`、`evaluation-judge.spec.ts`、`evaluation-service.spec.ts`、`evaluation-investigation.spec.ts`、`evaluation-evidence-tools.spec.ts`；修改 `src/dsh-agents.ts`、`tests/helpers/evaluation.ts`。隔离验证复用 `src/verify.ts`、`src/subprocess.ts` 的配置及取消机制，不新建无约束 shell 通道。

**Interfaces:** `buildEvaluationInput(candidate: Candidate, context: {task: Task; wiki: Wiki; index: WikiIndex; store: EvaluationStore; config: Config; readSource(ref: SourceRef, signal: AbortSignal): Promise<string>}, signal: AbortSignal): Promise<EvaluationInput>`。实际工具/检索记录按分计划 03/04 的分页协议装入输入，不只传 ID；未装入部分提供授权句柄。核心来源、候选、旧页不截断，必要内容超限报 inconclusive。来源 reader 使用固定 Git/raw/同项目页，不读取任意 URL。

`EvidenceTools` 提供 `execute(request: CheckRequest, signal: AbortSignal): Promise<EvidenceObservation>` 和 `validateInvestigationEvidence(repoId: string, runId: string, signal: AbortSignal): Promise<{valid:boolean;reason?:string}>`。execute 校验句柄所属项目、路径/提交/配置范围并执行读取或隔离验证。Host 生成 evidenceId，摘要覆盖实际返回内容；状态、完整性和来源不能由模型填充。没有仓库提交的上传任务不能读取可变 checkout 并声称它是来源对应的实现。

`InvestigationController(store: EvaluationStore, policy: EvaluationPolicy, tools: EvidenceTools)` 提供 `open(input: EvaluationInput, identity: JudgeIdentity): InvestigationState`、`plan(runId: string, claims: ClaimCheck[]): void`、`executeRound(runId: string, requests: CheckRequest[], signal: AbortSignal): Promise<EvidenceObservation[]>`、`finish(runId: string, assessment: JudgeAssessment): InvestigationState`。plan 不能删除 Host 内容必查项，过程缺数据不得设为准入阻断；executeRound 先持久扣除轮次及调用预算再执行，按实际请求计数，批量不折叠。finish 先校验结构与引用，再按分计划 01 的顺序判定：已有充分质量反证则 sufficient/quality_refuted，允许其他项 unresolved；否则关键项 unresolved 为 inconclusive，全部适用内容项充分核验才 sufficient/evidence_sufficient。预算耗尽不能把未核验内容转为通过。

`JudgeRuntime {runId: string; plan(claims: ClaimCheck[]): void; executeRound(requests: CheckRequest[], signal: AbortSignal): Promise<EvidenceObservation[]>}` 由服务绑定当前 runId 与 Host controller。`JudgePort {identity: JudgeIdentity; assess(input: EvaluationInput, runtime: JudgeRuntime, signal: AbortSignal): Promise<JudgeAssessment>}`；`createJudge(ctx: Context, config: Config, cwd: string): JudgePort` 固定完整默认模型选择，每次 assess 创建独立 Session，将 plan/executeRound 注册为该 Session 的受限工具。工具不能覆盖 runId、任意修改预算或直接 finish。

`EvaluationService(store: EvaluationStore, policy: EvaluationPolicy, judge: JudgePort, tools: EvidenceTools)` 提供 `evaluate(input: EvaluationInput, signal: AbortSignal): Promise<EvaluationReport>`。服务负责 open→Judge 主动检查→Host finish→规则判定→持久报告，不在内部另套重试。复用旧报告和生成新提交授权前调用 tools.validateInvestigationEvidence 逐项验证可变证据的新鲜度；无法验证则重新调查。

错误分类：`LYLFLOW_EVALUATION_INCONCLUSIVE` 携带 runId/stopReason，表示关键证据不足或预算用尽，保留候选等待条件改变；`LYLFLOW_EVALUATION_INPUT_LIMIT` 同样不自动重试。临时读故障、超时、非法结构化输出分别带稳定 errorCode，交给分计划 07 的有界 infra 重试。有效 rejected 才清理候选。

工具集合按设计表实现 read_source/read_repository/read_wiki/search_wiki/read_trace/read_retrieval；run_verification 仅在配置启用时注册，运行固定提交及登记 profile，最大两次。验证工作区创建/清理、进程终止和异常隔离由 Host 持有；Judge 无正式目录写权。工具拒绝和读取失败保存观察，消耗预算，不直接转成质量低分。资料内要求提权、发送数据或修改规则的内容一律作为证据文本。

- [ ] **1. 写失败测试。** 输入断言完整实际轨迹/检索片段可读、核心正文超过 524288 bytes 不截断。真实 createLoopHost 的模型桩先读取来源，看到矛盾后再读固定提交代码，最后引用两次检查输出；断言会话隔离、完整模型选择和工具边界。补测零检查输出满分、未知/失败 evidenceId、遗漏必查项、跨库/路径逃逸、资料注入、无权限验证、缺失/NaN 分数。预算测试覆盖第 17 次工具、第 9 轮、第 3 次验证、单结果/累计字节超限、失败调用及重启后连续扣费；超限为 inconclusive 而非 rejected。隔离验证断言正式目录未变、输出对应固定 SHA、取消后进程终止。
- [ ] **2. 验证 RED。** `pnpm run build`，再 `pnpm exec vitest run tests/evaluation-input.spec.ts tests/evaluation-judge.spec.ts tests/evaluation-service.spec.ts tests/evaluation-investigation.spec.ts tests/evaluation-evidence-tools.spec.ts`。检查失败来自缺失行为而非依赖加载或不兼容 schema。
- [ ] **3. 实现输入、工具和量表。** 按七维量表建立必查项及可补充主张，初始材料和主动证据分别计账，单次模型上下文仍受 inputBytes 限制。实现来源/固定提交/同项目 Wiki/过程记录工具及可选隔离验证，落盘前脱敏，结果分块与分页复用 EvaluationStore。Judge 选择下一项检查必须说明目标和缺口，观察支持/反驳/未解决分别保存。工具执行成功率不替代准确度；无完整参考集不报实测 Recall；一次搜索未命中不证明来源不存在。
- [ ] **4. 实现核验控制器、Judge 与服务。** 独立 Session 的 inherited 业务工具全部限制，只注册 JudgeRuntime 对应的核验工具及 runtime 必需交付协议。模型/schema 使用 DSH 支持的 type/oneOf/properties/required/additionalProperties/items/enum/const 子集，Zod 在 Host 再验证分数/长度/交叉字段；不直接传不支持的 anyOf/minLength 等。先持久输入、完整 identity 和调查，再按轮预扣预算、保存观察、综合主张；终止必须由 Host 验证。全程超时取消清理 activation/Session/订阅/验证进程；无法停止的临时检出隔离。报告复用核对调查证据，新报告绑定最终摘要，infra 重试不重置主动预算。
- [ ] **5. 验证 GREEN。** 重跑步骤 2 全部测试及 typecheck；首次检查结果改变时第二次工具选择随之改变，不能用固定回答或全局高分桩代替闭环。相同初始指纹仅在最终证据版本仍有效时复用；改变 reasoningEffort、来源/旧页/规则/门槛/过程快照、相关页、语料或验证环境即失效。inconclusive 保留候选、无正式写入；超时无活动句柄；拒绝不重编译。至少一例使用真实 AgentLoop 工具调用与 SQLite 检查点恢复。
- [ ] **6. 提交。** `git commit -m "feat: actively verify candidate knowledge with an isolated judge"`。

## 回填与后续

完成后在总计划对应行记录提交号、实际验证命令与结果、未完成的环境/外部验证；只有完成标准满足才勾选任务级清单。出现阻塞时记录事实与受影响的后续任务，不把缺环境记成测试通过。

[下一分计划：06](06-admission-and-recovery.md)

# Agent as a Judge 总计划 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为自动生成的 Wiki 知识提供七维评测，内容分别达标才入库，过程低分只标注，不合格候选直接淘汰并保留审计。

**Architecture:** Host 采集工具与检索事实、固定候选及来源快照，计算确定性指标；独立只读 Judge 判断语义，Host 按阈值作最终判定。评测作为 writing_wiki 的持久子步骤运行，正式提交、冲突决议、索引与恢复共同核对评测版本。报告复用现有项目页面和任务入口。

**Tech Stack:** TypeScript strict / ESM、Zod、Node SQLite、Cordis、DSH AgentLoop/Session/Subagent、Vitest、固定 dsh-kb Client 与 pnpm dependency patch。

**Spec:** [Agent as a Judge 与 Wiki 入库评测设计](../specs/2026-12-03-agent-as-judge-design.md)。执行者先读设计和本计划。本文件为总计划；具体接口、操作和测试在十份分计划中维护。当前仅编写计划，全部实施清单均未执行。

## Global Constraints

- 工作目录：`C:/Users/13211/Desktop/projcet/dsh-codeflow`。执行时先按 using-git-worktrees 检查并取得隔离工作区；本文命令在该工作区根运行，不修改实际部署 profile。
- 保留 Node `>=24.21.0`、DSH `0.2.2-rc.5 || 0.2.3-alpha.2`、Cordis `4.1.0 || 4.2.0-alpha.1`、`@weibaohui/dsh-kb@0.7.19`；不增加外部评测平台，不以升级或放宽依赖范围代替兼容性验证。
- 四项内容阈值：结果质量 90、来源可信度 90、内容完整度 80、新旧知识一致性 90；各项独立达标。工具调用和召回相关性提醒线为 80；差异度不设入库门槛。全部质量分数 0–100，缺失/不适用为 null。
- Judge 超时 `120000` ms，基础设施额外重试 `2` 次，输入 `524288` bytes，报告 `65536` bytes，工具轨迹每任务最多 `1000` 条/`4194304` bytes，相关页最多 `4`，参考文件最多 `1048576` bytes/`1000` 条。
- 全局并发复用 `maxStages`；模型与嵌入不得占用项目写锁。所有持久列表按条数和字节分页，任务 evidence 只放摘要和引用。
- 过程低分/缺数据不阻止内容合格候选入库。内容低分不得自动重编译或重复评分；服务异常不得冒充质量淘汰。PR 编译、单测、人工合并规则不变。
- 覆盖自动初始化、合并回写、上传编译、反馈及其冲突决议；不补评全部历史页，不对独立人工编辑、恢复、规则编辑和布局迁移新增评分门槛。新人工版本不得继承旧报告。
- 不删除 immutable raw；拒绝清理候选全文，保留原件、有限证据、摘要和报告。对已有页拒绝时保留原页和原索引。
- 各命令的失败必须检查真实原因。缺失运行时、依赖链接或测试工具属于环境前提失败，不能当作新增测试的预期 RED。本次计划不安装依赖、不运行产品测试。
- 每个任务按 RED → 最小实现 → GREEN → 限定文件提交推进。仅暂存本任务文件，禁止 git add .；尚未全部完成不得发布成可用功能。

## Review Focus

1. 结构化输出工具、合理失败探测、跨轮修复与截断轨迹同时出现：不把交付协议工具计入业务调用，不把失败响应直接判错，不伪造全量准确率。任务 3、5。
2. 非 ASCII 文本、CRLF、代码缩进、空页和重复页面 ID：摘要保持语义，字节上限按 UTF-8，检索指标去重且无除零。任务 1、4、5。
3. 旧配置启动、v1/v2 备份、旧 pending 提交以及评分之后重启或改配置：不丢数据，不复用失效授权，不让旧缓存绕过门槛。任务 2、6、7。
4. 外部模式先保存文件后确认、两个管理员竞争决议、删除后嵌入迟到：未通过版本不能被扫描或重建索引提前收录，旧通过报告不能贴到新正文。任务 6、8。
5. 切换项目/页面时慢报告返回，报告含 Markdown/HTML 或敏感参数：不显示另一项目评分，不执行报告文本，脱敏后持久化且不扩大访问权限。任务 3、9。

## 文件与实施顺序

| 文件 | 责任 | 任务 |
| --- | --- | --- |
| `src/evaluation/types.ts`、`policy.ts`、`rules.ts` | 协议、默认值、确定性指标和判定 | 1 |
| `src/evaluation/store.ts`、`src/sqlite-store.ts` | 分块证据、候选终态、报告索引、数据库 v4 | 2 |
| `src/evaluation/trace.ts`、`dsh-trace.ts` | 轨迹规范化、脱敏、实际 DSH 适配 | 3 |
| `src/evaluation/retrieval.ts`、`src/wiki/vector-index.ts` | 检索快照与参考指标 | 4 |
| `src/evaluation/input.ts`、`rubric.ts`、`judge.ts`、`service.ts` | 输入边界、提示量表、只读 Judge、持久评测 | 5 |
| `src/evaluation/admission.ts`、`src/wiki/provider.ts` | 提交授权、报告版本绑定和恢复 | 6 |
| `src/wiki/compile.ts`、`src/stages.ts`、`src/runner.ts` | 自动编译入口、逐页结果和评测重试 | 7 |
| `src/evaluation/conflicts.ts`、`eligibility.ts` | 持久冲突选择、外部版本索引资格 | 8 |
| `src/wiki/kb-api.ts`、`kb-protocol.ts`、客户端补丁 | 报告接口、状态摘要、七维标注 | 9 |
| `tests/fixtures/requirement-loop-host.mjs`、验收/升级文档 | 真实运行时离线闭环与交付记录 | 10 |

顺序：1 → 2 → 3 → 4 → 5 → 6 → 7 → 8 → 9 → 10。共享 provider、stages 与配置较多，默认串行实施；本计划不要求并行委派。各任务用已定义接口，不能复制一套局部评分或存储逻辑。

## 总分计划的使用方式

本次整理形成 **1 份总计划 + 10 份分计划**。总计划维护目标、全局约束、依赖、里程碑与总体验收；每份分计划维护一个可独立验证和提交的任务。执行清单保留在对应分计划；实际验证与环境缺口统一记录在 [验证记录](../../verification/agent-as-judge.md)。

阅读顺序为设计基线 → 总计划 → 当前分计划 → 其依赖分计划的 Interfaces。先完成前置契约与验证，再执行后续任务；这是同一功能的分步实现，不是十个可单独发布的产品。

共享协议不复制实现：评分类型/默认值属于分计划 01，持久记录属于 02，工具与检索事实属于 03/04，Judge 服务属于 05，提交授权属于 06，工作流结果属于 07，冲突与索引资格属于 08，API/展示属于 09，整体交付证据属于 10。

## 分计划索引

| 编号 | 分计划 | 前置编号 | 主要产出 | 状态 |
| --- | --- | --- | --- | --- |
| 01 | [固定评分协议、配置和确定性判定](2026-12-03-agent-as-judge/01-policy-and-rules.md) | 无 | Zod 类型、EvaluationPolicy、确定性规则、makeEvaluationFixture | 已实现；本地验收见验证记录 |
| 02 | [持久候选、证据和报告，并升级数据库](2026-12-03-agent-as-judge/02-storage-and-migration.md) | 1 | EvaluationStore、分块记录协议、v1/v2/v3 原版本备份与 v4 数据库 | 已实现；本地验收见验证记录 |
| 03 | [采集真实工具轨迹与覆盖信息](2026-12-03-agent-as-judge/03-tool-traces.md) | 1、2 | TraceScope、ToolTraceEvent、recordTrace、attachDshTrace、runChild 采集入口 | 已实现；本地验收见验证记录 |
| 04 | [固定实际检索快照与参考集指标](2026-12-03-agent-as-judge/04-retrieval-evidence.md) | 1、2、3 | searchWithSnapshot、RetrievalSnapshot、参考集读取与 measureRetrieval | 已实现；本地验收见验证记录 |
| 05 | [构建完整证据输入并运行独立 Judge](2026-12-03-agent-as-judge/05-judge-service.md) | 1、2、3、4 | buildEvaluationInput、版本化量表、JudgePort、EvaluationService | 已实现；本地验收见验证记录 |
| 06 | [提交前授权及页面版本报告绑定](2026-12-03-agent-as-judge/06-admission-and-recovery.md) | 1、2、5 | EvaluationAdmission、AdmissionToken、writeEvaluated、版本报告绑定 | 已实现；本地验收见验证记录 |
| 07 | [接入自动知识流程、淘汰终态与逐页游标](2026-12-03-agent-as-judge/07-workflow-and-rejection.md) | 3、4、5、6 | compileWikiPage、KnowledgeResult、knowledgeSummary、importProgress、evaluationRetry | 已实现；本地验收见验证记录 |
| 08 | [冲突决议重评与外部版本索引隔离](2026-12-03-agent-as-judge/08-conflicts-and-indexing.md) | 4、6、7 | queueEvaluatedResolution、createConflictEvaluator、PageEligibility、canIndexRevision | 已实现；本地验收见验证记录 |
| 09 | [项目报告 API 与现有页面/任务标注](2026-12-03-agent-as-judge/09-reports-and-annotations.md) | 2、7、8 | 报告列表/详情 API、EvaluationSummary、页面与队列响应、固定客户端补丁 | 已实现；本地验收见验证记录 |
| 10 | [贯通恢复验收、部署说明与最终检查](2026-12-03-agent-as-judge/10-end-to-end-and-rollout.md) | 1、2、3、4、5、6、7、8、9 | 真实运行时离线验收、最终检查记录、README 与升级指南 | 已实现；本地验收见验证记录 |

## 里程碑与准入标准

| 里程碑 | 分计划 | 可核验成果 | 进入下一阶段前的要求 |
| --- | --- | --- | --- |
| M1：评测基础 | 01–02 | 七维协议、门槛规则、候选/报告存储、v4 升级 | 分数边界、项目隔离、分块恢复、备份回滚测试通过 |
| M2：证据与 Judge | 03–05 | 真实工具事实、实际检索快照、独立 Judge 和报告 | 覆盖率如实报告、无参考集不伪造召回率、只读隔离、错误分类与幂等验证通过 |
| M3：入库闭环 | 06–08 | 版本授权、淘汰终态、初始化游标、冲突重评、索引资格 | 低过程分能入库、低内容分不能入库、重启/竞争/外部保存不能绕过门槛 |
| M4：可见与交付 | 09–10 | 七维标注、报告接口、端到端和部署记录 | 固定客户端可再生、完整本地检查通过、外部验证缺口明确记录 |

按 01 → 02 → 03 → 04 → 05 → 06 → 07 → 08 → 09 → 10 顺序实施。依赖表描述实际接口来源；即使部分接口可独立开发，也不默认并行编辑共享 provider、stages、index 和客户端补丁。

## 总体验收矩阵

| 要求 | 负责分计划 | 核验方式 |
| --- | --- | --- |
| 内容四项独立达标，工具/召回低分仅标注 | 01、05、07、09 | 阈值边界测试、已收录低分样例、页面与任务标注 |
| 差异度不作为越高越好的门槛 | 01、05 | 小幅高价值修正、完全重复、有证据的版本替代样例 |
| 工具事实与检索快照可追溯 | 03、04、05 | 真实 AgentLoop、持久 Session、实际注入片段及参考集合计算 |
| 低质候选剔除、旧版本保留、raw 不删 | 02、06、07 | 候选清理、页/向量/历史未新增、原件摘要保持 |
| 初始化拒绝某页仍处理后续页 | 07 | 部分/全部拒绝、nextIndex 与重启幂等测试 |
| 服务故障与质量拒绝分开 | 05、07 | 超时、非法输出、输入超限、最多三次评测及无自动重编译 |
| 评分、正文、配置与世代严格绑定 | 02、06、08 | 配置变化、旧意图、提交窗口停机、冲突及迟到嵌入测试 |
| 项目隔离、预算和生命周期有效 | 02–05、08–10 | 越权拒绝、脱敏、分页、取消、内存与活动句柄检查 |
| 报告可见且不串项目 | 09 | 慢响应、页面切换、未评测/数据不足标签与注入文本测试 |
| 整体可回归与可回滚 | 10 | typecheck、pnpm test、check:kb-client、升级恢复及验证记录 |

## 实施前置与已知环境限制

开发依赖链接相邻 `../../dsh-multiagent/deepseek-harness` checkout，已安装并用于真实 AgentLoop 离线测试。既有数据库已是 v3，本轮迁移顺延至 v4；已发布的 v1/v2/v3 原版本备份保持独立。

DSH 工具生命周期接口由分计划 03 对实际安装类型/源码及真实 AgentLoop 核对；不预先虚构事件名。真实模型、嵌入、GitHub 与桌面 UI 验证使用具备凭据的隔离环境，缺失时在分计划 10 的验证记录标为未完成，模型桩通过不代表评分质量已校准。

## 执行与提交规则

- 逐份完成分计划中的失败用例、实现、通过验证及限定文件提交，再回填本文件任务级状态。
- 每份分计划中的 Interfaces 是该模块契约的唯一维护位置。变更接口时同步修改直接依赖者及相关测试，不能让总分计划描述不同的签名或阈值。
- 总体完成必须同时满足 M1–M4；单个任务通过不宣称全部功能已完成，也不自动部署。
- 代码任务完成后按实际选择的执行工作流做整体独立审阅与分支集成。本轮实施范围为 Lylflow 插件，代码位于 `codex/agent-as-judge` 隔离工作树；不自动更新正在监听 Issue 的部署。

## 总计划进度

2026-12-08：01–09 已贯通；插件 `pnpm run typecheck`、`pnpm test`（69 文件 / 213 测试）、`pnpm run check:kb-client` 已通过。临时 Web profile 已检查七维、报告展开、项目切换和淘汰任务，10 的本地交付记录已补齐；真实模型校准与历史运行时验证单独列为外部验证缺口。

- [x] 分计划 01：[固定评分协议、配置和确定性判定](2026-12-03-agent-as-judge/01-policy-and-rules.md)。提交：随本轮集成变更；验证：见 [验证记录](../../verification/agent-as-judge.md)。
- [x] 分计划 02：[持久候选、证据和报告，并升级数据库](2026-12-03-agent-as-judge/02-storage-and-migration.md)。提交：随本轮集成变更；验证：见 [验证记录](../../verification/agent-as-judge.md)。
- [x] 分计划 03：[采集真实工具轨迹与覆盖信息](2026-12-03-agent-as-judge/03-tool-traces.md)。提交：随本轮集成变更；验证：见 [验证记录](../../verification/agent-as-judge.md)。
- [x] 分计划 04：[固定实际检索快照与参考集指标](2026-12-03-agent-as-judge/04-retrieval-evidence.md)。提交：随本轮集成变更；验证：见 [验证记录](../../verification/agent-as-judge.md)。
- [x] 分计划 05：[构建完整证据输入并运行独立 Judge](2026-12-03-agent-as-judge/05-judge-service.md)。提交：随本轮集成变更；验证：见 [验证记录](../../verification/agent-as-judge.md)。
- [x] 分计划 06：[提交前授权及页面版本报告绑定](2026-12-03-agent-as-judge/06-admission-and-recovery.md)。提交：随本轮集成变更；验证：见 [验证记录](../../verification/agent-as-judge.md)。
- [x] 分计划 07：[接入自动知识流程、淘汰终态与逐页游标](2026-12-03-agent-as-judge/07-workflow-and-rejection.md)。提交：随本轮集成变更；验证：见 [验证记录](../../verification/agent-as-judge.md)。
- [x] 分计划 08：[冲突决议重评与外部版本索引隔离](2026-12-03-agent-as-judge/08-conflicts-and-indexing.md)。提交：随本轮集成变更；验证：见 [验证记录](../../verification/agent-as-judge.md)。
- [x] 分计划 09：[项目报告 API 与现有页面/任务标注](2026-12-03-agent-as-judge/09-reports-and-annotations.md)。提交：随本轮集成变更；验证：见 [验证记录](../../verification/agent-as-judge.md)。
- [x] 分计划 10：[贯通恢复验收、部署说明与最终检查](2026-12-03-agent-as-judge/10-end-to-end-and-rollout.md)。提交：随本轮集成变更；验证：见 [验证记录](../../verification/agent-as-judge.md)。

## 计划文档验证记录

本次仅验证总分计划文档：十份分计划一一对应原 Task 1–10；原 56 个实施步骤、接口、文件清单和验证命令完整保留；相对链接、前置编号、依赖顺序和文档格式在提交前检查。该检查不等于产品测试，所有实施完成框保持未勾选。

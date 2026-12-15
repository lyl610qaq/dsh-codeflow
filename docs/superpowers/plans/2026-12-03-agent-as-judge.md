# Agent as a Judge 总计划 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为自动生成的 Wiki 知识提供七维评测，内容分别达标才入库，过程低分只标注，不合格候选直接淘汰并保留审计。

**Architecture:** Host 固定候选与历史过程事实；独立 Judge 规划检查，通过受限工具主动取证，根据观察继续核验并形成七维评分。Host 控制权限、预算、证据引用和准入，writing_wiki 内持久化调查检查点。提交、冲突与索引共同核对最终证据版本，报告复用现有页面和任务入口。

**Tech Stack:** TypeScript strict / ESM、Zod、Node SQLite、Cordis、DSH AgentLoop/Session/Subagent、Vitest、固定 dsh-kb Client 与 pnpm dependency patch。

**Spec:** [Agent as a Judge 与 Wiki 入库评测设计](../specs/2026-12-03-agent-as-judge-design.md)。2026-12-04 按两篇参考资料和用户确认修订为主动取证方案。执行者先读设计和本计划；接口、操作和测试在十份分计划中维护。主动取证代码及测试正在隔离分支实施，整体验收状态见下文。

## 合并后的实施状态

2026-12-15：主动取证代码已实现，包含受限证据工具、自适应调查循环、调查与累计预算账本、证据新鲜度复核、语料与检索结果身份分离，以及项目调查 API 和客户端展开。整体流程与恢复用例已有自动验证；最终渲染验收仍未完成，任务级最终验收标记保留未勾选。用户已授权提交并合入 main，实际提交和合并结果以 Git 记录为准；尚未安装到实际监听 profile。实际执行结果见 [验证记录](../../verification/agent-as-judge.md)。

当前 SQLite writer 使用 schema v5，升级前保存对应原版本备份；主动报告为 `schemaVersion: 2`，历史 `schemaVersion: 1` 报告保持可读。运行时基线为相邻 checkout 的 DSH `0.2.3-alpha.4` / Cordis `4.2.0-alpha.3`。早期冻结证据基线 `ef3cabc` 的验收记录单独保留，不作为主动调查的通过证据。

## Global Constraints

- 工作目录：`C:/Users/13211/Desktop/myproject/dsh-plugin/lylflow-active-judge`。执行时先按 using-git-worktrees 检查并取得隔离工作区；本文命令在该工作区根运行，不修改实际部署 profile。
- Node 最低 `24.21.0`，本地验证使用 `24.22.3`；当前运行时基线为 DSH `0.2.3-alpha.4` / Cordis `4.2.0-alpha.3`，固定 `@weibaohui/dsh-kb@0.7.19`。历史兼容声明以 package.json 为准，未重跑版本明确列为未验证；不以版本范围替代运行时验证。
- 四项内容阈值：结果质量 90、来源可信度 90、内容完整度 80、新旧知识一致性 90；各项独立达标。工具调用和召回相关性提醒线为 80；差异度不设入库门槛。全部质量分数 0–100，缺失/不适用为 null。
- Judge 超时 `120000` ms，基础设施额外重试 `2` 次，输入 `524288` bytes，报告 `65536` bytes，工具轨迹每任务最多 `1000` 条/`4194304` bytes，相关页最多 `4`，参考文件最多 `1048576` bytes/`1000` 条。
- 主动工具最多 `16` 次、检查轮次 `8` 次、新增证据 `262144` bytes、单工具输出 `65536` bytes；隔离验证默认关闭，启用后最多 `2` 次。每次调查的 `120000` ms 包含工具耗时；每轮至少一项检查，失败请求和分页也计数。同候选同策略的自动重试与重启共用工具/证据/验证预算。
- 缺少关键证据或预算耗尽为 inconclusive，保留候选并 blocked 等待条件改变；临时故障为 failed，最多三次尝试。二者都不能当成质量 rejected。
- Judge 只能调用部署登记的核验工具；固定提交/不可变 raw/同项目 Wiki/历史记录是默认范围。隔离验证只运行已登记配置，禁任意 shell、生产写操作和原业务工具重放；未配置外部适配器不联网。
- 全局并发复用 `maxStages`；模型与嵌入不得占用项目写锁。所有持久列表按条数和字节分页，任务 evidence 只放摘要和引用。
- 过程低分/缺数据不阻止内容合格候选入库。内容低分不得自动重编译或重复评分；服务异常不得冒充质量淘汰。PR 编译、单测、人工合并规则不变。
- 覆盖自动初始化、合并回写、上传编译、反馈及其冲突决议；不补评全部历史页，不对独立人工编辑、恢复、规则编辑和布局迁移新增评分门槛。新人工版本不得继承旧报告。
- 不删除 immutable raw；拒绝清理候选全文，保留原件、有限证据、摘要和报告。对已有页拒绝时保留原页和原索引。
- 各命令的失败必须检查真实原因。缺失运行时、依赖链接或测试工具属于环境前提失败，不能当作新增测试的预期 RED。最终交付需要实际构建、类型检查、相关行为测试和界面验证。
- 每个任务按 RED → 最小实现 → GREEN 推进；当前授权不创建提交。以后需要提交时仅暂存对应任务文件，禁止 git add .；尚未全部完成不得发布成可用功能。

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
| `src/evaluation/store.ts`、`src/sqlite-store.ts` | 分块证据、候选终态、报告索引、数据库 v5 | 2 |
| `src/evaluation/trace.ts`、`dsh-trace.ts` | 轨迹规范化、脱敏、实际 DSH 适配 | 3 |
| `src/evaluation/retrieval.ts`、`src/wiki/vector-index.ts` | 检索快照与参考指标 | 4 |
| `src/evaluation/input.ts`、`rubric.ts`、`judge.ts`、`service.ts`、`investigation.ts`、`evidence-tools.ts`、`verification.ts` | 初始输入、主动核验循环、受控工具、隔离验证、七维评测 | 5 |
| `src/evaluation/admission.ts`、`src/wiki/provider.ts` | 提交授权、报告版本绑定和恢复 | 6 |
| `src/wiki/compile.ts`、`src/stages.ts`、`src/runner.ts` | 自动编译入口、逐页结果和评测重试 | 7 |
| `src/evaluation/conflicts.ts`、`eligibility.ts` | 持久冲突选择、外部版本索引资格 | 8 |
| `src/wiki/kb-api.ts`、`kb-protocol.ts`、客户端补丁 | 报告接口、状态摘要、七维标注 | 9 |
| `tests/fixtures/requirement-loop-host.mjs`、验收/升级文档 | 真实运行时离线闭环与交付记录 | 10 |

顺序：1 → 2 → 3 → 4 → 5 → 6 → 7 → 8 → 9 → 10。共享 provider、stages 与配置较多，默认串行实施；本计划不要求并行委派。各任务用已定义接口，不能复制一套局部评分或存储逻辑。

## 总分计划的使用方式

沿用 **1 份总计划 + 10 份分计划**。总计划维护目标、全局约束、依赖、里程碑与总体验收；每份分计划维护一个可独立验证和提交的任务。主动取证的实现和测试并入对应步骤；任务级标记只在各项验收和整体集成完成后更新。

阅读顺序为设计基线 → 总计划 → 当前分计划 → 其依赖分计划的 Interfaces。先完成前置契约与验证，再执行后续任务；这是同一功能的分步实现，不是十个可单独发布的产品。

共享协议不复制实现：评分类型/默认值属于分计划 01，持久记录属于 02，工具与检索事实属于 03/04，Judge 服务属于 05，提交授权属于 06，工作流结果属于 07，冲突与索引资格属于 08，API/展示属于 09，整体交付证据属于 10。

## 分计划索引

| 编号 | 分计划 | 前置编号 | 主要产出 | 状态 |
| --- | --- | --- | --- | --- |
| 01 | [固定评分协议、配置和确定性判定](2026-12-03-agent-as-judge/01-policy-and-rules.md) | 无 | Zod 类型、EvaluationPolicy、确定性规则、makeEvaluationFixture | 实施中 |
| 02 | [持久候选、证据和报告，并升级数据库](2026-12-03-agent-as-judge/02-storage-and-migration.md) | 1 | EvaluationStore、分块记录协议、v4 备份与 v5 数据库 | 实施中 |
| 03 | [采集真实工具轨迹与覆盖信息](2026-12-03-agent-as-judge/03-tool-traces.md) | 1、2 | TraceScope、ToolTraceEvent、recordTrace、attachDshTrace、runChild 采集入口 | 实施中 |
| 04 | [固定实际检索快照与参考集指标](2026-12-03-agent-as-judge/04-retrieval-evidence.md) | 1、2、3 | searchWithSnapshot、RetrievalSnapshot、参考集读取与 measureRetrieval | 实施中 |
| 05 | [主动获取信息、检测与独立 Judge](2026-12-03-agent-as-judge/05-judge-service.md) | 1、2、3、4 | buildEvaluationInput、EvidenceTools、InvestigationController、JudgePort、EvaluationService | 实施中 |
| 06 | [提交前授权及页面版本报告绑定](2026-12-03-agent-as-judge/06-admission-and-recovery.md) | 1、2、5 | EvaluationAdmission、AdmissionToken、writeEvaluated、版本报告绑定 | 实施中 |
| 07 | [接入自动知识流程、淘汰终态与逐页游标](2026-12-03-agent-as-judge/07-workflow-and-rejection.md) | 3、4、5、6 | compileWikiPage、KnowledgeResult、knowledgeSummary、importProgress、evaluationRetry | 实施中 |
| 08 | [冲突决议重评与外部版本索引隔离](2026-12-03-agent-as-judge/08-conflicts-and-indexing.md) | 4、6、7 | queueEvaluatedResolution、createConflictEvaluator、PageEligibility、canIndexRevision | 实施中 |
| 09 | [项目报告 API 与现有页面/任务标注](2026-12-03-agent-as-judge/09-reports-and-annotations.md) | 2、7、8 | 报告列表/详情 API、EvaluationSummary、页面与队列响应、固定客户端补丁 | 实施中 |
| 10 | [贯通恢复验收、部署说明与最终检查](2026-12-03-agent-as-judge/10-end-to-end-and-rollout.md) | 1、2、3、4、5、6、7、8、9 | 真实运行时离线验收、最终检查记录、README 与升级指南 | 实施中 |

## 里程碑与准入标准

| 里程碑 | 分计划 | 可核验成果 | 进入下一阶段前的要求 |
| --- | --- | --- | --- |
| M1：评测基础 | 01–02 | 七维协议、门槛规则、候选/报告存储、v5 升级 | 分数边界、项目隔离、分块恢复、备份回滚测试通过 |
| M2：证据与 Judge | 03–05 | 历史工具/检索事实、主动核验循环、独立 Judge 和报告 | 至少一例根据首次观察追加检查；覆盖/预算/隔离/缺证分类及证据新鲜度验证通过 |
| M3：入库闭环 | 06–08 | 版本授权、淘汰终态、初始化游标、冲突重评、索引资格 | 低过程分能入库、低内容分不能入库、重启/竞争/外部保存不能绕过门槛 |
| M4：可见与交付 | 09–10 | 七维标注、报告接口、端到端和部署记录 | 固定客户端可再生、完整本地检查通过、外部验证缺口明确记录 |

按 01 → 02 → 03 → 04 → 05 → 06 → 07 → 08 → 09 → 10 顺序实施。依赖表描述实际接口来源；即使部分接口可独立开发，也不默认并行编辑共享 provider、stages、index 和客户端补丁。

## 总体验收矩阵

| 要求 | 负责分计划 | 核验方式 |
| --- | --- | --- |
| 内容四项独立达标，工具/召回低分仅标注 | 01、05、07、09 | 阈值边界测试、已收录低分样例、页面与任务标注 |
| 差异度不作为越高越好的门槛 | 01、05 | 小幅高价值修正、完全重复、有证据的版本替代样例 |
| 工具事实与检索快照可追溯 | 03、04、05 | 真实 AgentLoop、持久 Session、实际注入片段及参考集合计算 |
| 主动补证、反证检查和停止条件 | 01、02、05、10 | 初始缺证→主动读实现→矛盾→追加检查→证据支持/反驳；无检查不能通过 |
| 不完整调查不冒充质量拒收 | 01、05、07、09 | inconclusive、预算耗尽、临时失败及可见诊断；候选保留、旧页不变 |
| 调查证据版本与开销可复核 | 02、05、06、08 | 重启预算不归零、完整模型选择/语料/验证环境变化后授权失效 |
| 低质候选剔除、旧版本保留、raw 不删 | 02、06、07 | 候选清理、页/向量/历史未新增、原件摘要保持 |
| 初始化拒绝某页仍处理后续页 | 07 | 部分/全部拒绝、nextIndex 与重启幂等测试 |
| 服务故障与质量拒绝分开 | 05、07 | 超时、非法输出、输入超限、最多三次评测及无自动重编译 |
| 评分、正文、配置与世代严格绑定 | 02、06、08 | 配置变化、旧意图、提交窗口停机、冲突及迟到嵌入测试 |
| 项目隔离、预算和生命周期有效 | 02–05、08–10 | 越权拒绝、脱敏、分页、取消、内存与活动句柄检查 |
| 报告可见且不串项目 | 09 | 慢响应、页面切换、未评测/数据不足标签与注入文本测试 |
| 整体可回归与可回滚 | 10 | typecheck、pnpm test、check:kb-client、升级恢复及验证记录 |

## 实施前置与已知环境限制

package.json 的 DSH 开发依赖解析到相邻 `../../dsh-multiagent/deepseek-harness`，当前已安装依赖并构建 DSH `0.2.3-alpha.4` / Cordis `4.2.0-alpha.3`。历史声明版本、真实模型评分校准、外部服务及原生 Desktop 的本轮验证范围分别记录；依赖加载失败不能当作功能测试 RED 或 GREEN。

分计划 03 核对实际版本的 session/event、tools/result 和持久 Session 读取契约。Judge 输出使用 DSH 支持的结构化 schema 子集，业务范围/长度/交叉字段约束再由 Zod 校验，不能直接把完整 Zod JSON Schema 当运行时兼容。真实模型、嵌入、GitHub 与桌面 UI 验证缺失时在分计划 10 标明；模型桩通过不代表质量已校准。

## 执行与提交规则

- 逐份完成分计划中的失败用例、实现、通过验证及限定文件提交，再回填本文件任务级状态。
- 每份分计划中的 Interfaces 是该模块契约的唯一维护位置。变更接口时同步修改直接依赖者及相关测试，不能让总分计划描述不同的签名或阈值。
- 总体完成必须同时满足 M1–M4；单个任务通过不宣称全部功能已完成，也不自动部署。
- 代码任务完成后按实际选择的执行工作流做整体独立审阅与分支集成。本轮在隔离工作区实现和验证，未获发布指令时不部署；当前不创建提交。

## 总计划进度

- [ ] 分计划 01：[固定评分协议、配置和确定性判定](2026-12-03-agent-as-judge/01-policy-and-rules.md)。代码：实施中、未提交；验证：以验证记录和本分计划的实际结果为准。
- [ ] 分计划 02：[持久候选、证据和报告，并升级数据库](2026-12-03-agent-as-judge/02-storage-and-migration.md)。代码：实施中、未提交；验证：以验证记录和本分计划的实际结果为准。
- [ ] 分计划 03：[采集真实工具轨迹与覆盖信息](2026-12-03-agent-as-judge/03-tool-traces.md)。代码：实施中、未提交；验证：以验证记录和本分计划的实际结果为准。
- [ ] 分计划 04：[固定实际检索快照与参考集指标](2026-12-03-agent-as-judge/04-retrieval-evidence.md)。代码：实施中、未提交；验证：以验证记录和本分计划的实际结果为准。
- [ ] 分计划 05：[主动获取信息、检测与独立 Judge](2026-12-03-agent-as-judge/05-judge-service.md)。代码：实施中、未提交；验证：以验证记录和本分计划的实际结果为准。
- [ ] 分计划 06：[提交前授权及页面版本报告绑定](2026-12-03-agent-as-judge/06-admission-and-recovery.md)。代码：实施中、未提交；验证：以验证记录和本分计划的实际结果为准。
- [ ] 分计划 07：[接入自动知识流程、淘汰终态与逐页游标](2026-12-03-agent-as-judge/07-workflow-and-rejection.md)。代码：实施中、未提交；验证：以验证记录和本分计划的实际结果为准。
- [ ] 分计划 08：[冲突决议重评与外部版本索引隔离](2026-12-03-agent-as-judge/08-conflicts-and-indexing.md)。代码：实施中、未提交；验证：以验证记录和本分计划的实际结果为准。
- [ ] 分计划 09：[项目报告 API 与现有页面/任务标注](2026-12-03-agent-as-judge/09-reports-and-annotations.md)。代码：实施中、未提交；验证：以验证记录和本分计划的实际结果为准。
- [ ] 分计划 10：[贯通恢复验收、部署说明与最终检查](2026-12-03-agent-as-judge/10-end-to-end-and-rollout.md)。代码：实施中、未提交；验证：以验证记录和本分计划的实际结果为准。

## 设计修订记录

2026-12-04 仅验证文档：十份分计划仍对应 Task 1–10，56 个步骤保持未勾选；核对新增接口、预算、停止状态、依赖、相对链接及格式。代码、测试和依赖配置不属于本次交付，文档检查不等于产品测试。

独立设计审阅已回填三项：有充分反证可提前拒收且保留未检查状态；合法缺证与非法输出分开；外部相关文件只承诺已读取的观察快照。验证范围为 12 份文档、94 个相对链接、56 个待执行步骤及 git diff 格式；不将此前撤回的实现尝试或其测试计为本计划完成证据。

2026-12-10 实施状态更新：修正工作区、实际运行时、schema v5、主动报告 v2 及调查接口；保留任务级未勾选状态，等待整体集成与渲染验收。

---
description: "Lylflow 0.2.1 的需求交付、项目 Wiki 回写、检索机制与知识质量评测设计。"
---

# Lylflow 需求自动实现

[English](2026-11-26-lylflow-design.md) | 中文

## 概要

在 Lylflow 0.2.1 中，给已配置仓库的 GitHub Issue 加上指定标签即可启动需求任务。Host 独立验收候选提交后创建草稿 PR。维护者合并后，Host 归档合并证据，编写该仓库的 Wiki 页面。处理下一项需求时，agent 可以在最新目标分支的检出中使用这份知识。[插件仓库](https://github.com/lyl610qaq/dsh-codeflow)

## 目录

模块职责、实施顺序和可执行检查见[实现文档组](../plans/2026-11-27-lylflow.zh.md)。

- [Host、客户端与访问权限](#lylflow-composition)
- [需求来源与仓库映射](#requirement-platform-integration)
- [GitHub 事件接收与补投](#issue-intake-and-execution)
- [子 agent 与独立验收](#repository-tools-and-checks)
- [任务状态与恢复](#state-and-recovery)
- [项目 Wiki 与迁移](#wiki-project-layout)
- [初始化与页面更新](#wiki-initialization)
- [按仓库检索](#wiki-and-vector-index)
- [验收证据](#acceptance)
- [知识沉淀质量评测建议](#knowledge-quality)

<a id="lylflow-composition"></a>

## Host、客户端与访问权限

DSH profile 加载一个 Lylflow Host。它独占 `dataRoot` 和 `wikiRoot`，通过 DSH 存储服务挂载 SQLite，调度任务，并提供 `/dsh-kb/api`。随包客户端使用打过补丁的 `@weibaohui/dsh-kb@0.7.19` 界面。Lylflow 管理 Markdown、页面修订和索引任务。同时启用独立的 dsh-kb Host 会造成 API 路由冲突。[集成设计](https://github.com/lyl610qaq/dsh-codeflow/blob/main/docs/superpowers/specs/2026-11-27-dsh-kb-integration-design.md)

Wiki Web 管理默认关闭。启用时，Host 绑定回环地址，配置 `wikiWeb.access: local-owner` 和 `singleOwner: true`，并验证 DSH 连接身份。用户在侧栏选择已配置项目后可浏览、初始化、编辑页面、查看历史和处理冲突。部署配置维护仓库映射，并通过 DSH 凭据引用分别指定 Webhook 验签、GitHub 发布和嵌入服务使用的凭据。`operatorSessionIds` 单独限定可使用管理命令的 Session。

<a id="requirement-platform-integration"></a>

## 需求来源与仓库映射

`repositories` 将 `(sourceId, projectId)` 映射到 GitHub 数字 `repoId`、仓库名、本地检出和目标分支。多个来源项目可以共用同一交付仓库和 Wiki，各自保留独立的任务标识。同一仓库的映射必须使用一致的仓库名、检出目录和目标分支。

内置来源为 GitHub Issue。其他适配器通过 `registerSource(sourceId, reader)` 注册，提交项目 ID、外部需求 ID、修订、投递标识、标题、正文和来源链接。SQLite 在同一事务中登记投递并创建带交付目标的待办任务。投递标识按来源去重。任务 ID 由来源、项目和外部需求 ID 决定，即使重投使用新的投递标识，也能找到原任务。未映射的项目无法创建任务。

<a id="issue-intake-and-execution"></a>

## GitHub 事件接收与补投

Webhook 先预留请求名额和字节容量，再按原始正文验签。对 `issues.labeled`，仅接收处于开放状态、且标签匹配的 Issue，默认标签为 `dsh:implement`。Host 选择首条同时匹配事件仓库 ID 和 `github.sourceIds` 的仓库映射。已入库或重复的 Issue 返回 `202`，无关事件返回 `204`，签名无效返回 `401`，正文超限返回 `413`，入口容量耗尽返回 `503`。

如果 Issue 在持久化前投递失败，调度器没有可恢复的任务。Webhook 管理员需在 GitHub 查看失败投递，恢复接收端后手动重投，并确认该 Issue 只对应一个任务。Host 的定期 PR 核对仅处理已经登记的任务。[GitHub 投递恢复规则](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries)

<a id="repository-tools-and-checks"></a>

## 子 agent 与独立验收

拆分前，Host 获取并固定远端目标分支提交，创建任务 worktree，以需求标题和正文检索 Wiki。配置的 preset 提供工具和提示，DSH 提供默认模型。拆分和实现阶段的 Session 都记录输入的仓库上下文和 Wiki 摘录。只读拆分 agent 返回结构化计划或待澄清的问题，实现 agent 在任务 worktree 中修改并提交代码。

`read_code_structure` 和 `read_coding_conventions` 提供仓库路径、适用规范和邻近样例。实现 agent 可用 `run_compile_and_unit_tests` 自检。发布前，Host 单独检出候选 SHA，在 DSH 沙箱中先执行可选的 `checks.prepare`，再执行必需的 `checks.compile` 和 `checks.unit`。仓库维护者负责让单测命令在零测试时失败。发布要求该提交在当前检查配置下通过独立验收。无法确认检查进程退出时，Host 隔离检出目录。

<a id="state-and-recovery"></a>

## 任务状态与恢复

`queued → planning → implementing → verifying → publishing → awaiting_merge → writing_wiki → indexing → completed`

Host 在 SQLite 中记录各阶段证据，包括基线提交、子 Session 标识、候选 SHA、检查结果、PR 编号和合并 SHA。需要澄清时，任务阻塞在拆分阶段。操作者更新原需求后重试，已注册的来源读取器会获取最新修订。独立验收失败时，任务可在配置的返工次数内回到实现阶段。被隔离的检出目录需要人工检查。

推送前，Host 保存分支、目标、候选 SHA 和检查配置摘要。发布中断后，先查找匹配的 PR 再决定是否创建。匹配的 `pull_request.closed` 通知会唤醒调度器，调度器也会轮询 GitHub，核对仓库、分支、PR 标识和已验收的 head SHA。若核对时 PR 已关闭且未合并，任务进入终态 `cancelled`。此后重开并合并同一 PR，原任务仍为已取消，其缺失的 Wiki 记录需人工核对。

确认合并后，Host 归档 PR 文件清单与补丁、合并 SHA 上仍存在的文件正文，以及候选提交的验收结果。变更超过 100 个文件、缺少文本补丁或证据超出字节预算时，Host 停止编写变更页，任务保留故障信息供重试或检查。

<a id="wiki-project-layout"></a>

## 项目 Wiki 与迁移

| 位置 | 内容与归属 |
| --- | --- |
| `<dataRoot>/lylflow.sqlite` | Lylflow 保存任务、投递标识、页面目录元数据、历史、待提交操作和向量。调度器与 Wiki 后台任务共用 `maxStages` 并发上限。 |
| `<wikiRoot>/projects/repo-<id>/raw/` | 不可变输入包括固定到提交的仓库文档、需求修订、合并证据、编译规则、上传素材和反馈。 |
| `<wikiRoot>/projects/repo-<id>/wiki/` | 该仓库的 Markdown 正文。页面逻辑 ID 为 `projects/repo-<id>/<type>/<key>`，数字仓库 ID 在仓库改名后保持稳定。 |
| 项目根目录 | `purpose.md` 定义知识库要回答的问题，`schema.md` 定义页面结构和引用规则。冲突候选也归属各自项目。 |

旧版 Eli 布局（v1）将原始资料和页面正文分置于两个根目录。每个 v1 项目在迁移完成前保持只读。`/wiki-migrate owner/repository` 生成清单，执行迁移时按清单复制并核对文件，再将该项目切换到 v2。目标文件存在冲突时，原件仍可检查。[迁移与回退指南](https://github.com/lyl610qaq/dsh-codeflow/blob/main/docs/upgrade-guide/v0.2.0/dsh-kb/guide.md)

<a id="wiki-initialization"></a>

## 初始化与页面更新

操作者可在项目侧栏启动初始化，也可使用 `/wiki-init owner/repository`。同一项目的导入任务仍在运行时，重复请求返回其任务 ID。Host 固定远端提交，按 `repositories[].documents` 导入 Markdown，默认仅导入 `README.md`。每个路径对应一个稳定的 `sources/` 页面。Git 源文档删除或改名后，旧 Wiki 页仍可被检索。独占写入模式下，维护者可将旧页移入 Wiki 回收站。外部编辑模式下，由维护者在文件系统中移除已失效的 Markdown 页面。

合并后，只读子 agent 根据项目规则编写已归档变更的摘要。Host 写入以任务 ID 标识的 `changes/` 页面，并记录来源、摘要、PR、合并提交和验收证据。Wiki 写入方检查预期页面摘要并记录写入意图，以便中断后恢复。`exclusiveWiki: true` 允许替换匹配的修订。修订冲突时保留当前页和候选。默认的外部编辑模式将替换内容存为候选，由操作者确认选定文件的摘要。

<a id="wiki-and-vector-index"></a>

## 按仓库检索

配置的嵌入服务为页面正文和需求查询生成向量。Lylflow 从 SQLite 分批读取当前仓库的向量，按余弦相似度排序。检索只使用模型和向量维度匹配的记录，最多保留排名靠前的 `topK` 个页面，跳过待提交或修订不符的页面，并在返回摘录前再次核对 Markdown 摘要。写入 Session 的上下文包含页面 ID、摘要、来源引用和受字节预算限制的正文摘录。[检索实现](https://github.com/lyl610qaq/dsh-codeflow/blob/main/src/wiki/vector-index.ts)

页面正文提交后即可阅读，索引任务可能仍在等待。迟到的嵌入结果只有在页面摘要、世代和模型仍匹配时才能提交。Host 重启后可使用已保存的正文重试。页面具有当前有效向量且待办索引任务已经清除后，需求任务才进入完成状态。

<a id="acceptance"></a>

## 验收证据

免密钥的 A→B 集成用例使用本地 Git 远端、持久 Session、Host 调度器、Markdown 和 SQLite。它覆盖 Issue 重投、草稿 PR 创建响应丢失、Wiki 写入后崩溃及恢复，并检查 B 的代码基线包含 A 的合并改动、模型输入含对应 Wiki 修订。[集成用例](https://github.com/lyl610qaq/dsh-codeflow/blob/main/tests/requirement-wiki-loop.spec.ts) · [插件验证记录](https://github.com/lyl610qaq/dsh-codeflow/blob/main/docs/verification/dsh-kb.md)

2026 年 12 月 2 日的联调中，A 通过独立验收，维护者合并了草稿 PR，变更页经真实嵌入服务完成索引。插件工作区的 `docs/verification/real-services-2026-12-02.md` 记录了 B 的 Session 输入，其中包含该页的 ID、摘要和合并 SHA。B 按需求停在澄清未定义行为的阶段。此次 Issue 入口使用本地签名重放。GitHub 公网自动投递和原生桌面完整流程仍待单独验收。[已合并的测试 PR](https://github.com/lyl610qaq/test-dsh/pull/2) · [后续需求](https://github.com/lyl610qaq/test-dsh/issues/3)

<a id="knowledge-quality"></a>

## 知识沉淀质量评测建议

0.2.1 用余弦相似度检索并记录执行证据，尚无内置的知识质量评分。建议对每条留出的后续需求运行两次，使用独立的新 Session，固定模型、代码提交、工具、预算和 Wiki 快照。一组提供 Wiki 摘录，另一组省略摘录。运行前标注预期行为、可接受的证据，以及应先澄清的情形。

| 维度 | 建议指标 | 取证与判读 |
| --- | --- | --- |
| 页面内容 | 事实支持率、必要事实召回率 | 将页面拆成可核实断言。分别计算有合并证据支持的断言占全部断言的比例，以及已覆盖的必要事实占标注事实的比例。单列矛盾断言。 |
| 检索 | Recall@K、nDCG@K | 按固定修订标注相关页及相关程度，分别衡量召回覆盖和排序。对没有相关页的查询，单列误送上下文的比例。 |
| 执行轨迹 | 满足前置条件的里程碑覆盖率 | 标注必要事件及其依赖，例如先核对引用修订，再依据它作出决定。从 Session 统计按依赖完成的里程碑占适用里程碑的比例，允许等价路径。 |
| 工具使用 | 必要检查完成率、冗余调用数、用时和 token 消耗 | 核对调用参数与结果，仅将未带来新证据的重复读取计为冗余。对取得相同结果的运行比较成本，另列失败调用。 |
| 下游结果 | 首次成功率的配对差值 | 实现类需求用留出的测试判定，澄清类需求按预先标注的问题判定。对同一批任务比较成功率，按任务类型报告改善数、退化数和样本量。 |

各维度分别报告。例如，B 问到了预期问题，可以计入澄清成功。要判断 Wiki 是否促成这一结果，还需比较使用同一份合并代码的配对运行。

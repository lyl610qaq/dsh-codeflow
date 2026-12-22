# Lylflow

Lylflow 接收签名需求事件，按仓库检索知识，由子 agent 拆分和实现，在候选 SHA 的独立检出中编译和运行单测，通过后创建草稿 PR；确认人工合并后归档证据，独立 Judge 评测知识候选，内容达标后更新项目 Wiki 和 SQLite 向量索引。下一条需求使用远端最新代码和已收录知识。

知识界面来自固定的 `@weibaohui/dsh-kb@0.7.19`，项目 API 和持久化由 Lylflow 提供。勿同时启用独立 dsh-kb Host 或旧 Eli 服务。兼容范围见 package.json；当前主动 Judge 修订使用 DSH `0.2.3-alpha.4` / Cordis `4.2.0-alpha.3` 集成验证，最新结果见 [验证记录](docs/verification/agent-as-judge.md)。历史兼容范围保留，未重跑的运行时单独列明；Node 最低 `24.21.0`。

## 构建与安装

开发依赖链接相邻 `../../dsh-multiagent/deepseek-harness` checkout。

```powershell
pnpm install --frozen-lockfile
pnpm run build
pnpm run typecheck
pnpm test
pnpm run check:kb-client
```

在 DSH checkout 使用 CLI 安装到实际使用的具名 profile；安装版使用其自带 `dsh` 执行相同操作。

```powershell
pnpm dsh plugin --profile web add C:/Users/13211/Desktop/myproject/dsh-plugin/lylflow
```

将 [config.example.json](config.example.json) 的完整配置放入该 profile 的 `cordis.patch.yml`：

```yaml
- id: lylflow
  config:
    # 填入完整配置；JSON 对象也可直接作为 YAML 值。
```

组合包提供 worktree 服务；已有实例时禁用重复的 `lylflow-worktrees` 行。Host 行应使用包根 `dsh-lylflow`，以发现客户端。运行 `pnpm dsh --profile web --no-open` 启动。

## 必需配置

- `repositories` 将来源实例和项目映射到数字 `repoId`、GitHub 仓库、本地 checkout 和目标分支。同仓库多个来源必须使用相同 checkout、分支和仓库名。默认从 GitHub 获取基线，`gitRemote` 可显式指定其他 Git 传输地址。
- `checks.compile` 与 `checks.unit` 为必填 argv，单测命令须在零测试时失败。`checks.prepare` 可配置依赖准备，如 `['pnpm','install','--frozen-lockfile']`。独立验收检出不继承开发目录的未跟踪源码和 node_modules；准备、编译、单测均经 DSH sandbox/subprocess 执行并限制超时与输出。
- `agentPreset` 必须是已安装且可用的工具和提示组合，支持结构化输出；`implementationTools` 必须匹配其工具名。后台任务使用 DSH 默认模型设置，请选择可用的 provider/model。父 Session 挂载 preset 并传入默认模型，拆分和知识编译子 agent 只读，实现子 agent 写入任务 worktree。
- `operatorSessionIds` 限定管理命令所在 Session，部署方负责 Session 的访问权限；该字段不是 HTTP 身份凭据。
- `webhook.secretRef`、`github.credentialRef`、`embedding.credentialRef` 引用 DSH credentials，启动时验证存在。示例只含引用名，不要写入令牌。嵌入 URL、model、dimensions 须匹配真实提供方。
- `github.sourceIds` 声明 GitHub Issue 适配器实例。默认给 Issue 加 `dsh:implement` 标签登记需求。合并事件仅唤醒查询，最终核对权威 PR 状态和已验证 head SHA。
- 默认 `legacy` 模式在 `awaiting_merge` 阶段轮询 PR，连接失败、限流或服务端 5xx 时延后查询。事件模式只在收到通知或明确核对时查询，暂时失败会有限重试。身份、提交或权限校验失败时阻塞任务。
- `wikiWeb` 缺省关闭。管理界面须显式配置 `access: local-owner`、`singleOwner: true`，Host 绑定 loopback，请求通过 DSH 连接认证。远程、多用户、代理访问不支持，`host-owner` 加载时拒绝。
- `exclusiveWiki: true` 表示 Wiki 由本插件独占写入。默认 `false` 为外部编辑模式：已有页生成候选，操作者在外部保存选定全文后确认摘要，不自动覆盖外部修改。
- `limits`、`wikiLimits`、`webhook` 控制请求、正文、分页、扫描、写队列、历史与上下文预算。需求、初始化、上传、反馈、迁移、索引共用 `maxStages`；单 Host 独占两个数据根目录。

## 初始化与操作

侧栏“知识库”中选择配置项目，点击“初始化 Wiki”，或在管理员 Session 执行 `/wiki-init owner/repository`。初始化固定远端提交，导入 `repositories[].documents` 中的 Markdown，生成项目页面和索引；重复请求返回同一活动任务 ID。

界面支持目录、检索、正文和约定编辑、历史恢复、回收站、上传、反馈队列及冲突决议。写入携带读取时摘要和稳定操作 ID，冲突保留原文及候选。上传原文进入不可变 raw 后排队编译；自动反馈仅对具备来源证据的页面开放。

| 管理命令 | 用途 |
| --- | --- |
| `/wiki-init owner/repository` | 初始化已提交文档 |
| `/wiki-init-status task-id` | 查询初始化 |
| `/wiki-init-retry task-id` | 重试初始化 |
| `/wiki-migrate owner/repository` | 规划旧布局复制迁移 |
| `/wiki-migrate owner/repository --apply` | 后台执行最近迁移清单 |
| `/wiki-migrate-status run-id` | 查询迁移检查点 |
| `/lylflow-status task-id` | 查询需求、PR、验收与知识结果 |
| `/lylflow-retry task-id` | 重试阻塞任务；冲突须先决议 |

检查失败按次数回到实现阶段修复，耗尽后阻塞。进程退出状态未知时保留检出并隔离。正文提交和索引可用是不同进度；索引失败保留任务并可重启继续，需求在当前世代索引可用后完成。

## 知识评测与入库

合并后的知识、文档初始化、上传、反馈和渐进 Wiki 均经过同一个独立评测流程。Judge 使用部署时的默认 provider/model 和 reasoningEffort，在独立 Session 中规划必查项，通过 Host 发放的句柄读取固定提交、不可变 raw、同项目 Wiki 和历史过程证据，再根据发现追加检查。Judge 不能提供任意路径、URL 或 shell 命令；PR 前的代码检查和发布条件保持独立。

| 维度 | 判定用途与默认门槛 |
| --- | --- |
| 工具使用准确度 | 根据真实调用及逐调用语义判断计算，低于 80 标注 |
| 结果质量 | 至少 90 |
| 内容差异度 | 确定性行差异及变化类型，不设越高越好的门槛 |
| 来源可信度 | 至少 90；来源摘要不符仍由 Host 拒绝 |
| 完整度 | 至少 80 |
| 一致性 | 至少 90；确无旧页或相关对照页时可不适用 |
| 检索质量 | 低于 80 标注；Precision/Recall 另按固定参考集计算 |

四项内容门槛分别达标且必查项证据充分才收录，不使用总分抵消某项缺陷。已核验的内容低分、核心矛盾或缺少关键引用可以提前结束并淘汰；尚未完成的维度保留 unavailable/null。工具或检索低分、历史过程覆盖不足只作标注。没有有效参考集时，实测 Precision/Recall 为 null；数据不足和不适用分别显示，均不补成 0 或 100。

`judge_check` 只为完整且可用的观察返回 `citable: true` 和 `evidenceId`。其余结果保留检查状态与可用的分页句柄，原始观察 ID 仅供审计。内容评分、主张核验和关键发现须引用主动调查证据。工具调用评价可使用任务输入中的稳定轨迹 ID，轨迹缺失时保留无法评判的状态。Host 对正式报告再次校验引用。调查工具返回剩余调用次数、轮数与证据字节预算。只有 `search_wiki` 接受 `query`，其他读取误传该参数时仍计入预算并提示更正。

质量淘汰是该候选的终态：保留报告和 raw 原件，删除候选全文及其评测输入副本，不生成新页面、历史或向量，旧知识继续可用。关键证据不足或预算耗尽为 inconclusive，保留候选、检查和证据账本，阻塞在 `writing_wiki` 等待补充，不计为质量淘汰。模型、IO、非法输出或超时属于评测失败，默认额外重试两次，共最多三次；复用已经编译的候选，主动预算跨重试累计。任务完成与知识收录是不同结果，初始化可显示部分收录或全部淘汰；拒绝中间文档不会跳过后续文档。

`evaluation` 缺省启用且没有绕过开关；可配置四项内容门槛、两项过程提醒线，以及输入、报告、轨迹、参考集和超时预算，默认值见 [配置示例](config.example.json)。主动调查默认最多 16 次工具调用、8 轮检查、256 KiB 新证据和单次 64 KiB 工具输出；失败请求和分页也计次。同一候选、同一策略的自动重试与重启不重置预算。实际工具轨迹跨同任务所有尝试累计，落盘前移除凭据和敏感自由文本；输入超限不截断候选和核心来源。

隔离验证默认关闭。启用 `evaluation.verificationEnabled` 后，只能选择 `repositories[].verificationProfiles` 中登记的配置，在固定提交的临时检出中执行，默认最多两次；配置字段沿用部署的 `checks`。取消会等待验证进程停止，终止状态未知时隔离检出。已有旧页、相关 Wiki、语料模型或验证环境变化会使尚未提交的报告需要重新调查。

`repositories[].retrievalReferenceFile` 可指向部署方维护的本地 JSON 数组。每条新记录包含 `repoId`、`queryDigest`、`corpusSnapshotDigest`、`referenceVersion`、`baselineSha`、`expectedPageIds`、`complete`；只有完整非空、项目及查询/语料/基线精确匹配的记录参与实测。语料摘要绑定有效页面摘要、世代及索引模型，不包含 query、topK 或返回结果；实际排序和注入片段另存 `retrievalResultDigest`。漏召回降低 Recall，不使参考集失效；Judge 后续查询不改变历史过程指标。旧 `snapshotDigest` 记录保持可读，但不能冒充新的语料参考身份。参考答案不能由被评任务临时生成。

现有 Wiki 详情显示当前文件摘要与世代的七维结果，蒸馏队列显示收录、标注、淘汰和未变数量，以及“证据不足，待补充”或“评测服务失败”。报告通过 `/dsh-kb/api/evaluations?kb=repo-N&taskId=...` 分页查询，详情通过 `/dsh-kb/api/evaluations/report?kb=repo-N&reportId=...` 读取。调查详情通过同项目的 `/dsh-kb/api/evaluations/investigation?kb=repo-N&runId=...` 和 `/dsh-kb/api/evaluations/checks?kb=repo-N&runId=...` 展开主张、检查、支持/反驳证据、累计调用与停止原因；缺失 token 用量显示未知。没有适用报告的人工新版本显示未评测，候选调查不覆盖旧页报告。

自动冲突的接受或合并会持久排队重评，HTTP 返回 202 和原任务 ID。外部编辑模式只确认已经保存的选定全文，不覆写文件；未决及被拒绝的选定版本不会进入索引或召回。保存后再改文件会使旧选择失效，需重新读取并提交选择。

渐进 Wiki 先评测整代页面，再发布固定快照。任何候选被淘汰时保留原活动快照。单页冲突决议后继续完成整代恢复，接受的合并正文纳入新的固定快照。SQLite schema 为 v6，主动报告为 v2，历史 v1 报告继续展示但不能用于新的主动调查授权。升级与回退见 [SQLite v6 升级指南](docs/upgrade-guide/github-webhooks/guide.md)和[主动调查升级指南](docs/upgrade-guide/active-agent-judge/guide.md)，测试证据和未验证项见 [验证记录](docs/verification/agent-as-judge.md)。

## 项目知识目录

```text
<dataRoot>/
  lylflow.sqlite
  config.v4-backup.json  # 主动调查升级前保留的配置副本
  lylflow.sqlite.v4-backup.sqlite
  backups/<migration-id>/
  transport/
<wikiRoot>/projects/repo-<id>/
  purpose.md
  schema.md
  index.md
  log.md
  raw/
    repository/<commit>/<path>
    requirements/<task>/<revision>.json
    merges/<pr>/<merge>/evidence.json
    rules/<digest>.md
    uploads/<digest>/<name>
    feedback/<digest>.md
  wiki/
    sources/
    components/
    concepts/
    decisions/
    changes/
  conflicts/
```

raw 独占创建且不可修改。schema 定义编译规则，purpose 定义范围。页面 ID 为 `projects/repo-<id>/<类型>/<稳定ID>`，链接与检索限制在所属仓库。正文在文件系统，目录、操作日志、历史、回收站、任务、世代及向量存 SQLite。迟到嵌入须同时匹配摘要、模型和世代。持久提交意图支持重启恢复，外部改动保留为冲突。

0.1.1 旧分离布局保持可读、暂停写入；升级前阅读 [迁移和回退指南](docs/upgrade-guide/v0.2.0/dsh-kb/guide.md)，勿手动移动旧目录或让旧包打开 v2 数据库。

0.2.0 升至 0.2.1 见 [默认模型修复指南](docs/upgrade-guide/v0.2.1/default-model/guide.md)，安装后重启 Host，再重试模型缺失导致的阻塞任务。

## 扩展需求平台

适配器通过 `ctx.get('lylflow').registerSource(sourceId, reader)` 获取绑定来源的 `submit` 和 `close`。映射由部署配置管理；以 Cordis effect 持有句柄，卸载时 close。reader 接收项目、需求 ID 和取消信号，返回最新修订。

submit 接收 `sourceProjectId`、`externalRequirementId`、`revision`、`deliveryKey`、`title`、`body`、`sourceUrl`，持久化后返回 accepted，重复为 duplicate，无映射为 unmapped。过载和关闭抛结构化错误，适配器应在持久化成功后确认上游事件。结构读取、编码习惯读取、编译单测三工具继续按子 agent 作用域提供。

## 验证范围与限制

执行结果见 [验证记录](docs/verification/dsh-kb.md)。离线闭环使用真实 HTTP、Git、SQLite、文件 Wiki、DSH AgentLoop、持久 Session 与受限检查进程，只替换外部 GitHub、模型和嵌入响应。实际 rc.5 runtime 与 Web 管理界面另行冒烟。

真实 GitHub、模型、硅基流动嵌入及维护者人工合并已在隔离 profile 验证，结果见 [真实服务联调记录](docs/verification/real-services-2026-12-02.md)。公网自动投递与原生桌面完整交互按 [验收手册](docs/verification/public-webhook-desktop-acceptance.md) 另行执行，既有后台结果不代替这两项。首期单 Host；合并证据超过 100 文件或缺少文本补丁时阻塞。初始化只处理配置文档，暂不自动发现整个代码库或同步源文档删除。

## Progressive project Wiki and Issue watch

启用 `github.triggerMode: webhook` 并关闭 `github.issueWatch.enabled` 后，签名通知负责 Issue 登记、PR 核对和目标分支快照刷新，空闲时不访问 GitHub。进入 Knowledge → GitHub 事件查看所选项目的投递、重放失败项或定向核对。切换前请读[接入与恢复步骤](docs/upgrade-guide/github-webhooks/guide.md)。另见[事件驱动设计](docs/superpowers/specs/2026-12-22-github-webhooks-design.md)和[实现计划](docs/superpowers/plans/2026-12-22-github-webhooks.md)。以下定时刷新说明适用于默认 legacy 模式。

For repositories with `knowledgeManifest`, initialization and periodic refresh publish the pinned source snapshot. Each verified merge gets a separate Judge decision on `changes/<task-id>` using the requirement and merged file evidence, including files outside the manifest. A successful merge task waits for indexing of its admitted change page. The project snapshot follows the configured refresh interval and can still describe an earlier commit. Planning and implementation receive the pinned overview plus separately ranked change excerpts under the vector context budget. Only change revisions with a matching admission report are eligible. Snapshot evaluation counts infrastructure failures per candidate across retries, even when earlier pages are replayed.

See [agent-scope setup](docs/agent-scope.md) for the Java repository example. A configured `knowledgeManifest` builds a pinned overview, module pages and source evidence; child tasks use the logged `lylflow_wiki_read` tool. `github.issueWatch.enabled` enables resumable labelled-Issue polling; inspect `/lylflow watch-status <projectId>` for scan health. Existing webhook signatures and independent Host checks remain required. Offline metrics accept independently annotated observations through `scripts/evaluate-wiki.ts`; they do not establish source truth by themselves.

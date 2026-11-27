# Lylflow

Lylflow 是 DSH 的独立 Cordis Host 插件。它从签名 GitHub Issue 事件登记需求，由 DSH 子 agent 拆分和实现，编译、单测通过后创建草稿 PR，确认人工合并后将知识写入按项目划分的 Wiki 和 SQLite 向量索引。

插件源码位于本目录，DSH checkout 位于相邻的 `../../dsh-multiagent/deepseek-harness`。开发依赖通过本地链接使用 DSH 0.2.3-alpha.2 和 Cordis 4.2.0-alpha.1。插件 0.1.1 同时支持桌面版 DSH 0.2.2-rc.5、Cordis 4.1.0 和其内置 Node 24.21.0。兼容范围仅包含这两个已核对的 DSH 版本。

## 构建与安装

在本目录执行以下命令。

```powershell
pnpm install
pnpm run build
pnpm run typecheck
pnpm test
```

在 DSH checkout 执行安装，通过已命名的 Web profile 加载插件。

```powershell
pnpm dsh plugin --profile web add link:C:/Users/13211/Desktop/myproject/dsh-plugin/lylflow
```

将 [config.example.json](config.example.json) 中的配置填入 Web profile 的 `cordis.patch.yml` 中。插件要求完整配置，配置缺失会在加载时失败。

```yaml
- id: lylflow
  config:
    # 此处放置 config.example.json 中的完整配置，JSON 对象也可作为 YAML 值。
```

配置完成后，在 DSH checkout 执行以下命令。

```powershell
pnpm dsh --profile web --no-open
```

组合包包含 DSH worktree 服务。已有 worktree 服务的 profile 应保留一个实例，并禁用重复的 `lylflow-worktrees` 行。

## 部署配置

- `repositories` 将来源实例、来源项目映射到固定的 GitHub 仓库 ID、本地仓库和目标分支。目标仓库使用已有的本地 Git checkout，工作区基准分支必须已经存在。
- `checks.compile` 和 `checks.unit` 是两组非空 argv。配置的单测命令须在零测试时返回非零退出码。命令在检出目录内经 DSH sandbox 和 subprocess 执行。
- `agentPreset` 指定已安装的独立 agent preset。该 preset 需要可用的模型路由和结构化输出支持，父 Session 需要创建 worktree 的写入权限。拆分子 agent 使用只读模式，实现子 agent 使用 worktree 写入模式，并为提交登记该仓库的 Git 管理目录权限。
- `implementationTools` 列出实现阶段允许的继承工具名称，须与当前 preset 实际注册的名称一致。三个仓库工具单独按子 agent 作用域注册。拆分阶段只保留两个仓库读取工具和结构化结果能力。
- `operatorSessionIds` 列出管理员 Session。部署方须在 DSH 的 Web 访问配置中保持这些 Session 仅所有者可访问。命令按 Session 注册，普通 Session 不会发现这些命令。
- `webhook.secretRef`、`github.credentialRef` 和 `embedding.credentialRef` 使用 DSH credentials 中的引用名。启动时检查引用是否存在，示例文件只包含引用名。
- `github.sourceIds` 声明使用 GitHub Issue 适配器的来源实例。Webhook 使用配置标签，默认是 `dsh:implement`。
- `limits` 和 `webhook` 限制请求总量、在途字节、并发阶段、分页读取、正文、诊断及上下文大小。活跃需求和 Wiki 初始化共用阶段名额。
- `exclusiveWiki` 默认是 `false`。允许外部直接编辑的 Wiki 目录采用独占新建，已有页的拟替换内容保存在冲突目录。专供该服务管理的目录可设为 `true`，所有编辑入口须共用本插件提供的 Eli 服务。

## 管理命令

在配置的管理员 Session 中使用以下命令。

| 命令 | 用途 |
| --- | --- |
| `/wiki-init owner/repository` | 从固定提交导入配置的 Markdown |
| `/wiki-init-status run-id` | 查询导入阶段 |
| `/wiki-init-retry run-id` | 重试阻塞的导入 |
| `/lylflow-status task-id` | 查询需求状态、提交、PR 和诊断 |
| `/lylflow-retry task-id` | 重试阻塞阶段，澄清需求时刷新来源修订 |

同仓库的并发初始化共用一个活动任务 ID。任务在阶段之间保存检查点。检查失败会在配置次数内返回实现阶段修复，耗尽后阻塞。进程树无法确认退出时，任务保留隔离标记，普通重试会被拒绝，需要操作者检查保留的进程和工作目录。

## Wiki 与 Eli Mode

本插件提供 `ctx.eliKb` 的项目页面服务，支持 Eli 的页面读写、树、目录、链接、搜索和删除视图。它将修订检查和页面写入放在同一个串行提供方内，并用 SQLite 保存分页目录和向量。Eli 的关键词搜索与 Lylflow 的语义检索分别供各自的调用方使用。

若同时使用 `dsh-eli-mode@0.1.11` 的界面，在 profile 中禁用该组合包原来的 `eli-kb` 行，使编辑器和 Lylflow 共用本插件提供的服务。页面 ID 使用 `projects/repo-<数字仓库ID>/<页面类型>/<稳定ID>`。现有页面需要通过项目初始化或此服务登记后才会出现在目录里。目录视图受配置的条目预算约束。

```text
<dataRoot>/
  lylflow.sqlite
  projects/repo-<id>/
    raw/repository/<commit>/<path>
    raw/requirements/<task>/<revision>.json
    raw/merges/<pr>/<merge>/evidence.json
    raw/rules/<digest>.md
    schema.md
    purpose.md
  transport/
<wikiRoot>/
  wiki/projects/repo-<id>/
    sources/
    components/
    concepts/
    decisions/
    changes/
  conflicts/
```

原始修订使用独占创建，重复写入必须具有相同内容。编译候选在写页前持久化，重启后核对页面摘要。人工内容发生冲突时保留原页，并保存候选。模型和内容摘要不匹配的向量无法用于检索，旧嵌入请求迟到时会被丢弃。

## 扩展需求平台

来源适配器通过 `ctx.get('lylflow').registerSource(sourceId, reader)` 获取绑定来源的 `submit` 和 `close`。来源 ID 和项目映射来自部署配置。登记来源时应以 Cordis effect 持有返回句柄，在卸载时调用 `close`。读者函数接收项目、需求 ID 和取消信号，返回最新修订。

`submit` 接收 `sourceProjectId`、`externalRequirementId`、`revision`、`deliveryKey`、`title`、`body`、`sourceUrl`。持久化完成后返回 `accepted`，重复投递返回 `duplicate`，没有映射时返回 `unmapped`。过载和关闭以结构化错误报告，适配器应在持久化成功后再确认上游事件。

## 桌面运行时验证

版本兼容测试覆盖 DSH 0.2.2-rc.5 与 0.2.3-alpha.2。`tests/fixtures/desktop-runtime.mjs` 在桌面 Electron 的 Node 模式下，将插件所用的 DSH 模块解析到应用自带运行时，验证实际挂载、服务注册及卸载。已有 worktree 的恢复通过 Git 核对目录、分支、共用 Git 管理目录及基准提交，兼容 0.2.2-rc.5 提供的 create/restore 接口。

## 检查记录与当前限制

已验证严格 TypeScript 编译、源码测试、构建后的模块导入、一次性 DSH home 中的本地插件安装和 Web profile 配置解析。测试覆盖真实 HTTP 签名投递、SQLite 重启去重、阶段并发、取消清理、实际 Node 检查进程、HEAD 变化、Wiki 冲突、PR 响应丢失、逆序嵌入、初始化去重和固定堆下的历史数据冷启动。

真实 GitHub、模型和嵌入服务的完整联调需要部署配置及凭据，本次本地验证使用模拟响应或临时资源。尚未录制 DSH 的模型 Session 快照，Eli 完整界面与 Web profile 的带模型启动仍需联调。

首期使用单 Host。合并文件证据达到 100 项或缺少文本补丁时任务阻塞。归档会核对 PR 文件总数，并在固定的合并 SHA 上读取文件正文，证据不完整或超过预算时阻塞。现有目录的首次自动发现和文档删除同步也尚未覆盖，管理员应通过项目初始化登记配置的文档。

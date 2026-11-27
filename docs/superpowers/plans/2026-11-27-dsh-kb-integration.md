# Lylflow dsh-kb Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. 本计划建议在当前会话顺序实施；独立审查在整体验证后进行。

**Goal:** 将 Lylflow 的 Eli 集成替换为 dsh-kb 项目知识库界面，并使所有写入、迁移与 DSH storage 向量索引具有一致的修订和恢复行为。

**Architecture:** 固定使用经过补丁的 dsh-kb Client，Lylflow 提供其 Host HTTP API，不启用上游 Host。统一 Wiki provider 管理项目目录和持久写入意图，需求任务及 Wiki 后台任务共用阶段预算。旧布局逐项目显式迁移，已提交正文与异步索引分开报告状态。

**Tech Stack:** TypeScript strict / ESM、Node SQLite、Zod、Cordis、DSH storage form、Vitest、pnpm dependency patch、上游 Client 的 React 与静态 bundle。

**Spec:** [接入设计](../specs/2026-11-27-dsh-kb-integration-design.md)。先读设计及本计划。这里给出的新增接口、配置默认值和任务顺序属于实施决定。

## Global Constraints

- 工作目录为 `C:/Users/13211/Desktop/myproject/dsh-plugin/lylflow`，本文命令均在此运行，除非另有说明。
- 上游固定 `@weibaohui/dsh-kb@0.7.19`，核对源码提交 `8e59e4f2f9aedc6bf36dbb38ade4c6ce9bbeace0`。核对 npm tarball 与该源码的 Client 一致性后才制作补丁，发现差异则记录并重新核对，不套用其他版本。
- 验证 DSH `0.2.3-alpha.2` 与桌面 `0.2.2-rc.5`、Cordis `4.1.0`、Node `24.21.0`。保留现有已核对版本范围，不用放宽范围代替验证。
- 发布版本为 `0.2.0`。只加载公开 `./client`，不加载上游 Host，不导入其私有模块，不全局拦截 fetch，不手改已安装 node_modules。
- 稳定库 ID 为 `repo-<id>`；逻辑页面 ID 保持 `projects/repo-<id>/<类型>/<稳定ID>`。同仓库的需求来源和 worktree 共享同库，跨仓库引用和路径访问被拒绝。
- raw 不可变；schema、purpose、页面编辑和历史恢复共用修订策略。`exclusiveWiki` 缺省仍为 false，新部署示例显式设置 true。
- 新库 layout v2；旧库 layout v1 可读但所有写入暂停。SQLite 模式版本单调提升到 2，项目 layout 另行保存；旧包拒绝打开新模式数据库。
- 依赖安装、补丁、业务代码和实际 profile 变更属于实施阶段。当前两个未提交的 `package.json`、`pnpm-lock.yaml` 调整来自未完成的 iwtown 选型，任务 1 定向替换，不整库 reset。
- 进程、端口与目录由各测试独占分配；并发用 barrier 控制，禁止用 sleep 证明竞态。使用 dsh-ci-test-reliability。涉及 Client、模型提示和错误处理的任务分别读取 dsh-client-ui-ux、agent-experience、dsh-error-handling；只改独立插件，若修改 DSH 主仓库则另遵循其 AGENTS.md 与文档规则。

## Review Focus

1. 两个编辑器先后读取、反序保存，规则或历史恢复同时提交时，只接受当前版本；失败编辑仍可见。任务 3、8。
2. 正文提交后停机、删除后旧嵌入返回、恢复到相同摘要时，日志不重复、页面世代不会被旧索引覆盖。任务 3、4。
3. 迁移 dry-run 后源文件改变、目标已有人工修改、原地目录含 Windows junction 时，不覆盖、不切换布局。任务 2、5。
4. 远程访问伪造 Session ID、伪造代理头、客户端漏传库 ID 时，不能访问另一个项目或获得管理员权限。任务 6。
5. 取消、卸载和失败恢复发生在大库扫描或排队期间时，不留活动句柄，不超过配置内存预算，不影响其他项目。任务 2、7、9。

## 文件与依赖顺序

| 文件 | 职责 | 任务 |
| --- | --- | --- |
| `src/wiki/types.ts`、`src/config.ts`、`src/ids.ts` | 持久数据、解析后的类型与预算 | 1 |
| `src/wiki/layout.ts`、`src/wiki/project.ts`、`src/wiki/root-lock.ts`、`src/wiki/write-queue.ts` | 布局、路径、素材、资源锁及有界写入 | 2 |
| `src/wiki/provider.ts`、`src/wiki/history.ts`、`src/sqlite-store.ts` | 修订提交、历史、回收站、恢复 | 3 |
| `src/wiki/vector-index.ts`、`src/wiki/index-jobs.ts` | 索引任务、迟到结果核对与分页 | 4 |
| `src/wiki/migration.ts`、`src/wiki/commands.ts` | 迁移清单、备份、检查点与管理命令 | 5 |
| `src/wiki/kb-access.ts`、`src/wiki/kb-protocol.ts`、`src/wiki/kb-api.ts` | 身份、HTTP 编解码与项目 API | 6 |
| `src/wiki/kb-tasks.ts`、`src/wiki/compiler.ts`、`src/runner.ts`、`src/stages.ts` | 知识编译与单一预算调度 | 7 |
| `patches/`、`scripts/verify-kb-client.mjs`、`cordis.yml` | 客户端补丁、再生验证、组合 | 8 |
| `src/index.ts`、桌面 fixture、README、升级指南 | 生命周期、实测、部署及回滚 | 9 |

依赖顺序为 1 → 2 → 3 → 4，5 依赖 3、4，6 依赖 3、4、5，7 依赖 4、5，8 依赖 6、7，9 验收全部任务。每步完成后保留可测试的提交，尚未完成的 API 不提前对实际桌面 profile 开放。

## Task 1 — 固定依赖、配置与持久数据

**Files:** 修改 `package.json`、`pnpm-lock.yaml`、`src/config.ts`、`src/ids.ts`、`src/sqlite-store.ts`、`config.example.json`、`README.md`；新增 `src/wiki/types.ts`、`tests/wiki-config.spec.ts`；将 `tests/eli-compat.spec.ts` 替换为 `tests/kb-package.spec.ts`。

**Interfaces:** `types.ts` 导出经解析产生的 `RepoId`、`PageId`、`OperationId`、`WikiJobId` 品牌类型，`PageRequest {cursor?: string, limit: number, maxBytes: number}`、`PageResult<T> {items: T[], nextCursor?: string}`、`ProjectLayout {repoId: RepoId, version: 1 | 2, migrating: boolean}`。`WikiJobSubmission` 具有 repoId、operationId，payload 按 kind 区分 upload {rawPath,sourceDigest}、feedback {pageId,expectedDigest,noteRef}、index {pageId,digest,generation,model,dimensions}、migration {runId}。持久 `WikiJob` 在 submission 上增加 ID、状态 queued/running/paused/completed/blocked/cancelled、修订、重试计数、nextAt 和检查点，不内嵌全部文档。`SourceRef {path,digest,commit?: string}` 只指向所属项目的不可变素材，`WikiCandidate {pageId,title,body,expectedDigest,sourceRefs}` 是模型输出校验后的编译结果。各 payload 用 Zod 在落盘和读盘处解析。

- [ ] **1. 写失败用例。** `wiki-config.spec.ts` 断言 `parse({wikiWeb:{access:'host-owner'}})` 在身份能力缺失时由接线校验拒绝，预算为零、项目路由同一 repoId 指向不同 checkout/branch 被拒绝。持久数据测试断言 `expect(() => openFutureSchema()).toThrow()`，v1 数据升级后任务和页面记录不丢失。`kb-package.spec.ts` 断言固定依赖及 `./client` 可解析、没有 Eli/iwtown 依赖和旧测试 import。
- [ ] **2. 验证失败。** 运行 `pnpm exec vitest run tests/wiki-config.spec.ts tests/kb-package.spec.ts`，确认失败来自新增能力缺失。当前依赖调整已令旧 Eli 测试不能解析，这一失败单列为已有基线，不冒充新用例的失败证据。
- [ ] **3. 实现数据与配置。** 安装固定 dsh-kb，去掉未完成的 iwtown 依赖。保留 YAML 仅用于 frontmatter。增加 `wikiWeb` 配置，access 为 disabled/local-owner/host-owner，旧配置缺省 disabled；local-owner 必须显式声明 singleOwner=true。新增可调 `wikiLimits`，示例值为 requests=8、inflightBytes=2097152、requestBytes=262144、queuedWritesPerProject=16、queuedJobs=256、historyVersions=50、scanFilesPerBatch=32、scanBytesPerBatch=1048576、operationTimeoutMs=30000、allowedUploadExtensions=['.md','.txt','.json','.log']。分页继续复用 limits.pageRows/pageBytes，单页复用 wikiBytes。对单请求与总预算、单记录与页预算做关系校验。SQL 模式升级前保存原 v1 数据库的一致性备份及旧部署配置，备份失败不提升版本；该备份是回退 0.1.1 所需的数据库，不能用已升级的 v2 备份代替。升级事务只增加记录与索引，不重写旧任务正文。测试断言升级前备份可由原 v1 reader 打开。
- [ ] **4. 验证通过。** 运行 `pnpm run typecheck` 和上述两个测试，所有新增配置入口均有拒绝非法输入的断言。将界面仍关闭的行为写入 README，示例独占模式 true 的含义写清楚。
- [ ] **5. 提交。** `git commit -m "feat: define project wiki configuration and durable jobs"`，只暂存本任务文件。

## Task 2 — 项目布局、路径安全与有界写入

**Files:** 新增 `src/wiki/layout.ts`、`src/wiki/root-lock.ts`、`src/wiki/write-queue.ts`、`tests/wiki-layout.spec.ts`、`tests/wiki-queue.spec.ts`、`tests/wiki-lock.spec.ts`；修改 `src/wiki/project.ts`、`README.md`。

**Interfaces:** `ProjectCatalog.resolve(repoId: RepoId): ProjectLayout`，`resolveProjectPath(layout, area, relativePath, intent: 'read' | 'create'): Promise<string>`；`archiveRaw(layout, path, source: AsyncIterable<Uint8Array>, signal): Promise<{path: string, digest: string}>`；`acquireRootLocks({dataRoot,wikiRoot}, signal): Promise<{close(): Promise<void>}>`；`ProjectWriteQueue.run<T>(repoId, signal, commit: () => Promise<T>): Promise<T>`、`close(): Promise<void>`。持久任务不放进此内存队列，队列只承接短提交。

- [ ] **1. 写失败用例。** 三个测试分别覆盖两个来源映射同库、v1 双根只读解析、v2 项目布局；`await expect(writeToV1()).rejects.toMatchObject({code:'LYLFLOW_WIKI_MIGRATION_REQUIRED'})`；上跳、UNC/盘符、编码绕过、软链、junction 被拒绝。barrier 阻塞项目 A 的提交时，项目 B 完成，A 超容量返回过载。两个独立进程争用规范化根时只能一个成功。
- [ ] **2. 验证失败。** 运行 `pnpm exec vitest run tests/wiki-layout.spec.ts tests/wiki-queue.spec.ts tests/wiki-lock.spec.ts`。
- [ ] **3. 实现。** 根目录解析在启动时固定，已存在父目录和最终目标都检查 realpath，禁止替换链接后逃逸；管理目录不授予模型写权限。独占创建并流式计算 raw 摘要，重复内容幂等、不同内容报 SOURCE_CONFLICT。根锁用原子目录创建及所有权 token，按规范化根排序获取，失败释放已取得的锁；不自动按 PID 或超时删除疑似陈旧锁，报告人工核查路径。只允许当前 token 删除锁。初始化只补缺文件。关闭队列后拒绝新请求，取消排队提交并等待已进入提交区的操作完成。
- [ ] **4. 验证通过。** 重跑三个测试；真实 junction 使用临时目录和 Windows 原生 API 创建。测试清理等待子进程退出，资源不存在时跳过须注明平台原因，不弱化路径断言。更新 README 的锁恢复和外部编辑限制。
- [ ] **5. 提交。** `git commit -m "feat: isolate wiki layouts and bound project writes"`。

## Task 3 — 统一 provider、历史和崩溃恢复

**Files:** 将 `src/wiki/eli.ts` 重命名为 `src/wiki/provider.ts` 并更新所有使用方 import，包括 `tests/memory.spec.ts` 中构建路径；新增 `src/wiki/history.ts`、`tests/wiki-provider.spec.ts`、`tests/wiki-recovery.spec.ts`；修改 `src/sqlite-store.ts`。暂时保留 `eli-service.ts` 调用新 provider，最终任务 9 删除。

**Interfaces:** 保留 `Wiki.read(id): Promise<WikiPage|null>`、`writeIfRevision(...)` 供现有 stages 使用。新增 `mutate(request: WikiMutation, signal): Promise<WriteResult>`，`WikiMutation` 区分 write-page/write-rule/trash/restore，每个请求包含 operationId、项目、目标路径、`expectedDigest: string|null`，write 额外带 text，restore 带 snapshotId。`WriteResult` 为 written {digest,generation,operationId} 或 conflict {candidateId}。`listPage` 改为 `PageResult<PageMetadata>`，所有调用方使用 nextCursor，不按过滤后的最后一行推进。`History.list(repoId,path,request): PageResult<SnapshotMetadata>`、`read(snapshotId,signal): Promise<string>`，`Trash.list(repoId,request): PageResult<TrashMetadata>`、`purge(repoId,entryId,signal): Promise<void>`，恢复仍通过 mutate。`recover(signal)`、`close()` 返回 Promise。

- [ ] **1. 写失败用例。** barrier 固定同页两次编辑竞争，`expect(results.filter(x=>x.kind==='written')).toHaveLength(1)`；规则与恢复也检查 expectedDigest。false 模式保留候选，true 模式修改成功。raw 编辑删除拒绝。分页首批全部 pending 时仍能到达下一批可见页。
- [ ] **2. 验证失败。** 运行 `pnpm exec vitest run tests/wiki-provider.spec.ts tests/wiki-recovery.spec.ts tests/wiki-writeback.spec.ts`。
- [ ] **3. 实现提交。** 新建、编辑、软删除、恢复都在项目队列内提交。写入意图保存旧摘要、目标摘要、页面 generation 和操作 ID，原子文件发布后再提交目录及索引 outbox。outbox 在此任务按任务 1 的 index payload 落盘，任务 4 再实现消费者，不依赖尚未存在的 IndexJobs 类。index.md 从已提交目录分页生成；log 用 operationId 去重，历史和回收站条目按项目独占且有配置保留数。generation 单调增加，恢复到相同内容也产生新世代。解析/序列化 frontmatter 保留现有元数据，新增页包含 title/tags/keywords/author/created/updated/sources；摘要针对实际 UTF-8 文件字节。
- [ ] **4. 验证恢复。** 在意图落盘、临时文件同步、目标替换、目录事务、日志写入各处用子进程故障 fixture 终止后重开，断言原页或完整新页、无重复日志、无错误目录摘要。文件系统错误不伪装成功，未决操作未恢复前不调度该项目。重跑上述测试及 `pnpm run typecheck`。
- [ ] **5. 提交。** `git commit -m "feat: serialize revisioned wiki edits and recovery"`。

## Task 4 — 持久索引任务与有界检索

**Files:** 新增 `src/wiki/index-jobs.ts`、`tests/wiki-index-jobs.spec.ts`；修改 `src/wiki/vector-index.ts`、`tests/vector-index.spec.ts`、`tests/memory.spec.ts`、`src/stages.ts`。

**Interfaces:** `IndexJobs.enqueue({repoId,pageId,digest,generation,model,dimensions}): WikiJobId` 必须在任务 3 的提交事务中调用；`run(job,signal): Promise<'done'|'superseded'|'retry'>`；`status(repoId,pageId)` 返回 indexed/pending/failed/deleted。`WikiIndex.search` 保持当前调用签名，但返回前核对摘要与 generation。`WikiIndex.index` 委托 outbox 执行，不再临时修改目录摘要来掩盖外部编辑。

- [ ] **1. 写失败用例。** 请求 A 等待时提交 B，再先返回 B 后返回 A；删除后返回旧嵌入；恢复同摘要新 generation；改变模型但维度相同；嵌入服务失败。断言只有当前 generation/model 的索引可召回，正文已提交仍为 pending，重启后能继续。
- [ ] **2. 验证失败。** 运行 `pnpm exec vitest run tests/wiki-index-jobs.spec.ts tests/vector-index.spec.ts`。
- [ ] **3. 实现。** 嵌入在写锁外运行，提交向量时在短事务核对目录世代、摘要、模型、维度、删除标志。失败保留持久任务和结构化诊断，不清除页面。检索按行数和字节分页，逐项维护 topK，不在每次查询同步重建全库。没有当前有效向量时返回待索引事实，不召回旧向量。历史与回收站不进入索引。
- [ ] **4. 验证通过。** 重跑上述测试与 `tests/memory.spec.ts`，保留原有 75 MiB 历史数据、48 MiB 子进程 heap 用例，并新增多页向量扫描，核实子进程自然退出且无超时信号。
- [ ] **5. 提交。** `git commit -m "feat: persist wiki indexing and reject stale generations"`。

## Task 5 — 可恢复迁移、备份及命令

**Files:** 新增 `src/wiki/migration.ts`、`src/wiki/commands.ts`、`tests/wiki-migration.spec.ts`、`tests/wiki-migration-commands.spec.ts`、`docs/upgrade-guide/v0.2.0/dsh-kb/guide.md`；修改 `src/sqlite-store.ts`、`src/wiki/layout.ts`、`README.md`。

**Interfaces:** `Migration.plan(repoId,signal): Promise<MigrationRun>`、`apply(runId,signal): Promise<MigrationRun>`、`status(runId): MigrationRun`，`MigrationRun` 包含项目、源/目标 layout、状态、分页清单 cursor、备份引用、计数和结构化冲突。命令层返回 `registerWikiCommands(agent, services): () => void`，仅管理员 Session 注册 `/wiki-migrate owner/repository`、`/wiki-migrate owner/repository --apply`、`/wiki-migrate-status run-id`，并集中既有 wiki-init 命令。

- [ ] **1. 写失败用例。** dry-run 不创建目标或备份、不切换 layout；apply 前先完成一致性备份；复制中断重启可续；重复 apply 无重复页；清单后源改变、目标人工修改和链接逃逸均不覆盖。项目 A 迁移暂停写入时，v2 项目 B 仍可提交。旧数据库与旧文件保留原字节。
- [ ] **2. 验证失败。** 运行 `pnpm exec vitest run tests/wiki-migration.spec.ts tests/wiki-migration-commands.spec.ts`。
- [ ] **3. 实现。** 清单逐页落 SQLite，记录旧/新路径、大小、摘要、冲突，不聚合全量正文。使用 Node SQLite backup API 生成一致性数据库备份，另备份配置和待迁移文件，备份未完成不复制。复制只创建不存在或完全同内容的目标。最终持项目锁重新核对源清单、目标摘要和数量，任何变化都保持 v1；完成后一次切换项目 layout 为 v2，并持久登记向量重建。新增页只从 layout resolver 读取，旧路径不删除。apply 只消费最近一次仍有效的 dry-run，失效时要求重新生成清单。
- [ ] **4. 验证通过。** 重跑两组测试及 `tests/wiki-recovery.spec.ts`。升级指南写清 v1 可读、写入暂停、命令、备份恢复和旧版本拒绝新数据库；不承诺降级包能直接读取新模式。
- [ ] **5. 提交。** `git commit -m "feat: add resumable project wiki migration"`。

## Task 6 — dsh-kb HTTP 适配与身份限制

**Files:** 新增 `src/wiki/kb-access.ts`、`src/wiki/kb-protocol.ts`、`src/wiki/kb-api.ts`、`tests/kb-access.spec.ts`、`tests/kb-api.spec.ts`、`tests/kb-protocol.spec.ts`、`tests/fixtures/kb-protocol.json`；修改 `README.md`。

**Interfaces:** `WikiAccess.authorize(req,signal): Promise<{kind:'owner'}>`；`createWikiAccess(ctx,config): WikiAccess` 在加载时拒绝无能力的 host-owner 配置。`createKbApi({wiki,projects,indexJobs,tasks,migration,access,limits})` 返回 `{route: WebRoute, stopAdmission(): void, close(): Promise<void>}`，route 前缀 `/dsh-kb/api`。`WikiTasksPort` 在本任务的 kb-protocol 中声明 submit(input: WikiJobSubmission): WikiJobId、page(repoId,request): PageResult<WikiJobView>、pause/retry/cancel(id): void、run(id,signal): Promise<void>；任务 7 实现该接口。`WikiJobView` 仅有 ID、kind、项目、状态、进度、诊断和分页结果所需元数据，不含凭据及完整正文。任务 6 用类型化 fixture 验证，不对真实 profile 挂载。

- [ ] **1. 写失败用例。** 真实 loopback HTTP 的 `listen(0)` fixture 断言 unauthenticated=401、非 owner=403、越项目路径=403、缺少 expectedDigest 更新=428、摘要冲突=409、超限=413/429、关闭中=503；错误 JSON 保留稳定机器码。伪造 Session ID/Forwarded/Origin、缺省 kb、Windows 路径和编码绕过均不能绕过检查。
- [ ] **2. 验证失败。** 运行 `pnpm exec vitest run tests/kb-access.spec.ts tests/kb-api.spec.ts tests/kb-protocol.spec.ts`。
- [ ] **3. 实现协议与权限。** 从固定版本 Client 调用整理请求/响应 fixture，覆盖 kbs/status/tree/doc/file/search/schema/default/upload/history/trash/feedback/queue/models/autodistill 与操作分支。保留连接鉴权、Host/Origin 策略，再检查可信 principal；不以 Session ID 授权。rc.5 无可验证 principal 时只支持显式 local-owner，要求 Host 实际绑定 loopback、socket 为 loopback且通过连接认证，忽略代理头，禁止远程/多用户部署。无法读取可信 bind/认证事实时加载失败，不静默降级。任务 9 在实际 rc.5 验证此适配。
- [ ] **4. 接入读写并验证。** GET 分页返回 cursor；ETag/revision 在正文、规则、恢复中统一。上传流式且限扩展名与总字节。创建库只接受已配置项目，删除映射/任意路径改库明确拒绝。raw 任何变更入口拒绝。历史恢复、回收站还原也走 provider；永久清除只允许历史/回收站中的已软删除知识页。索引 pending 和迁移 required 显式展示。运行三组测试，确保所有已支持 Client 操作有响应 fixture，不用成功空对象掩盖缺功能。
- [ ] **5. 提交。** `git commit -m "feat: expose authenticated dsh-kb project APIs"`。

## Task 7 — 单一预算的 Wiki 后台任务与合并后编译

**Files:** 新增 `src/wiki/kb-tasks.ts`、`src/wiki/compiler.ts`、`tests/kb-tasks.spec.ts`、`tests/wiki-compile-evidence.spec.ts`；修改 `src/runner.ts`、`src/stages.ts`、`src/wiki/init.ts`、`src/sqlite-store.ts`、`tests/runner.spec.ts`、`tests/wiki-init.spec.ts`、`tests/merge-evidence.spec.ts`、`README.md`。

**Interfaces:** `WikiTasks.submit(input: WikiJobSubmission): WikiJobId`、`page(repoId,request): PageResult<WikiJobView>`、`pause/retry/cancel(id): void`、`run(id,signal): Promise<void>`。新增 `createRunner(store,stages,limits,wikiTasks?)` 的可选第四参数，统一选取需求任务及 WikiJob，不创建第二个活动阶段池。`WikiCompiler.compile({repoId,sourceRefs,expectedDigest,evidence},signal): Promise<WikiCandidate>`，返回候选与引用，由 provider 提交。mutation/submit 请求都有客户端生成并重试复用的 operationId。

- [ ] **1. 写失败用例。** 同时入队需求、上传、反馈及索引任务时 `expect(peakStages).toBeLessThanOrEqual(maxStages)`，无一类永久饥饿；同上传重复投递同一 ID；取消后不可发布候选；人工素材只生成来源知识，未合并实现不能生成已完成变更页；wiki-init 使用固定提交、读取结构与编码约定并并发去重。
- [ ] **2. 验证失败。** 运行 `pnpm exec vitest run tests/kb-tasks.spec.ts tests/wiki-compile-evidence.spec.ts tests/wiki-init.spec.ts tests/runner.spec.ts`。
- [ ] **3. 实现调度与编译。** 将 stages 内 writePage 提取到 compiler，共用既有 runChild 的只读编译上下文，不新增模型工具，不给正式 Wiki 写权限。源引用必须存在、同项目且有固定修订。需求写回核对原 merge evidence，重复事件幂等。runner 用轮换选择和 SQL 分页填充剩余名额，内存仅存活动任务；迁移复制、初始化、上传、反馈和索引共用 maxStages。需求 indexing 阶段只查询 outbox 状态并返回 waiting，不能占住阶段名额等待另一个索引任务；迁移每次执行有界批次并保存 cursor。`--apply` 命令和 HTTP 上传在持久登记后立即返回任务 ID，不同步等待整库迁移或模型完成。新增 maxStages=1 用例，断言需求和其索引任务最终都完成。WikiJob restart 将 running 回到可恢复检查点，取消/暂停阻止后续提交；迁移 required 保留任务、释放名额且不消耗修复次数。失败重试有预算，终态保留诊断并分页显示。
- [ ] **4. 验证通过。** 重跑上述测试，加 `tests/merge-evidence.spec.ts tests/pre-pr-checks.spec.ts tests/repository-tools.spec.ts`，确认原三工具和发布前检查仍覆盖。更新说明，将任务完成与正文已提交/索引待处理分开。
- [ ] **5. 提交。** `git commit -m "feat: share stage capacity across delivery and wiki jobs"`。

## Task 8 — 可复现 Client 补丁与实际编辑流程

**Files:** 新增 `patches/@weibaohui__dsh-kb@0.7.19.patch`、`patches/README.md`、`scripts/verify-kb-client.mjs`、`tests/kb-client.spec.ts`；修改 `package.json`、`pnpm-lock.yaml`、`cordis.yml`。补丁仅修改上游 `client/index.js` 与其生成的 `client/bundle.js`，保留许可证及版权。

**Interfaces:** 通过 pnpm patchedDependencies 固定补丁；公开 `@weibaohui/dsh-kb/client` 仍是静态 Client 入口。`pnpm run check:kb-client` 在临时副本执行包自带 `scripts/build-client.mjs`，比较 bundle 字节、版本与补丁 hash，并验证 source/bundle 不一致时失败。不得在检查期间修改实际 node_modules。

- [ ] **1. 写失败用例。** Client fixture 运行真实 plugin apply 和 React 编辑组件，以两个独立编辑器状态模拟反序保存，断言第二次冲突且输入保留；切换项目后丢弃旧响应；恢复操作携带目标当前摘要。用真实 API fixture 验证目录/搜索继续加载、迁移提示、候选模式和待索引状态。bundle 来源或补丁改变时 `check:kb-client` 返回非零。
- [ ] **2. 验证失败。** 运行 `pnpm exec vitest run tests/kb-client.spec.ts`；在临时 bundle 副本破坏内容，运行 `pnpm run check:kb-client` 确认失败。React/DOM 测试所需依赖在此任务加入 devDependencies，不把它们引入 Host。
- [ ] **3. 制作补丁。** 使用 pnpm patch 的临时工作目录编辑上游 Client，组件各自保存 GET 返回的 ETag/revision；PUT/DELETE/restore 发送 expectedDigest 和幂等 operationId。补丁增加初始化按钮、配置项目选择、分页继续加载、冲突/过载/模式说明及清晰的错误展示，文案沿用上游 locale 字典并补中英文。旧 pending 请求使用 AbortController 与组件代次隔离，卸载等待停止请求。
- [ ] **4. 再生并验证。** 用上游零依赖脚本生成 bundle，提交源与 bundle 的差异补丁及 pnpm hash。Lylflow composition 注册自己的 Host 和上游公开 Client，核对桌面 Client 注册所需元数据，不装载上游 bundle。重复运行 Client 测试与 `pnpm run check:kb-client`。在临时干净安装目录用 frozen-lockfile 验证补丁自动应用且未引入上游 Host 行。
- [ ] **5. 提交。** `git commit -m "feat: adapt dsh-kb client for revisioned project editing"`。

## Task 9 — 生命周期接线、回归与桌面交付

**Files:** 修改 `src/index.ts`、`cordis.yml`、`package.json`、`README.md`、`config.example.json`、`tests/lifecycle.spec.ts`、`tests/profile-flow.spec.ts`、`tests/runtime-compatibility.spec.ts`、`tests/fixtures/desktop-runtime.mjs`、`tests/memory.spec.ts`、升级指南；删除 `src/wiki/eli-service.ts`、`tests/eli-service.spec.ts`；新增 `tests/wiki-shutdown.spec.ts`、`tests/fixtures/kb-memory.mjs`、`tests/kb-memory.spec.ts`、`docs/verification/dsh-kb.md`。

**Interfaces:** index 按资源所有权组合既有模块，不增加第二个业务实现。卸载操作为关闭 HTTP/来源接入 → 停调度 → 取消并等待后台、请求、索引 → 排空提交队列 → 注销路由及服务 → 关闭数据库 → 释放根锁。`ctx.eliKb` 删除，`ctx.storage.form('lylflow')` 与需求来源扩展 API 保留。

- [ ] **1. 写失败用例。** 同时挂起 HTTP 上传、编译子 agent、嵌入与文件提交，dispose 后断言句柄全部完成且无 DB 调用；取消失败可见。独立 dsh-kb 路由重复时挂载失败并释放已经分配资源。模型产物超限、队列满、关闭期间新请求都返回可处理错误。memory fixture 在 48 MiB heap 下分页处理超过 heap 的任务和 Wiki 数据，不全量加载目录或正文；保留原历史冷启动检查。
- [ ] **2. 接线并运行聚焦测试。** 更新桌面 fixture 的单路由变量为按路径登记表，去掉 eliKb 断言，增加 Wiki 路由与连接认证 fixture，分别验证创建失败及正常卸载。执行 `pnpm run typecheck`、`pnpm run build`、`pnpm exec vitest run tests/wiki-shutdown.spec.ts tests/lifecycle.spec.ts tests/profile-flow.spec.ts tests/kb-memory.spec.ts tests/runtime-compatibility.spec.ts`。
- [ ] **3. 一次完整插件回归。** 执行 `pnpm test` 和 `pnpm run check:kb-client`，确认所有旧测试更新了 provider 路径，没有缺失 Eli import。此为独立插件完整测试，不运行整个 DSH 主仓库全套。若之后未改代码，不重复同一检查。
- [ ] **4. 实际运行时与界面验证。** 先在临时 DSH home 通过具名 profile 安装，验证无上游 Host/路由冲突。使用已有 Electron Node fixture 在实际归档 runtime 验证 0.2.2-rc.5，再通过桌面具名 profile 检查侧栏、项目切换、初始化、编辑竞争、规则、上传、搜索、历史、回收站和重新打开。Web 自动化使用 DSH AGENTS 指定的目录 picker overlay。浏览器验证实际加载的补丁 bundle，而非另一套 mock 页面。记录版本、命令、结果及截图；涉及真实 GitHub/模型/嵌入的用例按已有凭据执行，缺失时明确列为未验证，不能宣称完整联调成功。创建 GUI PR 时按 record-browser-gif 录制真实流程。
- [ ] **5. 发布与记录。** 业务版本改为 0.2.0，完善 README 配置与升级指南、验证记录。实际桌面 profile 更新前备份配置及一致性数据库，新 Client 加载通过后再移除存在的旧 Eli 行。只复制迁移，不删旧文件。运行 `git diff --check`，自审设计每项验收、生命周期与内存保证，提交 `git commit -m "feat: complete dsh-kb integration and desktop validation"`。未经用户指示不推送、创建 PR 或发布。

## 自审与交付标准

设计的结构与项目隔离对应任务 1、2；所有写入与恢复对应任务 3；向量和状态对应任务 4；旧数据升级对应任务 5；身份与协议对应任务 6；初始化、反馈、合并后回写和预算对应任务 7；界面对应任务 8；退出及两个运行时对应任务 9。上方五类 Review Focus 均在所属任务列出可观察断言。

执行者完成一个任务才勾选步骤，不能把计划中的命令当作已运行记录。计划阶段只验证文档与现有接口，不声称构建、单测或桌面联调通过。最终交付列明代码提交、实际执行检查、实测运行时及剩余外部验证。

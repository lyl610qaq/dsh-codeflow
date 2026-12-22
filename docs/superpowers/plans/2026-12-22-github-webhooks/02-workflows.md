# 02 业务分发与调度

[总计划](../2026-12-22-github-webhooks.md) · [业务设计](../../specs/2026-12-22-github-webhooks-design/02-events.md) · [下一步](03-acceptance.md)

## 1. 消除周期性远端请求

- [ ] 在 [index.ts](../../../../src/index.ts) 按触发模式选择工作来源。事件模式不启动 [IssueWatch](../../../../src/github/issue-watch.ts)，不将周期性 [WikiRefresh](../../../../src/wiki/refresh.ts) 加入后台队列，保留索引和冲突恢复。拒绝不完整路由。确保插件释放后旧定时器和网络连接均已退出。
- [ ] 在 [sqlite-store.ts](../../../../src/sqlite-store.ts) 实现按模式选择可运行任务的查询。在 LIMIT 之前排除无有效信号的等待 PR。检查每条普通工作路径，包括超时唤醒、普通任务完成、启动、手动重试及后台回调。禁止依靠设置巨大 nextAt 或先查一页再过滤。
- [ ] 在 [runner.ts](../../../../src/runner.ts) 增加事件等待结果。开放 PR 停等时原子保存任务与已消费的信号序号，取消该路径上的 pollMs 延期和无上限网络重试。消费期间又收到事件时仅确认旧序号。检查待处理任务数大于 maxStages 时普通任务仍能推进。
- [ ] 设置 GitHub API、Git 远程命令和认证传输三处计数。以假时钟跨越所有旧扫描、合并和刷新周期，先证明 legacy 对照组会产生请求，再证明事件模式保持零调用。真实子进程不得依赖假时钟。

## 2. Issue

- [ ] 在 [issue-source.ts](../../../../src/github/issue-source.ts) 抽出返回明确资格状态的读取操作。保留身份与 Issue 类型检查，区分无标签、已关闭、限流、权限失败和不存在。读取失败不能作为取消任务的依据。
- [ ] 在 [intake.ts](../../../../src/intake.ts) 保持稳定 taskId 和原 deliveries 去重。首次登记使用带仓库范围的投递键。编辑时按当前任务 revision、当前输入摘要和资格更新，不通过创建第二个任务绕开原有去重。检查旧 deliveries 与新版投递键共存。
- [ ] 在 Runner 中串行化同任务的编辑、关闭、取消和恢复。先等待旧执行真正停止，再比较任务版本。发布状态未知时复用已有 PR 核对，人工确认新计划前保留旧归档和证据。验证未授权重开无法恢复人工取消。
- [ ] 在 [index.ts](../../../../src/index.ts) 区分现有 blocked 重试与因资格消失而取消后的显式恢复。新增恢复操作要求授权、原因和预期版本。执行前重读标签、开放状态和 PR 意图。人工取消、已发布或已有未决发布结果时拒绝恢复。相同 updated_at 下正文变化也要生成不同归档路径。

## 3. PR 与 CI

- [ ] 扩展 `branch-intents` 与任务关联。按意图取回发布期间暂存的信号，任务已绑定 PR 时校验 PR 号。旧 `merges` 记录只作提示。确认消费前不得提前删除唯一恢复依据。
- [ ] 在 [stages.ts](../../../../src/stages.ts) 的 awaiting_merge 复用 [verifyPull](../../../../src/github/delivery.ts) 和合并证据读取。区分等待、已取消、已合并、身份失配、短暂失败及读取延迟。移除“调用 wake 就能推进指定 PR”的假设，保持旧模式退避测试。
- [ ] 新建 `src/github/check-suite.ts`。只用配置的 API 查询匹配仓库、suite 和 SHA。不可读时记录权限错误。绑定失败时不得把 CI 成功用于通过发布验证。对 head 更新、旧 suite、重复关闭与关闭早于发布存档分别测试。

## 4. Wiki

- [ ] 从 [index.ts](../../../../src/index.ts) 提取现有 fetchBase、固定提交和快照任务创建逻辑，与旧刷新共用。事件消费者只读取匹配的目标分支。跳过相同活动版本，对历史任务和旧投影明确选择复用、修复或新建任务。
- [ ] 在 [snapshots.ts](../../../../src/wiki/snapshots.ts) 的发布点校验每个项目的目标代次。新 Push 到达时合并待处理工作。测试延迟提交、强推回旧版本、同一合并双事件交错、变更页成功但快照被 Judge 淘汰，以及项目间隔离。
- [ ] 使用 [requirement-wiki-loop.spec.ts](../../../../tests/requirement-wiki-loop.spec.ts) 验证下一条需求仍能读取已审核的历史变更。确认不同触发方式不改变 Judge 的引用限制、失败预算和阈值。

**阶段命令**　运行 `pnpm exec vitest run tests/github- tests/intake.spec.ts tests/runner tests/wiki-refresh.spec.ts tests/wiki-snapshots.spec.ts tests/merge-evidence.spec.ts tests/requirement-wiki-loop.spec.ts`。新增 `tests/github-event-idle.spec.ts`、`tests/github-event-workflows.spec.ts`、`tests/github-event-races.spec.ts` 均由 github- 过滤器选中。并发测试用屏障明确控制先后，不能依赖固定等待时间。

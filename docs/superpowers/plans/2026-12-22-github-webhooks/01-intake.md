# 01 存储、签名入口与重试

[总计划](../2026-12-22-github-webhooks.md) · [接收设计](../../specs/2026-12-22-github-webhooks-design/01-delivery.md) · [下一步](02-workflows.md)

## 1. 配置和 SQLite

- [ ] 在 [config.ts](../../../../src/config.ts) 增加触发模式及 `github.delivery` 配置。提供正整数的 `maxRecords`、`maxBytes`、`retentionMs`、`maxAttempts`、`initialBackoffMs` 和 `maxBackoffMs`。校验预算、退避上下界和互斥开关。与已有 HTTP 读取容量分开。旧配置原样加载，缺省采用 legacy。
- [ ] 在 [sqlite-store.ts](../../../../src/sqlite-store.ts) 延续现有备份校验和单调迁移。拟新增 `github_deliveries`、`github_signals`、`github_delivery_actions`，按设计建立主键、状态与到期时间索引、项目分页索引。收件、信号及审计均受容量约束。定义升级失败时的原库恢复路径。验证旧版拒绝连接新库。
- [ ] 新建 `src/github/inbox.ts`。定义经校验的事件联合类型和 enqueue、claim、apply、fail、recover、replay 操作。原子检查重复与容量，再插入。先识别重复项，满库时重复确认仍可用。使用更新条件检查认领版本，旧回调不得完成新认领。
- [ ] 拆分已有事务与事务内写入函数，避免 `store.save` 或 `submit` 内部再次发起 `BEGIN IMMEDIATE`。禁止在同步事务中 await。先提交对象信号，再由独立消费者执行既有业务。业务写入后未确认信号时依靠幂等恢复。

**验证**　新增 `tests/github-inbox.spec.ts`。以磁盘临时库测试 v5 升级、非法备份、旧记录保留、同键并发、异内容冲突、清理边界、崩溃重开、旧认领迟到和事务回滚。构造多个等待对象，检查分页查询不会反复加载正文。

## 2. HTTP 接收

- [ ] 在 [webhook.ts](../../../../src/github/webhook.ts) 保留原始字节验签，新增事件字段解析器。分别测试有效签名、篡改一个字节、重复头、未知仓库、错误 action、缺少字段、错误媒体类型、错误方法、超限和中止。区分不支持的动作与已支持动作的非法正文。
- [ ] 将 [index.ts](../../../../src/index.ts) 的精确路由拆出事件模式分支。仅做请求准入、路由、签名、规范化及收件事务。移除新路径中“轮询会重试”的错误文案。保留旧模式行为。清理回调纳入现有插件生命周期。
- [ ] 用可阻塞的 GitHub 适配器证明 202 不依赖远程返回。注入数据库提交失败，断言无成功响应。提交后断开连接，用相同投递键重投，断言只留一条。并发提交不同项目验证隔离。

**验证**　扩展 [github-webhook.spec.ts](../../../../tests/github-webhook.spec.ts)，新增 `tests/github-webhook-intake.spec.ts`。使用独立临时目录和系统分配端口。等待监听成功后发送请求，结束时等待服务器与数据库关闭。

## 3. 认领与恢复

- [ ] 新建 `src/github/dispatcher.ts`。短事务认领后将最小事件转换成对象信号，信号写入与投递完成同事务提交。按项目公平调度，归还并发槽后再调度下一项。处理失败只重试尚未完成的步骤。
- [ ] 持久化尝试次数、允许重试时间和错误类别。注入时钟和随机源测试退避，重启后不重置。对未决信号的远程读取同样设限。工作达到上限后进入隔离列表，不允许自动无限唤醒。
- [ ] 在 Host 独占数据目录后恢复上个进程遗留认领。关闭期间停止 intake，取消活动请求并等待回收。覆盖提交前、提交后应答前、认领后和业务写入后四个中断点。

**阶段命令**　`pnpm exec vitest run tests/github-inbox.spec.ts tests/github-webhook.spec.ts tests/github-webhook-intake.spec.ts tests/github-dispatcher.spec.ts`。最后一个文件新增，断言重启、退避、隔离和重放的持久化结果。

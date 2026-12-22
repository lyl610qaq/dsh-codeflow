# GitHub 事件模式本地验收

2026-12-22 · 插件工作树 `codex/github-webhooks` · [切换与回退](../upgrade-guide/github-webhooks/guide.md)

## 实测范围

Windows 本机使用插件构建包、隔离 Host、临时 Git 仓库、SQLite 和本地 GitHub、模型及嵌入测试服务。未连接生产库。以下记录不能用作真实公网投递、线上 Judge 质量或生产服务器已切换的证明。

| 检查 | 结果 |
| --- | --- |
| 构建、类型和客户端 | `pnpm run build`、`pnpm run typecheck`、`pnpm run check:kb-client` 通过，固定版本的补丁源码可生成相同客户端 |
| 目标回归集 | 27 个文件，81 项通过，无跳过。包括原有两条 Host 闭环及新增事件模式闭环 |
| 静默 | 真实子进程计数器先记录到 API 和 Git 调用。保留开放 PR，跨过测试配置最长周期的两倍，API 与 Git 远程命令增量均为 0。另用假时钟覆盖两小时 PR 等待，确认信号到达后恢复 |
| 投递 | 签名 Push 创建清单快照，Issue 进入需求执行，重复通知返回 200。PR 关闭后写入变更知识，索引故障时强制退出 Host，重启后复用评测报告，下一需求读到变更 |
| 持久化 | v5 升 v6、备份检查、写锁冲突、认领中断、旧回调、按项目轮转、过期清理、有限重试和隔离重放通过 |
| 管理 | 本地认证接口拒绝未授权及跨项目操作。客户端测试覆盖项目切换、分页、未登录、任务关联、重放及定向核对 |

复现时在插件根构建后执行以下命令。Web 交互测试依赖补丁后的客户端，安装依赖时须保留锁文件。

```powershell
pnpm exec vitest run tests/github- tests/kb- tests/wiki-schema.spec.ts tests/evaluation-store.spec.ts tests/intake.spec.ts tests/runner tests/wiki-refresh.spec.ts tests/wiki-snapshots.spec.ts tests/merge-evidence.spec.ts tests/requirement-wiki-loop.spec.ts --maxWorkers=4
```

## 运行差异与上线前检查

- 对象信号按收件记录序号关联，在收件事务内一起登记。信号和投递共享重试、隔离与重放状态。业务写入和消费确认之间若中断，依靠稳定任务、分支意图和目标版本再次核对。已移交后的任务失败仍由原队列处理。
- 管理界面的身份为单用户 Host 的本地所有者。切换核对和恢复被取消的 Issue 只提供给已授权 Session。CI 只有唯一关联到本仓库、PR 和经验证 SHA 时才保留，不能解除验证阻塞。
- 仍需在获授权的验收仓库和已登录 Host 完成公网 HTTPS、停机重投、真实合并、生产周期静默监测和回退演练。按[验收矩阵](../superpowers/plans/2026-12-22-github-webhooks/03-acceptance.md)留存投递 GUID、任务和报告，不记录凭据。

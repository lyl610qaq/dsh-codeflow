# GitHub Webhook 监听与 SQLite v6 升级

适用于从 SQLite v5 升级的单 Host。默认 `legacy` 保留旧调度。启用 `webhook` 后，Issue 扫描、PR 等待轮询和定时快照拉取同时停止。没有事件、人工操作和未完成工作时，Host 不会为了监听而访问 GitHub。已有任务执行、限额内的故障重试、提交身份核对及手动初始化仍需要远程请求。

## 升级前

1. 停止旧 Host 写入，保存匹配的程序、配置、数据库和 Wiki 副本。首次用新版打开 v5 库时会创建并校验 `lylflow.sqlite.v5-backup.sqlite`，然后在事务中安装收件、对象信号及操作审计表。即使继续使用 legacy 也会升级数据库。旧版不能直接打开 v6。
2. 确认每个目标仓库都有一条唯一的 GitHub 路由。一个仓库可以另接自定义需求来源。不同项目不能共用同一 GitHub 路由标识。为签名密钥单独配置凭据，不能与 API 令牌共用引用。
3. 按[公网验收手册](../../verification/public-webhook-desktop-acceptance.md)准备仅允许 Webhook 路径的 HTTPS 入口。管理界面仍限已登录的单用户回环 Host。保留 TLS 验证，Content type 选 application/json。订阅 Issues、Pull requests、Push，需要查看 CI 时另选 Check suites。

## 配置与切换

下列字段合入现有配置，保留项目、凭据和资源限制。示例给出了事件模式以及默认收件预算。

```yaml
github:
  triggerMode: webhook
  issueWatch:
    enabled: false
  delivery:
    maxRecords: 10000
    maxBytes: 33554432
    retentionMs: 604800000
    maxAttempts: 5
    initialBackoffMs: 5000
    maxBackoffMs: 900000
webhook:
  path: /lylflow/github
  label: dsh:implement
```

收件和重放审计各有记录数上限，共用字节预算。只清理过期的已移交或已忽略记录，满载会拒绝新投递。事件处理使用 `github.issueWatch.requestTimeoutMs` 作为请求期限。PR 合并核对沿用 `limits.pollMs` 和 `github.issueWatch.maxBackoffMs` 计算失败退避，最多尝试 `github.delivery.maxAttempts` 次。正常开放的 PR 等待下次事件。

1. 先用隔离 Host 验证 GitHub ping、有效签名和无效签名。有效业务事件首次持久化返回 202，重复返回 200，未订阅动作或无关仓库返回 204，复用同一投递键但内容冲突返回 409。202 不代表实现或入库成功。
2. 切换后在授权 Session 中执行 `/lylflow cutover <projectId>`。每次只处理一页。重复执行到 `phase` 为 `done`，先核对未完成本地 Issue 和已发布 PR，再登记清单分支与远端开放且带标签的 Issue。中断后继续同一命令。已完成时不再扫描，普通重启不会主动对账。游标完成只代表已登记，须另查投递与任务结果。
3. 在 Knowledge 选择项目后打开 **GitHub 事件**。可查看本地投递、分页、打开任务和评测报告。授权会话也可执行 `/lylflow watch-status <projectId>` 查看积压、失败和最近接收时间。没有最近投递时，用上游测试事件检查连通性。
4. 检查既有 PR 全部可追踪。对目标分支提交、人工合并和旧 SHA 的 CI 回调分别验收。必须记录真实公网投递和静默计数，不能拿本地测试代替。

## 失败与恢复

- **服务器没有收到事件**。在 GitHub Recent Deliveries 里查看失败并重投。GitHub 不会自动重投失败记录。超出可重投窗口时在管理页按 Issue 号、PR 号、检查套件 ID 或目标分支发起定向核对。详见 [GitHub 重投说明](https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/redelivering-webhooks)。
- **本地已隔离**。修复权限或配置后，选择对应投递，填写原因并重放。操作要求与页面相符的尝试次数，已移交的业务任务按任务状态恢复。不会重置 Judge 的累计预算。
- **标签移除或 Issue 关闭**。仅对发布前因资格消失而取消的任务，确认已重新开放并恢复标签后，在授权 Session 使用 `/lylflow restore-issue <taskId> <revision> <原因>`。任务版本可从 `/lylflow-status <taskId>` 查看。已发布或人工取消的任务不能这样重启。发布结果未知时，先查分支及 PR，不要重复建单。
- **切回旧模式**。暂停上游投递，记录并处理积压，停 Host。保留新版程序，切回 `github.triggerMode: legacy`，按原配置恢复 IssueWatch，重启后核对未合并 PR。若需更换成旧二进制，先另存新数据，再还原与旧版匹配的 v5 数据库、配置和 Wiki，按投递与任务记录补齐差异。

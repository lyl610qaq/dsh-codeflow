# GitHub Webhook 事件驱动设计

2026-12-22 · 设计基线 `b1c2783` · [实现总计划](../plans/2026-12-22-github-webhooks.md) · [本地验证及实现差异](../../verification/github-webhooks.md)

目标是让 Lylflow 在没有事件、人工操作和待恢复工作的情况下，对 GitHub 产生 **零次定时 API 请求和零次定时 Git 拉取**。给 `agent-scope` 的 Issue 加上 `dsh:implement` 后，GitHub 主动通知 Host。人工合并仍是写入变更知识的前提。仓库目标分支另有提交时，项目快照也能更新。

## 阅读顺序

| 需要回答的问题 | 设计分册 |
| --- | --- |
| 何时应答，如何防止丢失、重复和越权 | [01 接收、持久化与恢复](2026-12-22-github-webhooks-design/01-delivery.md) |
| 每类事件允许改变什么，如何避免旧事件覆盖新结果 | [02 事件与业务状态](2026-12-22-github-webhooks-design/02-events.md) |
| 怎样停掉三条轮询路径，现有任务怎样迁移 | [03 调度、切换与运维](2026-12-22-github-webhooks-design/03-operations.md) |

## 现状与决策

[现有入口](../../../src/index.ts)已校验签名。Issue 创建、重开、加标签会在响应前查询 GitHub。编辑只唤醒扫描器。PR 关闭会保存提示并调用 `runner.wake()`，但 [pendingIds](../../../src/sqlite-store.ts) 仍按任务到期时间选取，唤醒不保证该 PR 立即执行。[Runner](../../../src/runner.ts) 还会反复检查未合并 PR，[WikiRefresh](../../../src/wiki/refresh.ts) 会定时拉取基线。单独关闭 `github.issueWatch.enabled` 无法达到目标。

| 方案 | 空闲远端请求 | 失败恢复和代价 |
| --- | --- | --- |
| **签名 Webhook + 现有 SQLite 收件箱，推荐** | 0 | 本机已接收的事件可重放。入口不可用时需要上游重投或人工核对 |
| 只保留当前同步回调 | 可以为 0 | 远程读取占用回调时间，超时后难以区分任务是否已创建，编辑与合并仍需改造 |
| Webhook 加周期对账 | 有 | 能自动发现部分漏投，违反此次零轮询要求，不作为隐式兜底 |

选择第一种。沿用单 Host、同一 SQLite 数据库和现有任务并发上限。分发器只登记业务工作，长时间运行的 Agent、Judge、嵌入和 Git 操作在回调结束后执行。签名证明请求正文的来源，执行授权仍取决于已配置仓库、当前标签、分支、已验证提交及人工合并。

```mermaid
flowchart TD
    GH[GitHub] --> In[HTTPS 精确路由与验签]
    In --> DB[(SQLite 事件收件箱)]
    DB --> Ack[提交后返回 202]
    DB --> D[按项目和对象分发]
    D --> I[Issue 当前资格]
    D --> P[PR 与 CI 身份核对]
    D --> S[目标分支最新提交]
    I --> T[已有需求流程与草稿 PR]
    T --> W[等待 PR 事件]
    P --> W
    W -->|已验证合并| C[变更页候选]
    S --> M[清单快照候选]
    C --> J[现有 Judge 准入]
    M --> J
    J -->|通过| K[Wiki 与索引]
    J -->|拒绝或证据不足| R[保留报告或阻塞记录]
```

## 验收边界

- 本地任务、冲突恢复、索引和已经登记的有限重试可以使用本地计时器。每次向 GitHub 发起的请求都必须能追溯到一次投递、人工指令、迁移核对或已有任务的具体阶段。禁止空闲扫描、启动全量扫描和失败后永久探测。
- 同一 Issue 沿用一个任务身份。事件可以重复投递和乱序到达。可重试的是处理过程，最终业务结果按任务、PR 和内容版本去重。保留手动发布与合并权限，不新增自动合并。
- 不能保证服务器未接收的事件自动恢复。GitHub 不自动补发失败投递，见[重投说明](https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/redelivering-webhooks)。正式切换前必须演练停机重投、重复交付及无事件静默三种情况。
- 本次文档不改变当前部署。上线条件、观测证据和回退演练见[验收分计划](../plans/2026-12-22-github-webhooks/03-acceptance.md)。

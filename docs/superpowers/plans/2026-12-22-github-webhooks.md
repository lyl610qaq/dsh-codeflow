# GitHub Webhook 事件驱动实现总计划

2026-12-22 · 已完成[本地实现和目标回归](../../verification/github-webhooks.md)，公网验收及上线未执行 · [设计总览](../specs/2026-12-22-github-webhooks-design.md) · 基线 `b1c2783`

完成条件是所有受支持的 GitHub 来源在事件模式下停止主动扫描，已确认的投递跨重启可恢复，人工合并后变更知识仍经 Judge 和索引，且能够安全切回旧模式。本计划不改变当前服务器或 GitHub 配置。

## 实施顺序

| 顺序 | 交付物 | 进入下一阶段的证据 |
| --- | --- | --- |
| 1 | [存储、签名入口与重试](2026-12-22-github-webhooks/01-intake.md) | 先验签再写入，提交后响应。重复、过载、断电与进程重启可复现 |
| 2 | [业务分发与调度](2026-12-22-github-webhooks/02-workflows.md) | Issue、PR、CI、Push 均有持久化去向，三条定时访问路径已隔离 |
| 3 | [管理、切换与验收](2026-12-22-github-webhooks/03-acceptance.md) | 管理端可核对，跨停机重放、空闲静默、真实任务及回退证据齐全 |

每步先提交能复现缺口的测试，再完成对应实现。阶段 1 和阶段 2 开发期间保持默认行为，未接齐业务消费者前拒绝正式启用事件模式。配置解析、接收、消费和迁移版本共同决定是否满足启用条件。不得在旧版不支持新字段时直接修改生产 profile。

## 工程边界

- 工作目录为 Lylflow 插件根。沿用 TypeScript、Zod、Cordis、Node SQLite 和 Vitest，复用当前 Host 路由、任务库、凭据、隔离执行器和 Judge。无需新增常驻服务。新增文件名为建议，已有文件链接用于定位基线。
- 发布前补齐 `config.example.json`、README、[项目接入说明](../../agent-scope.md)、[公网验收手册](../../verification/public-webhook-desktop-acceptance.md)和对应升级说明。实现前不得用提案替换当前可运行配置。
- 在插件根完成 `pnpm run build`、`pnpm run typecheck`、各阶段指定的行为测试和 `pnpm run check:kb-client`。真实投递使用隔离仓库或受控任务，不能用本地构造的 POST 代替公网验收。记录实际命令、版本和结果，未执行项保持未勾选。

## 交付检查

- [x] 具备可恢复的已确认投递、项目隔离、有限重试与人工重放。
- [x] 本地 Host 无事件下连续跨过测试配置的原有轮询周期，GitHub API 和 Git 远端调用计数均为 0。
- [ ] 旧待合并任务、重复乱序投递、直接 Push 和合并后双事件均满足[业务状态定义](../specs/2026-12-22-github-webhooks-design/02-events.md)。
- [ ] 真实事件通过人工合并、Judge 评测、知识入库、向量索引及下一次需求的检索验证。
- [ ] 签名异常、限流、停机漏投、手动恢复和回退演练均有可复核记录。

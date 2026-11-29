# 升级到 Lylflow 0.2.1

0.2.1 修复后台需求与 Wiki 编译任务没有模型路由的问题。父 agent 现在读取 DSH 默认模型服务，通过 Agent 创建参数的 agentOptions 传入 provider、model 和 reasoningEffort，子 agent 继承该路由。

在 DSH 默认模型设置中选择可用模型。标准 Web、桌面组合已提供 agentDefaultModel；自定义 profile 需要加载 `@deepseek-ai/dsh-agent-default-model`。升级包后重启对应的 Host，再通过队列重试此前因模型缺失阻塞的任务。只更新磁盘包时，已有进程可能仍缓存旧模块。

失败提示包含子会话 ID、终止原因及提供方诊断。不要把未完成的子会话输出当作已验证知识。该版本不改变项目布局或数据库模式版本；0.1.1 升级仍遵循 [0.2.0 迁移指南](../../v0.2.0/dsh-kb/guide.md)。

迁移规划在扫描前登记 planning 记录，清单与进度计数以同一事务提交，取消或异常保留可追踪状态；旧版本留下的无主清单行不会被自动删除。

# dsh-kb 集成验证

验证日期：2026-11-28（Asia/Shanghai）。实现位于独立 `dsh-plugin/lylflow` 仓库；未修改用户的实际 DSH profile，未访问真实 GitHub 写接口。

## 环境与入口

- 开发：Windows，Node 24.22.3，pnpm 12.23.0，本地 DSH 0.2.3-alpha.2 / Cordis 4.2.0-alpha.1。
- 安装版：DSH 0.2.2-rc.5，自带 Node 24.21.0 / Cordis 4.1.0。Electron Node 模式解析实际 app.asar runtime，完成插件挂载与卸载，输出 mounted/disposed 均为 true。
- 具名 `kb-validation` Web profile 使用隔离 DSH_HOME，经安装版 CLI 启动。浏览器实际加载 `dsh-lylflow/client.js`，唯一项目 API 由 Lylflow 提供，未加载上游 Host。
- 实际 rc.5 的 HTTP handler 没有新版 peer 参数，使用公开 `connection.requestRejection(req)` 保留连接鉴权；新版使用 WebServer 身份交接。两者均校验 loopback 绑定和本地独占部署。

## 已执行检查

`pnpm run typecheck`、`pnpm run build`、`pnpm run check:kb-client` 已通过。补丁源、上游再生 bundle 和只改注册 ID 的 Lylflow Client 在 LF 规范化后逐字节一致。完整套件的最终数量及提交见仓库提交记录和本次交付说明。

离线 A→B 测试经真实 HTTP、Git bare 远端、文件 Wiki、SQLite、DSH AgentLoop、持久 Session、原生 sandbox 与 subprocess 执行，只替换 GitHub、模型和嵌入的外部响应：

1. 管理命令初始化两个仓库的同名文档，当前世代索引后继续。
2. 签名 Issue 重投保持一个需求任务，真实子 agent 使用初始化知识；候选经独立检出验证后创建 PR，首次创建响应丢失可认领已有 PR。
3. 模拟维护者实际推进 bare 远端 main，并重放签名合并事件；正文提交后嵌入失败，SIGKILL Host，再以相同目录重启，最终只有一个逻辑变更页和一条当前向量。
4. 保持开发 checkout 的 main 不动，从第二需求来源提交 B。B 的 worktree 包含 A 合入代码，实际模型输入与持久 Session 含 A 的页面 ID、摘要及合并引用。另一个仓库的拆分 Session 不含 A 的页面或知识。
5. 全链使用 maxStages=1，验证索引后台工作不会被等待索引的需求阶段永久占满。

独立验证测试分别覆盖未跟踪源码导致编译失败、单测失败和提交修复后才发布；前两种情况均为零 PR。其他回归覆盖外部编辑恢复冲突、同项目决议竞争、撤销旧嵌入、同正文恢复的世代变化、迁移新增源文件、junction、未来数据库拒绝、v1 一致性备份、分页、认证、CAS、幂等恢复及取消重新调度竞态。

固定堆测试在 48 MiB JavaScript heap 下打开超过 75 MiB 的历史记录并检索，限制峰值 RSS。此结果不是任意配置下的内存上限保证，部署仍须合理配置记录、页和并发预算。

## 实际界面

安装版 rc.5 提供的 Web profile 已观察到：知识入口、配置项目选择、真实目录和正文、编辑保存、分页历史、历史恢复、项目 schema 编辑保存。测试使用一次性本地素材和固定嵌入响应，没有复制用户项目资料到外部服务。窄窗口布局在源补丁中调整为上下排列，须按最终截图复核。

## 尚需部署验证

- 原生桌面 GUI 的完整交互矩阵；目前分开验证了归档桌面 runtime 和其真实 Web 管理界面。
- 一次性真实 GitHub 仓库、真实模型和嵌入、人工合并后的 A→B 闭环。缺少该部署的凭据及人工合并，不将离线通过计作外部验收完成。
- 真实网络断连、账户权限、依赖准备和项目自身编译环境应在接入时冒烟。

## 实现取舍

上传、反馈、迁移复用既有 Task 和 runner；索引采用持久 outbox，共享阶段预算，不额外建立 WikiJob 调度器。知识编译保留在 stages 的现有调用中，提交/历史/冲突由单一 provider 统一，不增加仅转发的 compiler/history 服务。验收使用独立 Git 仓库，避免继承开发 checkout 配置。依赖 bundle 规范化 CRLF 后比较，保证 Windows 安装可复现。

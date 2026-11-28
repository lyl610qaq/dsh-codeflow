# dsh-kb 集成验证

验证日期：2026-11-28（Asia/Shanghai）。实现位于独立 `dsh-plugin/lylflow` 仓库；未修改用户的实际 DSH profile，未访问真实 GitHub 写接口。

## 环境与入口

- 开发：Windows，Node 24.22.3，pnpm 12.23.0，本地 DSH 0.2.3-alpha.2 / Cordis 4.2.0-alpha.1。
- 安装版：DSH 0.2.2-rc.5，自带 Node 24.21.0 / Cordis 4.1.0。Electron Node 模式解析实际 app.asar runtime，完成插件挂载与卸载，输出 mounted/disposed 均为 true。
- 具名 `kb-validation` Web profile 使用隔离 DSH_HOME，经安装版 CLI 启动。浏览器实际加载 `dsh-lylflow/client.js`，唯一项目 API 由 Lylflow 提供，未加载上游 Host。
- 实际 rc.5 的 HTTP handler 没有新版 peer 参数，使用公开 `connection.requestRejection(req)` 保留连接鉴权；新版使用 WebServer 身份交接。两者均校验 loopback 绑定和本地独占部署。

## 已执行检查

`pnpm test` 通过 41 个文件、55 项测试；`pnpm run typecheck`、`pnpm run build`、`pnpm run check:kb-client` 通过。补丁源、上游再生 bundle 和只改注册 ID 的 Lylflow Client 在 LF 规范化后逐字节一致。另在独立临时目录执行 frozen-lockfile 安装和客户端校验，通过。

打包产物通过安装版 CLI 安装到全新 `kb-packed-host` profile，仅增加四个包，`pnpm peers check` 无冲突。宿主模块声明为 optional peer，避免 rc.5 的包管理器自动混入开发版 DSH；运行时仍要求注入相应服务。该 profile 经实际 rc.5 启动，在真实浏览器读取并保存项目正文成功。

离线 A→B 测试经真实 HTTP、Git bare 远端、文件 Wiki、SQLite、DSH AgentLoop、持久 Session、原生 sandbox 与 subprocess 执行，只替换 GitHub、模型和嵌入的外部响应：

1. 管理命令初始化两个仓库的同名文档，当前世代索引后继续。
2. 签名 Issue 重投保持一个需求任务，真实子 agent 使用初始化知识；候选经独立检出验证后创建 PR，首次创建响应丢失可认领已有 PR。
3. 模拟维护者实际推进 bare 远端 main，并重放签名合并事件；正文提交后嵌入失败，SIGKILL Host，再以相同目录重启，最终只有一个逻辑变更页和一条当前向量。
4. 保持开发 checkout 的 main 不动，从第二需求来源提交 B。B 的 worktree 包含 A 合入代码，实际模型输入与持久 Session 含 A 的页面 ID、摘要及合并引用。另一个仓库的拆分 Session 不含 A 的页面或知识。
5. 全链使用 maxStages=1，验证索引后台工作不会被等待索引的需求阶段永久占满。

独立验证测试分别覆盖未跟踪源码导致编译失败、单测失败和提交修复后才发布；前两种情况均为零 PR。其他回归覆盖外部编辑恢复冲突、同项目决议竞争、撤销旧嵌入、同正文恢复的世代变化、迁移新增源文件、junction、未来数据库拒绝、v1 一致性备份、分页、认证、CAS、幂等恢复及取消重新调度竞态。

固定堆测试在 48 MiB JavaScript heap 下打开超过 75 MiB 的历史记录并检索，限制峰值 RSS。此结果不是任意配置下的内存上限保证，部署仍须合理配置记录、页和并发预算。

## 实际界面

安装版 rc.5 提供的 Web profile 已观察到：知识入口、配置项目选择、真实目录和正文、编辑保存、分页历史、历史恢复、项目 schema 编辑保存。测试使用一次性本地素材和固定嵌入响应，没有复制用户项目资料到外部服务。窄窗口布局已通过实际截图复核，目录与正文上下排列，正文保持完整宽度。最终 tar 包安装后再次验证了读取和编辑保存。

## 独立审查与修复

整分支审查发现一项严重问题及六项重要问题，均以失败回归复现后修复：删除意图与回收站快照原子提交；中断恢复重建外部正文的目录状态；关闭时取消并等待迁移命令；向量扫描批次间让出事件循环；迁移备份、复制和核验按文件数/字节分批并持久保存各游标；保存期间锁定编辑器草稿并隔离旧实例响应；反馈任务从已采纳的摘要与世代继续，不能认领后来的人工修改。修复后完整套件 55/55。

遗留次要项：规划中断后可能保留没有 run 记录引用的迁移清单行，重复中断会积累元数据。其不删除正文或自动执行迁移；暂未实现该类清单的回收。

## 尚需部署验证

- 原生桌面 GUI 的完整交互矩阵；目前分开验证了归档桌面 runtime 和其真实 Web 管理界面。
- 一次性真实 GitHub 仓库、真实模型和嵌入、人工合并后的 A→B 闭环。缺少该部署的凭据及人工合并，不将离线通过计作外部验收完成。
- 真实网络断连、账户权限、依赖准备和项目自身编译环境应在接入时冒烟。

## 实现取舍

上传、反馈、迁移复用既有 Task 和 runner；索引采用持久 outbox，共享阶段预算，不额外建立 WikiJob 调度器。知识编译保留在 stages 的现有调用中，提交/历史/冲突由单一 provider 统一，不增加仅转发的 compiler/history 服务。验收使用独立 Git 仓库，避免继承开发 checkout 配置。依赖 bundle 规范化 CRLF 后比较，保证 Windows 安装可复现。

迁移期间必须停止外部写入。每个文件核对摘要后保存核验检查点，切换前重枚举清单并核对大小和修改时间；末次元数据检查不能发现刻意保留大小与时间戳的外部改写。单个文件超过批次字节预算时独占该批、以有界缓冲流式处理。该设计避免每个阶段重复整库哈希，代价是迁移依赖停写约定。

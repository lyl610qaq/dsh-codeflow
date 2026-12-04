# 功能闭环检测

检测日期：2026-11-30（Asia/Shanghai）。版本 0.2.1，提交 `84fa841633b034c762b16ec31b6eb1036f60b25e`；已核对 GitHub `lyl610qaq/dsh-codeflow` 的 main 与本地一致。

结论：本地集成闭环通过，真实模型的知识编译与读取通过；当前桌面部署仍缺运行配置和外部凭据，真实平台投递、PR、人工合并及后续需求召回的完整外部闭环尚未完成验收。

## 检测矩阵

| 环节 | 本轮结果 | 证据与范围 |
| --- | --- | --- |
| 签名需求监听、去重、来源扩展 | 通过本地集成 | 真实 HTTP 和持久 SQLite；重复投递不新增任务，第二来源使用正式注册入口；GitHub 事件来自测试响应 |
| 拆分、实现与状态流转 | 通过本地集成 | 真实 DSH AgentLoop、子会话、sandbox 和 subprocess；模型响应与提交工具由 fixture 提供 |
| 代码结构与编码约定 | 通过回归 | 有范围和字节预算的仓库读取、路径逃逸拒绝、带引用的约定上下文；不能由这些测试推断任意真实模型输出都符合所有风格要求 |
| 编译与单测门禁 | 通过 | 未跟踪源码导致独立检出编译失败、单测失败时发布调用均为零；提交完整源码并重新检查后才允许草稿 PR |
| PR 身份与发布恢复 | 通过本地集成 | SHA 与检查配置变动使旧证据失效，丢失创建响应后认领已有 PR；GitHub API 为本地 fixture |
| 合并后 Wiki、向量与崩溃恢复 | 通过本地集成 | 合并事件重投、嵌入失败、SIGKILL 和同目录重启后只有一张逻辑变更页和一条当前向量 |
| 下一需求复用知识与最新代码 | 通过本地集成 | B 从包含 A 合并提交的基线创建 worktree，模型输入和持久 Session 含 A 的页面 ID、摘要和合并引用；其他项目不含 A。B 在拆分后按 fixture 设计等待澄清，此项没有验证 B 再次完成交付 |
| 真实模型与 Wiki API | 通过混合服务冒烟 | 实际 rc.5 Host、真实账户模型、真实测试仓库；嵌入是本地固定响应 |
| 真实 GitHub PR、人工合并与真实嵌入 | 阻塞 | 当前没有可用的 GitHub API 写凭据或真实嵌入配置，未创建测试 Issue、PR 或执行合并 |
| 当前桌面 profile | 配置不完整 | 插件已链接 0.2.1，但 profile patch 未覆盖 lylflow 参数；包内 config 为空，配置校验拒绝 |

## 本轮执行结果

- `pnpm test`：构建成功，43 个文件、58 项测试通过，零失败。
- `pnpm run typecheck`：通过。
- `pnpm run check:kb-client`：补丁源码、上游再生 bundle 和 Lylflow bundle 一致。
- 实际安装版归档 runtime：Node 24.21.0、DSH 0.2.2-rc.5，mounted/disposed 均为 true。
- 隔离 headless profile 使用当前桌面选择的 `deepseek-account / deepseek-flash / high`，响应 `LYLFLOW_CLOSED_LOOP_MODEL_OK`。
- 测试仓库当前 main 为 `7516081f25811f32671e0939d2bfff20d0a5dd25`；其 `npm run build`、`npm test` 通过，单测 1/1。

测试输出保存在本机忽略目录 `.execution/dsh-kb/closed-loop-2026-11-30.log`，不包含真实服务密钥。源码没有修改。

## 真实模型编译与持久化证据

隔离 `kb-live-backend` profile 使用已安装的 0.2.1 包。本轮初始化任务 `5785a997-ce3a-4c9b-9aad-c43bc1018606` 达到 completed，固定的 importCommit 与远端 main 相同；已有素材命中编译缓存，因此不把该初始化计作新的模型调用。

随后上传仅包含公开测试项目事实的新 Markdown，任务 `dd7f381f94dc2c8bd1173ad583690f2e81d168d7152746d851f784afc0e3bb9c` 达到 completed。持久子会话 `3c45587b-dde9-4c16-946d-8435ea6c2b55` 记录 3 个模型步骤、5 次工具调用和 completed 结束。

页面 ID 为 `projects/repo-1475550325/sources/cfcb7db1163ec3670f740d4070f8a02e649a1e3c4407808c714ded3e58273680`，摘要为 `67e2c0f2f48e22dd8ee2089cfda092b4fe41d26cb170af03262317cb01a617b7`，世代为 1。SQLite 向量的摘要与世代均匹配，模型名为 fixture；这证明该持久化链路工作，不能作为真实嵌入质量或语义召回验收。

同一实际 Host 的 API 验证：未认证请求返回 401；认证后的正文读取返回 200，包含 ESM 约定；跨项目请求返回 403；分页搜索经过两页找到上述新页面；重复上传原始相同字节返回原任务 ID，没有新增编译任务。摘要结果保存在本机 `.execution/dsh-kb/api-evidence-2026-11-30.json`。

## 外部闭环的阻塞项

1. `C:/Users/13211/.dsh/profiles/desktop/cordis.patch.yml` 中没有 lylflow 配置覆盖。插件 bundle 的空对象缺少 dataRoot、wikiRoot、repositories、operatorSessionIds、webhook、github、embedding、limits、agentPreset 和 implementationTools，ConfigSchema 校验失败。需先填入完整配置，而不是只把包加入 bundles。
2. 当前 DSH 凭据仅发现账户平台和浏览器会话记录。Git credential helper 无非交互 GitHub 凭据，检查的 GitHub/嵌入环境变量也未配置。SSH 可以读取和推送 Git，不提供 GitHub REST 创建 PR 的身份。
3. 需要嵌入凭据引用及 URL、模型、维度。本轮固定向量仅用于流程验证。

配置齐备后，在用户指定的一次性测试仓库验收真实签名事件投递、草稿 PR、维护者人工合并、知识更新和下一需求召回。原生桌面完整交互矩阵仍遵循用户此前选择，暂停前台操作。

本轮新启动的后台 CLI 服务已通过 Ctrl+C 停止。此前因自动审批拒绝清理而保留的隔离桌面实例及凭据副本，本轮未尝试删除；用户原始桌面配置与凭据文件未修改。

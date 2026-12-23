# GitHub Webhook 服务器验收记录

2026-12-22 至 23 日，插件构建 `1bd4b90`，Linux 单 Host，DSH `0.2.3-alpha.4`。目标仓库为 [agent-scope](https://github.com/lyl610qaq/agent-scope)。以下 GUID 均由服务器验收脚本生成，不能作为 GitHub 公网投递凭证。

## 部署与任务

停止旧 Host 后保存程序、配置、数据和 Wiki，启动新版后 SQLite 从 v5 升至 v6，保留 v5 自动副本。`PRAGMA quick_check` 返回 `ok`。验收期间启用 `github.triggerMode: webhook` 并关闭 IssueWatch，认证管理接口确认模式。

| 事件 | 验收结果 |
| --- | --- |
| 签名检查 | 无效签名返回 401，有效 ping 返回 204 |
| PR #3 | 读取 GitHub 最新 PR 后签名发送 `synchronize`，GUID 为 `5f0930f2-1140-405f-b8fe-81af83ae810e`。首次 202，原样重投 200，同键不同内容 409，仅一条记录 |
| [Issue #6](https://github.com/lyl610qaq/agent-scope/issues/6) | 在 GitHub 创建带 `dsh:implement` 的需求，读取该 Issue 后在服务器签名发送 `labeled`。GUID 为 `a13a2c31-7036-49e6-be63-58f9aaf676fa`。接收于 UTC 13:48:08，首次 202，重复 200，766 毫秒后移交任务 `2ce61b73d4cb6656664c6bb1499164e969524370cf87484cb4f16b938a4d16e0`。重启后记录仍在 |
| PR #5 | 通过已认证管理接口定向核对，既有 PR 均处于待合并状态 |
| Push | 用 GitHub 当前 main 的 SHA `0f00be2` 签名投递。首次远程核对超时，第二次确认快照已是目标版本，记录为 `ignored`。页面和向量均为 60 条 |

## 真实任务结果

任务经过规划、实现和 Host 提交。候选 `1b808cae9493d800b0149d5ba3dea778bab78b04` 仅更新 `docs/knowledge/README.md`。在 `agent-scope/main` 基线上，编译通过，三轮验证均在 `QuestionReviewExecutorTest.propagatesAndRestoresContextsOnReusableWorker` 报错。最后一轮共 682 项，1 项错误、2 项跳过。任务停在 `blocked`，保留候选和检出，未发布 PR。

另将候选导出到隔离目录，仅叠加 [PR #5 的并发修复](https://github.com/lyl610qaq/agent-scope/commit/3095cf7269fc31b1f2fe810e2126d872bdb35898)，未带入前端改动。离线 Maven 打包通过，685 项测试中 683 项通过、2 项跳过。该结果仅适用于组合后的代码，不能替代候选自身的检查。目标仓库的主分支及既有 PR 保持不变。

## Linux 部署差异

1. 该版本的 DSH 工作树服务在 Linux 自动加载 `sandbox-policy-git`，为关联检出授予共享 Git 目录写权限。Lylflow 拒绝启动具有额外可写目录的子 Agent。验收服务器为专用 Host 单独安装了受限工作树提供者，未修改上游依赖或放宽沙箱检查。
2. 复现时，核对 `@deepseek-ai/dsh-experimental-worktree@0.2.3-alpha.4` 的发行文件 `lib/index.js`，SHA-256 为 `71a929deacfed6ff218db4183a7106c0bd68bc6af09a41443da064224c52395b`。复制该文件与 LICENSE 到独立 ESM 包 `lylflow-host-worktrees`，复用原依赖，去掉该副本中 `sandboxPolicyGit` 的导入和 `await this.ctx.plugin(sandboxPolicyGit)` 注册。插件部署目录的 `cordis.yml` 将 `lylflow-worktrees` 的 `name` 指向这个包。核对规划和实现会话的 `additionalWritableRoots` 均为空。重新安装插件时需要保留这项部署配置。其他版本需重新检查实现。
3. Git 拉取时遇到 TLS 中断及连接超时。任务使用 HTTP/1.1、本地同一提交对象缓存和临时 SSH 转发，仍由 Git 通过 HTTPS 核对远端 main。验收结束后关闭转发，服务使用独立的 GitHub 连通性检查选择可用地址。

## 公网与回退

回环 HTTPS 代理使用仅供测试的证书，客户端显式信任该证书。管理路径返回 404，Webhook GET 返回 405，错误签名及有效 ping 分别返回 401 和 204。测试代理已关闭。

公网证书机构连接 TCP 80 两次超时，GitHub 仓库 Webhooks 接口返回 403。未能登记公网入口，暂未覆盖 GitHub 真实投递、停机重投、生产静默窗口、合并后的 Judge 和 Wiki 写入。保留新版程序和 SQLite v6，切回 `legacy`。12 月 23 日 UTC 14:55:33，Issue 扫描成功，失败计数为 0，两个既有 PR 恢复等待，Issue #6 仍只有一条任务。恢复公网入口和权限后，按[升级指南](../upgrade-guide/github-webhooks/guide.md)切换，另行记录 GitHub 投递 GUID 和任务结果。

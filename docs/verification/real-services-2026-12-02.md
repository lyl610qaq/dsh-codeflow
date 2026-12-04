# 真实服务联调记录

日期：2026-12-02（Asia/Shanghai）。插件 0.2.1，源码提交 `84fa841`。本轮使用安装版 DSH 0.2.2-rc.5 的后台具名 profile `lylflow-live-validation`，独立业务数据目录，读取当前 DSH 凭据引用，没有复制密钥。随后修正该 profile 与桌面 profile 的测试仓库检查命令，修改前分别保留备份。

当前结论：需求 A 经真实模型实现、独立检查、草稿 PR 和维护者人工合并后，完成 Wiki 回写及真实硅基流动索引；第二来源的需求 B 在实际模型输入和持久 Session 中使用了 A 的知识，并从包含 A 的代码基线开始。公网 Webhook 递送和原生桌面完整交互矩阵仍未验收。业务数据位于隔离验收 profile，不表示桌面 profile 的正式知识目录已经导入这些测试数据。

## 已验证

- 硅基流动 `Qwen/Qwen3-Embedding-0.6B` 实际调用通过，返回 1024 个有限数值且非零。
- GitHub `lyl610qaq/test-dsh` 仓库信息、Issue 列表和 PR 列表读取通过。读取响应中的仓库角色不等同于细粒度令牌授予了所有写权限。
- 实际 Host 使用当前桌面选择的真实账户模型完成 Wiki 初始化，任务 `3ddcbe51-ace4-40de-b7fb-b176c1c084cc` 状态为 completed，固定远端提交 `7516081f25811f32671e0939d2bfff20d0a5dd25`。
- 持久子会话 `397eae9f-f15d-43fe-8d66-18fb31ee5e14` 记录 3 个模型步骤、6 次工具调用及 completed 结束。
- 文件 Wiki 与 SQLite 向量摘要、世代一致，实际向量模型和维度匹配新配置。
- 停止后台 Host 并取得数据根锁后，通过插件的 WikiIndex.search 和真实硅基流动查询向量召回上述页面。另一仓库查询返回零结果。这是持久化与检索连通验收，不是检索质量基准。

页面 ID：`projects/repo-1475550325/sources/b335630551682c19a781afebcf4d07bf978fb1f8ac04c6bf87428ed5106870f5`；摘要：`ecec3188fa885f98ad64b6bcaa321f1d5f3251a2bcf9d1734b78e0fc69e8e9d1`；世代：1。

## 真实需求、实现与草稿 PR

初次创建 Issue 返回 HTTP 403。用户更新仓库选择与权限后，实际创建 [Issue #1](https://github.com/lyl610qaq/test-dsh/issues/1) 成功：让 increment 支持可选 step，保持默认行为，覆盖正数、零和负数步长，并更新 README。

通过真实 Issue 数据构造本地签名投递，同一 delivery 重投两次均返回 202，任务 ID 保持 `8c9c8e8d84f2bf0a9e4f2b3e00d6b34ab1551d87c010063335e85d6d1199d7f4`。真实模型读取初始化 Wiki，拆分后在独立 worktree 实现并提交。PR 仅修改 README.md、src/counter.js 和 test/counter.test.js，未修改依赖或项目脚本。

Host 在候选提交的独立检出中检查通过后，自动推送分支并创建 [草稿 PR #2](https://github.com/lyl610qaq/test-dsh/pull/2)。任务状态为 awaiting_merge；候选提交 `7f2080611ff0e61e5cdef2f81bb26b1f7c65dc06` 与 GitHub PR head 完全相同，检查配置摘要为 `789ce880cc820723ec940b9eb1349f27ead447722bab5d65c07cdf299a85d2e7`。Host 编译通过，单测 5/5，零失败、零跳过。另从真实远端全新克隆并 detached 检出相同 SHA，原始 `npm run build`、`npm test` 也通过，测试仍为 5/5，工作目录干净。

本轮实际验证了 Issue 写入和 PR 写入权限。分支推送走已配置 SSH，未因此宣称 HTTPS Token 的 Git 写权限已被实测。

### Windows 检查命令

首次 Host 编译报 Win32 2，原因是受限进程不能直接执行 npm 脚本入口。检查改为显式的 `C:/computerSoftware/node/node.exe` 与 npm-cli.js 后，编译通过。随后 Node 测试 runner 派生子进程报 spawn EPERM；针对该单文件测试仓库，将 Host 单测命令配置为 `node --test --test-isolation=none test/*.test.js`，在同一沙箱进程执行相同断言。没有停用沙箱、删除测试或修改项目的 npm 脚本。

这些失败均阻止了 PR；只有配置修正后的最终提交检查通过才发布。此配置只适用于当前测试项目，不保证依赖跨进程隔离或 subprocess 的其他测试仓库可以采用同一方式。任务 error 字段仍保留早先失败诊断，当前通过结果位于 evidence.verification，不能将旧诊断视为最新检查结论。

## 人工合并后的知识回写

用户确认合并后，已从 GitHub 核实 PR #2 的 merged=true、state=closed，head 仍为通过独立检查的 `7f2080611ff0e61e5cdef2f81bb26b1f7c65dc06`。实际合并提交为 `522a39ed1ca1e035b6aeb0419ab4ae50382cccaa`。重启后台 Host 后，持久 awaiting_merge 任务通过权威 PR 查询继续，最终状态为 completed，没有人工写入任务完成状态。

合并证据归档包含 merge SHA、已验证 head、编译与单测结果。真实知识编译子会话 `1dfb8892-f05e-430a-9a22-e379694a9c96` 记录 5 个模型步骤、9 次工具调用及 completed 结束。

验收 Wiki 中只有一张逻辑变更页：`projects/repo-1475550325/changes/8c9c8e8d84f2bf0a9e4f2b3e00d6b34ab1551d87c010063335e85d6d1199d7f4`。页面摘要 `7df8f5423b5c2bd50156e80e124bde0306e672c7f3b1c2edf2f4539f45948f90`，世代 1；正文包含合并引用，SQLite 向量摘要和世代均匹配，模型 `Qwen/Qwen3-Embedding-0.6B`，维度 1024。停止 Host、重新取得数据根锁并重新打开持久化数据后，真实查询向量可召回此页面；未配置的其他仓库查询返回零结果。

## 第二来源的下一需求召回

创建 [Issue #3](https://github.com/lyl610qaq/test-dsh/issues/3) 作为只读后续需求 B，在隔离 profile 增加同库第二来源 `acceptance-second`。临时测试适配器使用公开 registerSource/submit API 注册与投递，不是新增正式需求平台实现。首次投递为 accepted，重复投递为 duplicate，任务 ID 均为 `fd306bca84daa913c29a67552ce9b386a96a6023a029b80f6f558cbf869a2cd7`。

B 的 worktree 基线与 HEAD 均为 A 的实际合并提交，源码包含 `increment(value, step = 1)`，测试包含零步长用例。开发 checkout 的 main 仍停留在旧提交 `7516081f25811f32671e0939d2bfff20d0a5dd25`；因此结果没有依赖人为更新本地 main。

B 的真实模型输入 user/message 与持久子会话 `c52bc286-a8ac-4fca-9b6b-25f71a4df9bd` 同时包含 A 的页面 ID、当前摘要和 merge SHA。该会话记录 2 个模型步骤，调用 read_code_structure、read_coding_conventions 和 structured_output，最终 completed。

B 的测试需求明确要求先澄清增量批处理对非数字元素的处理策略，因此业务任务按预期停在 blocked/resumeAt=planning，模型询问拒绝还是转换以及具体转换规则，没有实现提交或新增 PR。这个用例验证下一需求使用最新代码与合并知识，以及澄清门禁；没有验证 B 再次完成整条交付。

## 运行状态与剩余范围

GitHub 到本机监听器的公网事件递送尚未配置。A 的入口是对真实 Issue 的本地签名重放，合并由真实 PR 轮询确认；第二来源为临时测试适配器，不能据此宣称任意需求平台已完成接入。原生桌面完整交互矩阵仍按用户选择暂停。

后台服务已通过 Ctrl+C 停止，根锁已释放并通过重新打开校验。隔离 profile、业务数据和 worktree 保留供复查；没有修改插件源码或代替用户合并。最终脱敏证据保存在本机忽略目录 `.execution/dsh-kb/external-closed-loop-final.json`，另有 external-A-pr-evidence.json、external-A-merged-knowledge.json、external-B-context-evidence.json 和 external-B-clarification.json。

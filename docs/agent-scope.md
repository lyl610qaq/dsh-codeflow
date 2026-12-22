# agent-scope 接入

使用 [GitHub 事件模式](upgrade-guide/github-webhooks/guide.md)时，确认已订阅 Issues、Pull requests、Push 及所需的 Check suites。首次切换在授权 Session 执行 `/lylflow cutover 1241265782`，按页继续到 done，再用 `/lylflow watch-status 1241265782` 和 Knowledge 的 GitHub 事件页核对存量任务。下文按周期扫描的设置仅适用于 legacy。

目标仓库为 `lyl610qaq/agent-scope`（ID `1241265782`），分支 `main`。本实现的代码与接入材料分别位于 Lylflow 和 agent-scope 的 `codex/agent-scope-wiki-issues` 分支。

仓库配置使用 `sourceId=github-agent-scope`、`projectId=1241265782`、`repoId=1241265782`。`github.sourceIds` 必须包含同一 sourceId。配置 `knowledgeManifest=docs/knowledge/manifest.json` 前先将清单合并进目标 main；没有根 README，因此 `documents` 显式设置为 `docs/user-management-api.md` 和 `docs/operations/interview-question-review-acceptance.md`。

Windows 检查 argv 使用固定部署文本：

```json
{
  "compile": ["pwsh", "-NoProfile", "-NonInteractive", "-Command", "& .\\mvnw.cmd -B -DskipTests package; exit $LASTEXITCODE"],
  "unit": ["pwsh", "-NoProfile", "-NonInteractive", "-Command", "& .\\mvnw.cmd -B test; exit $LASTEXITCODE"],
  "timeoutMs": 600000,
  "outputBytes": 1048576,
  "graceMs": 5000
}
```

Host 环境需有可用 JDK，当前本机使用 `C:/computerSoftware/jdk21`。检查只在候选固定提交的独立检出中执行；不能复制原工作区的未提交配置或 SQL 作为 main 的一部分。

在 GitHub 的 Issues → Labels 创建 `dsh:implement`，再在目标 Issue 右侧 Labels 应用。`github.issueWatch.enabled` 默认 false；启用后首次扫描会接入已有开放带标签的 Issue。移除标签只影响后续接入，已有任务需显式取消；不自动合并 PR。

离线评分入口：`node --experimental-strip-types scripts/evaluate-wiki.ts observations.jsonl`。每条记录的字段见 `src/wiki/evaluation.ts` 的 `EvaluationInput`；内容支持性和需求断言由独立标注者提供，评分器只计算指标。缺失证据不生成完整总分。

本页不包含凭据值。启用前应确认安装的是本分支构建产物，并在宿主 profile 中配置仓库、凭据引用和 operator session。生产监听健康与真实模型验收分别记录，不能从单元测试结果推断已部署。

验证记录：最终插件回归 52 个文件、104 项通过；构建、类型检查通过。目标项目 Maven 全量 682 项，2 项既有集成测试跳过。真实 GitHub 只读扫描成功，未派发实现任务。部署状态与限制见目标工作树的 `docs/operations/wiki-issue-acceptance.md`。

当前源码宿主兼容范围包括 DSH `0.2.3-alpha.3` 与 Cordis `4.2.0-alpha.2`。CLI 常驻部署使用独立 `agent-scope-watch` profile；`desktop` profile 由 Electron 管理。

Windows linked-worktree 候选提交由 Host 记录，模型只编辑和返回总结。Host 核对所属仓库、已登记 Git 管理目录和分支，禁用 hooks 与签名，拒绝会执行脚本的 clean/process filters；编译和测试仍在既有沙箱中独立运行。无需向模型授予原仓库 `.git` 的写权限。

实际部署应把 `pwsh` 解析为已安装可执行文件的绝对路径。Windows 沙箱内运行 Mockito inline 测试时，向 Surefire 的 `argLine` 提供对应依赖版本的 `-javaagent:<mockito-core.jar>`，避免动态挂载受限；不要关闭产品沙箱或跳过测试。当前部署解析的 Mockito 版本为 `5.20.0`。

任务进度入口为知识库中的 Distill（蒸馏队列）。Host 队列响应提供兼容客户端的 `rel` 展示引用；客户端也支持旧 Host 的 `name` / `id` 引用，以便运行中升级后刷新页面仍可打开队列。任务阶段在卡片中显示，PR 生成后显示 `awaiting_merge`。

# agent-scope 接入

目标仓库为 `lyl610qaq/agent-scope`（ID `1241265782`），分支 `main`。本实现的代码与接入材料分别位于 Lylflow 和 agent-scope 的 `codex/agent-scope-wiki-issues` 分支。

仓库配置使用 `sourceId=github-agent-scope`、`projectId=1241265782`、`repoId=1241265782`。`github.sourceIds` 必须包含同一 sourceId。配置 `knowledgeManifest=docs/knowledge/manifest.json` 前先将清单合并进目标 main；没有根 README，因此 `documents` 显式设置为 `docs/user-management-api.md` 和 `docs/operations/interview-question-review-acceptance.md`。

Windows 检查 argv 使用固定部署文本：

```json
{
  "compile": ["C:/Windows/System32/cmd.exe", "/d", "/c", "mvnw.cmd -B -DskipTests package"],
  "unit": ["C:/Windows/System32/cmd.exe", "/d", "/c", "mvnw.cmd -B test"],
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

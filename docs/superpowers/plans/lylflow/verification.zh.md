---
description: "现有交付、Wiki 行为及拟新增评测的定向检查与证据要求。"
---

# Lylflow 验证与验收

[English](verification.md) | 中文

## 概要

以下命令在已安装依赖且构建产物可用的插件仓库执行，按变更行为选择对应组。集成 fixture 使用自己的临时 Git 仓库、SQLite 和 Session。[实现总览](../2026-11-27-lylflow.zh.md)

## 目录

- [需求交付](#delivery)
- [Wiki 持久化](#wiki)
- [集成与真实服务验收](#integration)
- [评测完成条件](#evaluation)
- [交付证据](#handoff)

<a id="delivery"></a>

## 需求交付

```powershell
pnpm exec vitest run tests/intake.spec.ts tests/github-webhook.spec.ts tests/runner.spec.ts tests/pre-pr-checks.spec.ts tests/publication-recovery.spec.ts tests/merge-evidence.spec.ts
```

预期所选测试全部通过。根据来源标识、签名接收、阶段持久化、候选独立验收、PR 去重和完整合并证据定位失败。检查失败必须保留诊断并阻止发布。实现归属见[需求交付](requirement-delivery.zh.md#modules)。

<a id="wiki"></a>

## Wiki 持久化

```powershell
pnpm exec vitest run tests/wiki-init.spec.ts tests/wiki-recovery.spec.ts tests/wiki-conflicts.spec.ts tests/wiki-index-generation.spec.ts tests/wiki-migration.spec.ts tests/vector-index.spec.ts tests/kb-access.spec.ts
```

预期导入任务标识、中断写入恢复、冲突保留、过期嵌入拒绝、迁移、仓库隔离和管理鉴权测试通过。同时核对持久化页面摘要、世代和返回结果。修改客户端补丁时，另运行 `pnpm run check:kb-client` 校验客户端产物可复现性。

<a id="integration"></a>

## 集成与真实服务验收

```powershell
pnpm exec vitest run tests/requirement-wiki-loop.spec.ts tests/default-model-route.spec.ts
```

A→B 用例须在重投时保留唯一任务、恢复中断发布、在 Wiki 回写后 Host 崩溃时恢复，并让 B 的代码和持久模型输入同时包含 A 的合并改动与当前 Wiki 修订。默认模型用例检查后台父子 agent 使用的模型路由。

插件工作区中的 `docs/verification/real-services-2026-12-02.md` 记录了真实模型、独立验收、维护者人工合并 PR、真实嵌入及 B 按预期澄清的结果。Issue 入口使用本地签名重放。公网 Webhook 投递和原生桌面完整交互矩阵各自需要证据，剩余用例按插件工作区的 `docs/verification/public-webhook-desktop-acceptance.md` 执行。[既有插件验证记录](https://github.com/lyl610qaq/dsh-codeflow/blob/main/docs/verification/dsh-kb.md)

<a id="evaluation"></a>

## 评测完成条件

拟新增评测器在以下条件满足时完成：记录校验拒绝不兼容配对，评分 fixture 得出[评测方案](knowledge-evaluation.zh.md#tasks)中的预期数值，且一次配对 Host 运行记录了预期的输入差异。计划中的测试文件创建后执行以下命令。

```powershell
pnpm exec vitest run tests/knowledge-quality.spec.ts
```

结果报告包含样本量、重复次数、模型及提示参数、基线提交和 Wiki 摘要、各维度数值、不可用指标、失败情况、配对改善与退化。输入清单及证据路径随报告保存，便于复核分数。声称知识复用有实测提升前，检查留出样本的报告。

<a id="handoff"></a>

## 交付证据

- 记录实际执行的命令、退出结果和插件及运行时版本。保留已有验收记录，说明每次新增运行覆盖的行为。
- 源码变更后执行插件构建和类型检查，客户端依赖补丁变更后执行可复现检查。输入仍有效时复用已通过的证据。
- 配置、持久数据或操作流程变更时，同步设计、对应实现分文档与插件 README。对外可见的破坏性变更新增升级指南。

---
description: "Lylflow 已实现的来源接收、任务执行、独立验收和 GitHub 交付。"
---

# 需求交付实现

[English](requirement-delivery.md) | 中文

## 概要

本篇沿一次签名投递说明需求如何形成已验收的候选提交，再到已合并的 PR。合并阶段提供[Wiki 持久化](wiki-storage.zh.md)所需的证据。[实现总览](../2026-11-27-lylflow.zh.md)

## 目录

- [模块职责](#modules)
- [接收与标识](#intake)
- [执行与验收](#execution)
- [发布与恢复](#recovery)

<a id="modules"></a>

## 模块职责

| 文件 | 职责 |
| --- | --- |
| `src/index.ts`, `src/config.ts` | 注册 Webhook 和管理命令，组合服务并校验部署配置。 |
| `src/intake.ts`, `src/ids.ts`, `src/store.ts`, `src/sqlite-store.ts` | 校验提交、派生任务 ID，在事务中持久化投递和任务。 |
| `src/runner.ts`, `src/stages.ts` | 领取持久化待办、执行阶段并按任务修订保存结果。 |
| `src/dsh-agents.ts`, `src/worktree-provider.ts`, `src/repository-context.ts` | 准备有日志的子 Session、仓库上下文和任务所属 worktree。 |
| `src/repository-tools.ts`, `src/verify.ts`, `src/subprocess.ts` | 提供仓库工具，并独立执行检查及进程树清理。 |
| `src/github/webhook.ts`, `issue-source.ts`, `delivery.ts`, `transport.ts`, `merge-evidence.ts` | 验签、统一 Issue 输入、发布候选、核对 PR 标识并读取合并文件。本行省略前缀的文件均位于 `src/github/`。 |

<a id="intake"></a>

## 接收与标识

来源注册提供读取最新需求的 `reader`，返回 `submit` 和 `close`。接收层按 `(sourceId, sourceProjectId)` 解析配置映射，并结合外部需求 ID 生成任务标识。同一事务内，`deliveries` 记录来源内唯一的投递标识，`tasks` 仅在任务尚不存在时创建记录。已有任务保留原交付目标。重复提交返回 `duplicate` 和原任务 ID。[接收实现](https://github.com/lyl610qaq/dsh-codeflow/blob/main/src/intake.ts)

HTTP 处理器在读取正文前预留容量，在请求处理结束后释放。只有标签匹配的开放 Issue 进入接收层。Host 根据配置的 GitHub 来源选择该仓库的首条匹配映射。持久化前失败不会留下任务检查点，Webhook 管理员需在服务恢复后重投该事件。

<a id="execution"></a>

## 执行与验收

`createRunner` 按 `queued → planning → implementing → verifying → publishing → awaiting_merge → writing_wiki → indexing → completed` 流转。从 SQLite 领取任务 ID，以 `maxStages` 限制活动阶段数。阶段结果可携带证据进入下一阶段、等待下次轮询、阻塞并记录 `resumeAt`，或取消任务。验收失败可在 `repairLimit` 内返回实现阶段。[调度实现](https://github.com/lyl610qaq/dsh-codeflow/blob/main/src/runner.ts)

`stages.ts` 在调用 `runChild` 前固定已获取的目标提交和任务 worktree。父 agent 使用配置的 preset 和 DSH 默认模型。拆分与实现阶段通过有日志的输入接收需求、仓库上下文和 Wiki 摘录。拆分返回经过校验的计划或澄清问题，实现阶段产出已提交且检出干净的候选。

`verify.ts` 在独立检出中检查候选，执行可选的依赖准备和必需的编译、单测命令。验收记录包含候选提交和检查配置摘要。候选或检查配置变更会使原证据失效。`subprocess.ts` 负责进程终止与清理。退出状态不明时隔离检出目录并阻止自动重试。

<a id="recovery"></a>

## 发布与恢复

`branch-intents` 在推送前保存目标、源分支、已验收 SHA 和检查摘要。`publishDraft` 发布前按目标与源分支查找已有 PR。`verifyPull` 核对仓库 ID、分支、已知的 PR 编号及已验收 head SHA。轮询合并阶段复用这项核对。[GitHub 交付实现](https://github.com/lyl610qaq/dsh-codeflow/blob/main/src/github/delivery.ts)

`readMergeEvidence` 在配置的字节上限内读取完整 PR 文件清单、补丁和合并提交上仍存在的文件正文。缺少补丁或变更超过 100 个文件会阻塞知识回写。核对到 PR 已关闭且未合并时取消任务，此后重开需要人工核对。重试拆分阶段的阻塞任务时，通过已注册的读取器更新原需求。

关闭时先停止来源与命令接收，取消并等待活动阶段结束，再关闭 Wiki 队列、存储和根目录锁。修改后台任务时需同时核对这些资源的使用顺序。相应回归命令见[验证与验收](verification.zh.md#delivery)。

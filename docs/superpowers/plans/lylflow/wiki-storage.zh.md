---
description: "Lylflow 的项目存储、知识编译、可恢复页面更新和向量索引。"
---

# Wiki 持久化实现

[English](wiki-storage.md) | 中文

## 概要

Lylflow 管理 Wiki API、Markdown 文件、修订元数据和索引任务，打过补丁的 dsh-kb 客户端提供管理界面。本篇说明导入文档或合并改动如何经过编译、持久写入和检索。[实现总览](../2026-11-27-lylflow.zh.md)

## 目录

- [模块职责](#modules)
- [布局与来源记录](#layout)
- [编译与修订写入](#writes)
- [索引与检索](#retrieval)
- [迁移与访问](#migration)

<a id="modules"></a>

## 模块职责

本表路径均位于 `src/wiki/`。

| 文件 | 职责 |
| --- | --- |
| `layout.ts`, `project.ts`, `root-lock.ts` | 解析项目路径、归档不可变输入、读取规则和锁定数据根。 |
| `init.ts`, `kb-tasks.ts`, `migration.ts` | 登记初始化、上传、反馈和迁移任务。 |
| `provider.ts`, `write-queue.ts` | 串行化项目写入、保存意图与历史、恢复中断写入并处理冲突。 |
| `kb-api.ts`, `kb-access.ts`, `kb-protocol.ts`, `operations.ts` | 实现客户端协议、连接鉴权、请求限制和受管理操作。 |
| `embedding.ts`, `vector-index.ts`, `index-jobs.ts` | 请求嵌入、排序仓库向量并重试持久索引任务。 |

<a id="layout"></a>

## 布局与来源记录

```text
<dataRoot>/lylflow.sqlite
<wikiRoot>/projects/repo-<id>/
  schema.md
  purpose.md
  raw/
    repository/<commit>/<path>
    requirements/<task>/<revision-digest>.json
    merges/<pr>/<merge>/evidence.json
    rules/<digest>.md
    uploads/<digest>/<name>
    feedback/<digest>.md
  wiki/
    sources/
    components/
    concepts/
    decisions/
    changes/
  conflicts/
```

`project.ts` 以独占创建方式归档输入，重复归档仅在字节一致时通过。它补齐缺失的默认规则并保留现有规则文件。`layout.ts` 解析仓库内路径并检查已有路径组件。SQLite 保存任务、页面元数据、历史、操作 ID、待提交写入和向量。[存储实现](https://github.com/lyl610qaq/dsh-codeflow/blob/main/src/wiki/project.ts)

<a id="writes"></a>

## 编译与修订写入

初始化固定远端提交并通过 Git 读取配置的 Markdown。`src/stages.ts` 将每份来源编译为以路径摘要标识的页面，将合并证据编译为以任务 ID 标识的页面，写入前保存编译输入摘要和候选。候选复用要求来源和规则相同，已完成的缓存写入还要求当前页面摘要一致。

上传和反馈经 `WikiTasks` 进入 `writing_wiki`，携带已归档来源的摘要和稳定操作 ID。反馈还记录目标页面及预期摘要。编译先核对该修订和页面保存的来源证据，再生成候选。目标已变更或来源证据缺失时，任务阻塞。

`Wiki.writeIfRevision` 在项目写队列中执行，校验操作 ID、预期摘要、字节上限和项目内链接。成功写入先在 SQLite 保存待提交元数据、预期正文和历史，再提交文件，最后完成元数据更新并登记索引。恢复时将持久化意图与文件核对，出现冲突时保留相关内容。[页面提供方](https://github.com/lyl610qaq/dsh-codeflow/blob/main/src/wiki/provider.ts)

`exclusiveWiki: true` 时可替换匹配的修订，删除页面会进入回收站并使向量失效。外部编辑模式将已有页的替换内容保存为候选，操作者在外部保存选定的全文后确认当前摘要。该模式的删除由文件系统操作者完成。Git 源文档删除或改名后，原 Wiki 页保留，直至显式清理。

<a id="retrieval"></a>

## 索引与检索

`IndexJobs` 对照页面目录修订与向量，将缺失工作持久化到 `wiki-index`。每项任务记录仓库、页面 ID、摘要和世代。`WikiIndex.index` 对已保存正文请求嵌入，提交前检查当前摘要、世代、模型和待提交状态。迟到结果无法替换较新的世代。失败任务保留错误和下次重试时间。

`WikiIndex.search` 对查询生成向量，分批扫描当前仓库的向量记录。按余弦得分保留最多 `topK` 项后，重新读取页面并核对摘要，在上下文字节预算内返回摘录。评分和排序的单位为整页。知识质量评测采用[评测分文档](knowledge-evaluation.zh.md)中的独立方案。

<a id="migration"></a>

## 迁移与访问

`ProjectCatalog` 按仓库记录 v1、v2 布局。v1 或正在迁移的项目保持只读。`Migration` 生成显式复制清单、备份数据、核对复制内容，通过后切换项目布局。操作者按插件升级指南执行应用迁移与回退。[升级指南](https://github.com/lyl610qaq/dsh-codeflow/blob/main/docs/upgrade-guide/v0.2.0/dsh-kb/guide.md)

管理请求要求受支持的本地所有者部署和已认证的 DSH 连接。命令注册另行检查配置的管理员 Session ID。`root-lock.ts` 在使用方关闭前持续持有两个根目录的锁。相应回归命令见[验证与验收](verification.zh.md#wiki)。

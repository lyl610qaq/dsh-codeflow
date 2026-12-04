---
description: "Project storage, compilation, recoverable page updates, and vector indexing in Lylflow."
---

# Wiki persistence implementation

English | [中文](wiki-storage.zh.md)

## Summary

Lylflow owns the Wiki API, Markdown files, revision metadata, and index jobs. The patched dsh-kb client provides the management interface. This chapter follows an imported document or merged change through compilation, durable write, and retrieval. [Implementation overview](../2026-11-27-lylflow.md)

## Contents

- [Module ownership](#modules)
- [Layout and source records](#layout)
- [Compilation and revision writes](#writes)
- [Indexing and retrieval](#retrieval)
- [Migration and access](#migration)

<a id="modules"></a>

## Module ownership

All paths in this table are under `src/wiki/`.

| Files | Responsibility |
| --- | --- |
| `layout.ts`, `project.ts`, `root-lock.ts` | Resolve project paths, archive immutable inputs, load rules, and lock data roots. |
| `init.ts`, `kb-tasks.ts`, `migration.ts` | Register initialization, upload, feedback, and migration work. |
| `provider.ts`, `write-queue.ts` | Serialize project writes, persist intent and history, recover interrupted writes, and resolve conflicts. |
| `kb-api.ts`, `kb-access.ts`, `kb-protocol.ts`, `operations.ts` | Implement the client protocol, connection authorization, request limits, and managed operations. |
| `embedding.ts`, `vector-index.ts`, `index-jobs.ts` | Request embeddings, rank repository vectors, and retry durable indexing jobs. |

<a id="layout"></a>

## Layout and source records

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

`project.ts` archives inputs by exclusive creation and accepts a repeated archive only when its bytes match. It creates missing default rules while preserving existing rule files. `layout.ts` resolves repository-scoped paths and checks existing path components. SQLite owns task records, page metadata, history, operation IDs, pending writes, and vectors. [Storage implementation](https://github.com/lyl610qaq/dsh-codeflow/blob/main/src/wiki/project.ts)

<a id="writes"></a>

## Compilation and revision writes

Initialization pins a remote commit and reads configured Markdown with Git. `src/stages.ts` compiles each source into a page keyed by its path digest and merge evidence into a page keyed by task ID. It persists the compilation input digest and candidate before writing. Reusing a candidate requires the same source and rules. A completed cached write is reusable only while the page digest matches.

Uploads and feedback enter `writing_wiki` through `WikiTasks`, with the archived source digest and stable operation ID. Feedback also records the target page and expected digest. Compilation checks that revision and the page’s saved source evidence before generating a candidate. A changed target or missing evidence blocks the task.

`Wiki.writeIfRevision` runs in the project write queue. It validates the operation ID, expected digest, byte limit, and project-local links. A successful write first records pending metadata, intended bytes, and history in SQLite, then commits the file, then finalizes metadata and queues indexing. Recovery compares stored intent with the file and preserves conflicting bytes. [Page provider](https://github.com/lyl610qaq/dsh-codeflow/blob/main/src/wiki/provider.ts)

With `exclusiveWiki: true`, a matching revision can be replaced and a removed page enters the trash while its vector is invalidated. In external-editing mode, an existing page replacement becomes a candidate. The operator saves the selected full text externally and confirms its current digest. Deletion in that mode belongs to the filesystem operator. Source document deletion or renaming in Git leaves the old Wiki page in place until explicitly retired.

<a id="retrieval"></a>

## Indexing and retrieval

`IndexJobs` reconciles catalog revisions with vectors and persists missing work in `wiki-index`. Each job captures the repository, page ID, digest, and generation. `WikiIndex.index` embeds a saved body and checks the current digest, generation, model, and pending state before committing. Late results cannot replace a newer generation. Failed jobs keep their error and next retry time.

`WikiIndex.search` embeds the query and scans this repository’s vector records in bounded batches. It selects the highest cosine scores up to `topK`, then rereads the pages and checks their digests before returning excerpts under the context budget. Scores rank whole pages. Quality evaluation uses the separate proposal in [Knowledge evaluation](knowledge-evaluation.md).

<a id="migration"></a>

## Migration and access

`ProjectCatalog` tracks v1 and v2 layout per repository. A v1 or migrating project is read-only. `Migration` plans an explicit copy manifest, backs up data, verifies copied contents, and switches the project layout after verification. The operator follows the package’s migration guide for apply and rollback. [Upgrade guide](https://github.com/lyl610qaq/dsh-codeflow/blob/main/docs/upgrade-guide/v0.2.0/dsh-kb/guide.md)

Management requests require the supported local-owner deployment and authenticated DSH connection. Command registration separately checks configured operator Session IDs. `root-lock.ts` holds both roots until their consumers close. Regression commands for these paths are in [Verification](verification.md#wiki).

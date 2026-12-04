---
description: "Lylflow 0.2.1 design for requirement delivery, project Wiki writeback, retrieval, and knowledge evaluation."
---

# Requirement automation with Lylflow

English | [中文](2026-11-26-lylflow-design.zh.md)

## Summary

In Lylflow 0.2.1, labeling a configured GitHub Issue starts a requirement task. The Host opens a draft PR after independently checking the candidate commit. When a maintainer merges it, the Host archives the merge evidence and compiles a repository-scoped Wiki page. A later requirement can retrieve that page alongside a checkout of the current target branch. [Plugin repository](https://github.com/lyl610qaq/dsh-codeflow)

## Contents

Module ownership, implementation order, and executable checks are collected in the [implementation document set](../plans/2026-11-27-lylflow.md).

- [Host, client, and access](#lylflow-composition)
- [Requirement sources and routing](#requirement-platform-integration)
- [GitHub delivery and redelivery](#issue-intake-and-execution)
- [Agents and independent checks](#repository-tools-and-checks)
- [Task state and recovery](#state-and-recovery)
- [Project Wiki and migration](#wiki-project-layout)
- [Initialization and page updates](#wiki-initialization)
- [Repository-scoped retrieval](#wiki-and-vector-index)
- [Verification evidence](#acceptance)
- [Proposed knowledge-quality evaluation](#knowledge-quality)

<a id="lylflow-composition"></a>

## Host, client, and access

The DSH profile loads one Lylflow Host. It locks `dataRoot` and `wikiRoot`, mounts its SQLite store through DSH storage, schedules tasks, and serves `/dsh-kb/api`. The bundled client uses the patched `@weibaohui/dsh-kb@0.7.19` interface. Lylflow owns Markdown, page revisions, and index jobs. Enabling a separate dsh-kb Host would give two plugins the same API route. [Integration design](https://github.com/lyl610qaq/dsh-codeflow/blob/main/docs/superpowers/specs/2026-11-27-dsh-kb-integration-design.md)

Wiki Web management defaults to disabled. The supported deployment binds the Host to loopback, enables `wikiWeb.access: local-owner` and `singleOwner: true`, and authenticates the DSH connection. The sidebar selects a configured project for browsing, initialization, editing, history, and conflict resolution. The deployment configuration owns repository mappings and references DSH credentials for webhook signatures, GitHub publication, and embeddings. `operatorSessionIds` separately limits which Sessions receive management commands.

<a id="requirement-platform-integration"></a>

## Requirement sources and routing

`repositories` maps `(sourceId, projectId)` to a numeric GitHub `repoId`, repository name, local checkout, and target branch. Several source projects can share one delivery repository and Wiki. Their tasks retain separate identities. Routes for the same repository must agree on the repository name, checkout, and branch.

GitHub Issues is the bundled source. Other adapters call `registerSource(sourceId, reader)` and submit a project ID, external requirement ID, revision, delivery key, title, body, and source URL. One SQLite transaction records the delivery and creates the queued task with its target. Delivery keys are unique per source. The task ID derives from the source, project, and external requirement ID, so redelivery also finds the original task under a new delivery key. An unmapped project cannot create a task.

<a id="issue-intake-and-execution"></a>

## GitHub delivery and redelivery

The webhook reserves request and byte capacity before reading the body, verifies the signature over the original bytes, and accepts `issues.labeled` only for an open Issue with the configured label (default `dsh:implement`). It selects the first repository route matching both the event repository ID and a configured `github.sourceIds` entry. A recorded or duplicate Issue returns `202`. Unrelated events return `204`, invalid signatures `401`, oversized bodies `413`, and exhausted webhook capacity `503`.

If an Issue delivery fails before persistence, the runner has no task to resume. The webhook operator checks failed deliveries in GitHub, restores the receiver, requests redelivery, and checks for one task for the Issue. Periodic PR checks operate on previously registered tasks. [GitHub delivery recovery](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries)

<a id="repository-tools-and-checks"></a>

## Agents and independent checks

Before planning, the Host fetches and pins the remote target commit, creates the task worktree, and retrieves Wiki excerpts using the requirement title and body. The configured preset supplies the tools and prompts, and DSH supplies the default model. Planning and implementation receive repository context and Wiki excerpts in their recorded Session inputs. The read-only planner returns a structured plan or clarification questions. The implementation agent edits and commits in the task worktree.

`read_code_structure` and `read_coding_conventions` expose repository paths and applicable local examples. `run_compile_and_unit_tests` lets the implementation agent check its work. Before publication the Host separately checks out the candidate SHA, runs optional `checks.prepare`, then the required `checks.compile` and `checks.unit` commands under the DSH sandbox. Repository owners configure a unit command that fails on zero tests. Publication requires successful checks for this commit and check configuration. Unconfirmed process exit quarantines the checkout.

<a id="state-and-recovery"></a>

## Task state and recovery

`queued → planning → implementing → verifying → publishing → awaiting_merge → writing_wiki → indexing → completed`

The Host records stage evidence in SQLite, including the pinned base, child Session identifiers, candidate SHA, checks, PR number, and merge SHA. A clarification blocks planning. An operator can retry after updating the requirement, which makes the registered source reader fetch the latest revision. A failed verification can return to implementation within the configured repair limit. A quarantined checkout requires operator inspection.

Before pushing, the Host persists the branch, target, candidate SHA, and check configuration digest. After an interrupted publication it looks up the matching PR before creating one. A matching `pull_request.closed` notification wakes the runner. The runner also polls GitHub and verifies the repository, branches, PR identity, and verified head SHA. Observing a closed, unmerged PR puts the task in terminal `cancelled`. Reopening and merging that PR later leaves this task cancelled and requires manual reconciliation of its missing Wiki entry.

For a confirmed merge, the Host archives the PR file list and patches, the surviving files at the merge SHA, and the candidate verification. A file count above 100, a missing text patch, or evidence over the byte budget prevents compilation of the change page. The task records the failure for retry or inspection.

<a id="wiki-project-layout"></a>

## Project Wiki and migration

| Location | Contents and ownership |
| --- | --- |
| `<dataRoot>/lylflow.sqlite` | Lylflow stores tasks, delivery keys, catalog metadata, page history, pending writes, and vectors. The runner and background Wiki jobs share the configured `maxStages` limit. |
| `<wikiRoot>/projects/repo-<id>/raw/` | Immutable inputs include repository documents pinned to a commit, requirement revisions, merge evidence, compilation rules, uploads, and feedback. |
| `<wikiRoot>/projects/repo-<id>/wiki/` | Markdown bodies for this repository. Logical IDs take the form `projects/repo-<id>/<type>/<key>`. The numeric repository ID survives renames. |
| Project root | `purpose.md` defines the questions the Wiki should answer. `schema.md` defines page structure and citation rules. The project also owns its conflict candidates. |

The legacy Eli layout (v1) splits raw data and page bodies across two roots. Each v1 project is read-only until its migration succeeds. `/wiki-migrate owner/repository` prepares a manifest. Applying it copies and verifies the files before switching that project to v2. A conflicting destination leaves the original available for inspection. [Migration and rollback](https://github.com/lyl610qaq/dsh-codeflow/blob/main/docs/upgrade-guide/v0.2.0/dsh-kb/guide.md)

<a id="wiki-initialization"></a>

## Initialization and page updates

An operator starts initialization from the project sidebar or with `/wiki-init owner/repository`. Concurrent requests for the same active import return its task ID. The Host pins a remote commit and imports exactly `repositories[].documents` (default `README.md`). Each path produces a stable `sources/` page. Deleting or renaming a Git source leaves the old Wiki page eligible for retrieval. In exclusive mode the owner can move the obsolete page to the Wiki trash. In external-editing mode the owner removes the obsolete Markdown file in the filesystem.

After a merge, a read-only child agent compiles the archived changes under the project rules. The Host writes a `changes/` page keyed by task ID and records its source, digest, PR, merge, and verification evidence. The Wiki provider checks the expected page digest and records write intent for recovery. In `exclusiveWiki: true` mode it can replace the expected revision. A revision conflict preserves the existing page and a candidate. With the default external-editing mode, replacements become candidates and the operator confirms the chosen file digest.

<a id="wiki-and-vector-index"></a>

## Repository-scoped retrieval

The configured embedding provider embeds page bodies and requirement queries. Lylflow scans the repository’s vectors in bounded SQLite batches and ranks them by cosine similarity. It retains at most `topK` pages for the current model and vector dimension, skips pending or mismatched page revisions, and checks the Markdown digest again before returning an excerpt. Session input includes the page ID, digest, source references, and excerpt, subject to the context byte budget. [Retrieval implementation](https://github.com/lyl610qaq/dsh-codeflow/blob/main/src/wiki/vector-index.ts)

A page can be readable while its index job is pending. A late embedding may commit only while the page digest, generation, and model still match. On restart the worker can retry using the saved page. A requirement completes after its page has a matching current vector and its pending index job has cleared.

<a id="acceptance"></a>

## Verification evidence

The keyless A→B integration case uses a local Git remote, persistent Sessions, the Host runner, Markdown, and SQLite. It exercises duplicate Issue delivery, a lost PR creation response, a crash after Wiki writeback, and recovery. It checks that B receives A’s merged code and the matching Wiki revision in its model input. [Integration test](https://github.com/lyl610qaq/dsh-codeflow/blob/main/tests/requirement-wiki-loop.spec.ts) · [Plugin verification](https://github.com/lyl610qaq/dsh-codeflow/blob/main/docs/verification/dsh-kb.md)

In the December 2, 2026 service run, A passed independent checks, its draft PR was merged by a maintainer, and its change page was indexed with real embeddings. The plugin workspace’s `docs/verification/real-services-2026-12-02.md` records B’s input with the page ID, digest, and merge SHA. B correctly stopped to clarify an unspecified policy. The Issue entered through a locally replayed signed delivery. Public GitHub webhook delivery and the full native desktop workflow remain separate acceptance cases. [Merged test PR](https://github.com/lyl610qaq/test-dsh/pull/2) · [Follow-up Issue](https://github.com/lyl610qaq/test-dsh/issues/3)

<a id="knowledge-quality"></a>

## Proposed knowledge-quality evaluation

Version 0.2.1 uses cosine similarity for retrieval and records execution evidence. It has no built-in knowledge-quality score. To measure whether compiled knowledge helps, replay each held-out follow-up requirement twice with fresh Sessions, the same model, code commit, tools, budgets, and a frozen Wiki snapshot. Supply Wiki excerpts to one run and omit them from the other. Define the expected behavior, acceptable evidence, and cases requiring clarification before either run.

| Dimension | Proposed measure | Evidence and interpretation |
| --- | --- | --- |
| Page content | Supported-claim precision and required-fact recall | Split a page into verifiable claims. Count claims supported by the merge evidence over all claims, and covered reference facts over all required facts. Mark contradictions separately. |
| Retrieval | Recall@K and nDCG@K | Label relevant pages and their usefulness at the pinned revision. Measure coverage and ranked relevance. For queries with no relevant page, report how often irrelevant context was supplied. |
| Execution trajectory | Ordered milestone coverage | Annotate required events and dependencies, such as checking the cited revision before relying on it. Score completed milestones whose prerequisites were met against applicable milestones. Accept alternative valid paths. |
| Tool use | Required checks completed, redundant calls, time and tokens | Inspect tool inputs and results. Count a repeated read as redundant only when it adds no evidence. Compare cost across runs with the same outcome and report failed calls separately. |
| Downstream result | Paired difference in first-attempt success | Use held-out tests for implementation tasks and a reference rubric for clarification tasks. Compare pass rates across the same tasks and report gains, regressions, and sample size by task type. |

Report each dimension separately. For example, B asking the expected question earns clarification credit. Attributing that outcome to the Wiki requires the paired run with the same merged code.

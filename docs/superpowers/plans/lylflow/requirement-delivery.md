---
description: "Existing source intake, task execution, independent verification, and GitHub delivery in Lylflow."
---

# Requirement delivery implementation

English | [中文](requirement-delivery.zh.md)

## Summary

Follow a requirement from a signed delivery through a verified candidate and a merged PR. The merge stage supplies the evidence consumed by [Wiki persistence](wiki-storage.md). [Implementation overview](../2026-11-27-lylflow.md)

## Contents

- [Module ownership](#modules)
- [Intake and identity](#intake)
- [Execution and verification](#execution)
- [Publication and recovery](#recovery)

<a id="modules"></a>

## Module ownership

| Files | Responsibility |
| --- | --- |
| `src/index.ts`, `src/config.ts` | Register the webhook and management commands, compose services, and validate deployment configuration. |
| `src/intake.ts`, `src/ids.ts`, `src/store.ts`, `src/sqlite-store.ts` | Validate submissions, derive task IDs, and atomically persist deliveries and tasks. |
| `src/runner.ts`, `src/stages.ts` | Select persisted work, execute stages, and save outcomes with task revisions. |
| `src/dsh-agents.ts`, `src/worktree-provider.ts`, `src/repository-context.ts` | Prepare recorded child Sessions, repository context, and owned worktrees. |
| `src/repository-tools.ts`, `src/verify.ts`, `src/subprocess.ts` | Expose repository tools and independently run checks with process-tree cleanup. |
| `src/github/webhook.ts`, `issue-source.ts`, `delivery.ts`, `transport.ts`, `merge-evidence.ts` | Verify signatures, normalize Issues, publish candidates, reconcile PR identity, and read merged files. The abbreviated filenames in this row are under `src/github/`. |

<a id="intake"></a>

## Intake and identity

A source registration supplies a `reader` for refreshing a requirement and returns `submit` and `close`. Submission resolves `(sourceId, sourceProjectId)` against configured routes. Task identity includes the external requirement ID. Within one transaction, `deliveries` records the source-scoped delivery key and `tasks` creates the task only if absent. Existing tasks retain their saved target. Repeated submissions return `duplicate` and the original task ID. [Intake source](https://github.com/lyl610qaq/dsh-codeflow/blob/main/src/intake.ts)

The HTTP handler reserves capacity before reading bytes and releases it after handling the request. Only a matching labeled, open Issue reaches intake. The configured GitHub sources determine the first matching route for the repository. A failure before persistence leaves no task checkpoint. The webhook operator must redeliver that event after restoring service.

<a id="execution"></a>

## Execution and verification

`createRunner` advances `queued → planning → implementing → verifying → publishing → awaiting_merge → writing_wiki → indexing → completed`. It claims IDs from SQLite and limits active stages with `maxStages`. Outcomes either advance with evidence, wait until the next poll, block with `resumeAt`, or cancel. Verification failures can return to implementation within `repairLimit`. [Runner source](https://github.com/lyl610qaq/dsh-codeflow/blob/main/src/runner.ts)

`stages.ts` pins the fetched target commit and task worktree before calling `runChild`. The parent agent uses the configured preset and DSH default model. Planning and implementation receive the requirement, repository context, and retrieved Wiki excerpts through recorded inputs. Planning returns a validated plan or clarification questions. Implementation produces a clean committed candidate.

`verify.ts` checks the candidate in an independent checkout, with optional dependency preparation and required compilation and unit commands. The saved verification includes the candidate commit and check-profile digest. A changed candidate or check profile invalidates that evidence. `subprocess.ts` contains process termination and cleanup. Unknown termination quarantines the checkout and blocks automatic retry.

<a id="recovery"></a>

## Publication and recovery

`branch-intents` stores the target, head branch, verified SHA, and check digest before pushing. `publishDraft` queries existing PRs by target and head before publication. `verifyPull` checks repository IDs, branches, PR number when known, and the verified head SHA. The polling merge stage uses this same identity check. [GitHub delivery](https://github.com/lyl610qaq/dsh-codeflow/blob/main/src/github/delivery.ts)

`readMergeEvidence` reads the complete PR file inventory, patches, and surviving file contents at the merge commit within the configured byte limit. A missing patch or more than 100 changed files blocks writeback. An observed closed, unmerged PR cancels the task. Reopening it later requires manual reconciliation. Retrying a planning block refreshes the original requirement through its registered reader.

Shutdown closes intake and command admission, aborts and drains running stages, then closes Wiki queues, storage, and root locks. Review these ownership relationships together when changing background work. The corresponding regression commands are in [Verification](verification.md#delivery).

---
description: "Focused checks and evidence requirements for existing delivery, Wiki behavior, and proposed evaluation."
---

# Lylflow verification and acceptance

English | [中文](verification.zh.md)

## Summary

Run the commands below from the plugin repository with its dependencies and current build available. Select the group matching the changed behavior. The integration fixture owns its temporary Git repositories, SQLite, and Sessions. [Implementation overview](../2026-11-27-lylflow.md)

## Contents

- [Requirement delivery](#delivery)
- [Wiki persistence](#wiki)
- [Integration and live acceptance](#integration)
- [Evaluation completion](#evaluation)
- [Handoff evidence](#handoff)

<a id="delivery"></a>

## Requirement delivery

```powershell
pnpm exec vitest run tests/intake.spec.ts tests/github-webhook.spec.ts tests/runner.spec.ts tests/pre-pr-checks.spec.ts tests/publication-recovery.spec.ts tests/merge-evidence.spec.ts
```

Expect all selected tests to pass. Inspect failures against source identity, signed admission, stage persistence, independent candidate checks, duplicate PR prevention, and complete merge evidence. A failed check must retain diagnostics and prevent publication. The implementation owners are listed in [Requirement delivery](requirement-delivery.md#modules).

<a id="wiki"></a>

## Wiki persistence

```powershell
pnpm exec vitest run tests/wiki-init.spec.ts tests/wiki-recovery.spec.ts tests/wiki-conflicts.spec.ts tests/wiki-index-generation.spec.ts tests/wiki-migration.spec.ts tests/vector-index.spec.ts tests/kb-access.spec.ts
```

Expect import identity, interrupted-write recovery, conflict preservation, stale embedding rejection, migration, repository isolation, and management authorization tests to pass. Check persisted page digests and generations as well as returned responses. When modifying client patches, also run `pnpm run check:kb-client` to check reproducible client output.

<a id="integration"></a>

## Integration and live acceptance

```powershell
pnpm exec vitest run tests/requirement-wiki-loop.spec.ts tests/default-model-route.spec.ts
```

The A→B fixture must preserve one task under redelivery, recover an interrupted publication, survive a Host crash after Wiki writeback, and give B both A’s merged code and its current Wiki revision in the recorded model input. The default-model test checks the routing used by background parent and child agents.

The December 2 service record in the plugin workspace, `docs/verification/real-services-2026-12-02.md`, covers a real model, independent checks, a maintainer-merged PR, real embeddings, and B’s expected clarification. The incoming Issue was replayed locally with a signature. Public webhook delivery and the full native desktop interaction matrix need their own evidence. Follow `docs/verification/public-webhook-desktop-acceptance.md` in the plugin workspace for those remaining cases. [Existing plugin verification](https://github.com/lyl610qaq/dsh-codeflow/blob/main/docs/verification/dsh-kb.md)

<a id="evaluation"></a>

## Evaluation completion

The proposed evaluator is complete when its validation rejects incompatible pairs, its scoring fixtures yield the values in [Knowledge evaluation](knowledge-evaluation.md#tasks), and a paired Host run records the intended input difference. After creating the planned test file, run the following command.

```powershell
pnpm exec vitest run tests/knowledge-quality.spec.ts
```

A results report includes case and repetition counts, model and prompt settings, base commit and Wiki digest, per-dimension values, unavailable metrics, failures, and paired gains and regressions. Keep input manifests and evidence paths alongside the report so a reviewer can reproduce a score. Inspect a held-out report before claiming a measured improvement in knowledge reuse.

<a id="handoff"></a>

## Handoff evidence

- Record the executed commands, exit results, and plugin/runtime versions. Preserve existing acceptance records and identify the behavior exercised by each new run.
- Run plugin build and type checks after source changes. Run the client reproducibility check after changing its dependency patch. Reuse passing evidence while its inputs remain current.
- Keep the design, implementation chapter, and package-owned README consistent for any changed configuration, persisted data, or operator workflow. Add an upgrade guide for an externally visible break.

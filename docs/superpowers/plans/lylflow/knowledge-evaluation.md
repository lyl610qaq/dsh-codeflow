---
description: "Proposed evidence records, scoring algorithms, and paired evaluation for Lylflow knowledge reuse."
---

# Knowledge evaluation implementation proposal

English | [中文](knowledge-evaluation.zh.md)

## Summary

This proposal implements the design’s five evaluation dimensions. Version 0.2.1 supplies persisted Sessions, Wiki revisions, and verification evidence. The evaluator described here remains to be implemented. Its result is a per-dimension report tied to reproducible task runs. [Implementation overview](../2026-11-27-lylflow.md) · [Evaluation design](../../specs/2026-11-26-lylflow-design.md#knowledge-quality)

## Contents

- [Planned files and data flow](#files)
- [Evaluation records](#records)
- [Scoring algorithms](#scoring)
- [Paired execution](#pairs)
- [Implementation and acceptance](#tasks)

<a id="files"></a>

## Planned files and data flow

Create the following files in the plugin repository. Reuse the runner, child Sessions, and verification code through their existing entry points. The evaluation runner uses an isolated DSH profile and a fixture Git remote. Its report consumes saved evidence and versioned labels.

| Planned file | Responsibility |
| --- | --- |
| `benchmarks/knowledge-quality/records.ts` | Validate case definitions, run manifests, event references, and labels. |
| `benchmarks/knowledge-quality/run.ts` | Start isolated paired runs through the fixture profile and persist their manifests. |
| `benchmarks/knowledge-quality/collect.ts` | Read completed runs and resolve source, Session, tool, and check evidence. |
| `benchmarks/knowledge-quality/score.ts` | Calculate deterministic metrics and record unavailable denominators. |
| `benchmarks/knowledge-quality/report.ts` | Pair comparable runs and render per-case and aggregate results. |
| `benchmarks/knowledge-quality/cases/` | Store held-out requirement cases, relevance labels, and expected outcomes. |
| `tests/knowledge-quality.spec.ts` | Exercise scoring and report validation with small, fully labeled records. |
| `tests/fixtures/knowledge-evaluation-host.mjs` | Compose the real runner and Sessions with a condition-controlled `WikiIndex` instance passed to `createStages`. Use the existing A→B fixture as the reference for isolation and cleanup. |

<a id="records"></a>

## Evaluation records

| Record | Required information |
| --- | --- |
| Case | `caseId`, task type, requirement, repository and base commit, frozen Wiki digest, relevant pages with revision and relevance grade, required claims, allowed clarification outcomes, milestone dependencies, and held-out checks. |
| Run | `runId`, `caseId`, repetition, condition (`wiki` or `baseline`), model and settings, tool/preset version, budgets, start/end status, Session IDs, and artifact paths. |
| Evidence | Session event IDs for observations and tool inputs/results, retrieved page IDs and digests, candidate SHA, check configuration digest, check results, elapsed time, token usage, and failure cause. |
| Annotation | Claim verdict and source span, page relevance grade, milestone event IDs, redundant-call reason, annotator, and rubric version. |

Use structured records with a schema version. Reject mismatched case identities, cross-project evidence, invalid relevance grades, cycles in milestone dependencies, and missing referenced events. A missing token count is recorded as unavailable. Preserve interrupted runs with their status and diagnostics. Store evaluation artifacts outside the production Wiki index.

<a id="scoring"></a>

## Scoring algorithms

| Dimension | Calculation | Failure handling |
| --- | --- | --- |
| Content | Supported claims / all annotated claims, and covered required facts / all required facts. Count contradictions separately. | An empty required-fact set has unavailable recall. Unreviewed claims make the content score incomplete. |
| Retrieval | Recall@K = relevant pages retrieved / all relevant pages. nDCG@K uses `(2^grade - 1) / log2(rank + 1)`, normalized by the ideal top-K ranking. | Use grades 0–3 and deduplicate page IDs before scoring. With no relevant pages, report whether any irrelevant page was supplied. Both Recall@K and nDCG@K are unavailable for that query. |
| Trajectory | Count milestones reached with all prerequisite milestones at earlier event positions, divided by applicable milestones. | Evaluate dependency order over recorded events. Accept alternate valid tools and paths. A missing event cannot satisfy a milestone. |
| Tool use | Required checks completed / applicable checks, redundant calls / all tool calls, failed calls / all tool calls, elapsed time, and tokens. | A repeated call needs a reasoned redundancy label. Include retries in cost. An empty denominator is unavailable. Report costs separately for successful and failed runs. |
| Outcome | For each pair, `success(wiki) - success(baseline)`. Average within task type and report the counts of gains, regressions, and ties. | Implementation tasks use held-out checks. Clarification tasks use the predeclared rubric. Budget exhaustion counts as failure. Infrastructure errors remain visible as invalid pairs. |

`success` means the first independently checked candidate passes the held-out checks, or the first clarification response meets the case rubric. Record later repairs and their costs separately. Rank starts at 1, and a page is relevant when its grade is greater than 0. A metric with a zero denominator is unavailable.

The first scorer uses human-reviewed claim and relevance labels plus deterministic event and check records. If an LLM later assists annotation, persist its model, prompt version, verdict, and evidence references, then calibrate against held-out human labels. Report task counts and unavailable values alongside every aggregate.

<a id="pairs"></a>

## Paired execution

Restore the same base commit and frozen Wiki snapshot for each pair. Start independent Sessions and worktrees with identical model settings, tools, budgets, and requirement text. The `wiki` condition receives the retrieved excerpts. The `baseline` condition receives an empty excerpt list. Keep the other prompt sections identical and verify the actual recorded inputs. Keep the snapshot outside agent-readable roots and expose its contents only through the controlled excerpt input. Alternate condition order and record all repetitions.

Use training cases to choose labels, budgets, and retrieval settings. Freeze them before held-out evaluation. Keep held-out checks outside agent-visible files. Code produced by A must already be present in both conditions when evaluating B. A run that stops for an expected clarification is scored against that outcome. Publish the observed paired difference with its case count, repetition count, and invalid-pair count.

<a id="tasks"></a>

## Implementation and acceptance

- [ ] Implement record validation first. Use fixtures for a valid pair, different base commits, different Wiki digests, a missing Session event, and a cyclic milestone graph. Reject the four invalid inputs with a named field and cause.
- [ ] Implement pure metric calculations. A fixture with two supported claims out of three must score `2/3`. Retrieving one of two relevant pages must yield Recall@K `1/2`. A two-milestone dependency executed in reverse order must yield trajectory coverage `1/2`.
- [ ] Add ranking cases with grades `[3, 1]` and `[1, 3]`, duplicate pages, and no relevant page. The ideal order scores nDCG@2 `1`, the reverse order scores lower, duplicates add no credit, and empty relevance produces an unavailable value.
- [ ] Connect collection to the isolated Host fixture using the existing A→B test as the integration example. Assert that both runs use the same code and configuration, and only the `wiki` run has excerpts in its persisted model input.
- [ ] Render a report for one gain, one regression, one tie, and one infrastructure failure. The three valid pairs have mean success difference `0`, the invalid pair remains listed with its failure cause, and cost summaries include failed attempts.

Complete the evaluator after its fixtures reproduce these values and the paired Host fixture demonstrates the input isolation. The existing verification commands and the separate live-service acceptance scope are listed in [Verification](verification.md#evaluation).

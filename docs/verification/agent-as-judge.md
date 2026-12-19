# Agent as a Judge verification

## Active investigation revision — functional and rendered validation

### Rendered acceptance and queue corrections on 2026-12-19

The isolated preview on port 64414 was inspected after Host login. Accepted, quality-rejected and budget-inconclusive fixture tasks were inspected across the acceptance session: seven dimensions, missing measurements, claims, checks, observation excerpts, token counts, stop reasons, report expansion, evidence pagination, refresh and project switching. Desktop inspection used 1365×900; the earlier 390×844 inspection showed wrapped long evidence and equal 390-pixel client/scroll widths. The final dark-theme investigation view displayed the source excerpt and metadata; appearance was restored to follow-system and the viewport override was cleared. These deterministic fixtures establish presentation and workflow behavior, not real-model scoring accuracy.

Inspection found that periodic queue refresh replaced all loaded tasks with the first page. It also displayed an empty-queue message on an empty project-filtered page even when a continuation cursor existed. The dependency patch now refreshes every opened page, deduplicates by task identity, cancels refresh on scope disposal and ignores late pagination after project switching. Empty pages with continuation no longer declare the queue empty. The new regression failed before each correction and passed afterward; existing Host-to-client queue tests remain intact in their original file.

`pnpm exec vitest run tests/kb-queue-pagination.spec.ts tests/kb-queue-client.spec.ts tests/evaluation-client.spec.ts tests/kb-client.spec.ts` exited 0: four files and 12 tests passed. `pnpm run build`, `pnpm run typecheck`, `pnpm run check:kb-client` and `git diff --check` also exited 0. The built source and generated dependency/client bundles match. Git records delivery of the correction; installation in the live Issue-watch profile remains a separate operation.

During rebuild and hot reload, the assembled preview temporarily returned HTTP 404 for investigation detail and logged a duplicate locale registration. A complete preview restart and fresh browser tab restored detail reads without changing the stored fixture evidence. Normal startup and rendered checks passed afterward; reliable development hot reload is not established by this acceptance. The real-model annotated evaluation remains outstanding.

The 2026-12-12 validation of `codex/active-agent-judge` used Node `24.22.3`, pnpm `12.23.0`, the adjacent DSH `0.2.3-alpha.4` checkout and Cordis `4.2.0-alpha.3`. SQLite schema v5 retains version-specific predecessor backups; active reports use schemaVersion 2 while historical reports remain readable. Automated integration validation passed then; rendered inspection was completed in the subsequent acceptance recorded above. The frozen-evidence results below remain separate from active-investigation evidence.

The active controller persists claims, started/finished checks, immutable observations and cumulative candidate/policy budgets. Evidence tools use Host-issued grants for fixed commits, immutable raw, same-project Wiki and historical process facts; optional configured verification runs in an isolated fixed-commit checkout. Missing required evidence and exhausted budgets remain inconclusive, distinct from an evidence-backed quality rejection or an infrastructure failure. Final integration results are recorded separately when available.

### Integrated validation on 2026-12-12

`pnpm run test -- --reporter=json --outputFile=.execution-active-tests.json` exited 0: its build completed and all 74 test files / 282 tests passed. `pnpm run typecheck`, `pnpm run check:kb-client` and `git diff --check` also passed. The JSON test output is local verification data rather than a committed fixture. The real-Git progressive-generation test uses the same 30-second outer limit as the adjacent Git recovery cases; its default 5-second limit expired under concurrent suite load.

The production AgentLoop fixture reads a source, observes a contradiction, and selects a repository check before submitting its assessment. A terminal Host budget stop ends the activation before another model request. Tests cover shared reservations across concurrent runs and retries, unknown interrupted checks, actual provider token usage and missing usage, paginated evidence completion, mandatory source/rules/comparison reads, supplementary content refutations, and search misses that cannot establish content defects or absent citations.

Admission and workflow cases cover corpus mutation during freshness checks, exact report/version binding, partial snapshot publication followed by restart and policy changes, external conflict resolution, and a Host crash between admission and indexing. Subsequent task context includes admitted knowledge. Quality rejection clears candidate-owned input aliases across prior runs and legacy unindexed inputs while preserving raw sources and bounded audit records. Initial comparison input is refreshed without recompiling the candidate; candidate/policy budgets persist.

### Retrieval checks

`corpusSnapshotDigest` binds eligible page IDs, digests, generations and index model identity independently of the query, topK and returned pages. `retrievalResultDigest` binds the actual query, ranking and injected fragments. Reference matching uses corpus identity, so returning fewer pages lowers Recall without invalidating the reference. The capture preserves bounded UTF-8 excerpts and rejects mixed corpus identities when managed records change during embedding, pagination or file reads. `currentCorpus` additionally rereads actual eligible files for freshness. The change token conservatively invalidates a retrieval after unrelated SQLite writes as well; retry is required instead of assigning a mixed identity.

Executed on 2026-12-10: `pnpm exec vitest run tests/evaluation-retrieval.spec.ts tests/vector-index.spec.ts` passed two files and 20 tests. Cases include duplicate IDs, actual empty returns, independent corpus/result identities, legacy readability without synthetic reference validity, immutable historical measurements, mutation during asynchronous retrieval and nonreturned external-file changes. Judge searches use investigation purpose and cannot enter the historical retrieval ledger.

### API and client checks

Investigation and check endpoints require an authorized configured project, bind cursors to project/run/list identity, and enforce count and total response-byte budgets. Public observations redact recognizable credentials and omit content continuation handles. Queue summaries prefer durable investigation checkpoints. Existing committed v1 page reports remain visible while a candidate investigation is inconclusive; a new manual file revision removes its inherited report.

Executed on 2026-12-10: `pnpm exec vitest run tests/evaluation-api.spec.ts tests/evaluation-client.spec.ts tests/kb-api.spec.ts tests/kb-client.spec.ts` passed four files and 12 tests; `pnpm run typecheck` exited 0. HTTP/jsdom cases cover project isolation, mismatched cursors, oversized empty observation responses, credential redaction, evidence pagination, claims and counterevidence, unknown tokens, separate inconclusive/failed labels, plain-text hostile content and late pagination failures after a project switch and refreshing an expanded investigation after its queue checkpoint advances. These tests do not establish the rendered appearance of an assembled Web page.

The dependency source was edited through `pnpm patch` in a temporary directory and regenerated with its own `scripts/build-client.mjs` before `pnpm patch-commit`. `pnpm run build` passed during implementation. After the final client patch, `node scripts/build-kb-client.mjs` and `pnpm run check:kb-client` passed; the check printed `Patched source, upstream bundle and Lylflow bundle match`. Integrated build and workflow results appear above; assembled light/dark/narrow-view interaction inspection remains outstanding.

### Rendered inspection attempt — blocked on 2026-12-12

The isolated preview launcher was restarted through `.execution/active-preview/run.ps1`, which uses the DSH source CLI and preview profile on port 64414; the live profile on port 63384 was not changed. CUA selected the returned Edge window, but native input failed with `failed to activate captured window`. A fresh native screenshot showed the Windows lock screen rather than the browser. UI automation stopped immediately. Windows must be unlocked before inspecting accepted/rejected/inconclusive task states, expanded claims/checks/evidence, project switching, or narrow/light/dark layouts. No product UI screenshot or rendered acceptance is recorded for this attempt.

### Delivery authorization on 2026-12-15

The user authorized committing the implementation and merging it into main while rendered inspection remains incomplete. The isolated preview on port 64414 reached the Host sign-in page in a fresh in-app browser; authentication was handed to the user. The existing Edge window remained minimized. Neither attempt establishes product UI acceptance. Commit and merge results are recorded by Git; installation into the live listening profile remains a separate operation.

## Frozen-evidence baseline — historical verification (2026-12-08)

The following records describe the earlier frozen-evidence implementation and its original acceptance. They are retained as historical evidence and do not cover the active investigation revision.

### Runtime tool evidence

The tool observer uses the installed DSH public lifecycle declarations in `@deepseek-ai/dsh-tools/lib/types/events.d.ts`: `tools/pre-execute` carries `ToolExecution.callId`, `name`, parsed `arguments` and the owning `agent`; `tools/result` carries the frozen final `ToolExecutionResult`. The pre-execute observer always delegates with `next()`. These hooks observe inherited tools as well as locally registered repository tools. The Session append feed supplies direct model calls skipped before tool dispatch. It carries raw JSON in `tool/call.data.arguments` and uses `tool/result.data.message.toolCallId` to identify a returned outcome. The same call observed through both feeds has one durable record.

The linked checkout declares DSH `0.2.3-alpha.4`. The final build and real AgentLoop/Web checks use that runtime with Cordis `4.2.0-alpha.3`; package compatibility now includes these exact versions. Earlier declared runtimes were not rerun for the new Judge flow. The deterministic fixture mounts production AgentLoop, in-process Subagent activations, Tools and JSONL Session persistence. Its model adapter chooses tool calls without a network model. Node `24.22.3` and pnpm `12.23.0` were used.

`runChild` attaches collection before activation and detaches only after activation disposal settles. The collector filters the exact child Session, excludes the structured output tool and all Judge scopes, and marks interrupted running calls as unknown. Tool failure is an observed outcome, not a judgment that the tool was used incorrectly. Evidence persistence errors are contained and reduce coverage.

Parameters with credential keys are redacted before SQLite writes. Untrusted free text, including commands and tool text output, is retained as a SHA-256 digest and byte count. Only bounded path, working-directory and page-ID strings without recognized credential markers retain text. Object nesting and field counts are capped to contain hostile JSON. The task-wide call and encoded-call byte budgets span attempts; truncation, dropped starts and missing outcomes are explicit. Dropped starts count observed start notifications once capacity is exhausted; they are a coverage indicator rather than a semantic call denominator.

Executed verification: `pnpm run build`; `pnpm exec vitest run tests/evaluation-trace.spec.ts tests/agent-loop-prompt.spec.ts tests/repository-tools.spec.ts` passed three files and nine tests. Coverage includes inherited `fixture_edit`, scoped repository reads, actual failure, cancellation, credential removal from the database, per-task limits across attempts, duplicate capture and post-disposal isolation. These fixtures verify capture and workflow behavior. They do not calibrate a real Judge model's scoring quality.

### Retrieval evidence

`WikiIndex.searchWithSnapshot` collects ranked revision identities during the original paged vector scan, then records the exact excerpts returned to its caller. UTF-8 limits include the JSON array delimiters and escaped metadata; clipping never leaves a dangling high surrogate. Page digest, generation and embedding model are checked again before returning a hit. Pending or rejected external revisions are excluded before embedding, vector commit and recall. Disclosure reads capture their actual returned lines and serialized metadata together with the pinned snapshot ID, full page digest and source commit; no query is replayed for evaluation.

Reference files are bounded before JSON parsing and validated for the configured repository. Precision and Recall require a complete nonempty reference with matching repository, query digest, snapshot digest and baseline. Distinct injected page IDs are compared as sets. An empty return has no Precision and zero Recall; missing or mismatched references leave both rates null. Retrieval records span attempts within task-wide count and byte limits and survive SQLite reopen through digest-checked chunks.

Executed verification: `pnpm exec vitest run tests/evaluation-retrieval.spec.ts tests/vector-index.spec.ts tests/agent-loop-prompt.spec.ts` passed three files and eleven tests before the additional external-hold regression was added. The focused external-hold vector test passed with the API tests. `pnpm run typecheck` passed after the retrieval implementation.

### Existing page and task views

Report list cursors bind their project and optional task filter, advancing across scanned records even when a page contains no matching task. Report details use project-scoped storage and return neither candidate bodies nor raw tool traces. Current page summaries require the exact file digest and provider generation. A manual replacement is unassessed; external pending and rejected revisions retain distinct states. Automatic conflict selections return HTTP 202 and queue their original task; replay keeps its submission identity. Independent manual conflict operations retain their existing behavior.

The patched dependency displays seven dimensions in existing Wiki and Distill views. Missing data and inapplicable dimensions have separate labels; null measured Recall stays blank. Report reasons and findings render as plain text. Switching projects aborts old requests, checks response identities and hides stale report data. Pending conflict decisions use the Host-configured polling interval and refresh on completion; component cleanup aborts requests and clears timers.

Executed verification: `pnpm exec vitest run tests/evaluation-api.spec.ts tests/evaluation-client.spec.ts tests/kb-api.spec.ts tests/kb-client.spec.ts tests/kb-queue-client.spec.ts` passed five files and nine tests, including a real HTTP API fixture and jsdom components from the installed patched dependency. `pnpm run build` and `pnpm run check:kb-client` passed and the latter printed `Patched source, upstream bundle and Lylflow bundle match`. The assembled Web checks below supplement the HTTP/jsdom tests.

### Admission, recovery and rejection

The SQLite migration advances the released v3 database to v4 and preserves version-specific v1/v2/v3 backups. Real temporary databases cover chunked evidence reopening, missing chunks, project/task isolation, rejected candidate cleanup and invalid-backup failure before version change. A separate local rollback smoke used the original v3 `SqliteStore`: it refused a v4 database and reopened the restored v3 backup with raw content intact.

The service fixes model identity, validates structured output and evidence IDs, computes source integrity, line differences and per-call metrics, then records a content-only decision. Model-selected aggregate tool scores cannot replace the measured ratio. Input overflow never truncates core content; optional process excerpts may be omitted with explicit partial coverage and retained durable captures. Missing references produce no measured Precision/Recall. Candidate-only source footers do not count as substantive knowledge.

Admission tests exercise modified content, current policy, exact file digest/generation, manual edits, low-level token misuse and interrupted writes. Automatic bodies preserve leading indentation and trailing Markdown whitespace through exact encoding. Recovery verifies accepted content against the pending file and atomically binds the resulting revision; changed pending text cannot inherit approval.

Real child Sessions exercise the four separate content thresholds, low-process acceptance, initialization with a rejected middle document or all rejected documents, three infrastructure attempts reusing one compilation, and later requests retrieving accepted knowledge while rejected text stays absent. The requirement-to-PR-to-merge fixture checks no Judge before merge, one Judge before a Host interruption, and reuse of its durable report after restart. The original offline five-dimension algorithm tests remain in `tests/wiki-evaluation.spec.ts`; admission tests are separate in `tests/wiki-admission.spec.ts`.

External conflict regressions cover operator rejection with unchanged original content, already changed files, edits while queued or during Judge execution, explicit reselection after staleness, same-operation replay, source-input failures and a postcommit checkpoint interruption. Rejection preserves the old eligible revision while denying the selected and currently changed unapproved digests. Conflict records and their indexing holds commit together. Terminal rejection removes internal candidate/input copies while retaining the report and immutable raw source.

Progressive generation tests use real Git and the provider to stop on a human module edit after projecting the overview, then resolve and resume the complete generation. Accepted merged content gets a new immutable snapshot and fresh assessment; rejected content retains the previous active snapshot and human file. A second interruption mid-projection and an interruption after activation before outcome checkpoint both recover. Abandonment cannot clear another task's projection marker.

### Final local checks

On 2026-12-08, in `codex/agent-as-judge`, Node `24.22.3` and pnpm `12.23.0`:

- `pnpm run typecheck`: exit 0.
- `pnpm test`: build completed, 69 test files and 213 tests passed.
- `pnpm run check:kb-client`: exit 0, `Patched source, upstream bundle and Lylflow bundle match`.
- `git diff --check`: exit 0.

The adjacent main checkout needed its new artifacts for an assembled Web launch. `pnpm run build:artifacts` passed all eight gates, then `pnpm run build:check` passed both aggregate gates. No DSH source changes were made by this implementation.

### Assembled Web inspection

An isolated `$DSH_HOME` and `preview` profile loaded the current plugin on `127.0.0.1:64413` using fixed test reports and local SQLite/Wiki data. No real model or GitHub operation was used. The in-page directory-picker overlay was present. The initial exact-version exemption used during compatibility investigation was revoked; the final profile launched with the declared DSH alpha.4 / Cordis alpha.3 support and no plugin activation warning.

The browser inspection covered a narrow view and a 1365×900 desktop view: all seven dimensions, an accepted page with tool accuracy 0, explicit inapplicability, report expansion, blank measured Recall, project switching without stale report content, a completed rejected task, and its result-quality rejection reason. A queue-count defect found during this check was fixed with a project-scoped SQL aggregate: completed count includes all pages of tasks, and completed/rejected tasks no longer offer retry. The final real view showed completed count 2 with one annotated admission and one rejection. Temporary viewport overrides were reset, test tabs closed and the temporary preview process stopped after inspection.

### External validation

The deterministic model fixtures establish workflow behavior, isolation and recovery; they do not calibrate real model scores or estimate human agreement. A deployment-owned, independently annotated corpus is still required for real-model threshold calibration. Historical rc.5 / alpha.2 / alpha.3 runtimes and the native Desktop shell were not rerun for this feature. The existing Issue-watch profile was not reconfigured, reinstalled or restarted by this implementation.

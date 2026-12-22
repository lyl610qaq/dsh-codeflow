# dsh-kb client patch

The patch applies to `@weibaohui/dsh-kb` 0.7.19, corresponding to upstream commit `8e59e4f2f9aedc6bf36dbb38ade4c6ce9bbeace0`. The npm source matches this commit after line-ending normalization. Upstream licenses the package under MIT, with its license retained in the installed package.

Each editor sends its observed revision and a stable operation ID. Project requests carry an explicit configured library ID. Source and generated bundle are patched together through pnpm. Run `pnpm run build` and `pnpm run check:kb-client` to check that the patched source regenerates the installed bundle and that Lylflow only rewrites its outer module registration ID.

The upstream build script is patched to normalize CRLF source to LF before generation. Verification uses this canonical representation so Windows Git settings do not change the generated program. The client patch also adds pagination, conflict decisions, project initialization, cancellation cleanup and a narrow-panel layout. The upstream Host is never mounted.

The existing Wiki page and Distill task views display seven-dimension evaluation summaries, candidate rejection and process warnings. Report details load by project and report identity; switching projects aborts pending reads and hides the previous report. Missing measured Precision/Recall stays blank. Scores, reasons, findings and evidence identifiers render as text. Automatic conflict decisions show their queued state, then poll at the Host-configured interval and refresh after completion. Chinese and English copy belongs to the dependency's registered dictionaries.

Task rows also show the current investigation separately from a quality decision. Evidence shortages and service failures retain distinct labels. The existing report and task expansions display claims, supporting and refuting evidence, paged check executions, credential-redacted observations, cumulative usage and stop reasons; missing token counts display as unknown. Investigation requests bind project and run identity, including pagination and late failures after a project switch. Excerpts render as plain text, and file-content continuation handles are omitted from the public response.

The Git whitespace exception applies only to patch files: unified-diff context represents an empty source line as one space. Ordinary source retains the default whitespace checks.

Queue rows honor the Host retryability flag; legacy hosts retain the upstream action fallback. The Host supplies project-wide counts independently of the current task page.

Automatic queue refresh rereads the pages the user has opened, including empty project-filtered pages, and replaces task records by identity without discarding later pages. Project changes and panel disposal cancel the refresh; late pagination from a previous project is ignored. An empty filtered page with a continuation cursor keeps the load-more control without declaring the queue empty.

The GitHub events view reads the selected project's local inbox when opened, on refresh and after an action. Load more requests the next page explicitly. The state filter covers loaded rows only. A handoff records background work, and the linked task opens its own evaluation reports. Legacy projects have no event actions. In webhook mode, replay requires a quarantined delivery and its observed attempt count. Reconciliation targets one Issue, pull request, check suite ID or configured branch. Both forms require a reason and reuse the operation key when retrying an unchanged submission. Switching projects cancels pending reads and closes the form.

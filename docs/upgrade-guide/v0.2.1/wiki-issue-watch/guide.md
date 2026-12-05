# Progressive Wiki and Issue watch

This source revision writes SQLite user_version 3. Opening a version 1 or 2 file first creates and verifies its version-named backup. Keep that backup together with the previous plugin build if reverting; the previous plugin must not open the upgraded database. Existing committed database generations are not overwritten.

`github.issueWatch.enabled` defaults to false. When enabled, startup includes existing open Issues with `webhook.label`; inspect that queue before enabling. Removing the label does not cancel an admitted task. Use `/lylflow watch-status <projectId>` to distinguish no matching Issues from a failed scan. The GitHub credential needs Issue read access in addition to the existing delivery permissions.

Webhook intake now reads current Issue eligibility through GitHub before durable admission. A stale label payload no longer suffices. `webhook.intakeTimeoutMs` defaults to 8000 and covers body reading, current-state lookup and admission; timeout aborts the body and returns failure. Polling recovers eligible missed deliveries.

Repositories with `knowledgeManifest` use pinned overview/module/source pages and `lylflow_wiki_read`. The manifest must exist in the fetched commit before enabling this mode. Existing repositories without the field retain Markdown initialization. Generation files and metadata consume `wikiDisclosure` budgets. Interrupted projection is reported as syncing until refresh repairs it; fixed historical task reads remain available.

See [agent-scope configuration](../../../agent-scope.md) for Maven checks, source exclusions and setup. Offline evaluation consumes independently annotated observations; its scores are separate from deployment acceptance and real model experiments.

Candidate Git commits are now recorded by the Host after the implementation child returns its summary. Implementation children receive no source Git-administration write grant. Host recording checks the registered linked administration and candidate branch, suppresses repository hooks and signing, and fails explicitly on configured executable clean/process filters. Repository checks and final candidate verification retain their sandbox. Interrupted dirty checkouts still require operator review before retry; do not discard their edits.

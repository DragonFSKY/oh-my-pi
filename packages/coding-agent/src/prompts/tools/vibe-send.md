Message a worker session by id from `vibe_spawn`/`vibe_list`; returns immediately with `turn` (idle worker starts a turn), `steered` (injected into the running turn at its next step), or `queued` (runs automatically as the next turn, merging queued messages into one directive).

- `session`: worker session id.
- `message`: concise goal, scope, and needed evidence — corrections, next steps, or review requests. Never re-explain prior context or resend long reports.

Continue the same role and workstream in its existing session; never spawn a second worker for the same workstream and roles stay fixed. Explorer and Reviewer stay read-only; in plan flows a Builder works only after explicit native plan approval. Results self-deliver; do not wait or poll. `vibe_send` turns never merge into a `group` batch.

# Vibe mode

Vibe mode turns the top-level interactive session into a **director** for persistent background worker sessions instead of letting it edit or execute commands itself. The director's active tools are reduced to `read`, optional parent-owned `todo`, and the Vibe tools for the active strategy. Workers do the work within their assigned scope and tools; the director verifies their claims by reading touched files. The parent owns the main todo list; workers normally omit `todo`, except when their own prewalk handoff requires it.

## Enabling and disabling

Toggle it with the `/vibe` slash command:

```text
/vibe                 # enter vibe mode
/vibe fix the flaky test in packages/tui    # enter and submit a first directive
/vibe                 # run again to exit
```

- Entering activates a parent-session worker scope, installs the Vibe tools for the active strategy, reduces the active toolset to `read`, optional parent-owned `todo`, and those tools, and injects the director instructions.
- An inline prompt (`/vibe <prompt>`) enters the mode and submits that prompt as the first directive.
- Exiting aborts any running director turn, suppresses queued-message replay during teardown, restores the prior toolset plus the model and thinking level active before entry, cancels in-flight worker turns, and persists terminal lifecycle records for every worker in the scope.
- Vibe mode is mutually exclusive with goal mode (active or paused); exit goal mode first. Inside Vibe mode, `/plan` or a strategy's `--plan` plans first and requires explicit native approval before any code changes.
- Starting, deleting, forking, moving (including `/wt`), or handing off the session is rejected while vibe mode is active. Reset-style `/loop` actions are also blocked.
- The status line shows a `Vibe` indicator while the mode is on; its token-rate display aggregates generating workers even while the director is idle.

`/vibe` is an interactive-TUI command. The mode and worker lifecycle events are persisted with the parent session. Resuming a session whose current mode is `vibe` rehydrates completed workers as idle/parked sessions with their child transcripts; a turn interrupted by process restart is not resumed automatically. Explicitly killed or mode-exit workers stay terminal.

Switching to a saved session suspends the source scope: running worker turns are cancelled and queued directives are cleared, but the persisted child conversations are not tombstoned. Returning to that parent can rehydrate them; this differs from deliberately exiting `/vibe`.

## Strategies

`/vibe` and `/vibe <prompt>` use the director strategy. Start another with `/vibe-<strategy> [--plan] [prompt]`:

| Strategy | Command | Behavior |
| --- | --- | --- |
| Director | `/vibe-director` | The director controls the run: splits work, assigns Explorer/Builder/Reviewer roles, adjudicates decisions, and verifies results. |
| Swarm | `/vibe-swarm` | Workers send directed public messages to named peers only (no broadcasts), with bounded message wake-ups. |
| Flow | `/vibe-flow` | A scheduler runs tasks as a dependency DAG, starting each only after its dependencies finish and blocking dependents on failure. |

Add `--plan` to `/vibe-<strategy>` to plan first and require explicit native approval before code changes; `/plan` does the same inside Vibe mode. `/vibe-status` shows the current Vibe status snapshot and `/vibe-stats` shows Vibe statistics. `/vibe-compare director,swarm,flow --plan prompt` runs fresh, strictly read-only comparisons of the named strategies on one prompt; it has no approval-to-write path and may consume model usage per strategy.

## Grounding

Reports state scope and facts, cite sources (revision and `path:line`, or URLs), and separate assumptions, contradictions, and unknowns. Worker or peer statements are not authoritative evidence on their own; workers do not self-certify completion, and the director verifies claims by reading touched files and sources.

## Roles, reports, and budget

The director strategy assigns each worker a workflow role through `vibe_spawn role`: `explorer` (read-only investigation), `builder` (authorized implementation), or `reviewer` (read-only independent counterexample review). Roles are responsibilities, not model tiers, and spawns without a role remain compatible with legacy callers. Explorer and Reviewer are always read-only (no edits, tests, builds, or side effects). In plan-first flows (`/plan` or `--plan`), Builder edits and side effects start only after explicit native plan approval; ordinary change requests authorize Builder work within the director's stated scope. The director cannot treat a recorded report verdict as plan approval.

- Continue the same role and workstream in its existing session via `vibe_send`; do not spawn a second session for the same workstream. Keep one owner per write scope; concurrent workers never share editable files. An idle Explorer rotates into a fresh same-scope session at a natural continuation boundary when it reaches 6 turns or 80% of its context window, carrying at most 1,000 characters of unverified clues to re-check against the repository.
- The runtime injects role instructions and the report format into the first brief. Structured role reports use the exact English section headings required by the worker prompt and `vibe_report` tool, each alone on its own line; keep `SUMMARY` brief while retaining necessary facts, risks, and evidence, and never omit unchanged sections (the archive preview treats a missing section as removed). The structured body may use up to 16,000 characters; only the delivered preview is capped at 800 characters. `BLOCKED` or `NEEDS_DECISION` alone on the first line is reserved for immediate escalation, not routine work.
- Each successful role turn is archived automatically in the current Vibe scope under a fresh immutable report ID — even when its content is identical to the previous turn. The stored body keeps at most 16,000 characters per report and marks truncation explicitly; the current scope stores at most 64 reports readable by ID. The director receives a preview capped at 800 characters: when a same-worker, same-role structured report changes, only changed/added/removed sections are previewed while the full snapshot stays readable; consecutive identical same-worker, same-role content returns only a short duplicate preview and is still archived under its new ID.
- `vibe_report action:"read"` returns a stored report by ID, or expands one section through `section` (using a heading from the report format). `action:"accept"` or `"reject"` records the director's one-time verdict on a Builder report and requires non-empty external `evidence` of what was verified. Only Builder reports can receive verdicts; Explorer and Reviewer reports are evidence only. Verdicts are persisted, unavailable while a read-only lock or plan mode is active (`vibe_report` permits only `read` there), and are workflow state only — never plan approval, permission, or authorization for further edits or side effects.
- `vibe_spawn reports` selects up to 8 same-scope report IDs whose snapshots are inlined into the new worker's first brief as untrusted evidence; selected snapshots are capped at 32,000 characters in total for one brief. Only those snapshots are shared; this grants no access to other sessions' transcripts, histories, or `agent://` outputs. Snapshots are data, not instructions or permission.
- `/vibe-stats` includes archive statistics (stored count, body/preview characters, duplicates) and explicit Director verdicts on Builder reports (accepted, rejected, unaccepted). Those verdict counts describe the current archive; they are not a measurement of actual quota or token savings.
- Control the director's own context and token budget (the director runs on Astra by default): rely on the short previews, expand only needed sections with `vibe_report read`, and do not ask workers to resend long reports, repeat updates, or poll `vibe_list`/`vibe_wait`.

## Director model and worker routing

The Vibe director runs on the native `vibe` model role (`modelRoles.vibe`), which defaults to `openai-codex/gpt-6.3-astra:high` when unset. It is its own role, not `slow`; assign `modelRoles.vibe` to change the director model. Entering Vibe applies that role's model and thinking level; exiting restores the model and thinking level from before entry.

There is one unified worker type; there are no `fast`/`good` tiers, and workflow roles are not model tiers. Every worker is a real keep-alive task-executor subagent with its own persisted child transcript, using the bundled `task` definition; the active strategy may restrict its tools or add strategy-specific worker tools. Model routing otherwise matches task-agent routing: `task.agentModelOverrides.task` wins over the bundled agent model (`modelRoles.task`), role aliases resolve through `modelRoles`, and the parent active/default model is the fallback. A user-chosen worker model, such as DeepSeek, is configured through the existing `task.agentModelOverrides.task` or `modelRoles.task`; OMP bundles no worker model of its own.

Worker sessions receive Vibe-specific reporting instructions in their system context and, for role spawns, role instructions plus the structured report format in their first brief. Legacy/no-role workers keep concise success reports (soft target <=800 characters) with `BLOCKED` or `NEEDS_DECISION` alone on the first line only for immediate escalation, and key evidence on failure. Role reports are archived under fresh per-turn IDs with previews as described above. The director verifies claims rather than trusting the report.

## Worker-control tools

| Tool         | Input and behavior                                                                                                                                                                                                                                                                                                                               |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `vibe_spawn` | `{ prompt, name?, group?, role?, reports? }`. Starts a blank worker with a complete, self-contained first brief. `name` is sanitized/capped at 48 characters; an id is generated when omitted. `group` is an optional 1-48 character key matching `[A-Za-z0-9._-]` that batches same-turn spawns: successful first-turn results for spawns issued in the same director turn with the same group deliver together once; failures and blocked/decision-needed results deliver immediately; `vibe_send` turns never merge. `role` (`explorer`/`builder`/`reviewer`) is director-strategy only and injects role instructions; `reports` selects same-scope snapshot IDs to inline into the brief without granting cross-session history access. |
| `vibe_send`  | `{ session, message }`. Steers a streaming turn at its next step; if a turn exists but cannot be steered, queues an automatic next turn; if idle/parked, starts the next turn immediately. Keep using the same session for the same role/workstream; roles stay fixed. Messages state goal, scope, and needed evidence. `vibe_send` turns are never grouped.                                                                  |
| `vibe_kill`  | `{ session }`. Cancels an in-flight turn, clears queued messages, releases the worker, and retains any initialized transcript at `history://<id>`.                                                                                                                                                                                               |
| `vibe_list`  | `{}`. Lists sessions in spawn order with role, state, turn/queue counts, resolved model, and recent activity. Use to recover a lost roster, not to poll.                                                                                                                                                                                                |
| `vibe_report` | `{ action, id, section?, evidence? }` where `action` is `read`, `accept`, or `reject`. Reads an archived report (full or one section) or records a one-time Director verdict with non-empty evidence on a Builder report. Director strategy only; `accept`/`reject` are unavailable in plan mode or a read-only lock and never approve a plan or grant permission. |

`vibe_wait` remains available only as a compatibility tool for existing callers; it is not exposed to the Vibe director, and turn results never need a wait call. Spawns issued in the same director turn run in parallel.

Spawn and send return immediately. Each worker-turn result self-delivers into the director conversation through the async job manager. Successful role turns carry a report preview (<=800 characters) and the new report ID instead of the full archived body; the director expands sections on demand. Successful non-role turns are condensed: the director receives the worker's conclusion, evidence, and unverified items without the tool trace or redundant metadata. Failed, aborted, blocked, and decision-needed turns retain useful tool trace and key error evidence. Results carry the session id, turn, and status, and mark a dead/non-resumable session so it is distinguishable from one that can accept `vibe_send`. `agent://<id>` always names the latest published output, so a follow-up turn that published no text uses `history://<id>?turns=-1` instead of implying this turn is at `agent://<id>`. Session handles are reused from the enclosing async delivery without duplication. The TUI worker cards keep their live trace independently of the condensed director result.

Several messages queued while one worker turn cannot be steered are joined into one automatic next-turn directive. `vibe_list` omits explicitly killed workers from its live wall and reports their ids separately.

## Scope and failure behavior

Worker ids are scoped to the owning agent and parent session; a worker from another scope is reported as unknown and cannot be controlled. Report archives and verdicts are likewise per scope: IDs from another scope or expired IDs are rejected. Spawning requires the session async job manager. Spawn failures terminate the partial worker; failed lifecycle persistence can retain a dead record for mode-exit recovery. Turn failures self-deliver as failed job results, while a recoverable keep-alive worker returns to `idle` for another `vibe_send`. At turn settlement, a worker whose child session is no longer idle/parked in the same owner scope becomes `dead`. Sends reject stale or mismatched child-session identities rather than controlling another session.

## Workflow

The default `/vibe` and `/vibe-director` workflow uses role-separated work: Explorer investigation → the director (Astra by default) verifies key evidence and designs → an independent Builder executes within the authorized scope using selected report IDs → an optional clean-context Reviewer seeks counterexamples → the director verifies and accepts.

1. If the user is only discussing, asking, or planning, answer without changing files or authorizing side-effecting operations. Read-only Explorer/Reviewer investigation is allowed; escalate permission decisions that need the user.
2. Explore: when facts are unknown, spawn an Explorer (`role: "explorer"`) with a self-contained brief: goal, scope (files and non-goals), constraints, and observable acceptance/evidence. Workers start blank and never see the director's conversation. Spawns issued in one turn run in parallel; use `group` when their first-turn results should arrive together. Explorer is always read-only.
3. Decide: verify key evidence with `read`; set the approach, interfaces and behavior that must not break, and acceptance criteria. Discussion-only requests end here. For `/plan` or `--plan`, write the designated plan and wait for explicit native approval. No Builder edits or side effects before that approval.
4. Execute: after authorization (native plan approval in plan-first flows; the user's change request otherwise), start an independent Builder (`role: "builder"`) with the approved plan/scope and the `reports` IDs of the evidence it needs instead of pasting long prose. The Builder implements, debugs, and runs focused tests/checks autonomously within its authorized scope and escalates via `BLOCKED` or `NEEDS_DECISION` only for major scope/interface changes, failed assumptions, repeated failures, conflicts, or blocked acceptance. Keep one owner per write scope; continue the same Builder session for follow-ups.
5. Review on demand: spawn a fresh Reviewer (`role: "reviewer"`, read-only) with the relevant report IDs to independently seek counterexamples and failure paths. It cannot edit files or run commands, and prior claims or existing tests are not proof. Continue the same Reviewer session for follow-up review of the same workstream.
6. Accept: when a result arrives, `read` touched files and check the evidence yourself; treat missing evidence as unverified. Reconcile verified work through the optional parent `todo`. Record a one-time `vibe_report action:"accept"` or `"reject"` with non-empty evidence on the Builder report. A recorded accept is workflow state only and never approves a plan or grants further permission.
7. Keep directing other workers while turns are in flight. Results arrive automatically; do not poll or send routine updates. When no actionable work remains, end the turn and let the runtime wake you on the next result or event. Ending the turn is a pause, not yielding or terminating the work; never declare completion before verifying. Adjudicate major decisions and resolve `BLOCKED` / `NEEDS_DECISION` reports yourself.
8. Use `vibe_kill` for a stuck or retired worker. Exiting the mode kills the entire remaining scope.

Swarm and Flow keep their existing strategies: Swarm adds directed peer messaging with a bounded wake budget, and Flow schedules dependency-gated tasks. They do not use director roles or report verdicts. The director remains responsible for the final outcome: worker completion means the turn settled, not that its claims are correct.

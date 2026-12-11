# TUI child-agent monitor proposal

Status: design only; no monitor implementation or runtime changes in this proposal.
Baseline: pi-teams v1.4.2. Preserve its bounded persistence, lease/attempt fences,
phase gates, report evidence, native/hosted transport differences, and retirement.

## 1. User outcomes

- See which child is doing what, its task, actual model, elapsed time and latest activity.
- Distinguish healthy work, model/network wait, long tools, repetition, stale telemetry,
  an exited process without a delivered report, and an unloaded/retired runtime.
- Inspect a child's recent work without creating another model conversation or writer.
- Export a compact diagnosis; explicitly request follow-up or stop using existing controls.
- Monitoring must not cause unbounded parent JSONL, memory, subprocess or API growth.

## 2. Entry points and navigation

- `/team agents`: interactive list and selected-child summary in Pi TUI.
- `/team agents <task-id-or-session-id>`: open one child's detail.
- `/team agents --watch`: compact persistent widget, leaving the prompt usable.
- `/team agents --watch off`: remove widget and its refresh subscription.
- `/team agents --json`: bounded read-only snapshot for non-TUI contexts and diagnostics.
- Optional configurable shortcut opens the list; no default binding until conflicts checked.
- Opening the panel never calls a model, harvests a result, advances a ledger or dispatches.

List columns: task title, role, execution phase, health, actual/configured model,
attempt elapsed, last activity age. Task IDs remain secondary identifiers.
Sort attention-needed first, then running, then delivered; preserve selected identity
across sorting and updates. Filter by running/attention/role/model; search title/ID.
Use labels as well as colors. Page long lists and abbreviate model IDs only in the list.
At narrow widths switch to stacked rows; show full values in detail.

Keys: arrows select; Enter detail; Tab switches detail tabs; `/` searches;
`r` refreshes local observations; `e` exports a diagnosis; Esc returns/closes.
Actions are available from an action menu with explicit text, not accidental single-key kills.

Detail tabs:

1. Overview: task AC summary, task/execution/health states, model provenance,
   attempt identity, cwd, transport, start time, last sample and runtime verification.
2. Activity: paged timeline of tool start/end, short target summaries, errors,
   retries, model changes and meaningful progress markers.
3. Diagnosis: reason, confidence, supporting event IDs/times, thresholds,
   missing evidence and safe next action.
4. Report/log: recent public output; original report path and bounded transcript pages.

Do not display private chain-of-thought, credentials, environment dumps or raw
command arguments by default. Never render raw terminal control sequences from output.

## 3. State model: three independent dimensions

Task state: existing ledger status (ready/running/reported/reviewing/done/etc.).
Execution phase: starting, waiting-model, streaming-response, executing-tool,
waiting-retry, waiting-external, idle-delivered, stopped, runtime-unloaded, retired, unknown.
Health: normal, needs-attention, repetition-observed, telemetry-stale, exit-unreconciled,
unknown. Health diagnostics never change acceptance, leases or ledger status.

Example: task=reviewing, execution=runtime-unloaded, health=normal is valid.
A live PID proves process existence only. New tokens/heartbeats prove activity only,
not useful progress. An old heartbeat alone never proves a stopped process.

## 4. Model truth and provenance

Record requested provider/model and requested thinking at dispatch, together with the
source: per-call override, role override, team config, role profile or inherited default.
Observe selected model/thinking from child startup/model_select and the session journal.
Record the last physical response model from finalized assistant metadata when available.
Virtual-model selection and physical response model are separate fields.

Display:
- requested: provider/model + source;
- selected: model actually selected by child;
- last response: physical model + observation time;
- thinking: requested and effective, with unknown where unavailable;
- fallback history: previous model -> next model, time and sanitized reason.

Before the first response, do not present requested values as observed physical model.
On resume, retain session model semantics; never claim a resume changed a hosted model.
Older children lacking instrumentation show last journal-observed model or unknown,
with an explicit timestamp. Token/cost fields are optional and carry their source;
do not invent live token throughput or exact cost without real observations.

## 5. Observation architecture

A small runtime collector publishes structured facts; a pure reducer derives the
view and diagnoses; a TUI component renders bounded snapshots.

Native primary path:
- Parent runner supplies sessionId, runId, taskId, requested settings, PID and OS
  process-start identity; close events are authoritative for process termination.
- The child extension observes model/tool/message/settled/shutdown lifecycle events.
- Snapshot writes are atomic replacements in a private per-parent monitor directory.
- Parent reads current-owned files only. No per-refresh recursive session scan.

Hosted primary path:
- Use the companion/public host capabilities and verified child instrumentation.
- No `check_subsession` polling for display, no private host objects, no daemon heap access.
- If the host cannot expose a fact, show unknown instead of inferring it from disk age.

Telemetry identity includes schemaVersion, parentSessionId, sessionId, runId,
sequence, source timestamp and sample time. Verify exact ownership/attempt and ignore
stale/out-of-order samples. No PID action without process identity validation.
Read-only observation must remain possible when ledger persistence fails; controls and
mutation remain blocked by the existing failure gates.

Use monotonic time within one process; use wall-clock age across processes only with
clock-skew checks. A parent/child reload creates a new collector generation.

## 6. Bounded storage and memory

Keep telemetry outside the parent SessionManager/JSONL and separate from durable
recovery sidecars. Telemetry is disposable and must never be required to recover tasks.

Initial budgets (configurable within validated limits):
- one current snapshot <= 8 KiB per observed attempt;
- recent event log <= 128 KiB per child, bounded rotating files;
- <= 100 recent events in memory per selected child;
- parent event/read cache <= 2 MiB total, evict least recently viewed inactive children;
- truncate single-line summaries to 240 characters; detail loads pages <= 32 KiB;
- heartbeat every 5 seconds while executing, coalesced snapshot writes <= 1/sec;
- streaming byte/token activity coalesced, never a disk event for each token;
- panel refresh <= 1/sec, widget <= 2 seconds, unchanged rendering is skipped;
- no display-reader timers once neither a panel nor widget is open;
- garbage-collect disposable telemetry after verified retirement and bounded retention,
  preserving current attempts, diagnostic exports and all real recovery evidence.

One shared refresh service per parent, no thread/process/timer per row.
JSONL compatibility tailing uses offsets and bounded reads, handles partial final lines,
rotation/truncation and file replacement; it does not parse whole large sessions repeatedly.
A reload can rehydrate the view from telemetry and existing identity/lease records.

## 7. Diagnostic rules

Always show observations and confidence, not an unexplained red "stuck" label.
Defaults are suggestions pending qualification, not universal deadlines.

- Repetition: same normalized read-only tool input + same result fingerprint >= 3 times
  in the last 12 completed observations -> repetition observed. Also detect short A-B-A-B
  cycles where every input/result pair repeats and no verified progress marker intervenes.
- Progress markers: successful changed content hash, verified artifact change,
  new observed command outcome or a completed task milestone. Invoking edit/write alone
  does not prove a change; a failed/no-op mutation cannot reset repetition evidence.
- Model wait: no first response for 120s -> needs attention; show retry/backoff/known
  provider wait when observed. Continued wait beyond 300s increases severity but does
  not by itself prove deadlock. Ongoing output can coexist with a repetition diagnosis.
- Long tool: if an actual deadline is supplied, show time relative to it. Without one,
  initial warning at 180s, overridable by task/tool. Build/test/SSH calls must not be killed
  because they are merely long. Distinguish returned timeout from unknown termination.
- Telemetry stale: no collector update for >= 3 heartbeat periods while execution was
  expected -> observation stale. Verify process/runtime independently before escalation.
- Exit without receipt: exact native close event but no report -> exit unreconciled;
  expose exit code/log path and suggest reconcile, never accept task as done.
- Repeated failures: same sanitized error fingerprint >= 3 times with no new evidence ->
  failure loop suspected. Show rate limit/auth/network separately when known.

Normal long thought, user approval waits, intentional backoff, a quiet long tool and
repeat verification after real changes are explicit false-positive fixtures.
Detection state is bounded and attempt-scoped; rework does not inherit stale alarms.
The monitor reports an existing guard's intervention separately from its own diagnosis.

## 8. Controls

Default mode is read-only observation. No automatic kill/restart/model switch/acceptance.

- Export: user-invoked, bounded sanitized Markdown/JSON with identities, actual/configured
  settings, recent activity, diagnosis evidence and sampling confidence; never full transcripts.
- Follow-up: use existing ledger steer. Show "delivered" only on real acknowledgement;
  native instructions without a live stdin channel remain pending for resume.
- Stop: explicit confirmation names task, child and side effects; call existing tracked
  stop operation, wait for proof and show stopping/unconfirmed/stopped truthfully.
- Resume/rework: only after verified termination, existing ownership/scope/epoch checks;
  permanently retired sessions cannot resume. Never open a second writer via `pi --session`.
- Model changes affect an authorized future dispatch; do not imply live hosted-model switching.

Observe automatic cleanup honestly: distinguish unloaded runtime from deleted transcript;
retired rows become lightweight tombstones and are not periodically reopened to inspect.

## 9. Implementation sequence and acceptance

A. Collector + model/read-only list/widget: native first; hosted degrades transparently.
   Verify real native launch/first model/fallback/resume, missing telemetry and reload.
B. Detail timeline + diagnoses: repetition/short cycles/waits/timeouts with evidence.
   Verify healthy long tools/backoff/real progress and duplicate/stale events.
C. Explicit controls + hosted support: stop/steer/rework/export through existing guards.
   Verify ambiguous stops, cross-branch live owners, pinned/unloaded/retired sessions.

Release gate:
- Real TUI terminal acceptance at narrow/wide widths, Unicode, scrolling, escape,
  active parent output, rapid completion, 20+ children and panel reopen/close.
- Instrumentation of 100 logical children in a 30-minute pressure fixture stays within
  telemetry/cache limits; monitor creates zero parent JSONL entries and zero model calls.
- Opening a multi-hundred-MiB historical session uses bounded detail pages, not full rereads.
- Real process start/exit evidence and at least one live provider-native model observation;
  mocks alone do not qualify the TUI/native execution claim.
- All existing ledger/persistence/gate/retirement/recovery regressions remain passing.

## 10. Scope and tradeoffs

Ship a monitor, not a terminal multiplexer. An optional tmux read-only viewer can be
added later; one full interactive Pi TUI per child increases resource use and writer risk.
This proposal does not yet implement automatic role-based MCP startup suppression;
that remains a host capability issue distinct from monitoring and runtime reclamation.

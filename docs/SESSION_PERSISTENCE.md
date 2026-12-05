# Session persistence and nondestructive qualification

## What is fixed

Long Team runs must not turn a conversation journal into a repeatedly serialized
copy of the whole ledger. Two distinct controls are required:

- Duplicate report ingestion ignores **only** the extraction refresh timestamp.
  Actual ordered command observations, report bytes, exit proof, fingerprints,
  dependency drift and review/settlement checks remain authoritative.
- Child leases contain an explicit scope/lifecycle projection, not the worker's
  complete report and execution-observation array. The full ledger/report evidence
  remains available in the checkpoint graph and report artifacts.
- Persistent SDK sessions append small `team-state-ref`, `team-child-lease-ref`
  and `team-run-ref` metadata. Immutable JSON objects are held under
  `AGENT_DIRECTORY/team-persistence-v2/SESSION_ID/` (private 0700 directories,
  0600 files). Repeated large arrays are content-addressed and shared on disk.
- References bind the owning session/header, original branch position and content
  checksum. Legitimate SDK forks account for removed label entries and re-chained
  parents. A missing/corrupt/wrong-owner object **fails closed**; it does not create
  an empty ledger, approve stale work or dispatch a replacement child.
- Dispatch requires durable lease/state publication and a real journal barrier.
  Setup-only SDK memory entries are not proof that a child may launch. A proven
  no-child failure settles its reserved lease before retry; ambiguous/accepted
  launches retain their uncertain identities and write locks.

No automatic sidecar GC is performed. Installation/uninstallation does not delete
persistence data. A journal and all its referenced objects are a single retained
recovery unit: exporting/moving only the journal is insufficient.

Legacy replay owns its normalized state inside the closed replay loop: it clones
incoming snapshots/patch values, not every untouched task for every old delta.
The public `applyStateDelta` API retains its pure deep-copy contract. Differential
contracts and a real-original accepted pure-replay hash verify identical state,
clocks and evidence; this is not a checkpoint shortcut or a skipped history row.

The report/notification prose budgets are separate from this storage protocol.
They never justify truncating an observed command or deleting an obligation.

## Existing large journals

The offline compactor does **not** discard heartbeats, contract branches, remove
messages or invent a latest snapshot. Instead it preserves every original tree
node's ID, parent and timestamp, while archiving exact old Team payloads as:

| Original event | Exact typed archive |
| --- | --- |
| `team-state` | `team-state-legacy-ref` |
| `team-state-delta` | `team-state-delta-legacy-ref` |
| `team-child-lease` | `team-child-lease-legacy-ref` |
| `team-run` | `team-run-legacy-ref` |

The archive decoder reconstructs the entire original event. An archived delta is
not a fabricated complete checkpoint. Scope-only historical leases are not given
an invented run ID or termination proof. A genuine old scope-only birth remains
compatible, but an explicit new v2 birth must have a nonempty matching run binding:
it cannot borrow the old unbound permission as a downgrade. Conversation, ACP/context edits, other
extensions and already-versioned references remain **byte-identical**.

Qualification compares the **actual serialized candidate bytes**, row by row,
against the original. It also verifies the complete tree, branches and resume
leaf. A changed source, invalid UTF-8, partial row, duplicate ID, missing parent,
unsafe path or failed checksum refuses qualification. Failed/partial outputs are
retained for diagnosis, never silently applied or overwritten.

### Candidate-only commands

Use a checkout of this repository and Node >=22.6. These are standalone offline
scripts, not daemon/sessiond RPCs and not an installer. All outputs must be NEW and
in existing real owned private directories **outside both managed `sessions/`
and the source journal's directory tree**. Otherwise SDK discovery could load a
giant backup or a duplicate session ID and reintroduce the original failure.

```bash
umask 077
SRC=/absolute/path/to/the/original-session.jsonl
QUAL=/absolute/private/qualification-directory
AGENT="$HOME/.pi/agent"
mkdir -p "$QUAL/sdk-probes"

node --experimental-strip-types scripts/compact-team-session.mjs inspect \
  --source "$SRC"

node --experimental-strip-types --max-old-space-size=128 \
  scripts/compact-team-session.mjs prepare \
  --source "$SRC" \
  --backup "$QUAL/original-backup.jsonl" \
  --candidate "$QUAL/candidate.jsonl" \
  --agent-directory "$AGENT" \
  --report "$QUAL/qualification.json"
```

`prepare` creates a fsynced byte-identical backup and independent candidate, then
writes the verification report. It never replaces/deletes the original, installs
an extension, unloads a runtime or calls a model/device. If the source changes,
start a new private qualification directory; do not overwrite a prior backup.

### Real SDK reopening and continuation proof

Use the **public SDK `dist/index.js`**, not the CLI bundle. Its location depends on
how Pi is installed; the path below is an example for a global Linux installation.
The candidate header version must match the public SDK's current session version;
required/unsupported migration is refused **before** `SessionManager.open` can
rewrite a candidate. The compactor does not silently migrate old journals.
Run each resume boundary in a separate bounded-heap process and use a NEW proof
filename. The preparation report lists leaves, branch points and the last entry.

```bash
node --experimental-strip-types --expose-gc --max-old-space-size=256 \
  scripts/verify-team-session-reopen.mjs \
  --source "$SRC" \
  --candidate "$QUAL/candidate.jsonl" \
  --agent-directory "$AGENT" \
  --sdk-index /usr/lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js \
  --probe-directory "$QUAL/sdk-probes" \
  --report "$QUAL/sdk-proof-default.json"
# Add --leaf ORIGINAL_ENTRY_ID and a different --report for another boundary.
```

The heap flag above belongs only to this independent test process, not to the
hosting service. Record the exact Node/SDK versions, flags and memory budget in
qualification evidence. A 256 MiB PASS is **not** a 128 MiB PASS. The public SDK
still eagerly loads the complete candidate journal, including byte-identical
non-Team conversation/context data; a large valid candidate can exceed the
smaller budget even when streamed original replay uses little live heap. Phase
progress distinguishes replay, SDK import and SDK loading failures. Do not
change daemon heap settings or remove history to hide a failed qualification.

This probe streams the original instead of asking the SDK to parse its enormous
inline history. The same replay implementation consumes this lazy input, so model
provenance, complete state, requests, reports and ordered run/evidence history are
not approximated. The public SDK then opens the candidate and verifies every
original node, the chosen task-state digest and session-wide lease digest. Live or
uncertain child permissions are compared with the same original run identity.

An independent **owned private SDK fork** is created and gets a harmless user
continuation marker. Reopening that fork proves a new message can be appended
without losing the original task/holds. Neither the original nor candidate gets
that marker; no product task/model/device is executed. Source/candidate hashes are
checked again before a proof report is accepted.

This is storage/recovery qualification, not evidence that an old business task is
finished. Its ACs, frozen review identities and uncertain locks remain unchanged.

## Applying a qualified candidate requires a maintenance boundary

There is deliberately **no apply/replace command** in these scripts.

Before replacing the canonical journal, all of the following must be true:

1. Byte-identical private backup and exact candidate/reopen proofs are present.
2. The matching new reader can be loaded. An older extension cannot interpret the
   new references; never overwrite a user's personal `team.json`/profiles merely
   to update the reader.
3. All writers and cached SDK runtimes are excluded from reopening or rewriting
   that journal. **Idle is not unloaded**, absence of open FDs is not proof, and a
   standalone `flock` is not sufficient if the daemon does not honor it.
4. After establishing exclusion, the original signature/hash still matches the
   qualified backup. Shutdown can append receipts: if anything changed, regenerate
   fresh backups/candidates/proofs while exclusion remains in force.
5. The final swap is atomic and fsynced, with verified rollback material retained.
   Reopen the canonical path with the new reader before declaring completion.

Runtime stop/restart and installation require explicit operator approval. A
hosting-daemon operation interrupts active sessions, including the coding session
that schedules it. Use an authorized detached service-manager operation rather
than a sleep process owned by that session. Do not substitute memory-limit tweaks
for the persistence repair.

If rollback is necessary, restore the **journal and compatible reader together**.
Do not merely revert the extension while leaving versioned journals behind, and
do not delete objects referenced by any retained journal/branch/backup. Keep
unintegrated dirty worktrees and uncertain executions protected throughout.

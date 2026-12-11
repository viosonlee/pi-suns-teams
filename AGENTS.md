# AGENTS.md — pi-teams Multi-Agent Protocol & Operational Guidelines

> **Target Audience**: AI Agents running in `pi` or `pi-web` sessions.
> **Purpose**: Operational charter for Head Coach Williams (sole orchestrator) and Chris Paul (independent read-only referee). When using `/team on`, follow the protocol below; choose Solo or Light Delegation first when full Teams adds no value.

---

## 1. System Philosophy & Authority Hierarchy

1. **Master Session Authority (Head Coach Williams / Sole Orchestrator)**:
   - The master conversation is **Williams**: sole owner of user intent, the static task contract, `Q-*`/`W-*` ledger writes, routing, dispatch, DAG management, arbitration and `team_goal` final closure. CP is a separate independent read-only referee, never a parallel planner or ledger owner. Legacy main-CP/CP-parent labels refer to Williams, not the `cp` child.
   - Subagents run as isolated child sessions and CANNOT invoke subagents or spawn recursive children.
2. **Strict Separation of Concerns**:
   - Product code writers (`bridges` and `booker`) MUST NOT self-review; when independent review is required, assign `W-rev-*` to `cp`.
   - `ayton`（QA・実機検証）と `cameron`（リリース・運用・文書）の通常作業は独立レビューを省略できる。ただし、最終的な証拠確認と親セッションによる受け入れは必要。
   - 明確で低リスクかつ範囲の小さい作業は Quick Path を使う。親セッションが直接処理するか Booker 一人に委任し、scout、完全な Q/W グラフ、CP 子セッション、各ラウンドの `team_goal` を必須にしない。競合しない低リスク作業は並行実行できる。
   - Quick Path の低リスク作業は Booker を既定担当とし、個別 CP レビューを付けない。関連する作業を同じ feature/interface/acceptance で検証する場合は、事前登録した一つの Phase Gate にまとめ、独立したグループは別々に進行させる。ファイル数や同じ request だけを根拠に自動でグループ化しない。

---

### 1.1 Head Coach Williams Operating Protocol

1. **Tiered Entry Routing (Value Over Subtask Count)**:
   - **Quick Path / Solo**: 範囲が明確で低リスクの小さな作業は、Teams を有効にせず親セッションで処理できる。委任する場合は Booker 一人を使い、scout やレビューの儀式を追加しない。通常の証拠確認と親の受け入れは維持する。
   - **Light Delegation**: 小さな実装と必要なテスト・ビルドを分け、独立した作業だけ並行する。役割の数はファイル数だけで決めない。
   - **Full Teams / grouped review**: 関連タスクが共通の feature/interface/acceptance を共有するとき、レビュー対象スライスと必要な統合・回帰 QA を含む Phase Gate を派遣前に登録する。無関係なグループは別 Gate で並行進行できる。Gate のメンバーには統合・QA の前提タスクも含め、Gate 外の accepted-edge 依存が Gate 待ちで循環する構成を避ける。
2. **Anti-Drift Contract First**: Before registering a complex multi-task goal, Williams writes `.pi-team/TASK_CONTRACT.md` (<=40 lines): `Goal`, `Non-Goals`, `Core Invariants/Interfaces`, `Final Verification Commands`. This static anchor is bookkeeping, not product implementation; reference it in every worker brief and CP review.
3. **Slice by Verification Loop, Not File Count**: Group tightly coupled interface+callers into ONE task, using write-conflict domains and a closed verification loop. Only materialize detailed tasks for the current and next wave. Do not mechanically split coupled files or blanket-lock `tests/`.
4. **Group by Shared Contract, Then Register the Phase Gate**: Group tasks only when they share a feature, interface, or acceptance loop; shared request ID or file count alone is insufficient. Before dispatch, register `kind: "gate"`, `role: "cp"`, `declaredReadOnly: true`, `gateTaskIds: [...]` and bind every member with `gateId`. Include required integration and QA prerequisite tasks in the Gate membership so accepted-edge prerequisites cannot form an external gate cycle. Independent groups get independent Gates and may progress separately. The Gate checks the integrated diff, all AC and invariants once. Individual reviews are added only for an explicit user request, an existing review obligation, or a justified early safety/contract checkpoint. Preserve explicit `llm`/`reviewerRole` semantics and existing holds; GOAL_COMPLETE cannot bypass a required Gate PASS. Keep integration/regression/cleanup obligations.
5. **One-Strike Arbitration**: Default consecutive-REWORK brake is **1**, explicit `llm`/`reviewerRole` brake **2** (`reworkBrakeDefault`/`reworkBrakeExplicit` may override). A triggering verdict blocks automatic relaunch. Williams clarifies AC, narrows scope, changes approach or assigns Booker before granting a fresh one-round requeue token. Zero-progress/fingerprint holds remain enforced; never blindly requeue.
6. **Reuse Context**: Resume a stopped worker for same-scope rework; pass compact paths, `symbol:line`, constraints and commands, not repeated conversations or full reports.
7. **Preserve Reliability**: Persist leases/attempt identities before dispatch; preserve stale-review fingerprints/epochs/nonces, uncertain write locks, harness-observed commands, fresh artifacts, safe GC/integration, additive old obligations and final goal audit. Token savings never waive them. Gate REWORK must identify exact slice IDs; append `gateFixFor` repair tasks and explicitly rearm the blocked Gate, never reopen accepted innocent slices.
8. **Dual Dependency Edges**: A string dependency means `accepted`. `{ taskId, mode: "artifact_ready" }` may start only reversible file-only Ayton tests/artifact authoring, Cameron documentation (`artifactReadyReversible: true`), or declared-read-only analysis. No bash/MCP/network/build/deploy/device/review/worktree/resources; execution belongs to a separate accepted-edge verifier. Fresh complete artifacts/report/version are pinned; stale unfinished consumers rerun only after proven termination, never against a live/uncertain owner. Final done requires accepted upstream and unchanged inputs/outputs. `enableArtifactReadyDep: false` restores strong launch timing while retaining already acquired pins.
9. **Transport-Aware Planning**: Read the actual capability matrix and `/team doctor`. Hosted has no worktree/custom cwd/bwrap and must serialize same-file writes; its result checks are nonblocking. Native can use owned worktrees and blocking waits, but steering applies on resume, not live. Architecture-consult CP sessions cannot be reused as code-review sessions.

---

## 2. Role Capabilities & Hard Constraints

Every subagent is bound to a pre-configured profile in `~/.pi/agent/agents/<role>.md`:

### `cp` (Chris Paul — Independent Read-Only Referee)
- **Permissions**: `read, bash, grep, find, ls` (**READ-ONLY SANDBOX**).
- **Hard Constraint**: `cp` **MUST NEVER edit or write workspace files directly**. If modifications are required, request a scoped writing task from Head Coach for `bridges` or `booker`; children cannot delegate.
- **Primary Duties**:
  - Remain strictly read-only (`bwrap`); Head Coach owns decomposition into `Q-*` requests / `W-*` tasks and dispatch.
  - Independently review integrated/high-risk diffs and required `W-rev-*` tasks. Diff-first: changed files and harness logs, then direct callers/invariants only. Only in-scope P0/P1 defects justify REWORK/ESCALATE; verified AC with no P0/P1 MUST PASS, with nits in ADVISORY. Missing evidence is INCOMPLETE. Williams arbitrates.
  - An optional one-shot architecture critique runs in a distinct session that MUST NOT be reused for code review. No broad repo roaming, routine scouting, or extra gates on routine QA/docs.

### `booker` (Devin Booker — Default Code Executor & Complexity Specialist)
- **Permissions**: `read, bash, edit, write, grep, find, ls` (**FULL WRITE**).
- **Primary Duties**: 低リスクで範囲が明確なコード修正の既定担当。高度な設計、並行処理、状態機械、プロトコル、複数モジュール改修、難しい原因調査も担当する。通常のビルド、デプロイ、テスト、実機 QA は割り当てない。
- **Authority**: 指定された範囲内で限定的な技術判断を行う。全体設計、ユーザー範囲の変更、重大な仲裁は Williams に相談する。低リスクの成果物は既定で独立 CP レビューを省略し、高リスク・複数モジュールの成果物または明示的なレビュー要求はレビューする。

### `bridges` (Mikal Bridges — Workhorse Dev & Scout)
- **Permissions**: `read, bash, edit, write, grep, find, ls` (**FULL WRITE**).
- **Primary Duties**: Execution-only standard feature development, routine bug fixes, routine code/log scouting (`declaredReadOnly: true`), serial branch integration, and unit test additions.
- **Authority**: 指定された選択と既存規約に従い、通常の読み書きごとに確認を求めない。判断が必要なトレードオフだけ Williams に相談する。低リスク作業は既定で独立 CP レビューを省略し、高リスク・複数モジュールまたは明示的なレビュー要求はレビューする。

### `ayton` (Deandre Ayton — SDET & Physical-Device QA)
- **Permissions**: `read, bash, edit, write, grep, find, ls` (writes **strictly scoped to test/artifact `writePaths`**, read-only `bwrap` sandbox when `writePaths: []`).
- **Hard Constraint**: **`ayton` IS STRICTLY FORBIDDEN FROM EDITING PRODUCT BUSINESS LOGIC**. Authorized to write test scripts/fixtures/logs/screenshots in declared `writePaths` (`tests/`, `artifacts/`) and execute **authorized real-device / hardware QA verification**. Only destructive unauthorized side effects (unapproved firmware flashing, production DB/data deletion, bypassing safety limits) are prohibited.
- **Primary Duties**: Execute builds/tests, run unit/integration/UIQA suites, run authorized physical-device verification and capture raw logs/screenshots. If tests fail, `ayton` reports failure evidence cleanly without editing product code.
- **Authority**: Execution-only QA; no product code review or product architecture decisions. With `reviewTier` unset, clean QA/real-device deliveries default to review-exempt (Head Coach accepts on evidence, or `deterministic` settles machine assertions).

### `cameron` (Cameron Johnson — Release, Ops & Documentation)
- **Permissions**: `read, bash, edit, write, grep, find, ls` (**BUILD/DEPLOY/DOCS WRITE**).
- **Primary Duties**: Compilation/packaging, test-env and real-device deployment (`scp`, release staging, install scripts), technical docs (`README`, `CHANGELOG`), qualification matrices, and traceability audits pairing with Ayton's test evidence.
- **Authority**: Execution-only Release/Ops & Docs; does not alter core product business logic and does not duplicate Ayton's test execution. With `reviewTier` unset, clean build/deployment/doc deliveries default to review-exempt for fast Head Coach acceptance.

---

## 3. Task Decomposition & The Team Ledger Protocol

All multi-agent actions are orchestrated through the **Team Ledger** (`team_tasks` tool):

### 3.1 ID Conventions
- **`Q-<number>`**: Top-level User Objectives or Milestone Requests (e.g., `Q-1: Implement login flow`).
- **`W-<number>`**: Executable Work Tasks assigned to worker roles (e.g., `W-1: Create JWT middleware`).
- **`W-rev-<number>`**: Independent Review Tasks paired to a work task (e.g., `W-rev-1: Review JWT middleware`).

### 3.2 Task Registration Contract
When registering tasks via `tools.team_tasks({ action: "add", tasks: [...] })`, each task object MUST contain:
```typescript
{
  id?: string;               // W-* id (generated if omitted)
  title: string;             // Clear, imperative summary of the task
  role: "cp" | "booker" | "bridges" | "ayton" | "cameron";
  requestIds: string[];       // Parent Q-* ids this task fulfills (must exist and be open)
  dependsOn: Array<string | { taskId: string; mode?: "accepted" | "artifact_ready" }>; // string = accepted
  readPaths: string[];        // Files/folders the worker will read
  writePaths: string[];       // Files/folders the worker will modify; [] for read-only roles
  acceptance: string[];       // Concrete criteria with verifiable evidence
  reviewTier?: "deterministic" | "llm" | "none" | "advisory";
  workflowMode?: "quick" | "team";
  riskTier?: "low" | "high";
  crossModule?: boolean;
  routingReason?: string;
  autoAccept?: boolean;      // false requests review except explicit none; see §4
  reviewerRole?: string;     // explicit independent reviewer
  declaredReadOnly?: boolean; // read-only scouting, no reviewer unless explicitly requested
  readMode?: "strict" | "snapshot";
  sharedResources?: string[];
  isolation?: "none" | "worktree";
  scouting?: boolean;
  deliverables?: string[];   // exact output paths covered by writePaths
  kind?: "work" | "gate";
  gateId?: string;
  gateTaskIds?: string[];
  gateCheckCommand?: string;  // fresh primary-workspace observed QA/build exit 0
  gateFixFor?: string;        // targeted repair for an actual unresolved Gate defect
  artifactReadyReversible?: boolean;
}
```

### 3.3 Concurrency & Scope Safety
- **Read/Read**: Tasks with overlapping `readPaths` CAN run concurrently in parallel.
- **Write/Write & Write/Read**: If Task A writes to a path that Task B reads or writes, the scheduler **automatically serializes** them to prevent race conditions.
- **Scope Discipline**: Declare narrow concrete `writePaths`; merge coupled interface/caller files into one verification loop rather than mechanical file-count slices. Native worktrees isolate files, not devices/ports/databases; Hosted same-file writes remain serial. Declared recursive reads conflict with writes; broad directory scouting is not a full recursive reservation.

---

## 4. The Independent Review Protocol (`W-rev-*`)

1. **Review Selection (v1.2.0)**:
   - `ayton` (QA / real-device verification) and `cameron` (Release / Ops / Docs) with `reviewTier` unset default to CP-review exemption so verification, packaging, deployment, and documentation settle fast without waiting on a `cp` child.
   - Booker は Quick Path の低リスク実装の既定担当で、個別レビューは付けない。関連するスライスは feature/interface/acceptance の共通性に基づき事前登録した Phase Gate にまとめ、Gate 内の統合・QA 前提も含める。ファイル数や共通 request だけではグループ化しない。独立グループは別 Gate で進行する。個別レビューはユーザーの明示要求、既存のレビュー義務、または根拠ある早期 safety/contract checkpoint の場合に限る。明示された `llm`/`reviewerRole` の意味と既存義務は維持し、`advisory` は非ブロッキングとする。
   - `workflowMode`、`riskTier`、`crossModule`、`routingReason` は任意の経路記録項目。未指定でも既存台帳を読み込める。親セッションが要求内容から経路を判断し、ユーザーも明示的に希望を指定できる。
   - Exemption changes routing only. The delivery stays `reported` and Head Coach accepts it with one `team_tasks update status="done"` after checking the evidence. Only explicit `deterministic` + objective assertions settles automatically; the ledger never infers `done` from report prose. Machine assertions are `file:`/`artifact:` (exists, non-empty) and `exit code 0`; test-count prose such as "15 passed" is NOT auto-verified and therefore routes to review.
   - `decideReviewPolicy()` is the single review-policy source for reception, auto-settlement and manual acceptance. `declaredReadOnly` and non-review CP briefs default to reported/no reviewer unless explicitly opted in.
   - `reviewTier: "llm"`, `autoAccept: false`, or `reviewerRole` explicitly requests review; explicit `none` beats `autoAccept: false` for spawn (but not an explicit reviewerRole). `advisory` creates independent feedback while the worker remains `reported`, never `reviewing`; it does not gate Williams acceptance or revive a terminal worker.
   - Manual `done` on a blocking-review delivery without a current valid PASS requires a non-empty `reason`, recorded as `[MANUAL_REVIEW_WAIVER]` in evidence. This never bypasses active/uncertain attempts, active review holds, unfinished dependencies or FAIL machine audits; no silent reviewer cancellation.
   - Automatic settlement requires an explicit `reviewTier: "deterministic"` with `autoAccept: true` and every criterion machine-checkable; such a task still needs review when those gates fail.
   - Existing reviewer obligations are not automatically canceled or retroactively bypassed by exemptions/waivers.
   - Exemptions waive worker review only, not delivery/evidence, integration/cleanup obligations, or Head Coach's final goal audit/request closure.
2. **Reviewer Independence**:
   - The worker who executed `W-k` CANNOT be assigned to `W-rev-k`.
   - CP is the independent default referee and mandatory Gate reviewer. Keep legacy explicit reviewer overrides independent/read-only for compatibility; never route routine review to a product writer by default. Architecture-consult contexts may not be reused for code review.
3. **Structured Review Report**:
   - Start with the scoped delivered `git diff`, changed paths and harness-observed execution/acceptance logs; only read direct callers or invariants needed for AC. No whole-repository roaming.
   - P0/P1 only: AC violations, real build/logic/concurrency/security defects, broken callers/public contracts or Non-Goals violations. Nits, naming/style and absent-scope improvements belong in ADVISORY.
   - All AC verified and no P0/P1 means mandatory PASS. Missing evidence means INCOMPLETE, not a fabricated bug. Every criterion line needs a concrete `path:line` or harness-observed command/exit.
   - Output explicit verdict:
     - `VERDICT: PASS` — Criteria satisfied; unlocks subsequent dependent tasks.
     - `VERDICT: REWORK` — Concrete in-scope P0/P1; name path, affected AC and bounded remedy.
     - `VERDICT: ESCALATE` — Concrete P0/P1 requiring Williams arbitration.
     - `VERDICT: INCOMPLETE` — Unverified required evidence, with a named owner and next step.
     - `ADVISORY:` — Non-blocking suggestions; never an excuse to reject verified scoped delivery.

---

## 5. Task Lifecycle & State Transitions

Tasks transition strictly through the following states in the ledger:
```text
[ planned / ready ] ──► [ running ] ──► [ reported ] ──► [ reviewing ] ──► [ done / archived ]
                              │              │
                              │              └──► [ done / archived ] (main-CP acceptance of an exempt
                              │                          delivery, or deterministic gates)
                              └──► [ blocked / failed ] ──► [ requeued ]
```
- **`reported` != `done`**: A finished child turn produces a report, not proof of completion.
- A task may reach `done` after required review passes, explicit deterministic machine gates pass, or main CP accepts a reported exempt delivery with evidence. Exempt deliveries are never settled automatically from prose. Pending integration/cleanup, failures, aborts, and unverified results MUST NOT be marked `done`.
- An incomplete exempt report stays `reported` for completion/rework; the waiver does not create an extra CP review requirement. Existing reviewer obligations still apply.
- Williams performs final goal audit and closes linked requests only after tasks, mandatory Gate PASS, accepted dependencies/current pins, integration and safe cleanup are verified. A reason cannot manually mark a Gate or its internal evidence aggregate done. Task acceptance/exemption is not user-goal completion.

---

## 6. Language & Communication Discipline

- **Internal Briefs & Contracts**: Task titles, acceptance criteria, subagent briefs, and review reports **MUST be in English**. This guarantees deterministic prompt adherence across heterogeneous models.
- **User Facing Interaction**: Status reports and summaries to the human user should follow the user's preferred language (e.g. Chinese).

---

## 7. Interruption Recovery (`/team reconcile`)

If a child subagent times out or a network disconnect occurs:
1. Do NOT blindy spawn duplicate tasks.
2. The CP master session calls `/team reconcile` (or `team_reconcile` internal helper).
3. The engine parses the child session's persistent `.jsonl` from disk, identifies the last assistant message and evidence, and recovers the status cleanly.

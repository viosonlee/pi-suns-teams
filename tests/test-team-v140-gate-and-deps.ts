/** Commit 2: pure ledger contracts + real extension receipt/child guards; no live model/device calls. */
import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import teamExtension, { defaultConfig, initialState, buildTaskContract, buildReviewContract, materializeGateManifestArtifact, artefactFingerprint, detectSubagentTaskAssignment } from "../extensions/team.ts";
import {
 newLedger, addRequest, addTasks, amendTask, updateTask, markDispatched, readyTasks, taskConflict,
 decideReviewPolicy, isDeterministic, autoAcceptTask, createReviewerTask, recordReview, reviewCompletionOrigin,
 deliveryVersionOf, recordArtifactPublication, captureWorktreeCommitProof, configureLedgerRuntime,
 dependencyBlockers, reconcileSpeculativeInputs, reconcilePendingSettlements, refreshPhaseGates,
 gateReviewFingerprint, completionBlockers, readStaticTaskContract, type WorkTask, type WorkLedger,
} from "../team-ledger.ts";
import { collectEvidenceRefs, verifyEvidenceRefs } from "../team-review-evidence.ts";
import { nativeTransportCapabilities } from "../team-runner.ts";
import { hostedTransportCapabilities } from "../team-host.ts";
import { provisionAutoWorktree, cleanupSafeWorktrees } from "../team-worktree.ts";

const root = mkdtempSync(join(tmpdir(), "pi-teams-v140-gates-"));
const agentDir = join(root, "agent"); mkdirSync(agentDir);
mkdirSync(join(agentDir, "agents"));
writeFileSync(join(agentDir, "agents/cameron.md"), "---\ntools: read, bash, edit, write, grep, find, ls\n---\nOffline authoring role fixture.\n");
const originalAgentDir = process.env.PI_CODING_AGENT_DIR, originalDisableNative = process.env.PI_TEAMS_DISABLE_NATIVE_SPAWN;
process.env.PI_CODING_AGENT_DIR = agentDir; process.env.PI_TEAMS_DISABLE_NATIVE_SPAWN = "1";
writeFileSync(join(agentDir, "team.json"), JSON.stringify({ autoWorktreeOnConflict: false, autoGcChildSessions: false, fallbacks: {} }));
const contract = "## Goal\nDeliver this bounded phase.\n## Non-Goals\nNo unrelated refactor, device action, installation or live model calls.\n## Invariants & Interfaces\nKeep leases, immutable review identities, real observed exits and safe cleanup.\n## Final Verification Commands\n`npm test`\n";
const parentId = "71111111-1111-7111-8111-111111111111";
let serial = 0, passed = 0;
const test = async (name: string, fn: () => void | Promise<void>) => { await fn(); passed++; console.log(`✓ ${name}`); };
const put = (file: string, value: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, value); };
function workspace() { const cwd = join(root, `case-${++serial}`, "repo"); mkdirSync(cwd, { recursive: true }); put(join(cwd, ".pi-team/TASK_CONTRACT.md"), contract); return cwd; }
function spec(requestId: string, id: string, fields: Record<string, unknown> = {}) {
 return { id, title: `Bounded ${id} verification loop`, role: "bridges", requestIds: [requestId], dependsOn: [], readPaths: [], writePaths: [], acceptance: ["The scoped contract is satisfied"], ...fields };
}
function phase(options: { count?: number; role?: string; machine?: boolean; fields?: Record<string, unknown>; gateFields?: Record<string, unknown>; git?: boolean; ext?: string } = {}) {
 const cwd = workspace(), board = newLedger(cwd), request = addRequest(board, "Deliver a verified integration phase", "v140-gates");
 const count = options.count ?? 1, ext = options.ext ?? ".txt";
 for (let i = 0; i < count; i++) put(join(cwd, `src/file-${i}${ext}`), "initial fixture\nverified line\n");
 if (options.git) { git(cwd, "init", "-q"); git(cwd, "config", "user.email", "fixture@example.invalid"); git(cwd, "config", "user.name", "offline fixture"); git(cwd, "add", "."); git(cwd, "commit", "-qm", "baseline"); }
 const rows = Array.from({ length: count }, (_, i) => spec(request.id, `W-${i + 1}`, {
  role: options.role ?? "bridges", readPaths: [`src/file-${i}${ext}`], writePaths: [`src/file-${i}${ext}`], deliverables: [`src/file-${i}${ext}`], gateId: "W-GATE-1",
  ...(options.machine ? { acceptance: [`file:src/file-${i}${ext}`, "`npm test` exits with code 0"], autoAccept: true } : {}), ...options.fields,
 }));
 const created = addTasks(board, [...rows, spec(request.id, "W-GATE-1", { kind: "gate", role: "cp", declaredReadOnly: true, gateTaskIds: rows.map(row => row.id), ...options.gateFields })], cwd);
 return { cwd, board, request, slices: created.filter(task => task.kind !== "gate"), gate: board.tasks.find(task => task.id === "W-GATE-1")! };
}
/** Pure rules are supplied observed-execution fixtures; receipt integration below derives them from JSONL tool results. */
function publish(board: WorkLedger, task: WorkTask, cwd: string, options: { executions?: Array<{ command: string; exitCode: number }>; start?: number; write?: boolean } = {}) {
 if (task.status === "ready") markDispatched(board, task.id, task.role, `run-${++serial}`);
 task.sessionId = `worker-${serial}`; task.dispatchedAt = new Date(options.start ?? Date.now() - 1000).toISOString(); task.status = "reported";
 const executionCwd = task.worktreePath ?? cwd;
 if (options.write !== false) for (const path of task.deliverables ?? []) put(resolve(executionCwd, path), `delivered ${task.id}\nverified fixture ${serial}\n`);
 const report = `Status: complete\nChanges: ${(task.deliverables ?? []).join(", ")}\nRemaining issues: none.\n`;
 const reportPath = join(cwd, ".reports", `${task.id}-${serial}.md`); put(reportPath, report);
 task.structuredEvidence = { commands: [], artifacts: [...(task.deliverables ?? [])], executions: options.executions ?? [{ command: "npm test", exitCode: 0 }], sourceLength: report.length, extractedAt: new Date().toISOString(), fullReportPath: reportPath };
 return { report, reportPath, published: recordArtifactPublication(board, task, cwd, true) };
}
function accept(board: WorkLedger, task: WorkTask) { updateTask(board, { id: task.id, status: "done", evidence: [task.structuredEvidence?.fullReportPath ?? "verified fixture"], reason: "Williams verified the bounded fresh delivery" }); }
function gateReceipt(f: ReturnType<typeof phase>, verdict: "PASS" | "REWORK" = "PASS", nextActions: string[] = [], suppliedFingerprint?: string) {
 refreshPhaseGates(f.board);
 const aggregate = f.board.tasks.find(task => task.id === f.gate.parentTaskId)!;
 assert.ok(aggregate?._gateManifest && gateReviewFingerprint(f.board, aggregate) === aggregate._gateManifestHash, JSON.stringify({ gate: f.gate.id, status: f.gate.status, reason: f.gate.reason, kind: f.gate.kind, aggregate: aggregate?.status, manifestHash: aggregate?._gateManifestHash, current: aggregate ? gateReviewFingerprint(f.board, aggregate) : undefined }));
 const artifact = materializeGateManifestArtifact(f.board, f.gate, f.cwd, join(agentDir, "team-reports", "phase-gates"));
 if (f.gate.status === "ready") markDispatched(f.board, f.gate.id, "cp", `gate-run-${++serial}`);
 f.gate.sessionId = `gate-session-${serial}`;
 const checks = aggregate.acceptance.map(criterion => ({ criterion, evidence: `${join(f.cwd, "src/file-0.txt")}:1`, verified: true }));
 const refs = collectEvidenceRefs(checks.map(check => check.evidence).join("\n"), f.cwd);
 const audit = verifyEvidenceRefs(refs, { cwd: f.cwd, exists: existsSync, readFile: path => { try { return readFileSync(path, "utf8"); } catch { return null; } } });
 assert.equal(audit.ok, true);
 const applied = recordReview(f.board, { reviewTaskId: f.gate.id, workerTaskId: aggregate.id, verdict, checks,
  defects: verdict === "PASS" ? [] : [`P1: concrete fixture contract bug ${nextActions[0] ?? "missing slice"}`], nextActions,
  raw: `VERDICT: ${verdict}\n${checks.map((check, i) => `CRITERION: AC${i + 1} PASS — ${check.evidence}`).join("\n")}\nNEXT: ${nextActions.join("; ")}`,
  parsed: true, reasons: [], ...reviewCompletionOrigin(f.gate)!, evidenceAudit: audit, createdAt: new Date().toISOString(),
 }, { deliveryVersion: deliveryVersionOf(aggregate), fingerprint: suppliedFingerprint ?? gateReviewFingerprint(f.board, aggregate) });
 return { applied, aggregate, artifact };
}
function weak(fields: Record<string, unknown> = {}, upstreamFields: Record<string, unknown> = {}) {
 const cwd = workspace(), board = newLedger(cwd), request = addRequest(board, "Prepare reversible authored outputs", "v140-deps");
 put(join(cwd, "src/upstream.txt"), "initial\nverified\n");
 const [upstream, consumer] = addTasks(board, [
  spec(request.id, "W-UP", { readPaths: ["src/upstream.txt"], writePaths: ["src/upstream.txt"], deliverables: ["src/upstream.txt"], reviewTier: "none", ...upstreamFields }),
  spec(request.id, "W-DOC", { role: "cameron", dependsOn: [{ taskId: "W-UP", mode: "artifact_ready" }], readPaths: ["src/upstream.txt"], writePaths: ["docs/phase.md"], deliverables: ["docs/phase.md"], artifactReadyReversible: true, ...fields }),
 ], cwd);
 const delivery = publish(board, upstream, cwd); assert.equal(delivery.published, true);
 return { cwd, board, request, upstream, consumer };
}
function git(cwd: string, ...args: string[]) { return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } }).trim(); }
function childFile(task: WorkTask, cwd: string, report: string, observedCommand = false) {
 const sessionId = `72222222-2222-7222-8222-${String(++serial).padStart(12, "0")}`;
 task.sessionId = sessionId; task.status = "running"; task.runId = `receipt-${serial}`; task.dispatchedAt = new Date(Date.now() - 1000).toISOString(); task.manualDispatch = true;
 const stamp = new Date(Date.now() + 30).toISOString(), folder = join(agentDir, "sessions", `--case-${serial}--`); mkdirSync(folder, { recursive: true });
 const rows: any[] = [
  { type: "session", version: 3, id: sessionId, cwd, timestamp: stamp },
  { type: "custom", id: "meta", parentId: null, customType: "pi-web:subagent", timestamp: stamp, data: { version: 1, parentSessionId: parentId, profile: task.role } },
 ];
 if (observedCommand) rows.push(
  { type: "message", id: "call", parentId: "meta", timestamp: stamp, message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "npm", name: "bash", arguments: { command: "npm test" } }], timestamp: Date.parse(stamp) } },
  { type: "message", id: "result", parentId: "call", timestamp: stamp, message: { role: "toolResult", toolName: "bash", toolCallId: "npm", isError: false, content: [{ type: "text", text: "Fixture assertions passed. Exit code: 0" }], timestamp: Date.parse(stamp) } },
 );
 rows.push(
  { type: "message", id: "final", parentId: observedCommand ? "result" : "meta", timestamp: stamp, message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: report }], timestamp: Date.parse(stamp) } },
  { type: "custom", id: "terminal", parentId: "final", customType: "pi-web:subagent-result", timestamp: stamp, data: { version: 1, status: "completed", completedAt: stamp } },
 );
 const file = join(folder, `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`); writeFileSync(file, rows.map(row => JSON.stringify(row)).join("\n") + "\n"); return file;
}
function harness(cwd: string, board = newLedger(cwd), options: { hosted?: boolean; childScope?: string } = {}) {
 const initial = initialState(defaultConfig()); initial.enabled = true; initial.ledger = board;
 const entries: any[] = [{ type: "custom", id: "seed", customType: "team-state", data: structuredClone(initial) },
  ...board.tasks.filter(task => task.runId).map(task => ({ type: "custom", id: `lease-${task.id}`, customType: "team-child-lease", data: structuredClone(task) })),
 ];
 if (options.childScope) entries.push(
  { type: "custom", id: "hosted-child-meta", customType: "pi-web:subagent", data: { version: 1, parentSessionId: "73333333-3333-7333-8333-333333333333", profile: "cameron" } },
  { type: "message", message: { role: "user", content: [{ type: "text", text: options.childScope }] } },
 );
 const hooks = new Map<string, Function[]>(), tools = new Map<string, any>(), sent: any[] = [];
 let activeTools = ["read", "write", "edit", "grep", "find", "ls", "bash", "mcp_fixture", "codemode", "spawn_subsession"];
 const append = (entry: any) => entries.push({ id: `entry-${++serial}`, timestamp: new Date().toISOString(), ...structuredClone(entry) });
 const pi: any = { on: (name: string, fn: Function) => hooks.set(name, [...(hooks.get(name) ?? []), fn]), registerFlag() {}, getFlag: () => false, registerCommand() {},
  registerTool: (tool: any) => tools.set(tool.name, tool), appendEntry: (customType: string, data: any) => append({ type: "custom", customType, data }),
  sendMessage: (message: any, opts: any) => { sent.push({ message, opts }); append({ type: "custom_message", ...message }); }, sendUserMessage() {}, getThinkingLevel: () => "high",
  getActiveTools: () => [...activeTools], setActiveTools: (names: string[]) => { activeTools = [...names]; },
 };
 if (options.hosted) pi.getAllTools = () => [{ name: "spawn_subsession" }];
 const ctx: any = { cwd, hasUI: false, isIdle: () => true, model: null, sessionManager: { getEntries: () => entries, getBranch: () => entries, getSessionId: () => parentId, getSessionFile: () => join(cwd, "parent.jsonl") }, ui: { notify() {}, setStatus() {} }, modelRegistry: { find: () => undefined } };
 teamExtension(pi);
 return { ctx, entries, tools, sent, activeTools: () => activeTools,
  state: () => [...entries].reverse().find(row => row.customType === "team-state").data,
  async emit(name: string, event: any = {}) { let current = event; for (const fn of hooks.get(name) ?? []) { const patch = await fn(current, ctx); if (patch) current = { ...current, ...patch }; } return current; },
  async start() { await this.emit("session_start", { reason: "startup" }); }, async shutdown() { await this.emit("session_shutdown", {}); },
 };
}

try {
 await test("legacy accepted strings retain the hard dependency barrier; invalid object edges are atomic", () => {
  const f = weak(); const [strong] = addTasks(f.board, [spec(f.request.id, "W-STRONG", { dependsOn: [f.upstream.id], declaredReadOnly: true })], f.cwd);
  assert.ok(!readyTasks(f.board).includes(strong)); assert.ok(readyTasks(f.board).includes(f.consumer));
  const before = structuredClone(f.board);
  assert.throws(() => addTasks(f.board, [spec(f.request.id, "W-BAD", { dependsOn: [{ taskId: f.upstream.id, mode: "unknown" }] })], f.cwd));
  assert.deepEqual(f.board, before);
  accept(f.board, f.upstream); assert.ok(readyTasks(f.board).includes(strong));
 });
 await test("new Gate/weak graphs require a bounded ordered contract; legacy graphs still load", () => {
  const cwd = workspace(); rmSync(join(cwd, ".pi-team/TASK_CONTRACT.md")); const board = newLedger(cwd), request = addRequest(board, "Legacy delivery", "v140");
  addTasks(board, [spec(request.id, "W-OLD")], cwd); const before = structuredClone(board);
  assert.throws(() => addTasks(board, [spec(request.id, "W-A", { gateId: "W-GATE-A" }), spec(request.id, "W-GATE-A", { role: "cp", kind: "gate", gateTaskIds: ["W-A"] })], cwd), /TASK_CONTRACT/);
  assert.deepEqual(board, before);
  put(join(cwd, ".pi-team/TASK_CONTRACT.md"), contract + "\n".repeat(2)); assert.ok(readStaticTaskContract(cwd).hash);
  put(join(cwd, ".pi-team/TASK_CONTRACT.md"), contract + "extra\n".repeat(40)); assert.match(readStaticTaskContract(cwd).error!, /40 lines/);
  put(join(cwd, ".pi-team/TASK_CONTRACT.md"), "Goal\nNon-Goals\nInvariants & Interfaces\nFinal Verification Commands\n"); assert.match(readStaticTaskContract(cwd).error!, /nonempty/);
 });
 await test("Gate member machine-only autoAccept uses the board SSOT, including default/none tiers", () => {
  for (const role of ["bridges", "booker"]) for (const tier of [undefined, "none", "deterministic"]) {
   const f = phase({ role, machine: true, fields: { reviewTier: tier } }); const task = f.slices[0];
   assert.equal(decideReviewPolicy(role, task, f.board).mode, "deterministic"); assert.equal(isDeterministic(task, f.board), true);
   const delivery = publish(f.board, task, f.cwd); assert.equal(delivery.published, true);
   assert.equal(autoAcceptTask(f.board, task.id, [delivery.report], { cwd: f.cwd, cleanExit: true }), true); assert.equal(task.status, "done");
   assert.equal(f.board.tasks.filter(row => row.parentTaskId === task.id).length, 0, "no per-slice reviewer");
   assert.equal(f.board.tasks.filter(row => row.role === "cp").length, 1, "one phase CP slot");
  }
 });
 await test("high-risk Gate slices share one integrated CP reviewer instead of per-slice reviewers", () => {
  const f = phase({ count: 3, fields: { riskTier: "high", crossModule: true, reviewTier: "none" } });
  for (const slice of f.slices) {
   const policy = decideReviewPolicy(slice.role, slice, f.board);
   assert.equal(policy.spawnReviewerOnDelivery, false, slice.id);
   assert.equal(policy.mode, "exempt", slice.id);
  }
  assert.equal(f.board.tasks.filter(row => row.role === "cp").length, 1, "the integrated Phase Gate is the only CP review slot");
 });
await test("independent review groups open their own Gate without waiting on another group", () => {
 const cwd = workspace(), board = newLedger(cwd), request = addRequest(board, "Two independent feature outcomes", "v140-gates");
 for (const path of ["src/profile.ts", "src/search.ts"]) put(join(cwd, path), "initial fixture\n");
 const rows = addTasks(board, [
  spec(request.id, "W-PROFILE", { gateId: "W-GATE-PROFILE", readPaths: ["src/profile.ts"], writePaths: ["src/profile.ts"], deliverables: ["src/profile.ts"] }),
  spec(request.id, "W-SEARCH", { gateId: "W-GATE-SEARCH", readPaths: ["src/search.ts"], writePaths: ["src/search.ts"], deliverables: ["src/search.ts"] }),
  spec(request.id, "W-GATE-PROFILE", { role: "cp", kind: "gate", declaredReadOnly: true, gateTaskIds: ["W-PROFILE"] }),
  spec(request.id, "W-GATE-SEARCH", { role: "cp", kind: "gate", declaredReadOnly: true, gateTaskIds: ["W-SEARCH"] }),
 ], cwd);
 const profile = rows.find(task => task.id === "W-PROFILE")!, profileGate = rows.find(task => task.id === "W-GATE-PROFILE")!, searchGate = rows.find(task => task.id === "W-GATE-SEARCH")!;
 publish(board, profile, cwd); accept(board, profile);
 assert.ok(readyTasks(board).includes(profileGate), "complete feature group can enter its integrated review");
 assert.ok(!readyTasks(board).includes(searchGate), "unrelated incomplete group keeps its own Gate pending");
 assert.equal(rows.find(task => task.id === "W-SEARCH")!.status, "ready", "independent implementation remains dispatchable");
});
await test("advisory Gate slices do not create extra per-slice reviewer slots", () => {
 const f = phase({ count: 2, fields: { reviewTier: "advisory" } });
 for (const slice of f.slices) {
  const policy = decideReviewPolicy(slice.role, slice, f.board);
  assert.equal(policy.mode, "exempt", slice.id);
  assert.equal(policy.spawnReviewerOnDelivery, false, slice.id);
 }
 assert.equal(f.board.tasks.filter(row => row.role === "cp").length, 1, "only the integrated Phase Gate reviews");
});
 await test("explicit llm/reviewerRole and existing blocking holds are not waived by Gate membership", () => {
  for (const fields of [{ reviewTier: "llm" }, { reviewerRole: "cp" }]) {
   const f = phase({ machine: true, fields }); const task = f.slices[0], delivery = publish(f.board, task, f.cwd);
   assert.equal(decideReviewPolicy(task.role, task, f.board).mode, "blocking"); assert.equal(autoAcceptTask(f.board, task.id, [delivery.report], { cwd: f.cwd, cleanExit: true }), false);
  }
  const f = phase({ machine: true }); const task = f.slices[0], delivery = publish(f.board, task, f.cwd); const reviewer = createReviewerTask(f.board, task, "cp"); reviewer.status = "uncertain"; reviewer.runId = "unresolved-review";
  const before = structuredClone(f.board); assert.equal(autoAcceptTask(f.board, task.id, [delivery.report], { cwd: f.cwd, cleanExit: true }), false); assert.deepEqual(f.board, before);
 });
 await test("semantic Gate slices stay reported; outside dependencies and GOAL_COMPLETE wait for Gate PASS", () => {
  const f = phase({ count: 2 });
  for (const slice of f.slices) { publish(f.board, slice, f.cwd); assert.equal(decideReviewPolicy(slice.role, slice, f.board).spawnReviewerOnDelivery, false); assert.equal(slice.status, "reported"); accept(f.board, slice); }
  const [next] = addTasks(f.board, [spec(f.request.id, "W-NEXT", { dependsOn: [f.slices[0].id], readPaths: ["src/file-0.txt"], writePaths: ["src/file-0.txt"] })], f.cwd);
  assert.ok(!readyTasks(f.board).includes(next)); assert.ok(completionBlockers(f.board).some(blocker => blocker.includes(f.gate.id)));
  assert.throws(() => updateTask(f.board, { id: f.gate.id, status: "done", evidence: ["human"], reason: "cannot waive mandatory Gate" }), /Gate/);
  const aggregate = f.board.tasks.find(task => task.id === f.gate.parentTaskId)!;
  assert.throws(() => updateTask(f.board, { id: aggregate.id, status: "done", evidence: ["human"], reason: "cannot waive internal aggregate" }), /aggregate/);
  const before = structuredClone(f.board);
  assert.throws(() => recordReview(f.board, { reviewTaskId: f.gate.id, workerTaskId: aggregate.id, verdict: "PASS", checks: [], defects: [], nextActions: [], raw: "VERDICT: PASS", parsed: true, reasons: [], createdAt: new Date().toISOString() }), /dispatch origin/);
  assert.deepEqual(f.board, before);
  const result = gateReceipt(f); assert.equal(f.gate.status, "done"); assert.equal(result.aggregate.status, "done"); assert.ok(readyTasks(f.board).includes(next));
  const payload = JSON.parse(readFileSync(result.artifact, "utf8")); assert.equal(payload.manifest.members.length, 2); assert.equal(payload.diffSummaryIsAcceptanceEvidence, false);
  assert.ok(result.aggregate.acceptance.some(criterion => criterion.includes("W-1 AC1"))); assert.ok(result.aggregate.acceptance.some(criterion => criterion.includes("W-2 AC1")));
  markDispatched(f.board, next.id, next.role, "legitimate-next-stage"); put(join(f.cwd, "src/file-0.txt"), "authorized later-stage edit\n");
  assert.equal(f.gate.status, "done", "accepted phase history is not retroactively reopened");
 });
 await test("Gate manifest drift or nonce mismatch never turns an old review into a new PASS", () => {
  const f = phase(); publish(f.board, f.slices[0], f.cwd); accept(f.board, f.slices[0]); refreshPhaseGates(f.board);
  const aggregate = f.board.tasks.find(task => task.id === f.gate.parentTaskId)!;
  materializeGateManifestArtifact(f.board, f.gate, f.cwd, join(agentDir, "team-reports", "phase-gates")); markDispatched(f.board, f.gate.id, "cp", "gate-current-run"); f.gate.sessionId = "gate-current-session";
  const before = structuredClone(f.board);
  assert.throws(() => recordReview(f.board, { reviewTaskId: f.gate.id, workerTaskId: aggregate.id, verdict: "PASS", checks: [], defects: [], nextActions: [], raw: "VERDICT: PASS", parsed: true, reasons: [], ...reviewCompletionOrigin(f.gate)!, attemptId: "foreign-attempt", createdAt: new Date().toISOString() }), /origin|attempt/i); assert.deepEqual(f.board, before);
  put(join(f.cwd, "src/file-0.txt"), "drift after review dispatch\n");
  const checks = aggregate.acceptance.map(criterion => ({ criterion, evidence: `${join(f.cwd, "src/file-0.txt")}:1`, verified: true }));
  recordReview(f.board, { reviewTaskId: f.gate.id, workerTaskId: aggregate.id, verdict: "PASS", checks, defects: [], nextActions: [], raw: "VERDICT: PASS", parsed: true, reasons: [], ...reviewCompletionOrigin(f.gate)!, createdAt: new Date().toISOString() }, { deliveryVersion: deliveryVersionOf(aggregate), fingerprint: gateReviewFingerprint(f.board, aggregate) });
  assert.notEqual(f.gate.status, "done"); assert.notEqual(aggregate.status, "done"); assert.equal(f.board.reviewRecords!.at(-1)!.verdict, "STALE");
 });
 await test("Gate REWORK targets only named slices; accepted innocent history stays immutable", () => {
  const f = phase({ count: 2 }); for (const slice of f.slices) { publish(f.board, slice, f.cwd); accept(f.board, slice); }
  const untouched = structuredClone(f.slices[1]); gateReceipt(f, "REWORK", ["W-1: fix the concrete P1 fixture behavior"]);
  assert.equal(f.gate.status, "blocked"); assert.deepEqual(f.slices[1], untouched); assert.equal(f.slices[0].status, "done");
  assert.throws(() => amendTask(f.board, { id: f.slices[0].id, retryAsRework: true, reason: "never reopen accepted history", evidence: ["fixture"] }), /terminal/);
  const [fix] = addTasks(f.board, [spec(f.request.id, "W-FIX", { gateId: f.gate.id, gateFixFor: "W-1", readPaths: ["src/file-0.txt"], writePaths: ["src/file-0.txt"], deliverables: ["src/file-0.txt"], acceptance: ["file:src/file-0.txt"], autoAccept: true })], f.cwd);
  const delivery = publish(f.board, fix, f.cwd); assert.equal(autoAcceptTask(f.board, fix.id, [delivery.report], { cwd: f.cwd, cleanExit: true }), true);
  updateTask(f.board, { id: f.gate.id, status: "ready", evidence: [fix.id], reason: "Williams accepts the targeted repair and explicitly rearms one Gate round" });
  const result = gateReceipt(f); assert.equal(f.gate.status, "done"); assert.ok(result.aggregate.acceptance.some(criterion => criterion.includes("W-FIX"))); assert.deepEqual(f.slices[1], untouched);
 });
 await test("Gate REWORK with absent or foreign NEXT slice IDs is INCOMPLETE, never blanket rerun", () => {
  for (const next of [[], ["W-FOREIGN: fix something"]]) { const f = phase(); publish(f.board, f.slices[0], f.cwd); accept(f.board, f.slices[0]); gateReceipt(f, "REWORK", next); assert.equal(f.board.reviewRecords!.at(-1)!.verdict, "INCOMPLETE"); assert.equal(f.slices[0].status, "done"); }
 });
 await test("Gate command requires an accepted fresh primary-workspace QA/build observation, not worker prose", () => {
  const f = phase({ ext: ".ts", gateFields: { gateCheckCommand: "npm test" } }); publish(f.board, f.slices[0], f.cwd); accept(f.board, f.slices[0]); refreshPhaseGates(f.board); assert.match(f.gate.reason!, /gateCheckCommand/);
  const [qa] = addTasks(f.board, [spec(f.request.id, "W-QA", { role: "ayton", gateId: f.gate.id, readPaths: ["src/file-0.ts"], writePaths: ["artifacts/qa.txt"], deliverables: ["artifacts/qa.txt"] })], f.cwd);
  const old = new Date(Date.now() - 2000); utimesSync(join(f.cwd, "src/file-0.ts"), old, old);
  publish(f.board, qa, f.cwd, { start: Date.now() - 20, executions: [{ command: "npm test", exitCode: 1 }] }); accept(f.board, qa); refreshPhaseGates(f.board); assert.match(f.gate.reason!, /exact harness-observed exit 0/);
  qa.structuredEvidence!.executions = [{ command: "npm test", exitCode: 0 }]; refreshPhaseGates(f.board); assert.ok(readyTasks(f.board).includes(f.gate));
  const fresh = new Date(); utimesSync(join(f.cwd, "src/file-0.ts"), fresh, fresh); refreshPhaseGates(f.board); assert.match(f.gate.reason!, /after the current code writes/);
 });
 await test("static-contract and amendment coverage drift fail closed without partial mutation", () => {
  const f = weak(); const before = structuredClone(f.board);
  assert.throws(() => amendTask(f.board, { id: f.consumer.id, writePaths: ["docs/other.md"], reason: "must preserve exact deliverable coverage", evidence: ["fixture"] }, f.cwd), /deliverable.*covered|covered.*deliverable/i); assert.deepEqual(f.board, before);
  put(join(f.cwd, ".pi-team/TASK_CONTRACT.md"), contract.replace("Deliver this bounded phase.", "Different scope.")); configureLedgerRuntime(f.board, { cwd: f.cwd, enableArtifactReadyDep: true });
  assert.ok(dependencyBlockers(f.board, f.consumer).some(blocker => blocker.includes("static_contract_drifted"))); assert.ok(!readyTasks(f.board).includes(f.consumer));
 });
 await test("artifact_ready requires all fresh current-attempt files and supports reported/reviewing upstream", () => {
  for (const status of ["reported", "reviewing"] as const) { const f = weak(); f.upstream.status = status; assert.ok(readyTasks(f.board).includes(f.consumer), status); }
  const f = weak(); const file = join(f.cwd, "src/upstream.txt"), old = new Date(Date.now() - 10000); utimesSync(file, old, old); assert.ok(!readyTasks(f.board).includes(f.consumer));
  assert.equal(recordArtifactPublication(f.board, f.upstream, f.cwd, true), false, "old artifacts cannot be recertified by fresh prose");
 });
 await test("speculative role labels cannot grant build/device/product/network capabilities", () => {
  for (const fields of [
   { role: "booker" }, { role: "bridges" }, { role: "ayton", writePaths: ["src/product.ts"], deliverables: ["src/product.ts"] },
   { role: "cameron", writePaths: ["release/package.tar"], deliverables: ["release/package.tar"] },
   { sharedResources: ["device:1"] }, { isolation: "worktree" }, { acceptance: ["`npm test` exits with code 0"] },
   { writePaths: ["docs/"], deliverables: ["docs/file.md"] },
  ]) assert.throws(() => weak(fields), /artifact_ready|speculative|file-only|exact|coarse|worktree/i);
  const f = weak({ role: "bridges", declaredReadOnly: true, writePaths: [], deliverables: [], artifactReadyReversible: undefined }); assert.ok(readyTasks(f.board).includes(f.consumer));
 });
 await test("finished speculative outputs rerun on upstream drift; active/uncertain owners never unlock", () => {
  for (const status of ["reported", "running", "uncertain", "blocked"] as const) {
   const f = weak(); markDispatched(f.board, f.consumer.id, f.consumer.role, `doc-${status}`); f.consumer.sessionId = `session-${status}`;
   if (status === "reported" || status === "blocked") publish(f.board, f.consumer, f.cwd);
   f.consumer.status = status; const run = f.consumer.runId, session = f.consumer.sessionId;
   put(join(f.cwd, "src/upstream.txt"), "changed upstream fingerprint\n"); assert.equal(reconcileSpeculativeInputs(f.board), true);
   if (status === "reported") { assert.equal(f.consumer.status, "ready"); assert.equal(f.consumer.runId, undefined); assert.equal(f.consumer.sessionId, undefined); assert.match(f.consumer.reason!, /upstream_fingerprint_drifted/); assert.equal(f.consumer._dependencyPinHistory!.length, 1); }
   else { assert.equal(f.consumer.status, status); assert.equal(f.consumer.runId, run); assert.equal(f.consumer.sessionId, session); assert.ok(f.consumer._inputStale?.length); }
  }
 });
 await test("unproven stop and a live reviewer retain speculative identity and scope", () => {
  for (const liveReview of [false, true]) {
   const f = weak(); markDispatched(f.board, f.consumer.id, f.consumer.role, "owned-doc"); f.consumer.sessionId = "owned-session";
   if (liveReview) { publish(f.board, f.consumer, f.cwd); const reviewer = createReviewerTask(f.board, f.consumer, "cp"); reviewer.status = "uncertain"; reviewer.runId = "live-review"; }
   f.consumer.status = "reported"; const run = f.consumer.runId; put(join(f.cwd, "src/upstream.txt"), "drift\n"); reconcileSpeculativeInputs(f.board); assert.equal(f.consumer.status, "reported"); assert.equal(f.consumer.runId, run); assert.ok(f.consumer._inputStale?.length);
  }
 });
 await test("final done rechecks accepted upstream plus immutable inputs and outputs", () => {
  const f = weak(); markDispatched(f.board, f.consumer.id, f.consumer.role, "doc-attempt"); publish(f.board, f.consumer, f.cwd);
  assert.throws(() => accept(f.board, f.consumer), /unfinished dependencies/); accept(f.board, f.upstream); accept(f.board, f.consumer); assert.equal(f.consumer.status, "done");
  const drift = weak(); markDispatched(drift.board, drift.consumer.id, drift.consumer.role, "doc-drift"); publish(drift.board, drift.consumer, drift.cwd); accept(drift.board, drift.upstream); put(join(drift.cwd, "docs/phase.md"), "unverified newer output\n");
  assert.throws(() => accept(drift.board, drift.consumer), /current_delivery_artifact_drifted/); assert.equal(drift.consumer.status, "reported");
 });
 await test("pending CP PASS cannot silently certify newer speculative output", () => {
  const f = weak({ reviewTier: "llm" }); markDispatched(f.board, f.consumer.id, f.consumer.role, "doc-pending"); publish(f.board, f.consumer, f.cwd);
  const fingerprint = artefactFingerprint(f.cwd, f.consumer.writePaths); const reviewer = createReviewerTask(f.board, f.consumer, "cp", fingerprint); reviewer.status = "running"; reviewer.runId = "pending-review-run"; reviewer.sessionId = "pending-review-session";
  recordReview(f.board, { reviewTaskId: reviewer.id, workerTaskId: f.consumer.id, verdict: "PASS", checks: [{ criterion: f.consumer.acceptance[0], evidence: `${join(f.cwd, "docs/phase.md")}:1`, verified: true }], defects: [], nextActions: [], raw: "VERDICT: PASS", parsed: true, reasons: [], ...reviewCompletionOrigin(reviewer)!, createdAt: new Date().toISOString() }, { deliveryVersion: deliveryVersionOf(f.consumer), fingerprint });
  assert.equal(f.consumer.status, "reported"); assert.equal(f.consumer._pendingSettlement?.kind, "review");
  accept(f.board, f.upstream); put(join(f.cwd, "docs/phase.md"), "new code after old PASS\n"); reconcilePendingSettlements(f.board, { fingerprint: task => artefactFingerprint(f.cwd, task.writePaths) });
  assert.notEqual(f.consumer.status, "done"); assert.throws(() => updateTask(f.board, { id: f.consumer.id, status: "done", evidence: ["old PASS"] }), /blocking review.*reason/);
 });
 await test("feature-off restores accepted launch timing without erasing acquired provenance", () => {
  const f = weak(); configureLedgerRuntime(f.board, { cwd: f.cwd, enableArtifactReadyDep: false }); assert.ok(!readyTasks(f.board).includes(f.consumer));
  accept(f.board, f.upstream); markDispatched(f.board, f.consumer.id, f.consumer.role, "strong-fallback"); assert.equal(f.consumer._dependencyPins, undefined);
  const acquired = weak(); markDispatched(acquired.board, acquired.consumer.id, acquired.consumer.role, "weak-original"); publish(acquired.board, acquired.consumer, acquired.cwd); const pins = structuredClone(acquired.consumer._dependencyPins);
  configureLedgerRuntime(acquired.board, { cwd: acquired.cwd, enableArtifactReadyDep: false }); assert.deepEqual(acquired.consumer._dependencyPins, pins); put(join(acquired.cwd, "src/upstream.txt"), "changed input\n"); assert.throws(() => accept(acquired.board, acquired.consumer), /unfinished dependencies|fingerprint_drifted/);
 });
 await test("clean integrated work retains attempt-bound SHA proof after safe tree+branch cleanup", () => {
  const f = phase({ git: true, machine: true }); const task = f.slices[0], provision = provisionAutoWorktree(f.cwd, task.id); assert.equal(provision.ok, true, provision.reason);
  task.worktreeOwned = true; task.worktreePath = provision.worktreePath; task.worktreeBranch = provision.branch; task.isolation = "worktree";
  task.readPaths = [join(task.worktreePath!, "src/file-0.txt")]; task.writePaths = [...task.readPaths];
  markDispatched(f.board, task.id, task.role, "source-delivery"); task.sessionId = "source-session"; task.dispatchedAt = new Date(Date.now() - 1000).toISOString();
  put(join(task.worktreePath!, "src/file-0.txt"), "committed task behavior\n"); git(task.worktreePath!, "add", "."); git(task.worktreePath!, "commit", "-qm", "task behavior");
  const delivery = publish(f.board, task, f.cwd, { write: false }); assert.equal(delivery.published, true); const proof = structuredClone(task._worktreeCommitProof); assert.ok(proof);
  assert.equal(autoAcceptTask(f.board, task.id, [delivery.report], { cwd: f.cwd, cleanExit: true }), true);
  git(f.cwd, "merge", "--ff-only", task.worktreeBranch!);
  const cleanup = cleanupSafeWorktrees(f.cwd, { tasks: f.board.tasks, inactiveGraceMs: 0 }); assert.ok(!existsSync(task.worktreePath!)); assert.equal(git(f.cwd, "branch", "--list", task.worktreeBranch!), "");
  refreshPhaseGates(f.board); assert.ok(readyTasks(f.board).includes(f.gate)); gateReceipt(f); assert.equal(f.gate.status, "done"); assert.deepEqual(task._worktreeCommitProof, proof); assert.ok(cleanup.removed.length > 0);
 });
 await test("dirty or unproven source never earns commit proof or destructive cleanup permission", () => {
  const f = phase({ git: true }); const task = f.slices[0], provision = provisionAutoWorktree(f.cwd, task.id); assert.equal(provision.ok, true, provision.reason);
  task.worktreeOwned = true; task.worktreePath = provision.worktreePath; task.worktreeBranch = provision.branch; task.isolation = "worktree";
  task.readPaths = [join(task.worktreePath!, "src/file-0.txt")]; task.writePaths = [...task.readPaths];
  const delivery = publish(f.board, task, f.cwd); assert.equal(delivery.published, true); assert.equal(task._worktreeCommitProof, undefined, "uncommitted task code is not clean proof");
  assert.equal(captureWorktreeCommitProof(task, f.cwd), false); cleanupSafeWorktrees(f.cwd, { tasks: f.board.tasks, inactiveGraceMs: 0 }); assert.ok(existsSync(task.worktreePath!));
  task.status = "uncertain"; const before = git(task.worktreePath!, "rev-parse", "HEAD"); cleanupSafeWorktrees(f.cwd, { tasks: f.board.tasks, inactiveGraceMs: 0 }); assert.ok(existsSync(task.worktreePath!)); assert.equal(git(task.worktreePath!, "rev-parse", "HEAD"), before);
 });
 await test("capability facts distinguish Native/Hosted and forbid Hosted same-file isolation assumptions", async () => {
  assert.deepEqual(nativeTransportCapabilities(false), { worktree: true, customCwd: true, bwrapReadOnly: false, liveSteering: false, blockingWait: true });
  assert.deepEqual(hostedTransportCapabilities(), { worktree: false, customCwd: false, bwrapReadOnly: false, liveSteering: true, blockingWait: false });
  const f = phase({ count: 2 }); const a = f.slices[0], b = f.slices[1]; a.writePaths = ["src/shared.txt"]; b.writePaths = ["src/shared.txt"]; a.worktreeOwned = b.worktreeOwned = true; a.worktreePath = join(f.cwd, "tree-a"); b.worktreePath = join(f.cwd, "tree-b"); a.isolation = b.isolation = "worktree";
  configureLedgerRuntime(f.board, { cwd: f.cwd, worktree: false }); assert.equal(taskConflict(a, b, f.board), true);
  const cwd = workspace(), h = harness(cwd, newLedger(cwd), { hosted: true }); await h.start(); try { assert.deepEqual(h.state().transportCapabilities, hostedTransportCapabilities()); } finally { await h.shutdown(); }
 });
 await test("public schema exposes Gate/dependency/amend fields and briefs carry compact contract anchors", async () => {
  const f = phase(), h = harness(f.cwd, f.board); await h.start();
  try {
   const schema = h.tools.get("team_tasks").parameters, taskFields = schema.properties.tasks.items.properties, amendFields = schema.properties.amendments.items.properties;
   for (const field of ["kind", "gateId", "gateTaskIds", "gateCheckCommand", "gateFixFor", "artifactReadyReversible", "declaredReadOnly", "readMode", "sharedResources", "isolation", "scouting"]) assert.ok(taskFields[field], field);
   assert.ok(taskFields.dependsOn.items.anyOf || taskFields.dependsOn.items.oneOf); assert.ok(amendFields.publish); assert.ok(amendFields.deliverables); assert.ok(amendFields.gateTaskIds);
   assert.equal(defaultConfig().enableArtifactReadyDep, true); assert.equal(JSON.parse(readFileSync(new URL("../config/team.default.json", import.meta.url), "utf8")).enableArtifactReadyDep, true);
   const brief = buildTaskContract(f.slices[0].id, f.slices[0], f.cwd); assert.match(brief, /TASK_CONTRACT\.md/); assert.match(brief, /Non-Goals/);
   publish(f.board, f.slices[0], f.cwd); accept(f.board, f.slices[0]); const aggregate = f.board.tasks.find(task => task.id === f.gate.parentTaskId)!;
   const artifact = materializeGateManifestArtifact(f.board, f.gate, f.cwd, join(agentDir, "team-reports", "phase-gates")); const reviewBrief = buildReviewContract(f.gate, aggregate, f.board, f.cwd); assert.ok(reviewBrief.includes(artifact)); assert.match(reviewBrief, /W-1 AC1/); assert.match(reviewBrief, /TASK_CONTRACT\.md/);
  } finally { await h.shutdown(); }
 });
 await test("actual receipt route self-settles a Gate machine slice from observed JSONL, never opens per-slice CP", async () => {
  const f = phase({ machine: true }); const task = f.slices[0]; const report = "Status: complete\nChanges: src/file-0.txt:1\nVerification: npm test exit 0\nRemaining issues: none.";
  childFile(task, f.cwd, report, true); put(join(f.cwd, "src/file-0.txt"), "fresh observed delivery\nverified\n");
  const h = harness(f.cwd, f.board); await h.start();
  try { await h.emit("context", { messages: [] }); const board = h.state().ledger, accepted = board.tasks.find((row: WorkTask) => row.id === task.id); assert.equal(accepted.status, "done"); assert.ok(accepted.structuredEvidence.executions.some((row: any) => row.command === "npm test" && row.exitCode === 0)); assert.equal(board.tasks.filter((row: WorkTask) => row.parentTaskId === task.id).length, 0); assert.equal(board.tasks.filter((row: WorkTask) => row.role === "cp").length, 1); }
  finally { await h.shutdown(); }
 });
 await test("actual Hosted child guard denies bash/MCP/wrappers for weak authoring, not just prompt advice", async () => {
  const cwd = workspace(), scope = { id: "W-DOC", writePaths: [join(cwd, "docs/phase.md")], isReadOnly: false, speculativeFileOnly: true };
  const marker = `PI_TEAMS_HOST_ROLE: cameron\nPI_TEAMS_HOST_SCOPE:${JSON.stringify(scope)}\nTEAM_TASK: W-DOC\nRole: cameron\nWrite Paths: ${scope.writePaths[0]}`;
  const h = harness(cwd, newLedger(cwd), { childScope: marker }); await h.start();
  try {
   assert.ok(h.activeTools().includes("write")); assert.ok(!h.activeTools().includes("bash"));
   for (const toolName of ["bash", "mcp_fixture", "codemode", "spawn_subsession"]) { const result = await h.emit("tool_call", { toolName, input: toolName === "bash" ? { command: "true" } : {}, toolCallId: `guard-${toolName}` }); assert.equal(result.block, true, toolName); assert.match(result.reason, /artifact_ready|file-only/); }
   const allowed = await h.emit("tool_call", { toolName: "write", input: { path: scope.writePaths[0], content: "bounded docs" }, toolCallId: "allowed-write" }); assert.notEqual(allowed.block, true, allowed.reason);
   h.entries.push({ type: "message", message: { role: "user", content: [{ type: "text", text: marker.replace(',"speculativeFileOnly":true', "") }] } });
   await h.emit("before_agent_start", { prompt: marker.replace(',"speculativeFileOnly":true', "") }); assert.ok(h.activeTools().includes("bash"), "resume scope refresh restores the creation-time base tool mask");
  } finally { await h.shutdown(); }
 });
 await test("weak external authoring can start early but final acceptance still waits for its upstream Gate", () => {
  const f = phase({ machine: true }); const delivery = publish(f.board, f.slices[0], f.cwd); assert.equal(autoAcceptTask(f.board, f.slices[0].id, [delivery.report], { cwd: f.cwd, cleanExit: true }), true);
  const [doc] = addTasks(f.board, [spec(f.request.id, "W-EARLY-DOC", { role: "cameron", dependsOn: [{ taskId: f.slices[0].id, mode: "artifact_ready" }], artifactReadyReversible: true, readPaths: ["src/file-0.txt"], writePaths: ["docs/early.md"], deliverables: ["docs/early.md"] })], f.cwd);
  assert.ok(readyTasks(f.board).includes(doc)); markDispatched(f.board, doc.id, doc.role, "early-doc"); publish(f.board, doc, f.cwd);
  assert.throws(() => accept(f.board, doc), /phase gate is not accepted/); gateReceipt(f); accept(f.board, doc); assert.equal(doc.status, "done");
  const aggregate = f.board.tasks.find(task => task.id === f.gate.parentTaskId)!;
  assert.throws(() => createReviewerTask(f.board, aggregate, "cp"), /accepted Gate history is immutable/);
 });
 await test("weak drift propagates transitively through finished authoring without reopening accepted history", () => {
  const f = weak(); markDispatched(f.board, f.consumer.id, f.consumer.role, "first-doc"); publish(f.board, f.consumer, f.cwd);
  const [second] = addTasks(f.board, [spec(f.request.id, "W-DOC-2", { role: "cameron", dependsOn: [{ taskId: f.consumer.id, mode: "artifact_ready" }], readPaths: ["docs/phase.md"], writePaths: ["docs/second.md"], deliverables: ["docs/second.md"], artifactReadyReversible: true })], f.cwd);
  markDispatched(f.board, second.id, second.role, "second-doc"); publish(f.board, second, f.cwd);
  put(join(f.cwd, "src/upstream.txt"), "transitive drift\n"); reconcileSpeculativeInputs(f.board);
  assert.equal(f.consumer.status, "ready"); assert.equal(second.status, "ready"); assert.match(second.reason!, /upstream_fingerprint_drifted/); assert.equal(second._dependencyPinHistory![0].pins[0].taskId, f.consumer.id); assert.ok(!readyTasks(f.board).includes(second));
 });
 await test("SHA fallback fails closed for missing/stale/cross-repo/unmerged proof after safe cleanup", () => {
  const f = phase({ git: true }); const task = f.slices[0], provision = provisionAutoWorktree(f.cwd, task.id); assert.equal(provision.ok, true, provision.reason);
  task.worktreeOwned = true; task.worktreePath = provision.worktreePath; task.worktreeBranch = provision.branch; task.isolation = "worktree"; task.readPaths = [join(task.worktreePath!, "src/file-0.txt")]; task.writePaths = [...task.readPaths];
  markDispatched(f.board, task.id, task.role, "proof-attempt"); task.sessionId = "proof-session"; task.dispatchedAt = new Date(Date.now() - 1000).toISOString();
  put(join(task.worktreePath!, "src/file-0.txt"), "clean committed behavior\n"); git(task.worktreePath!, "add", "."); git(task.worktreePath!, "commit", "-qm", "proof behavior"); publish(f.board, task, f.cwd, { write: false }); accept(f.board, task);
  const proof = structuredClone(task._worktreeCommitProof!); assert.ok(proof.sha); git(f.cwd, "merge", "--ff-only", task.worktreeBranch!); cleanupSafeWorktrees(f.cwd, { tasks: f.board.tasks, inactiveGraceMs: 0 }); assert.ok(!existsSync(task.worktreePath!));
  const unrelated = git(f.cwd, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "unmerged proof fixture");
  for (const invalid of [undefined, { ...proof, deliveryVersion: "old-attempt" }, { ...proof, contractHash: "old-contract" }, { ...proof, commonDir: root }, { ...proof, sha: unrelated }]) {
   task._worktreeCommitProof = invalid; refreshPhaseGates(f.board); assert.ok(!readyTasks(f.board).includes(f.gate)); assert.match(f.gate.reason!, /unavailable|not proven integrated/);
  }
  task._worktreeCommitProof = proof; refreshPhaseGates(f.board); assert.ok(readyTasks(f.board).includes(f.gate));
 });
 await test("a new writer attempt cannot inherit a prior commit proof even in the same clean tree", () => {
  const f = phase({ git: true }); const task = f.slices[0], provision = provisionAutoWorktree(f.cwd, task.id); assert.equal(provision.ok, true, provision.reason);
  task.worktreeOwned = true; task.worktreePath = provision.worktreePath; task.worktreeBranch = provision.branch; task.isolation = "worktree"; task.readPaths = [join(task.worktreePath!, "src/file-0.txt")]; task.writePaths = [...task.readPaths];
  const delivery = publish(f.board, task, f.cwd, { write: false }); assert.equal(delivery.published, true); assert.ok(task._worktreeCommitProof);
  updateTask(f.board, { id: task.id, status: "ready", evidence: [delivery.reportPath], reason: "Williams explicitly retries the stopped fixture" }); markDispatched(f.board, task.id, task.role, "new-proof-attempt");
  assert.equal(task._worktreeCommitProof, undefined); assert.equal(task._finishedDelivery, undefined); assert.equal(captureWorktreeCommitProof(task, f.cwd), false);
 });
 await test("an unaccepted archived Gate remains an explicit goal blocker", () => {
  const f = phase(); updateTask(f.board, { id: f.gate.id, status: "cancelled", evidence: ["user-authorized fixture cancellation"], reason: "Only the fixture reviewer was cancelled, not the goal" });
  assert.ok(completionBlockers(f.board).some(blocker => blocker.includes(f.gate.id)));
 });
 await test("actual CP Gate receipt passes only the pre-registered current aggregate, without review-of-review", async () => {
  const f = phase(); publish(f.board, f.slices[0], f.cwd); accept(f.board, f.slices[0]); refreshPhaseGates(f.board);
  const aggregate = f.board.tasks.find(task => task.id === f.gate.parentTaskId)!; materializeGateManifestArtifact(f.board, f.gate, f.cwd, join(agentDir, "team-reports", "phase-gates"));
  const text = "VERDICT: PASS\n" + aggregate.acceptance.map((criterion, i) => `CRITERION: AC${i + 1} PASS — ${join(f.cwd, "src/file-0.txt")}:1`).join("\n") + "\nADVISORY: none.\nNEXT: Continue the accepted phase.";
  childFile(f.gate, f.cwd, text); const h = harness(f.cwd, f.board); await h.start();
  try { await h.emit("context", { messages: [] }); const board = h.state().ledger; assert.equal(board.tasks.find((row: WorkTask) => row.id === f.gate.id).status, "done"); assert.equal(board.tasks.find((row: WorkTask) => row.id === aggregate.id).status, "done"); assert.equal(board.tasks.filter((row: WorkTask) => row.role === "cp").length, 1); assert.equal(board.reviewRecords.at(-1).verdict, "PASS"); }
  finally { await h.shutdown(); }
 });
 await test("missing or non-file-only Hosted profiles never declassify a known child into Williams", async () => {
  const file = join(agentDir, "agents/cameron.md"), saved = readFileSync(file, "utf8");
  try { for (const profile of [null, "---\ntools: bash\n---\nInvalid author-only fixture.\n"]) {
   if (profile === null) rmSync(file); else writeFileSync(file, profile);
   const cwd = workspace(), scope = { id: "W-LOCKED", writePaths: [join(cwd, "docs/locked.md")], isReadOnly: false, speculativeFileOnly: true };
   const h = harness(cwd, newLedger(cwd), { childScope: `PI_TEAMS_HOST_ROLE: cameron\nPI_TEAMS_HOST_SCOPE: ${JSON.stringify(scope)}\nTEAM_TASK: W-LOCKED` }); await h.start();
   try { assert.deepEqual(h.activeTools(), []); for (const toolName of ["bash", "write", "team_tasks", "Agent"]) { const blocked = await h.emit("tool_call", { toolName, toolCallId: "invalid-profile", input: { path: scope.writePaths[0], content: "no", command: "true" } }); assert.equal(blocked.block, true, toolName); } }
   finally { await h.shutdown(); }
  } } finally { writeFileSync(file, saved); }
 });
 await test("Native parent-header fallback reads the latest append-only scope and stopped-attempt permissions", () => {
  const cwd = workspace(), parent = join(cwd, "parent-ledger.jsonl"), old = { id: "W-NATIVE-DOC", role: "cameron", status: "running", writePaths: [join(cwd, "docs/old.md")], dependsOn: [{ taskId: "W-UP", mode: "artifact_ready" }] };
  const row = (data: any) => JSON.stringify({ type: "custom", customType: "team-child-lease", data }) + "\n";
  writeFileSync(parent, row(old)); const entries = [{ type: "message", message: { role: "user", content: `TEAM_TASK: ${old.id}\nRole: cameron\nWrite Paths: ${old.writePaths[0]}` } }];
  const first = detectSubagentTaskAssignment(entries, parent)!; assert.equal(first.speculativeFileOnly, true); assert.deepEqual(first.writePaths, old.writePaths); assert.equal(first.isReadOnly, false);
  const newer = { ...old, status: "reported", writePaths: [join(cwd, "docs/new.md")] }; writeFileSync(parent, row(old) + row(newer)); const current = detectSubagentTaskAssignment(entries, parent)!;
  assert.deepEqual(current.writePaths, newer.writePaths); assert.equal(current.isReadOnly, true); assert.equal(current.speculativeFileOnly, true);
 });
 await test("pending PASS checks its actual pinned fingerprint even when all declared output bytes are unchanged", () => {
  const f = weak({ deliverables: [], reviewTier: "llm", autoAccept: false }); markDispatched(f.board, f.consumer.id, f.consumer.role, "no-deliverables"); publish(f.board, f.consumer, f.cwd);
  const fingerprint = artefactFingerprint(f.cwd, f.consumer.writePaths), reviewer = createReviewerTask(f.board, f.consumer, "cp", fingerprint);
  f.consumer.status = "reviewing"; markDispatched(f.board, reviewer.id, "cp", "no-deliverables-cp"); reviewer.sessionId = "no-deliverables-cp-session";
  recordReview(f.board, { reviewTaskId: reviewer.id, workerTaskId: f.consumer.id, verdict: "PASS", checks: [{ criterion: f.consumer.acceptance[0], evidence: `${join(f.cwd, "docs/phase.md")}:1`, verified: true }], defects: [], nextActions: [], raw: "VERDICT: PASS", parsed: true, reasons: [], ...reviewCompletionOrigin(reviewer)!, createdAt: new Date().toISOString() }, { deliveryVersion: deliveryVersionOf(f.consumer), fingerprint });
  assert.equal(f.consumer.status, "reported"); assert.equal(f.consumer._pendingSettlement!.fingerprint, fingerprint); accept(f.board, f.upstream);
  assert.equal(reconcilePendingSettlements(f.board, { fingerprint: () => "DIFFERENT_CURRENT_FINGERPRINT" }), false); assert.equal(f.consumer.status, "reported");
  assert.equal(reconcilePendingSettlements(f.board, { fingerprint: () => fingerprint }), true); assert.equal(f.consumer.status, "done");
 });
 await test("weak authoring with no deliverables still freezes all writePaths and cannot accept post-PASS bytes", () => {
  const f = weak({ deliverables: [], reviewTier: "llm", autoAccept: false }); markDispatched(f.board, f.consumer.id, f.consumer.role, "no-output-pins"); publish(f.board, f.consumer, f.cwd);
  const fingerprint = artefactFingerprint(f.cwd, f.consumer.writePaths), reviewer = createReviewerTask(f.board, f.consumer, "cp", fingerprint);
  f.consumer.status = "reviewing"; markDispatched(f.board, reviewer.id, "cp", "no-output-pins-cp"); reviewer.sessionId = "no-output-pins-session";
  recordReview(f.board, { reviewTaskId: reviewer.id, workerTaskId: f.consumer.id, verdict: "PASS", checks: [{ criterion: f.consumer.acceptance[0], evidence: `${join(f.cwd, "docs/phase.md")}:1`, verified: true }], defects: [], nextActions: [], raw: "VERDICT: PASS", parsed: true, reasons: [], ...reviewCompletionOrigin(reviewer)!, createdAt: new Date().toISOString() }, { deliveryVersion: deliveryVersionOf(f.consumer), fingerprint });
  put(join(f.cwd, "docs/phase.md"), "changed after independent PASS\n"); accept(f.board, f.upstream);
  assert.equal(reconcilePendingSettlements(f.board, { fingerprint: () => fingerprint }), false); assert.throws(() => accept(f.board, f.consumer), /current_delivery_artifact_drifted/);
  assert.equal(recordArtifactPublication(f.board, f.consumer, f.cwd, true), false); assert.equal(f.consumer._finishedDelivery, undefined);
  reconcileSpeculativeInputs(f.board); assert.equal(f.consumer.status, "ready"); assert.match(f.consumer.reason!, /current_delivery_artifact_drifted/); assert.ok(f.consumer._dependencyPinHistory!.length);
  markDispatched(f.board, f.consumer.id, f.consumer.role, "fresh-no-deliverables-authoring"); publish(f.board, f.consumer, f.cwd); accept(f.board, f.consumer); assert.equal(f.consumer.status, "done");
 });
 await test("baseline branch ancestry and later different commits never certify an unintegrated dirty delivery", () => {
  const f = phase({ git: true }), task = f.slices[0], provision = provisionAutoWorktree(f.cwd, task.id); assert.equal(provision.ok, true, provision.reason);
  task.worktreeOwned = true; task.worktreePath = provision.worktreePath; task.worktreeBranch = provision.branch; task.isolation = "worktree"; task.readPaths = [join(task.worktreePath!, "src/file-0.txt")]; task.writePaths = [...task.readPaths];
  put(task.writePaths[0], "terminal dirty delivery\n"); publish(f.board, task, f.cwd, { write: false }); accept(f.board, task); const frozen = structuredClone(task._finishedDelivery!);
  assert.equal(task._worktreeCommitProof, undefined); refreshPhaseGates(f.board); assert.ok(!readyTasks(f.board).includes(f.gate)); assert.match(f.gate.reason!, /unintegrated worktree delivery/);
  put(task.writePaths[0], "different bytes committed after terminal ingestion\n"); git(task.worktreePath!, "add", "."); git(task.worktreePath!, "commit", "-qm", "not the delivered bytes");
  assert.equal(captureWorktreeCommitProof(task, f.cwd), false); assert.equal(recordArtifactPublication(f.board, task, f.cwd, true), false); assert.deepEqual(task._finishedDelivery, frozen);
  refreshPhaseGates(f.board); assert.ok(!readyTasks(f.board).includes(f.gate)); assert.match(f.gate.reason!, /frozen terminal bytes/);
 });
 await test("late clean SHA capture is allowed only for the identical frozen delivery bytes", () => {
  const f = phase({ git: true }), task = f.slices[0], provision = provisionAutoWorktree(f.cwd, task.id); assert.equal(provision.ok, true, provision.reason);
  task.worktreeOwned = true; task.worktreePath = provision.worktreePath; task.worktreeBranch = provision.branch; task.isolation = "worktree"; task.readPaths = [join(task.worktreePath!, "src/file-0.txt")]; task.writePaths = [...task.readPaths];
  put(task.writePaths[0], "the exact frozen terminal bytes\n"); publish(f.board, task, f.cwd, { write: false }); accept(f.board, task); assert.equal(task._worktreeCommitProof, undefined);
  git(task.worktreePath!, "add", "."); git(task.worktreePath!, "commit", "-qm", "commit only the delivered bytes"); assert.equal(captureWorktreeCommitProof(task, f.cwd), true); assert.equal(task._worktreeCommitProof!.pathsHash, task._finishedDelivery!.pathsHash);
  git(f.cwd, "merge", "--ff-only", task.worktreeBranch!); refreshPhaseGates(f.board); assert.ok(readyTasks(f.board).includes(f.gate));
 });
 await test("Gate ESCALATE closes a blocked epoch, not accepted history, and Williams can explicitly rearm", () => {
  const f = phase(); publish(f.board, f.slices[0], f.cwd); accept(f.board, f.slices[0]); gateReceipt(f, "ESCALATE");
  const prior = f.board.reviewRecords.at(-1)!, oldAttempt = f.gate.reviewAttemptId, priorRaw = JSON.stringify(prior);
  assert.equal(f.gate.status, "blocked"); assert.equal(f.board.tasks.find(task => task.id === f.gate.parentTaskId)!.status, "blocked"); assert.equal(f.slices[0].status, "done"); assert.equal(f.gate.runId, undefined); assert.equal(f.gate.sessionId, undefined); assert.equal(f.gate.reviewHistory!.at(-1)!.lastVerdict, "ESCALATE");
  assert.ok(completionBlockers(f.board).some(blocker => blocker.includes(f.gate.id))); updateTask(f.board, { id: f.gate.id, status: "ready", evidence: [...f.gate.evidence, "Williams resolved the scoped fixture arbitration"], reason: "Explicitly re-review the unchanged phase after arbitration" });
  assert.notEqual(f.gate.reviewAttemptId, oldAttempt); assert.equal(f.gate.kind, "gate"); assert.equal(JSON.stringify(prior), priorRaw); gateReceipt(f, "PASS");
  assert.equal(f.gate.status, "done"); assert.equal(f.board.tasks.find(task => task.id === f.gate.parentTaskId)!.status, "done"); assert.equal(JSON.stringify(prior), priorRaw); assert.equal(f.slices[0].status, "done");
 });
 await test("actual Gate receipt cannot manufacture an origin from a current slot when its dispatch lease is absent", async () => {
  const f = phase(); publish(f.board, f.slices[0], f.cwd); accept(f.board, f.slices[0]); const aggregate = f.board.tasks.find(task => task.id === f.gate.parentTaskId)!;
  materializeGateManifestArtifact(f.board, f.gate, f.cwd, join(agentDir, "team-reports", "phase-gates")); childFile(f.gate, f.cwd, "VERDICT: PASS\n" + aggregate.acceptance.map((criterion, i) => `CRITERION: AC${i + 1} PASS — ${join(f.cwd, "src/file-0.txt")}:1`).join("\n"));
  const h = harness(f.cwd, f.board); for (let i = h.entries.length - 1; i >= 0; i--) if (h.entries[i].customType === "team-child-lease") h.entries.splice(i, 1); await h.start();
  try { await assert.rejects(h.emit("context", { messages: [] }), /complete dispatch origin|legacy\/originless PASS/); assert.equal(h.state().ledger.reviewRecords.length, 0); assert.notEqual(h.state().ledger.tasks.find((task: WorkTask) => task.id === f.gate.id).status, "done"); }
  finally { await h.shutdown(); }
 });
 await test("a Git-clean ignored output cannot borrow baseline SHA ancestry as committed delivery proof", () => {
  const f = phase({ git: true }), task = f.slices[0]; put(join(f.cwd, ".gitignore"), "src/ignored.txt\n"); git(f.cwd, "add", ".gitignore"); git(f.cwd, "commit", "-qm", "ignore output fixture");
  const provision = provisionAutoWorktree(f.cwd, task.id); assert.equal(provision.ok, true, provision.reason); task.worktreeOwned = true; task.worktreePath = provision.worktreePath; task.worktreeBranch = provision.branch; task.isolation = "worktree";
  task.readPaths = [join(task.worktreePath!, "src/ignored.txt")]; task.writePaths = [...task.readPaths]; task.deliverables = ["src/ignored.txt"]; put(task.writePaths[0], "ignored is not committed\n");
  assert.equal(git(task.worktreePath!, "status", "--porcelain=v1", "--untracked-files=all"), ""); publish(f.board, task, f.cwd, { write: false }); accept(f.board, task);
  assert.equal(task._worktreeCommitProof, undefined); assert.equal(captureWorktreeCommitProof(task, f.cwd), false); refreshPhaseGates(f.board); assert.ok(!readyTasks(f.board).includes(f.gate)); assert.match(f.gate.reason!, /unintegrated worktree delivery/);
 });
 console.log(`\n${passed} v1.4 Gate/dependency contract tests passed`);
} finally {
 if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
 if (originalDisableNative === undefined) delete process.env.PI_TEAMS_DISABLE_NATIVE_SPAWN; else process.env.PI_TEAMS_DISABLE_NATIVE_SPAWN = originalDisableNative;
 rmSync(root, { recursive: true, force: true });
}

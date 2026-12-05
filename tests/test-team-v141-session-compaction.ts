/** Owned offline fixtures only: no existing session, daemon, installation or model is used. */
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { defaultConfig, initialState, stateFromEntries, detectSubagentTaskAssignment, computeStateDelta, applyStateDelta } from "../extensions/team.ts";
import { newLedger, addRequest, addTasks, projectChildLease } from "../team-ledger.ts";
import { TeamSidecarStore, STATE_REF_TYPE, persistenceAnchor, persistenceType, legacyPersistenceKind } from "../team-persistence.ts";
import { backupTeamSession, buildTeamSessionCandidate, canonicalSessionJson, hashTeamSessionValue, streamTeamSessionRows, COMPACTION_MAX_LINE_BYTES, createLegacyCandidateCodec, scanTeamSession } from "../team-session-compact.ts";
import { parseCompactArguments, runCompactCommand } from "../scripts/compact-team-session.mjs";
import { parseReopenArguments, verifyTeamSessionReopen, rememberLease, assertSdkSessionVersion } from "../scripts/verify-team-session-reopen.mjs";
import { FixtureSessionManager, fixtureContext, persistenceHarness } from "./helpers/team-persistence-fixture.ts";
const root = mkdtempSync(join(tmpdir(), "team-session-compaction-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR, previousNative = process.env.PI_TEAMS_DISABLE_NATIVE_SPAWN;
process.env.PI_CODING_AGENT_DIR = root; process.env.PI_TEAMS_DISABLE_NATIVE_SPAWN = "1";
const cfg = defaultConfig(), store = new TeamSidecarStore(root), codec = createLegacyCandidateCodec(store);
let passed = 0, serial = 0;
const test = async (name: string, run: () => unknown | Promise<unknown>) => { await run(); passed++; console.log(`✓ ${name}`); };
function fixture() {
 const directory = join(root, `case-${++serial}`); mkdirSync(directory, { mode: 0o700 });
 const manager = new FixtureSessionManager(directory), board = newLedger(directory);
 addRequest(board, "preserve every original task and observation", "owned fixture");
 addTasks(board, [{ id: "W-1", title: "one bounded loop", role: "bridges", requestIds: [board.requests[0].id], dependsOn: [], readPaths: ["src/a.ts"], writePaths: ["artifacts/a.txt"], acceptance: ["file: artifacts/a.txt"], reviewTier: "none" }], directory);
 const task = board.tasks[0]; task.status = "uncertain"; task.runId = "owned-run"; task.sessionId = "owned-child"; task.dispatchedAt = new Date(Date.now() - 2000).toISOString();
 task.reviewAttemptId = "owned-review-nonce"; task.reviewEpoch = 7; task.reviewDispatchToken = "owned-review-token"; task.reviewFingerprint = "owned-fingerprint";
 task.structuredEvidence = { commands: [], logs: [], screenshots: [], limitations: [], defects: [], counts: {}, nextActions: [], sourceLength: 15000, extractedAt: new Date().toISOString(), executions: Array.from({ length: 237 }, (_, i) => ({ command: `owned observation ${i} ${"evidence ".repeat(30)}`, exitCode: i === 236 ? 7 : 0 })) };
 const state = initialState(cfg); state.enabled = true; state.ledger = board;
 state.roleModel.booker = "owned/model-before";
 const first = manager.appendMessage({ role: "user", content: "Original task and its exact requirements", timestamp: Date.now() });
 manager.appendCustomEntry("team-state", state);
 const lease = manager.appendCustomEntry("team-child-lease", structuredClone(task));
 manager.appendCustomEntry("team-run", { taskId: task.id, runId: task.runId, role: task.role, description: "owned completed observation", status: "reported", at: task.dispatchedAt, sessionId: task.sessionId });
 manager.appendCustomEntry("team-state-delta", { v: 1, at: new Date().toISOString(), top: { roleModel: { ...state.roleModel, booker: "owned/model-after" } } });
 const point = manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Original implementation context" }], timestamp: Date.now() });
 manager.appendCustomEntry("context_edit", { targetIds: [first, lease], originalText: "keep original ACP targets" });
 const left = manager.appendMessage({ role: "user", content: "Left branch requirement", timestamp: Date.now() });
 manager.branch(point);
 manager.appendCustomEntry("unrelated-extension", { literal: "untouched", array: [1, 2, 3] });
 const right = manager.appendMessage({ role: "user", content: "Right branch requirement", timestamp: Date.now() });
 return { directory, manager, board, task, state, source: manager.file, left, right, candidate: join(directory, "candidate.jsonl"), backup: join(directory, "original-backup.jsonl") };
}
function cliOutput() {
 const directory = join(root, `cli-output-${++serial}`); mkdirSync(directory, { mode: 0o700 });
 return { directory, backup: join(directory, "backup.jsonl"), candidate: join(directory, "candidate.jsonl"), report: join(directory, "proof.json") };
}
function rows(file: string): any[] { return readFileSync(file, "utf8").trimEnd().split("\n").map(line => JSON.parse(line)); }
function branch(entries: any[], leaf: string): any[] {
 const byId = new Map(entries.filter(e => e.type !== "session").map(e => [e.id, e])); const result: any[] = [];
 for (let id: string | null = leaf; id;) { const entry = byId.get(id); assert.ok(entry); result.unshift(entry); id = entry.parentId; }
 return result;
}
function reopenedFixture(directory: string, file: string): FixtureSessionManager {
 const original = rows(file), manager = new FixtureSessionManager(directory);
 Object.assign(manager, { header: original[0], file, entries: original.slice(1), leaf: original.at(-1).id, serial: original.length });
 return manager;
}
function decodeRows(file: string, inventory: ReturnType<typeof scanTeamSession>): any[] {
 return rows(file).map(entry => legacyPersistenceKind(entry) ? codec.decode(entry, inventory) : entry);
}
try {
 await test("incremental canonical hash preserves exact arrays, undefined and literal prototype data", () => {
  const value = { data: JSON.parse('{"__proto__":{"safe":true}}'), array: [undefined, 3, "literal"], missing: undefined };
  assert.equal(hashTeamSessionValue(value), createHash("sha256").update(canonicalSessionJson(value)).digest("hex"));
 });
 await test("owned replay matches pure public delta application without mutating any snapshot or patch", () => {
  const f = fixture(), now = Date.now(), snapshot = { type: "custom", customType: "team-state", timestamp: new Date(now).toISOString(), data: structuredClone(f.state) };
  const base = stateFromEntries([snapshot], cfg, now, { configMtimeMs: 0 }).state, states = [structuredClone(base)];
  let next = structuredClone(states.at(-1)!); next.ledger!.tasks[0].status = "reported";
  next.ledger!.tasks[0].structuredEvidence!.executions![0].command = "changed owned observation";
  addRequest(next.ledger!, "extra bounded fixture request", "owned fixture");
  addTasks(next.ledger!, [{ id: "W-extra", title: "isolated extra fixture", role: "bridges", requestIds: [next.ledger!.requests.at(-1)!.id], dependsOn: [], readPaths: ["src/b.ts"], writePaths: ["artifacts/b.txt"], acceptance: ["file: artifacts/b.txt"], reviewTier: "none" }], f.directory);
  states.push(next);
  next = structuredClone(next); next.ledger!.tasks.reverse(); next.ledger!.requests.reverse();
  next.ledger!.reviewRecords = [{ at: new Date(now).toISOString(), taskId: "W-extra", reviewerTaskId: "W-rev-extra", verdict: "REWORK", summary: "owned fixture", evidence: ["artifact: owned fixture"] } as any];
  (next as any).literal = JSON.parse('{"__proto__":{"owned":true},"array":[1,2]}'); states.push(next);
  next = structuredClone(next); next.ledger!.tasks = next.ledger!.tasks.filter(task => task.id !== "W-extra");
  next.ledger!.requests = next.ledger!.requests.slice(0, 1); next.ledger!.reviewRecords = []; delete (next as any).literal; states.push(next);
  next = structuredClone(next); delete next.ledger; states.push(next);
  next = structuredClone(base); states.push(next);
  const patches = states.slice(1).map((state, index) => computeStateDelta(states[index], state));
  const entries = [snapshot, ...patches.map(data => ({ type: "custom", customType: "team-state-delta", timestamp: new Date(now).toISOString(), data }))];
  const original = structuredClone(entries); let expected = structuredClone(base);
  for (const delta of patches) { const previous = expected, copy = structuredClone(previous); expected = applyStateDelta(previous, delta, cfg); assert.deepEqual(previous, copy); }
  const replayed = stateFromEntries(entries, cfg, now, { configMtimeMs: 0 });
  assert.deepEqual(replayed.state, expected); assert.deepEqual(entries, original);
  replayed.state.ledger!.tasks[0].structuredEvidence!.executions![0].command = "mutated result only";
  assert.deepEqual(entries, original);
 });
 await test("lazy original replay has the exact same state, runs and model clocks as array replay", () => {
  const f = fixture(), inventory = scanTeamSession(f.source), now = Date.now(), selected = new Set(branch(rows(f.source), f.right).map(e => e.id));
  function* entries() { for (const row of streamTeamSessionRows(f.source, inventory.sourceSignature)) if (!row.header && selected.has(row.entry.id)) yield row.entry; }
  assert.deepEqual(stateFromEntries(entries(), cfg, now), stateFromEntries(branch(rows(f.source), f.right), cfg, now));
 });
 await test("lazy complete checkpoints reset old runs and provenance exactly like latest-array replay", () => {
  const f = fixture();
  const ref = store.prepare("state", { v: 2, state: f.state, runs: [], replay: { roleModelAt: { booker: 120 }, roleThinkingAt: {}, lastUnavailableEntryAt: {} } }, fixtureContext(f.manager), persistenceAnchor(f.manager));
  f.manager.appendCustomEntry(STATE_REF_TYPE, ref);
  const inventory = scanTeamSession(f.source), now = Date.now(), options = { resolvePersistence: (e: any) => store.read(e, fixtureContext(f.manager)) };
  function* entries() { for (const row of streamTeamSessionRows(f.source, inventory.sourceSignature)) if (!row.header) yield row.entry; }
  assert.deepEqual(stateFromEntries(entries(), cfg, now, options), stateFromEntries(f.manager.getBranch(), cfg, now, options));
  assert.throws(() => stateFromEntries(entries(), cfg, now), /TEAM_PERSISTENCE_RESOLVER/);
 });
 await test("lazy row reader rejects partial input and a stale captured signature", () => {
  const f = fixture(), inventory = scanTeamSession(f.source), invalid = join(f.directory, "partial.jsonl");
  writeFileSync(invalid, readFileSync(f.source).subarray(0, -1));
  assert.throws(() => [...streamTeamSessionRows(invalid)], /TEAM_COMPACTION_PARTIAL/);
  f.manager.appendMessage({ role: "user", content: "changed after capture", timestamp: Date.now() });
  assert.throws(() => [...streamTeamSessionRows(f.source, inventory.sourceSignature)], /TEAM_COMPACTION_CHANGED/);
 });
 await test("CLI refuses missing/duplicate flags, unsafe outputs and every replace command", () => {
  const f = fixture();
  assert.throws(() => parseCompactArguments(["replace", "--source", f.source]));
  assert.throws(() => parseCompactArguments(["inspect", "--source"]));
  assert.throws(() => parseCompactArguments(["inspect", "--source", f.source, "--source", f.source]));
  assert.throws(() => parseCompactArguments(["prepare", "--source", f.source, "--backup", f.source, "--candidate", f.candidate, "--agent-directory", root, "--report", join(f.directory, "proof.json")]));
 });
 await test("CLI prepare produces private byte-identical backup and candidate proof only", () => {
  const f = fixture(), output = cliOutput(), before = scanTeamSession(f.source), reportPath = output.report;
  const options = parseCompactArguments(["prepare", "--source", f.source, "--backup", output.backup, "--candidate", output.candidate, "--agent-directory", root, "--report", reportPath]);
  const proof = runCompactCommand(options);
  assert.equal(proof.originalReplaced, false); assert.equal(proof.runtimeRpcCalled, false); assert.equal(proof.allOriginalRowsEquivalent, true);
  assert.equal(proof.original.sha256, before.sha256); assert.equal(proof.backup.sha256, before.sha256);
  assert.equal(scanTeamSession(f.source).sourceSignature, before.sourceSignature); assert.equal(lstatSync(reportPath).mode & 0o777, 0o600);
  assert.throws(() => parseCompactArguments(["prepare", "--source", f.source, "--backup", output.backup, "--candidate", output.candidate, "--agent-directory", root, "--report", reportPath]));
 });
 await test("SDK proof arguments cannot target the source or an existing proof report", () => {
  const f = fixture(), output = cliOutput(), reportPath = output.report;
  const args = ["--source", f.source, "--candidate", output.candidate, "--agent-directory", root, "--sdk-index", join(root, "public-index.js"), "--probe-directory", output.directory, "--report", reportPath];
  assert.equal(parseReopenArguments(args).source, f.source);
  assert.throws(() => parseReopenArguments([...args, "--leaf"]));
  writeFileSync(reportPath, "keep me"); assert.throws(() => parseReopenArguments(args));
  assert.equal(readFileSync(reportPath, "utf8"), "keep me");
 });
 await test("CLI copies and SDK forks cannot be auto-discovered inside original/managed session directories", () => {
  const f = fixture(), output = cliOutput(), managed = join(root, "sessions"); mkdirSync(managed, { recursive: true, mode: 0o700 });
  const args = (backup: string, candidate: string) => ["prepare", "--source", f.source, "--backup", backup, "--candidate", candidate, "--agent-directory", root, "--report", output.report];
  chmodSync(dirname(f.source), 0o700);
  assert.throws(() => parseCompactArguments(args(join(dirname(f.source), "bad-copy.jsonl"), output.candidate)), /session directories/);
  assert.throws(() => parseCompactArguments(args(join(managed, "bad-backup.jsonl"), output.candidate)), /session directories/);
  assert.throws(() => runCompactCommand({ command: "replace", source: f.source }), /intentionally unavailable/);
 });
 await test("scope-only empty/missing run IDs remain distinct and never gain an execution identity", () => {
  const f = fixture(), leases = new Map();
  for (const data of [{ id: "W-scope-a", runId: "", role: "bridges", writePaths: ["a.ts"] }, { id: "W-scope-b", role: "bridges", writePaths: ["b.ts"] }]) rememberLease(leases, { type: "custom", customType: "team-child-lease", data }, store, fixtureContext(f.manager));
  assert.equal(leases.size, 2); assert.deepEqual([...leases.values()].map(value => value.taskId).sort(), ["W-scope-a", "W-scope-b"]);
  for (const value of leases.values()) { assert.equal(value.scope.status, undefined); assert.ok(value.scope.runId === undefined || value.scope.runId === ""); }
 });
 await test("SDK header migration is refused before an opener can rewrite the candidate", async () => {
  assert.doesNotThrow(() => assertSdkSessionVersion(3, 3));
  for (const version of [2, 4, undefined, "3"]) assert.throws(() => assertSdkSessionVersion(version, 3), /session-version migration/);
  const f = fixture(), output = cliOutput(), all = rows(f.source); all[0].version = 2; f.manager.header.version = 2;
  writeFileSync(f.source, all.map(value => JSON.stringify(value)).join("\n") + "\n");
  buildTeamSessionCandidate(f.source, output.candidate, codec);
  const originalHash = scanTeamSession(f.source).sha256, candidateHash = scanTeamSession(output.candidate).sha256;
  const marker = join(output.directory, "sdk-open-was-called"), sdk = join(output.directory, "fake-public-index.mjs");
  writeFileSync(sdk, `import { writeFileSync } from 'node:fs'; export const CURRENT_SESSION_VERSION=3; export const SessionManager={open(){writeFileSync(${JSON.stringify(marker)},'unexpected rewrite');throw new Error('SDK open called');}};`, { mode: 0o600 });
  const options = parseReopenArguments(["--source", f.source, "--candidate", output.candidate, "--agent-directory", root, "--sdk-index", sdk, "--probe-directory", output.directory, "--report", output.report]);
  await assert.rejects(() => verifyTeamSessionReopen(options), /session-version migration/);
  assert.equal(existsSync(marker), false); assert.equal(scanTeamSession(f.source).sha256, originalHash); assert.equal(scanTeamSession(output.candidate).sha256, candidateHash);
 });
 await test("inventory retains exact root, four target IDs, branch point and resume leaf", () => {
  const f = fixture(), inv = scanTeamSession(f.source);
  assert.equal(inv.entryCount, f.manager.getEntries().length); assert.equal(inv.lastEntryId, f.right);
  assert.deepEqual(inv.leaves, [f.left, f.right]); assert.equal(inv.branchPoints.length, 1);
  assert.equal(inv.customCounts["team-state-delta"], 1); assert.ok(inv.largestLineBytes < COMPACTION_MAX_LINE_BYTES);
 });
 await test("verified backup is byte-identical, durable/private and never changes source", () => {
  const f = fixture(), before = scanTeamSession(f.source), result = backupTeamSession(f.source, f.backup);
  assert.equal(result.backup.sha256, before.sha256); assert.ok(readFileSync(f.source).equals(readFileSync(f.backup)));
  assert.equal(lstatSync(f.backup).mode & 0o777, 0o600); assert.equal(scanTeamSession(f.source).sourceSignature, before.sourceSignature);
 });
 await test("backup cannot overwrite an existing path or replace its original", () => {
  const f = fixture(); backupTeamSession(f.source, f.backup);
  assert.throws(() => backupTeamSession(f.source, f.backup), /TEAM_COMPACTION_EXISTS/);
  assert.throws(() => backupTeamSession(f.source, f.source), /TEAM_COMPACTION_PATH/);
 });
 await test("candidate preserves all nodes, timestamps, branches, ACP data and non-team bytes", () => {
  const f = fixture(), result = buildTeamSessionCandidate(f.source, f.candidate, codec);
  assert.equal(result.converted, 4); assert.equal(result.allOriginalRowsEquivalent, true);
  assert.equal(result.source.treeSha256, result.candidate.treeSha256); assert.deepEqual(result.source.leaves, result.candidate.leaves);
  assert.deepEqual(decodeRows(f.candidate, result.source), rows(f.source)); assert.ok(result.candidate.bytes < result.source.bytes);
  const original = rows(f.source).find(e => e.customType === "context_edit"), compact = rows(f.candidate).find(e => e.customType === "context_edit");
  assert.deepEqual(compact, original); assert.equal(lstatSync(f.candidate).mode & 0o777, 0o600);
 });
 await test("typed archives preserve all 237 observations, nonce, epoch and exact uncertain lease", () => {
  const f = fixture(), result = buildTeamSessionCandidate(f.source, f.candidate, codec), decoded = decodeRows(f.candidate, result.source);
  const task = decoded.find(e => e.customType === "team-state").data.ledger.tasks[0];
  assert.deepEqual(task.structuredEvidence, f.task.structuredEvidence); assert.equal(task.structuredEvidence.executions.length, 237);
  assert.equal(task.structuredEvidence.executions[236].exitCode, 7); assert.equal(task.reviewEpoch, 7); assert.equal(task.reviewAttemptId, "owned-review-nonce");
  assert.deepEqual(decoded.find(e => e.customType === "team-child-lease").data, rows(f.source).find(e => e.customType === "team-child-lease").data);
 });
 await test("both original branch replays and role-model provenance remain equivalent", () => {
  const f = fixture(), result = buildTeamSessionCandidate(f.source, f.candidate, codec), now = Date.now();
  for (const leaf of [f.left, f.right]) {
   const old = stateFromEntries(branch(rows(f.source), leaf), cfg, now);
   const fresh = stateFromEntries(branch(rows(f.candidate), leaf), cfg, now, { resolvePersistence: e => store.read(e, { sessionId: result.source.header.id as string, sessionFile: f.source, header: result.source.header }) });
   assert.deepEqual(fresh, old); assert.equal(fresh.state.ledger?.tasks[0].status, "uncertain");
  }
 });
 await test("wrong typed archive cannot masquerade as a complete state checkpoint", () => {
  const f = fixture(), result = buildTeamSessionCandidate(f.source, f.candidate, codec);
  const ref = rows(f.candidate).find(e => e.customType === "team-child-lease-legacy-ref");
  assert.throws(() => store.read({ ...ref, customType: STATE_REF_TYPE }, { sessionId: result.source.header.id as string, sessionFile: f.source, header: result.source.header }));
 });
 await test("unrelated existing v2 references are byte-identical passthroughs", () => {
  const f = fixture();
  const ref = store.prepare("state", { v: 2, state: f.state, runs: [], replay: { roleModelAt: {}, roleThinkingAt: {}, lastUnavailableEntryAt: {} } }, fixtureContext(f.manager), persistenceAnchor(f.manager));
  f.manager.appendCustomEntry(persistenceType("state"), ref);
  const result = buildTeamSessionCandidate(f.source, f.candidate, codec);
  assert.deepEqual(rows(f.source).find(e => e.customType === STATE_REF_TYPE), rows(f.candidate).find(e => e.customType === STATE_REF_TYPE));
  assert.equal(result.converted, 4);
 });
 await test("owned same-path reopen restores global leases without promoting uncertain work", async () => {
  const f = fixture(); backupTeamSession(f.source, f.backup); buildTeamSessionCandidate(f.source, f.candidate, codec);
  // A same-path replacement is simulated ONLY for this owned disposable fixture.
  writeFileSync(f.source, readFileSync(f.candidate));
  const manager = reopenedFixture(f.directory, f.source), harness = persistenceHarness(root, newLedger(f.directory), manager, { seed: false, conversation: false });
  await harness.start();
  try { assert.equal(harness.state().ledger?.tasks[0].status, "uncertain"); assert.equal(harness.launches.length, 0); }
  finally { await harness.shutdown(); }
  assert.equal(rows(f.backup).find(e => e.customType === "team-child-lease").data.runId, "owned-run");
 });
 await test("owned same-path scoped child inherits the exact old run and write lock", () => {
  const f = fixture(); buildTeamSessionCandidate(f.source, f.candidate, codec); writeFileSync(f.source, readFileSync(f.candidate));
  const scope = { ...projectChildLease(f.task), parentTaskFile: f.source };
  const child = [{ type: "session", id: "owned-child" }, { type: "message", message: { role: "user", content: `PI_TEAMS_HOST_ROLE: bridges\nPI_TEAMS_HOST_SCOPE: ${JSON.stringify(scope)}\nTEAM_TASK: W-1` } }];
  const assignment = detectSubagentTaskAssignment(child, f.source, { childSessionId: "owned-child" });
  assert.ok(assignment); assert.equal(assignment.id, f.task.id); assert.equal(assignment.isReadOnly, false); assert.deepEqual(assignment.writePaths, f.task.writePaths);
  assert.equal(detectSubagentTaskAssignment(child, f.source, { childSessionId: "wrong-child" })?.isReadOnly, true);
 });
 await test("genuine scope-only historical birth resumes, but explicit v2 cannot downgrade to that unbound scope", () => {
  const f = fixture(), scope = { id: "W-legacy-scope-only", role: "bridges", writePaths: ["src/legacy.ts"] };
  f.manager.appendCustomEntry("team-child-lease", scope);
  buildTeamSessionCandidate(f.source, f.candidate, codec);
  const birth = { id: scope.id, writePaths: ["src/forged.ts"], isReadOnly: false };
  const oldMeta = [{ type: "custom", customType: "pi-web:subagent", data: { scope: birth } }];
  const before = detectSubagentTaskAssignment(oldMeta, f.source, { childSessionId: "old-scope-child" });
  const after = detectSubagentTaskAssignment(oldMeta, f.candidate, { childSessionId: "old-scope-child" });
  assert.deepEqual(after, before); assert.equal(after?.isReadOnly, false); assert.deepEqual(after?.writePaths, scope.writePaths);
  const explicitV2 = [{ type: "custom", customType: "pi-web:subagent", data: { scope: { ...birth, persistenceVersion: 2, persistenceDirectory: root } } }];
  const denied = detectSubagentTaskAssignment(explicitV2, f.candidate, { childSessionId: "new-unbound-child" });
  assert.equal(denied?.isReadOnly, true); assert.deepEqual(denied?.writePaths, []);
 });
 await test("an encoder cannot rewrite IDs, parents or timestamps", () => {
  const f = fixture();
  assert.throws(() => buildTeamSessionCandidate(f.source, f.candidate, { encode: (e, i) => ({ ...codec.encode(e, i), parentId: null }), decode: codec.decode }), /TEAM_(COMPACTION_(EQUIVALENCE|TREE)|PERSISTENCE_ANCHOR)/);
 });
 await test("post-serialization verification catches a malicious toJSON metadata rewrite", () => {
  const f = fixture();
  const malicious = { encode(e: any, i: any) { const encoded = codec.encode(e, i); Object.defineProperty(encoded, "toJSON", { enumerable: false, value: () => ({ ...encoded, timestamp: "1900-01-01T00:00:00.000Z" }) }); return encoded; }, decode: codec.decode };
  assert.throws(() => buildTeamSessionCandidate(f.source, f.candidate, malicious), /TEAM_(COMPACTION_EQUIVALENCE|PERSISTENCE_ANCHOR)/);
 });
 await test("partial journal and invalid UTF-8 fail closed", () => {
  const f = fixture(), partial = join(f.directory, "partial.jsonl"), invalid = join(f.directory, "invalid.jsonl");
  writeFileSync(partial, readFileSync(f.source).subarray(0, -1)); assert.throws(() => scanTeamSession(partial));
  writeFileSync(invalid, Buffer.concat([readFileSync(f.source), Buffer.from([0xff, 0x0a])])); assert.throws(() => scanTeamSession(invalid));
 });
 await test("duplicate IDs and missing parents fail closed", () => {
  const f = fixture(), a = rows(f.source), duplicate = join(f.directory, "duplicate.jsonl"), missing = join(f.directory, "missing.jsonl");
  a[2].id = a[1].id; writeFileSync(duplicate, a.map(e => JSON.stringify(e)).join("\n") + "\n"); assert.throws(() => scanTeamSession(duplicate), /TEAM_COMPACTION_ID/);
  const b = rows(f.source); b[2].parentId = "missing-parent"; writeFileSync(missing, b.map(e => JSON.stringify(e)).join("\n") + "\n"); assert.throws(() => scanTeamSession(missing), /TEAM_COMPACTION_PARENT/);
 });
 await test("line bounds reject oversized input without parsing an unbounded journal", () => {
  const f = fixture(), oversized = join(f.directory, "oversized.jsonl");
  writeFileSync(oversized, JSON.stringify(rows(f.source)[0]) + "\n" + "x".repeat(COMPACTION_MAX_LINE_BYTES + 1) + "\n");
  assert.throws(() => scanTeamSession(oversized), /TEAM_COMPACTION_SIZE/);
 });
 await test("source mutation during encoding invalidates the entire candidate", () => {
  const f = fixture(); let changed = false;
  const racing = { encode(e: any, i: any) { if (!changed) { changed = true; f.manager.appendMessage({ role: "user", content: "owned racing append", timestamp: Date.now() }); } return codec.encode(e, i); }, decode: codec.decode };
  assert.throws(() => buildTeamSessionCandidate(f.source, f.candidate, racing), /TEAM_COMPACTION_CHANGED/);
 });
 await test("unsafe destination, symlinked source and existing candidate are refused", () => {
  const f = fixture(), publicDirectory = join(f.directory, "public"); mkdirSync(publicDirectory, { mode: 0o755 }); chmodSync(publicDirectory, 0o755);
  assert.throws(() => buildTeamSessionCandidate(f.source, join(publicDirectory, "candidate.jsonl"), codec), /TEAM_COMPACTION_DIRECTORY/);
  const link = join(f.directory, "linked.jsonl"); symlinkSync(f.source, link); assert.throws(() => scanTeamSession(link), /TEAM_COMPACTION_FILE/);
  buildTeamSessionCandidate(f.source, f.candidate, codec); assert.throws(() => buildTeamSessionCandidate(f.source, f.candidate, codec), /TEAM_COMPACTION_EXISTS/);
 });
 await test("failed equivalence proof leaves source and verified backup unchanged", () => {
  const f = fixture(), source = scanTeamSession(f.source); backupTeamSession(f.source, f.backup);
  assert.throws(() => buildTeamSessionCandidate(f.source, f.candidate, { encode: codec.encode, decode: () => ({ type: "custom", id: "wrong", data: {} }) }), /TEAM_COMPACTION_EQUIVALENCE/);
  assert.equal(scanTeamSession(f.source).sha256, source.sha256); assert.equal(scanTeamSession(f.backup).sha256, source.sha256); assert.ok(existsSync(f.candidate));
 });
 await test("canonical equality preserves arrays, literal __proto__ data and nested values", () => {
  const a = JSON.parse('{"b":[1,{"z":false}],"__proto__":{"owned":true},"a":null}');
  const b = JSON.parse('{"a":null,"__proto__":{"owned":true},"b":[1,{"z":false}]}');
  assert.equal(canonicalSessionJson(a), canonicalSessionJson(b)); assert.equal(({} as any).owned, undefined);
 });
 console.log(`\n${passed} session-compaction contracts passed.`);
} finally {
 if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
 if (previousNative === undefined) delete process.env.PI_TEAMS_DISABLE_NATIVE_SPAWN; else process.env.PI_TEAMS_DISABLE_NATIVE_SPAWN = previousNative;
 rmSync(root, { recursive: true, force: true });
}

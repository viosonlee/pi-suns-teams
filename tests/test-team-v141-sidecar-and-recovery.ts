/** Offline contracts for v2 sidecars; no model, daemon, installation or existing session is used. */
import { strict as assert } from "node:assert";
import { appendFileSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { defaultConfig, initialState, stateFromEntries, detectSubagentTaskAssignment, type TeamCheckpoint } from "../extensions/team.ts";
import { newLedger, addRequest, addTasks, projectChildLease, type WorkTask } from "../team-ledger.ts";
import { TeamSidecarStore, STATE_REF_TYPE, LEASE_REF_TYPE, RUN_REF_TYPE, persistenceAnchor, persistenceKey, persistenceType, syncPersistenceJournal, streamPersistenceEntries, clonePersistenceJson, type PersistenceEntry } from "../team-persistence.ts";
import { FixtureSessionManager, fixtureContext, persistenceHarness } from "./helpers/team-persistence-fixture.ts";
const root = mkdtempSync(join(tmpdir(), "team-sidecar-contract-"));
const priorDir = process.env.PI_CODING_AGENT_DIR, priorNative = process.env.PI_TEAMS_DISABLE_NATIVE_SPAWN;
process.env.PI_CODING_AGENT_DIR = root; process.env.PI_TEAMS_DISABLE_NATIVE_SPAWN = "1";
let passed = 0;
const test = async (name: string, run: () => unknown | Promise<unknown>) => { await run(); passed++; console.log(`✓ ${name}`); };
const cfg = defaultConfig();
const store = new TeamSidecarStore(root);
const manager = new FixtureSessionManager(root);
manager.appendMessage({ role: "user", content: "Owned fixture", timestamp: Date.now() });
function publish(kind: "state" | "lease" | "run", value: unknown, owner: any = manager, identity: { entityKey?: string; taskKey?: string } = {}): PersistenceEntry {
 const ref = store.prepare(kind, value, fixtureContext(owner), persistenceAnchor(owner), identity);
 const id = owner.appendCustomEntry(persistenceType(kind), ref), row = owner.getEntry(id);
 syncPersistenceJournal(owner.getSessionFile(), row);
 return row;
}
function taskFixture(): { board: ReturnType<typeof newLedger>; task: WorkTask } {
 const board = newLedger(root); addRequest(board, "preserve all real evidence", "fixture");
 addTasks(board, [{ id: "W-1", title: "one concrete verification loop", role: "bridges", requestIds: [board.requests[0].id], dependsOn: [], readPaths: ["src/a.ts"], writePaths: ["artifacts/value.txt"], acceptance: ["file: artifacts/value.txt"], reviewTier: "none" }], root);
 const task = board.tasks[0]; task.status = "reported"; task.runId = "fixture-run"; task.sessionId = "fixture-child"; task.dispatchedAt = new Date(Date.now() - 2000).toISOString();
 task.structuredEvidence = { commands: [], logs: [], screenshots: [], limitations: [], defects: [], counts: {}, nextActions: [], sourceLength: 15000, extractedAt: new Date().toISOString(), fullReportPath: join(root, "team-reports", "fixture.md"), executions: Array.from({ length: 237 }, (_, i) => ({ command: `echo ${i} # ${"machine-evidence-".repeat(40)}`, exitCode: i === 236 ? 7 : 0 })) };
 task.reviewAttemptId = "review-nonce"; task.reviewEpoch = 3; task.reviewDispatchToken = "dispatch-token"; task.reviewedDeliveryVersion = "delivery-version"; task.reviewFingerprint = "artifact-fingerprint";
 return { board, task };
}
function checkpoint(board = newLedger(root)): TeamCheckpoint {
 const state = initialState(cfg); state.enabled = true; state.ledger = board;
 return { v: 2, state, runs: [], replay: { roleModelAt: {}, roleThinkingAt: {}, lastUnavailableEntryAt: {} } };
}
function scopeMessages(scope: any, childId = "fixture-child") {
 return [{ type: "session", id: childId }, { type: "message", message: { role: "user", content: `PI_TEAMS_HOST_ROLE: bridges\nPI_TEAMS_HOST_SCOPE: ${JSON.stringify(scope)}\nTEAM_TASK: ${scope.id}` } }];
}
try {
 await test("JSON detachment isolates containers without expanding immutable observation strings", () => {
  const shared = { command: "observation ".repeat(20000), nested: [1, 2] };
  const raw = { rows: [shared, shared], literal: JSON.parse('{"__proto__":{"polluted":true}}') };
  const copied = clonePersistenceJson(raw);
  assert.deepEqual(copied, raw); assert.notEqual(copied.rows[0], copied.rows[1]);
  copied.rows[0].nested.push(3); assert.deepEqual(copied.rows[1].nested, [1, 2]); assert.deepEqual(shared.nested, [1, 2]);
  assert.equal(copied.rows[0].command, shared.command); assert.equal(({} as any).polluted, undefined);
  const cycle: any = {}; cycle.self = cycle;
  assert.throws(() => clonePersistenceJson(cycle), /TEAM_PERSISTENCE_JSON/);
  assert.throws(() => clonePersistenceJson({ bad: () => 1 }), /TEAM_PERSISTENCE_JSON/);
 });
 await test("complete large command observations stay lossless outside the journal", () => {
  const f = taskFixture(), data = checkpoint(f.board), row = publish("state", data);
  assert.ok(JSON.stringify(f.task.structuredEvidence!.executions).length > 150000);
  const decoded = store.read(row, fixtureContext(manager)) as TeamCheckpoint;
  assert.deepEqual(decoded, JSON.parse(JSON.stringify(data)));
  assert.equal(decoded.state.ledger!.tasks[0].structuredEvidence!.executions!.at(-1)!.exitCode, 7);
  assert.ok(Buffer.byteLength(JSON.stringify(row.data)) <= 2048);
  assert.equal(readFileSync(manager.file, "utf8").includes("machine-evidence-"), false);
  assert.equal(lstatSync(store.baseDirectory).mode & 0o077, 0);
 });
 await test("cache recovery never shares mutable occurrences or interprets reserved data keys", () => {
  const shared = { paths: ["a", "b"], body: "large".repeat(2000) };
  const value = { tasks: [shared, shared], literal: JSON.parse('{"v":2,"t":"root","__proto__":{"polluted":true}}') };
  const row = publish("state", value), decoded: any = store.read(row, fixtureContext(manager));
  assert.deepEqual(decoded, JSON.parse(JSON.stringify(value))); assert.notEqual(decoded.tasks[0], decoded.tasks[1]);
  decoded.tasks[0].paths.push("mutated"); assert.deepEqual(decoded.tasks[1].paths, ["a", "b"]); assert.equal(({} as any).polluted, undefined);
  assert.deepEqual(store.read(row, fixtureContext(manager)), JSON.parse(JSON.stringify(value)));
 });
 await test("large sparse arrays use the same null semantics as JSON", () => {
  const value = Array(70); value[69] = "x".repeat(9000);
  const row = publish("state", value); assert.deepEqual(store.read(row, fixtureContext(manager)), JSON.parse(JSON.stringify(value)));
 });
 await test("latest complete checkpoint restores once and preserves suffix runtime history", () => {
  const owner = new FixtureSessionManager(root); owner.appendMessage({ role: "user", content: "replay", timestamp: Date.now() });
  const data = checkpoint(), initial = { taskId: "run-1", role: "bridges", description: "initial", status: "running" as const, at: new Date().toISOString() };
  publish("state", checkpoint(), owner); data.runs.push(initial); const latest = publish("state", data, owner);
  const terminal = { ...initial, status: "ok" as const, sessionId: "child-1" }; publish("run", terminal, owner, { entityKey: persistenceKey(terminal.taskId) });
  const resolved: string[] = [], replay = stateFromEntries(owner.getBranch(), cfg, Date.now(), { resolvePersistence: entry => { resolved.push(entry.customType!); return store.read(entry, fixtureContext(owner)); } });
  assert.deepEqual(resolved, [STATE_REF_TYPE, RUN_REF_TYPE]); assert.deepEqual(replay.runs, [initial, terminal]); assert.equal(replay.state.enabled, true); assert.ok(latest.id);
 });
 await test("recorded role clocks are not replaced by a checkpoint or fork timestamp", () => {
  const owner = new FixtureSessionManager(root); owner.appendMessage({ role: "user", content: "clocks", timestamp: Date.now() });
  const data = checkpoint(); data.state.roleModel.cp = "fixture/override"; data.replay.roleModelAt.cp = 1000000; data.replay.roleThinkingAt.cp = 999999; data.replay.lastUnavailableEntryAt.cp = 888888;
  publish("state", data, owner);
  const replay = stateFromEntries(owner.getBranch(), cfg, 1000050, { resolvePersistence: entry => store.read(entry, fixtureContext(owner)) });
  assert.equal(replay.roleModelAt.cp, 1000000); assert.equal(replay.roleThinkingAt.cp, 999999); assert.equal(replay.lastUnavailableEntryAt.cp, 888888);
 });
 await test("unsupported references and missing resolver never become a fresh ledger", () => {
  const row = publish("state", checkpoint());
  assert.throws(() => stateFromEntries([row], cfg), /TEAM_PERSISTENCE_RESOLVER/);
  assert.throws(() => store.read({ ...row, data: { ...(row.data as any), v: 3 } }, fixtureContext(manager)), /TEAM_PERSISTENCE_REFERENCE/);
 });
 await test("corruption and missing blobs fail even after a warm read", () => {
  const row = publish("state", checkpoint()), ref = row.data as any, file = store.objectPath(ref.ownerSessionId, ref.hash), bytes = readFileSync(file);
  store.read(row, fixtureContext(manager)); writeFileSync(file, "{}");
  assert.throws(() => store.read(row, fixtureContext(manager)), /TEAM_PERSISTENCE_CORRUPT/);
  unlinkSync(file); assert.throws(() => store.read(row, fixtureContext(manager)));
  writeFileSync(file, bytes, { mode: 0o600 });
 });
 await test("symlink redirects and same-owner branch transplants are rejected", () => {
  const row = publish("state", checkpoint()), ref = row.data as any, file = store.objectPath(ref.ownerSessionId, ref.hash), bytes = readFileSync(file), other = join(root, "foreign-object.json");
  writeFileSync(other, bytes); unlinkSync(file); symlinkSync(other, file);
  assert.throws(() => store.read(row, fixtureContext(manager)), /TEAM_PERSISTENCE_FILE/);
  unlinkSync(file); writeFileSync(file, bytes, { mode: 0o600 });
  assert.throws(() => store.read({ ...row, parentId: "wrong-parent" }, fixtureContext(manager)), /TEAM_PERSISTENCE_ANCHOR/);
 });
 await test("foreign owners and forged SDK headers cannot borrow a checkpoint", () => {
  const row = publish("state", checkpoint()), foreign = new FixtureSessionManager(root); foreign.appendMessage({ role: "user", content: "foreign", timestamp: Date.now() });
  assert.throws(() => store.read(row, fixtureContext(foreign)), /TEAM_PERSISTENCE_OWNER/);
  assert.throws(() => store.read(row, { ...fixtureContext(foreign), header: { ...foreign.header, parentSession: manager.file } }), /TEAM_PERSISTENCE_CONTEXT/);
 });
 await test("oversized scalars and metadata injection fail rather than truncate", () => {
  assert.throws(() => store.prepare("state", "x".repeat(9 * 1024 * 1024), fixtureContext(manager), persistenceAnchor(manager)), /TEAM_PERSISTENCE_SIZE/);
  assert.throws(() => store.prepare("state", {}, fixtureContext(manager), persistenceAnchor(manager), { kind: "run" } as any), /TEAM_PERSISTENCE_IDENTITY/);
 });
 await test("bounded stream drops huge unrelated messages and projects legacy leases", () => {
  const file = join(root, "legacy-stream.jsonl");
  writeFileSync(file, JSON.stringify({ type: "session", id: "legacy-stream", version: 3, cwd: root, timestamp: new Date().toISOString() }) + "\n");
  appendFileSync(file, JSON.stringify({ type: "message", message: { role: "assistant", content: "x".repeat(2 * 1024 * 1024) } }) + "\n");
  appendFileSync(file, JSON.stringify({ type: "custom", customType: "team-child-lease", data: { id: "W-stream", runId: "stream-run", writePaths: ["src/value.ts"], role: "bridges", status: "reported" } }) + "\n");
  const rows: any[] = []; streamPersistenceEntries(file, new Set(["team-child-lease"]), row => rows.push(row), 10000);
  assert.equal(rows.length, 1); assert.equal(rows[0].data.id, "W-stream");
  const assigned = detectSubagentTaskAssignment(scopeMessages({ id: "W-stream", writePaths: ["src/value.ts"], isReadOnly: false }), file);
  assert.equal(assigned?.isReadOnly, true, "parent's reported status overrides the stale write prompt");
 });
 await test("v2 child scope binds current child/run and preserves file-only restrictions", () => {
  const f = taskFixture(); f.task.status = "running"; f.task.dependsOn = [{ taskId: "upstream", mode: "artifact_ready" }];
  publish("lease", projectChildLease(f.task), manager, { entityKey: persistenceKey(f.task.runId!), taskKey: persistenceKey(f.task.id) });
  const birth = { id: f.task.id, writePaths: f.task.writePaths, isReadOnly: false, persistenceVersion: 2, persistenceDirectory: root, runId: f.task.runId };
  const assigned = detectSubagentTaskAssignment(scopeMessages(birth), manager.file, { childSessionId: f.task.sessionId });
  assert.equal(assigned?.isReadOnly, false); assert.equal(assigned?.speculativeFileOnly, true);
  assert.equal(detectSubagentTaskAssignment(scopeMessages(birth, "wrong-child"), manager.file, { childSessionId: "wrong-child" })?.isReadOnly, true);
 });
 await test("an old child cannot claim a fresh run before the new child id is linked", () => {
  const f = taskFixture(); f.task.status = "running";
  const old = { id: f.task.id, writePaths: f.task.writePaths, isReadOnly: false, persistenceVersion: 2, persistenceDirectory: root, runId: "old-run" };
  f.task.runId = "fresh-run"; delete f.task.sessionId;
  publish("lease", projectChildLease(f.task), manager, { entityKey: persistenceKey(f.task.runId), taskKey: persistenceKey(f.task.id) });
  const entries = scopeMessages(old, "old-child"); entries.push(scopeMessages({ ...old, runId: "fresh-run" }, "old-child")[1]);
  assert.equal(detectSubagentTaskAssignment(entries, manager.file, { childSessionId: "old-child" })?.isReadOnly, true);
 });
 await test("cached v2 permission cannot fall back after its object disappears", () => {
  const f = taskFixture(); f.task.status = "running";
  const row = publish("lease", projectChildLease(f.task), manager, { entityKey: persistenceKey(f.task.runId!), taskKey: persistenceKey(f.task.id) });
  const birth = { id: f.task.id, writePaths: f.task.writePaths, isReadOnly: false, persistenceVersion: 2, persistenceDirectory: root, runId: f.task.runId };
  assert.equal(detectSubagentTaskAssignment(scopeMessages(birth), manager.file, { childSessionId: f.task.sessionId })?.isReadOnly, false);
  const ref = row.data as any, file = store.objectPath(ref.ownerSessionId, ref.hash), bytes = readFileSync(file); unlinkSync(file);
  assert.equal(detectSubagentTaskAssignment(scopeMessages(birth), manager.file, { childSessionId: f.task.sessionId })?.isReadOnly, true);
  writeFileSync(file, bytes, { mode: 0o600 });
 });
 await test("real extension persist emits references and restores all previous obligations", async () => {
  const folder = join(root, "extension-fixture"); mkdirSync(folder); process.env.PI_CODING_AGENT_DIR = folder;
  const board = newLedger(folder); addRequest(board, "read-only fixture", "test"); const h = persistenceHarness(folder, board); await h.start();
  try {
   assert.ok(h.manager.getEntries().some((row: any) => row.customType === STATE_REF_TYPE));
   const added = await h.tools.get("team_tasks").execute("add", { action: "add", autoDispatch: false, tasks: [{ id: "W-added", title: "bounded readonly fixture", role: "bridges", requestIds: [board.requests[0].id], dependsOn: [], readPaths: ["src/value.ts"], writePaths: [], acceptance: ["read-only report"], declaredReadOnly: true }] }, undefined, undefined, h.ctx);
   assert.equal(added.isError, undefined, JSON.stringify(added)); assert.equal(h.state().ledger!.tasks[0].id, "W-added");
   const count = h.manager.getEntries().length; await h.emit("context", { messages: [] }); assert.equal(h.manager.getEntries().length, count);
  } finally { await h.shutdown(); process.env.PI_CODING_AGENT_DIR = root; }
 });
 await test("corrupt startup freezes dispatch/goal mutation instead of reinitializing", async () => {
  const folder = join(root, "corrupt-startup"); mkdirSync(folder); process.env.PI_CODING_AGENT_DIR = folder;
  const local = new TeamSidecarStore(folder), sdk = new FixtureSessionManager(folder); sdk.appendMessage({ role: "user", content: "before failure", timestamp: Date.now() });
  const data = checkpoint(); const ref = local.prepare("state", data, fixtureContext(sdk), persistenceAnchor(sdk)); sdk.appendCustomEntry(STATE_REF_TYPE, ref);
  const blob = local.objectPath(ref.ownerSessionId, ref.hash), saved = readFileSync(blob); unlinkSync(blob);
  const h = persistenceHarness(folder, newLedger(folder), sdk, { seed: false }); await h.start();
  try {
   const count = sdk.getEntries().length;
   const dispatched = await h.tools.get("team_dispatch").execute("dispatch", {}, undefined, undefined, h.ctx);
   assert.equal(dispatched.isError, true); assert.match(dispatched.content[0].text, /persistence is blocked/i);
   const done = await h.tools.get("team_goal").execute("goal", { verdict: "GOAL_COMPLETE" }, undefined, undefined, h.ctx); assert.equal(done.isError, true);
   assert.equal(sdk.getEntries().length, count); assert.equal(h.launches.length, 0);
   writeFileSync(blob, saved, { mode: 0o600 }); await h.commands.get("team").handler("reconcile", h.ctx); assert.equal(h.state().enabled, true);
  } finally { await h.shutdown(); process.env.PI_CODING_AGENT_DIR = root; }
 });
 await test("buffered SDK setup references do not authorize a child launch", async () => {
  const folder = join(root, "buffered-fixture"); mkdirSync(folder); process.env.PI_CODING_AGENT_DIR = folder;
  const board = newLedger(folder); addRequest(board, "cannot launch before durable setup", "setup"); addTasks(board, [{ id: "W-buffered", title: "one file fixture", role: "bridges", requestIds: [board.requests[0].id], dependsOn: [], readPaths: ["src/value.ts"], writePaths: ["artifacts/value.txt"], acceptance: ["file: artifacts/value.txt"], reviewTier: "none" }], folder);
  const h = persistenceHarness(folder, board, undefined, { conversation: false }); await h.start();
  try {
   assert.equal(existsSync(h.manager.file), false);
   const result = await h.tools.get("team_dispatch").execute("dispatch", {}, undefined, undefined, h.ctx);
   assert.equal(h.launches.length, 0); assert.ok(result.isError || result.details.errors.length);
  } finally { await h.shutdown(); process.env.PI_CODING_AGENT_DIR = root; }
 });
 console.log(`\n${passed} Stage B sidecar/recovery contracts passed.`);
} finally {
 if (priorDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = priorDir;
 if (priorNative === undefined) delete process.env.PI_TEAMS_DISABLE_NATIVE_SPAWN; else process.env.PI_TEAMS_DISABLE_NATIVE_SPAWN = priorNative;
 rmSync(root, { recursive: true, force: true });
}

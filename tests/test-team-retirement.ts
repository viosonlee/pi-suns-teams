import { strict as assert } from "node:assert";
import { retirementCandidates, retireChildSessions, type RetirementBridge, type RetirementReceipt, type RetirementSnapshot } from "../team-retirement.ts";
import { createHostedRunnerState, forgetHostedSubagent } from "../team-host.ts";
import { forgetCompletedSubagent } from "../team-runner.ts";
import { createRetirementBridge } from "../pi-web-retirement/bridge.js";
import plugin from "../pi-web-retirement/server.js";
import { RETIREMENT_BRIDGE, retirementBridge } from "../team-retirement.ts";
import type { WorkTask } from "../team-ledger.ts";
const task = (id: string, status: WorkTask["status"] = "done", extra: Partial<WorkTask> = {}): WorkTask => ({ id, title: id, role: "bridges", requestIds: [], dependsOn: [], readPaths: [], writePaths: [], acceptance: [], evidence: ["preserved proof"], status, sessionId: id, executionTransport: "hosted", ...extra });
let passed = 0;
async function test(name: string, run: () => void | Promise<void>) { await run(); passed++; console.log(`✓ ${name}`); }
function fixture() {
 let tasks = [task("child")];
 let snapshot: RetirementSnapshot | undefined = { id: "child", pinned: false, archived: false, runtime: "idle" };
 const receipts = new Map<string, RetirementReceipt>(), calls: string[] = [], records: RetirementReceipt[] = [], forgotten: string[] = [];
 let verified = true, errorArchive = false, errorDelete = false, failRecord = false;
 const bridge: RetirementBridge = {
  version: 1,
  async resolve(_cwd, id) { calls.push("resolve"); return { projectId: "p", workspaceId: "w", sessionId: id }; },
  async inspect() { calls.push("inspect"); return snapshot; },
  async archive() { calls.push("archive"); if (snapshot) snapshot = { ...snapshot, archived: true, runtime: "not-hosted" }; if (errorArchive) throw new Error("archive transport interrupted"); },
  async delete() { calls.push("delete"); snapshot = undefined; if (errorDelete) throw new Error("delete transport interrupted"); },
 };
 const run = (dryRun = false, custom: any = {}) => retireChildSessions({ parentSessionId: "parent", cwd: "/work", bridge, dryRun, signal: new AbortController().signal,
  candidates: () => retirementCandidates(tasks, new Set()), receipts, verify: () => verified,
  record: r => { if (failRecord) throw new Error("disk full"); records.push(structuredClone(r)); }, forget: id => forgotten.push(id), ...custom });
 return { bridge, receipts, calls, records, forgotten, run, get tasks() { return tasks; }, set tasks(t) { tasks = t; }, get snapshot() { return snapshot; }, set snapshot(s) { snapshot = s; },
  set verified(v: boolean) { verified = v; }, set errorArchive(v: boolean) { errorArchive = v; }, set errorDelete(v: boolean) { errorDelete = v; }, set failRecord(v: boolean) { failRecord = v; } };
}
await test("only fully terminal hosted references and settled review family are eligible", () => {
 const statuses: WorkTask["status"][] = ["planned", "ready", "queued", "running", "uncertain", "reported", "reviewing", "blocked", "failed", "done", "cancelled", "superseded"];
 assert.deepEqual([...retirementCandidates(statuses.map(s => task(s, s)), new Set()).keys()], ["done", "cancelled", "superseded"]);
 assert.equal(retirementCandidates([task("done"), task("other", "ready", { sessionId: "done" })], new Set()).size, 0);
 assert.equal(retirementCandidates([task("worker", "reported"), task("review", "done", { parentTaskId: "worker" })], new Set()).size, 0);
 assert.equal(retirementCandidates([task("worker"), task("review", "reported", { parentTaskId: "worker" })], new Set()).size, 0);
 assert.equal(retirementCandidates([task("x")], new Set(["x"])).size, 0);
 assert.equal(retirementCandidates([task("native", "done", { executionTransport: "native" })], new Set()).size, 0);
});
await test("permanent deletion follows write-ahead receipts and releases caches once", async () => {
 const f = fixture(), original = structuredClone(f.tasks);
 const r = await f.run(); assert.deepEqual(r.deleted, ["child"]); assert.deepEqual(f.records.map(r => r.phase), ["prepared", "archived", "deleting", "deleted"]);
 assert.deepEqual(f.tasks, original, "ledger evidence and session identity survive deletion"); assert.equal(f.snapshot, undefined); assert.deepEqual(f.forgotten, ["child"]);
 const count = f.calls.length; assert.deepEqual((await f.run()).deleted, []); assert.equal(f.calls.length, count);
});
await test("dry run is truly read-only; missing companion never archives/deletes", async () => {
 const f = fixture(); const r = await f.run(true); assert.deepEqual(r.eligible, ["child"]); assert.deepEqual(f.records, []); assert.deepEqual(f.forgotten, []); assert.ok(!f.calls.includes("archive"));
 const unavailable = await f.run(false, { bridge: undefined }); assert.match(unavailable.deferred[0].reason, /unavailable/); assert.ok(!f.calls.includes("archive"));
});
await test("pin, unknown runtime, busy state, missing ownership, and absent session fail closed", async () => {
 for (const change of ["pinned", "busy", "unknown", "foreign", "missing"]) {
  const f = fixture();
  if (change === "pinned") f.snapshot = { ...f.snapshot!, pinned: true };
  if (change === "busy") f.snapshot = { ...f.snapshot!, runtime: "busy" };
  if (change === "unknown") f.snapshot = { ...f.snapshot!, runtime: undefined as any };
  if (change === "foreign") f.verified = false;
  if (change === "missing") f.snapshot = undefined;
  assert.equal((await f.run()).deferred.length, 1, change); assert.ok(!f.calls.includes("archive"), change); assert.deepEqual(f.forgotten, [], change);
 }
 const f = fixture(); f.tasks = [task("parent")]; assert.deepEqual((await f.run()).eligible, []);
});
await test("archive accepted-then-threw is reconciled by durable identity without duplicate archive", async () => {
 const f = fixture(); f.errorArchive = true; assert.equal((await f.run()).deferred.length, 1); assert.equal(f.receipts.get("child")?.phase, "prepared");
 f.verified = false; f.errorArchive = false;
 assert.deepEqual((await f.run()).deleted, ["child"]); assert.equal(f.calls.filter(c => c === "archive").length, 1);
});
await test("delete accepted-then-threw only completes after verified absence", async () => {
 const f = fixture(); f.errorDelete = true; assert.equal((await f.run()).deferred.length, 1); assert.equal(f.receipts.get("child")?.phase, "deleting"); assert.deepEqual(f.forgotten, []);
 assert.deepEqual((await f.run()).deleted, ["child"]); assert.equal(f.calls.filter(c => c === "delete").length, 1);
});
await test("pins or reopened tasks after archive stop permanent deletion", async () => {
 for (const pin of [true, false]) {
  const f = fixture(), archive = f.bridge.archive;
  f.bridge.archive = async (target, signal) => { await archive(target, signal); if (pin) f.snapshot = { ...f.snapshot!, pinned: true }; else f.tasks[0].status = "ready"; };
  assert.equal((await f.run()).deferred.length, 1); assert.ok(!f.calls.includes("delete")); assert.equal(f.receipts.get("child")?.phase, "archived");
 }
});
await test("failed receipt write and cancelled lifetime prevent destructive admission", async () => {
 const f = fixture(); f.failRecord = true; assert.equal((await f.run()).deferred.length, 1); assert.ok(!f.calls.includes("archive"));
 const stopped = fixture(), controller = new AbortController(); controller.abort();
 assert.equal((await stopped.run(false, { signal: controller.signal })).deferred.length, 1); assert.ok(!stopped.calls.includes("archive"));
});
await test("large terminal boards use bounded retirement batches", async () => {
 const f = fixture(); f.tasks = Array.from({ length: 1000 }, (_, i) => task(`c${i}`));
 const r = await f.run(true, { bridge: undefined }); assert.equal(r.eligible.length, 8); assert.equal(r.deferred.length, 8);
});
await test("completed hosted state release is parent-scoped and has no live native side effect", () => {
 const state = createHostedRunnerState();
 for (const p of ["parent", "other"]) for (const id of ["child", "sibling"]) state.attempts.set(JSON.stringify([p, "/file", id]), { role: "cp", baselineText: "x".repeat(100000) });
 assert.equal(forgetHostedSubagent("child", "parent", state), 1); assert.equal(state.attempts.size, 3); assert.equal(forgetCompletedSubagent("untracked"), false);
});
await test("public companion resolves one workspace and reconciles catalog/lifecycle state", async () => {
 let rows: any[] = [{ id: "child", pinned: false, archived: false, runtime: "idle" }]; const calls: string[] = [];
 const lifetime = new AbortController();
 const catalog = { projects: { list: async () => [{ id: "p" }] }, workspaces: { list: async () => [{ id: "w", path: "/work" }] }, sessions: { list: async () => rows } };
 const sessions = { get: async () => ({ sessionId: "child", pinned: false, archived: rows[0]?.archived }), archive: async () => { calls.push("archive"); rows[0].archived = true; }, delete: async () => { calls.push("delete"); rows = []; } };
 const bridge = createRetirementBridge(catalog, sessions, lifetime.signal), signal = new AbortController().signal;
 const target = await bridge.resolve("/work", "child", signal); assert.equal((await bridge.inspect(target!, signal))?.pinned, false);
 await bridge.archive(target!, signal); await bridge.delete(target!, signal); assert.equal(await bridge.inspect(target!, signal), undefined); assert.deepEqual(calls, ["archive", "delete"]);
 lifetime.abort(); await assert.rejects(bridge.archive(target!, signal)); assert.deepEqual(calls, ["archive", "delete"]);
});
await test("runtime close checks pins and busy state before calling host lifecycle v2", async () => {
 let pinned = true, runtime = "idle", closed = 0;
 const catalog = { sessions: { list: async () => [{ id: "child", pinned, archived: false, runtime }] } };
 const sessions = { close: async () => { closed++; runtime = "not-hosted"; } };
 const bridge = createRetirementBridge(catalog, sessions, new AbortController().signal);
 const target = { projectId: "p", workspaceId: "w", sessionId: "child" }, signal = new AbortController().signal;
 await assert.rejects(bridge.close!(target, signal)); assert.equal(closed, 0);
 pinned = false; runtime = "busy"; await assert.rejects(bridge.close!(target, signal)); assert.equal(closed, 0);
 runtime = "idle"; await bridge.close!(target, signal); assert.equal(closed, 1);
});
await test("companion loads without host dependencies, validates capabilities, and disposes its bridge", async () => {
 assert.equal(plugin.apiVersion, 5);
 for (const requirement of plugin.requires) { assert.equal(requirement.pluginId, "pi-web.host"); assert.throws(() => requirement.parse({ version: 1 })); }
 const controller = new AbortController();
 const activation = plugin.activate({ lifetimeSignal: controller.signal });
 const catalog = { version: 1, projects: { list() {} }, workspaces: { list() {} }, sessions: { list() {} } };
 const lifecycle = { version: 2, get() {}, archive() {}, delete() {}, close() {} };
 activation.start({ capabilities: { resolve: (requirement: any) => requirement.parse(requirement.id === "catalog" ? catalog : lifecycle) } });
 assert.equal(retirementBridge()?.version, 1);
 const replacement = { version: 1 };
 (globalThis as any)[RETIREMENT_BRIDGE] = replacement;
 activation.dispose(); assert.equal((globalThis as any)[RETIREMENT_BRIDGE], replacement, "an older plugin must not dispose a replacement");
 delete (globalThis as any)[RETIREMENT_BRIDGE];
 const again = plugin.activate({ lifetimeSignal: controller.signal });
 again.start({ capabilities: { resolve: (requirement: any) => requirement.parse(requirement.id === "catalog" ? catalog : lifecycle) } });
 again.dispose(); assert.equal(retirementBridge(), undefined);
});
console.log(`Retirement tests passed: ${passed}`);

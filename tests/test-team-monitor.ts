import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildMonitorRow, MonitorCollector, monitorText, readMonitorSnapshot, writeMonitorSnapshot, removeMonitorSnapshot, recordNativeExit, MONITOR_MAX_BYTES } from "../team-monitor.ts";
import { AgentMonitorPanel, createAgentMonitorUI } from "../team-monitor-ui.ts";
import { installMonitorCollector } from "../team-monitor-hooks.ts";
import type { WorkTask } from "../team-ledger.ts";
const root = mkdtempSync(join(tmpdir(), "team-monitor-test-"));
const identity = { parentId: "parent", sessionId: "child", runId: "run-1" };
const task: WorkTask = { id: "W-monitor", title: "检查子代理工作", role: "bridges", requestIds: [], dependsOn: [], readPaths: [], writePaths: [], acceptance: [], evidence: [], status: "running", sessionId: identity.sessionId, runId: identity.runId, executionTransport: "native", dispatchedAt: new Date(10000).toISOString() };
let passed = 0;
function test(name: string, run: () => void) { run(); passed++; console.log(`✓ ${name}`); }
try {
 test("private atomic snapshots are run-bound and reject links, oversized files, malformed state", () => {
  const c = new MonitorCollector(identity, 10000); c.model({ provider: "actual", id: "model" }, "high");
  writeMonitorSnapshot(root, c.sample(12000));
  assert.equal(readMonitorSnapshot(root, identity)?.selectedModel, "actual/model");
  assert.equal(readMonitorSnapshot(root, { ...identity, runId: "other" }), undefined);
  const file = join(root, "team-monitor", "parent", "child.json");
  chmodSync(file, 0o644); assert.equal(readMonitorSnapshot(root, identity), undefined); chmodSync(file, 0o600);
  writeFileSync(file, "x".repeat(MONITOR_MAX_BYTES + 1)); assert.equal(readMonitorSnapshot(root, identity), undefined);
  writeFileSync(file, JSON.stringify({ ...c.sample(), pendingTools: -1 })); assert.equal(readMonitorSnapshot(root, identity), undefined);
  writeFileSync(file, JSON.stringify({ ...c.sample(), sampledAt: 1e100 })); assert.equal(readMonitorSnapshot(root, identity), undefined);
  rmSync(file); const sentinel = join(root, "sentinel"); writeFileSync(sentinel, "untouched"); symlinkSync(sentinel, file);
  assert.equal(readMonitorSnapshot(root, identity), undefined); writeMonitorSnapshot(root, c.sample()); assert.equal(readFileSync(sentinel, "utf8"), "untouched");
  assert.throws(() => writeMonitorSnapshot(root, { ...c.sample(), parentId: "../foreign" }));
  removeMonitorSnapshot(root, { ...identity, runId: "foreign" }); assert.ok(existsSync(file));
  removeMonitorSnapshot(root, identity); assert.ok(!existsSync(file));
 });
 test("parent exit evidence survives runtime-cache eviction until reconciliation", () => {
  const c = new MonitorCollector(identity, 10000); writeMonitorSnapshot(root, c.sample(11000));
  recordNativeExit(root, identity, { at: 12000, startedAt: 10000, code: 7, signal: null });
  const exited = readMonitorSnapshot(root, identity)!;
  assert.deepEqual(exited.nativeExit, { at: 12000, code: 7, signal: null });
  const row = buildMonitorRow(task, exited, undefined, undefined, 13000);
  assert.equal(row.phase, "stopped"); assert.equal(row.health, "exit-unreconciled");
  assert.equal(buildMonitorRow({ ...task, status: "reported" }, exited, undefined, undefined, 13000).health, "normal");
  recordNativeExit(root, { ...identity, runId: "stale-run" }, { at: 14000, startedAt: 10000, code: 0, signal: null });
  assert.equal(readMonitorSnapshot(root, identity)?.nativeExit?.at, 12000);
 });
 test("same-input/output repetitions and A-B cycles warn, no-op/failed edits do not clear warning", () => {
  const c = new MonitorCollector(identity, 10000);
  for (let i = 0; i < 6; i++) { c.startTool(String(i), "read", { path: i % 2 ? "b" : "a" }, root, 10001 + i); c.finishTool(String(i), { content: "same result" }, false, 10010 + i); }
  assert.equal(c.snapshot.repeatCount, 3);
  const file = join(root, "changed"); writeFileSync(file, "before");
  c.startTool("noop", "edit", { path: file }, root); c.finishTool("noop", { content: "ok" }, false); assert.equal(c.snapshot.repeatCount, 3);
  c.startTool("failed", "edit", { path: file }, root); c.finishTool("failed", { content: "error" }, true); assert.equal(c.snapshot.repeatCount, 3);
  c.startTool("real", "edit", { path: file }, root); writeFileSync(file, "after"); c.finishTool("real", { content: "ok" }, false); assert.equal(c.snapshot.repeatCount, 0);
 });
 test("repeat windows expire and different tools cannot be combined into a false loop", () => {
  const c = new MonitorCollector(identity);
  for (const [i, tool] of ["read", "grep", "ls"].entries()) { c.startTool(String(i), tool, { path: "same" }, root); c.finishTool(String(i), { content: "same" }, true); }
  assert.ok(c.snapshot.repeatCount < 3); assert.equal(c.snapshot.failureCount, 3);
  for (let i = 0; i < 13; i++) { c.startTool(`new${i}`, "read", { path: `different-${i}` }, root); c.finishTool(`new${i}`, { content: String(i) }, false); }
  assert.equal(c.snapshot.repeatCount, 1); assert.equal(c.snapshot.failureCount, 0);
 });
 test("large results and large array tails cannot yield false same-result diagnosis", () => {
  const c = new MonitorCollector(identity, 10000);
  for (let i = 0; i < 4; i++) { c.startTool(String(i), "read", { path: "large" }, root); c.finishTool(String(i), { content: "a".repeat(10000) + i }, false); }
  assert.equal(c.snapshot.repeatCount, 0);
  for (let i = 0; i < 4; i++) { c.startTool(`a${i}`, "read", { path: "array" }, root); c.finishTool(`a${i}`, Array.from({ length: 101 }, (_, j) => j === 100 ? i : "same"), false); }
  assert.equal(c.snapshot.repeatCount, 0);
 });
 test("requested, selected and response model are distinct; old runs and stale heartbeats stay honest", () => {
  const c = new MonitorCollector(identity, 10000); c.model({ provider: "selected", id: "virtual" }, "high"); c.snapshot.responseModel = "physical/model";
  const s = c.sample(11000); let row = buildMonitorRow(task, s, "configured/model", undefined, 12000);
  assert.equal(row.selectedModel, "selected/virtual"); assert.equal(row.responseModel, "physical/model"); assert.equal(row.requestedModel, "configured/model");
  row = buildMonitorRow(task, { ...s, runId: "old" }, "configured/model", undefined, 12000); assert.equal(row.selectedModel, undefined); assert.equal(row.health, "unknown");
  row = buildMonitorRow(task, s, undefined, undefined, 40000); assert.equal(row.health, "telemetry-stale");
  row = buildMonitorRow(task, s, undefined, { sessionId: "child", runId: "run-1", startedAt: 10000, completed: true, exitCode: 1 }, 40000); assert.equal(row.health, "exit-unreconciled");
  assert.equal(buildMonitorRow(task, s, undefined, undefined, 40000, true).phase, "retired");
  const stale = buildMonitorRow(task, s, undefined, { sessionId: "child", runId: "old", startedAt: 10000, completed: true, exitCode: 1, model: "old/model" }, 12000);
  assert.equal(stale.requestedModel, undefined); assert.equal(stale.phase, s.phase);
 });
 test("1000 events and tools stay within fixed budgets and never contain raw command arguments", () => {
  const c = new MonitorCollector(identity); const secret = "never-store-this-token";
  for (let i = 0; i < 1000; i++) { c.startTool(String(i), "bash", { command: `echo ${secret}` }, root); c.finishTool(String(i), { content: secret }, false); }
  assert.equal(c.snapshot.events.length, 32); assert.ok(Buffer.byteLength(JSON.stringify(c.sample())) < MONITOR_MAX_BYTES);
  assert.ok(!JSON.stringify(c.sample()).includes(secret));
  for (let i = 0; i < 1000; i++) c.event("unicode", "检".repeat(240));
  const bounded = c.sample(); assert.ok(Buffer.byteLength(JSON.stringify(bounded)) <= MONITOR_MAX_BYTES); writeMonitorSnapshot(root, bounded);
  assert.ok(readMonitorSnapshot(root, identity));
  assert.equal(monitorText("hello\x1b[31mred\x1b[0m\u202eevil"), "hellored evil");
 });
 test("panel is read-only, searchable, bounded and never invokes actions on arbitrary keys", () => {
  const rows = [buildMonitorRow(task, undefined, "configured/model")]; let closed = 0, reads = 0;
  const p = new AgentMonitorPanel(() => { reads++; return rows; }, { clip: (s, w) => s.slice(0, w), key: (data, key) => data === key }, () => closed++, () => {});
  const before = structuredClone(rows); p.handleInput("enter"); p.handleInput("tab"); p.handleInput("r"); p.handleInput("delete");
  assert.ok(p.render(20).every(line => line.length <= 20)); assert.ok(p.render(100).length < 24); assert.deepEqual(rows, before);
  p.handleInput("escape"); assert.equal(closed, 0); p.handleInput("escape"); assert.equal(closed, 1); assert.ok(reads >= 2);
 });
 test("collector hooks never block operations, close timers on shutdown, and fence resumed attempts", () => {
  const hooks = new Map<string, Function[]>(), entries: any[] = [{ customType: "pi-web:subagent", data: { parentSessionId: "hooks-parent", scope: { runId: "first" } } }];
  let journals = 0, timers = 0;
  const original = globalThis.setInterval, originalClear = globalThis.clearInterval;
  globalThis.setInterval = ((fn: any) => { timers++; return { unref() {}, fn }; }) as any; globalThis.clearInterval = (() => { timers--; }) as any;
  try {
   const pi = { on: (name: string, fn: Function) => hooks.set(name, [...(hooks.get(name) ?? []), fn]), getThinkingLevel: () => "high", appendEntry: () => journals++ };
   installMonitorCollector(pi, root);
   const ctx = { cwd: root, model: { provider: "real", id: "selected" }, sessionManager: { getEntries: () => entries, getSessionId: () => "hooks-child" } };
   const emit = (name: string, event: any = {}) => { for (const fn of hooks.get(name) ?? []) assert.equal(fn(event, ctx), undefined); };
   emit("session_start"); assert.equal(timers, 1);
   emit("tool_execution_start", { toolCallId: "a", toolName: "read", args: { path: "file" } }); emit("tool_execution_end", { toolCallId: "a", result: { content: "ok" } });
   emit("message_end", { message: { role: "assistant", provider: "physical", model: "model", stopReason: "stop" } }); emit("agent_settled");
   assert.equal(readMonitorSnapshot(root, { parentId: "hooks-parent", sessionId: "hooks-child", runId: "first" })?.responseModel, "physical/model");
   emit("before_agent_start", { prompt: 'PI_TEAMS_HOST_SCOPE: {"runId":"second"}' }); assert.equal(timers, 1);
   emit("session_shutdown"); assert.equal(timers, 0); assert.equal(journals, 0);
   assert.equal(readMonitorSnapshot(root, { parentId: "hooks-parent", sessionId: "hooks-child", runId: "second" })?.phase, "shutdown");
   assert.equal(readMonitorSnapshot(root, { parentId: "hooks-parent", sessionId: "hooks-child", runId: "first" }), undefined);
  } finally { globalThis.setInterval = original; globalThis.clearInterval = originalClear; }
 });
 const ui = createAgentMonitorUI(() => []); let widget: unknown = null;
 await ui.command(["--watch"], { mode: "tui", ui: { setWidget(_name: string, value: unknown) { widget = value; } } }); assert.ok(widget);
 await ui.command(["--watch", "off"], { mode: "tui", ui: { setWidget(_name: string, value: unknown) { widget = value; } } }); assert.equal(widget, undefined); ui.stop();
 console.log(`Monitor tests passed: ${passed} + widget lifecycle`);
} finally { rmSync(root, { recursive: true, force: true }); }

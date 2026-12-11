/** Disposable child observations. Never reads/writes the ledger, recovery sidecars or session journal. */
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { WorkTask } from "./team-ledger.ts";
export const MONITOR_MAX_BYTES = 16 * 1024;
export const MONITOR_MAX_EVENTS = 32;
const safeId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) && !id.includes("..");
export const monitorText = (value: unknown, max = 180): string => String(value ?? "").replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
export interface MonitorIdentity { parentId: string; sessionId: string; runId: string }
export type MonitorPhase = "starting" | "waiting-model" | "streaming" | "tool" | "idle" | "shutdown";
export interface MonitorEvent { at: number; kind: string; summary: string }
export interface NativeExitObservation { at: number; code: number | null; signal: string | null }
export interface MonitorSnapshot extends MonitorIdentity {
 v: 1; generation: string; sequence: number; sampledAt: number; activityAt: number; startedAt: number;
 phase: MonitorPhase; selectedModel?: string; responseModel?: string; thinking?: string;
 tool?: string; toolStartedAt?: number; pendingTools: number;
 repeatCount: number; repeatedTool?: string; failureCount: number; events: MonitorEvent[]; nativeExit?: NativeExitObservation;
}
export interface MonitorNativeRuntime { sessionId: string; runId?: string; pid?: number; startedAt: number; completed: boolean; exitCode: number | null; model?: string; thinking?: string }
export interface MonitorRow {
 id: string; taskId: string; title: string; role: string; taskStatus: string; transport: string;
 phase: string; health: string; reasons: string[]; requestedModel?: string; requestedSource: string;
 selectedModel?: string; responseModel?: string; thinking?: string; sampledAt?: number; activityAt?: number;
 startedAt?: number; pid?: number; events: MonitorEvent[];
}
function checkedDirectory(path: string, create: boolean): void {
 if (create) mkdirSync(path, { mode: 0o700 });
 const st = lstatSync(path);
 if (!st.isDirectory() || st.isSymbolicLink() || (typeof process.getuid === "function" && st.uid !== process.getuid()) || (process.platform !== "win32" && (st.mode & 0o077) !== 0)) throw new Error("Unsafe monitor directory");
}
function directory(agentDir: string, parentId: string, create: boolean): string {
 if (!safeId(parentId)) throw new Error("Invalid monitor parent identity");
 const root = join(resolve(agentDir), "team-monitor");
 for (const path of [root, join(root, parentId)]) {
  try { checkedDirectory(path, false); } catch (err: any) {
   if (!create || err?.code !== "ENOENT") throw err;
   try { checkedDirectory(path, true); } catch (race: any) { if (race?.code !== "EEXIST") throw race; checkedDirectory(path, false); }
  }
 }
 return join(root, parentId);
}
function filename(sessionId: string): string { if (!safeId(sessionId)) throw new Error("Invalid monitor child identity"); return `${sessionId}.json`; }
export function removeMonitorSnapshot(agentDir: string, expected: MonitorIdentity): void {
 if (!readMonitorSnapshot(agentDir, expected)) return;
 try { unlinkSync(join(directory(agentDir, expected.parentId, false), filename(expected.sessionId))); } catch {}
}
export function writeMonitorSnapshot(agentDir: string, snapshot: MonitorSnapshot): void {
 if (!safeId(snapshot.runId)) throw new Error("Invalid monitor attempt");
 const dir = directory(agentDir, snapshot.parentId, true), dst = join(dir, filename(snapshot.sessionId));
 const data = JSON.stringify(snapshot);
 if (Buffer.byteLength(data) > MONITOR_MAX_BYTES) throw new Error("Monitor snapshot budget exceeded");
 const tmp = join(dir, `.tmp-${randomUUID()}`); let created = false;
 try {
  writeFileSync(tmp, data, { flag: "wx", mode: 0o600 }); created = true;
  renameSync(tmp, dst);
 } finally { if (created) try { unlinkSync(tmp); } catch {} }
}
function validSnapshot(value: any, expected: MonitorIdentity): value is MonitorSnapshot {
 const time = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 8.64e15;
 return value?.v === 1 && value.parentId === expected.parentId && value.sessionId === expected.sessionId && value.runId === expected.runId
  && safeId(value.generation) && Number.isSafeInteger(value.sequence) && value.sequence >= 0
  && time(value.sampledAt) && time(value.activityAt) && time(value.startedAt)
  && ["starting", "waiting-model", "streaming", "tool", "idle", "shutdown"].includes(value.phase)
  && ["selectedModel", "responseModel", "thinking", "tool", "repeatedTool"].every(k => value[k] === undefined || (typeof value[k] === "string" && value[k].length <= 240))
  && ["repeatCount", "failureCount", "pendingTools"].every(k => Number.isSafeInteger(value[k]) && value[k] >= 0)
  && (value.toolStartedAt === undefined || time(value.toolStartedAt))
  && (value.nativeExit === undefined || (time(value.nativeExit?.at) && (value.nativeExit.code === null || Number.isSafeInteger(value.nativeExit.code)) && (value.nativeExit.signal === null || (typeof value.nativeExit.signal === "string" && value.nativeExit.signal.length <= 32))))
  && Array.isArray(value.events) && value.events.length <= MONITOR_MAX_EVENTS
  && value.events.every((event: any) => time(event?.at) && typeof event.kind === "string" && event.kind.length <= 40 && typeof event.summary === "string" && event.summary.length <= 240);
}
export function readMonitorSnapshot(agentDir: string, expected: MonitorIdentity): MonitorSnapshot | undefined {
 let fd: number | undefined;
 try {
  if (!safeId(expected.runId)) return undefined;
  const path = join(directory(agentDir, expected.parentId, false), filename(expected.sessionId));
  fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  const st = fstatSync(fd);
  if (!st.isFile() || st.size > MONITOR_MAX_BYTES || (typeof process.getuid === "function" && st.uid !== process.getuid()) || (process.platform !== "win32" && (st.mode & 0o077) !== 0)) return undefined;
  const bytes = Buffer.alloc(MONITOR_MAX_BYTES + 1); let used = 0;
  while (used < bytes.length) { const n = readSync(fd, bytes, used, bytes.length - used, null); if (!n) break; used += n; }
  if (used > MONITOR_MAX_BYTES) return undefined;
  const value = JSON.parse(bytes.subarray(0, used).toString("utf8"));
  return validSnapshot(value, expected) ? value : undefined;
 } catch { return undefined; } finally { if (fd !== undefined) closeSync(fd); }
}
/** No tool arguments or output bodies are persisted. Fingerprints are bounded and process-local. */
export function recordNativeExit(agentDir: string, expected: MonitorIdentity, exit: NativeExitObservation & { startedAt: number; model?: string; thinking?: string }): void {
 if (!safeId(expected.parentId) || !safeId(expected.sessionId) || !safeId(expected.runId)) return;
 let snapshot = readMonitorSnapshot(agentDir, expected);
 if (!snapshot) {
  try { lstatSync(join(directory(agentDir, expected.parentId, false), filename(expected.sessionId))); return; }
  catch (err: any) { if (err?.code !== "ENOENT") return; }
  snapshot = new MonitorCollector(expected, exit.startedAt).snapshot;
 }
 snapshot.nativeExit = { at: exit.at, code: exit.code, signal: exit.signal };
 snapshot.phase = "shutdown"; snapshot.sampledAt = exit.at; snapshot.sequence++;
 if (!snapshot.selectedModel && exit.model) snapshot.selectedModel = monitorText(exit.model, 240);
 if (!snapshot.thinking && exit.thinking) snapshot.thinking = monitorText(exit.thinking, 40);
 snapshot.events.push({ at: exit.at, kind: "native-exit", summary: `Native runner observed exit (${exit.signal ?? `code ${exit.code ?? "unknown"}`})` });
 snapshot.events = snapshot.events.slice(-MONITOR_MAX_EVENTS);
 while (snapshot.events.length && Buffer.byteLength(JSON.stringify(snapshot)) > MONITOR_MAX_BYTES) snapshot.events.shift();
 try { writeMonitorSnapshot(agentDir, snapshot); } catch { /* Runtime observation must never affect child completion. */ }
}
function boundedFingerprint(value: unknown): string | undefined {
 let remaining = 8192, nodes = 512, truncated = false;
 function visit(item: any, depth: number): string {
  if (--nodes < 0 || depth > 8 || remaining <= 0) { truncated = true; return ""; }
  if (typeof item === "string") { if (item.length > remaining) truncated = true; const s = item.slice(0, remaining); remaining -= s.length; return JSON.stringify(s); }
  if (item === null || typeof item !== "object") return JSON.stringify(item) ?? "null";
  if (Array.isArray(item)) { if (item.length > 100) truncated = true; return `[${item.slice(0, 100).map(x => visit(x, depth + 1)).join(",")}]`; }
  const keys = Object.keys(item); if (keys.length > 100) truncated = true;
  return `{${keys.sort().slice(0, 100).map(key => `${visit(key, depth + 1)}:${visit(item[key], depth + 1)}`).join(",")}}`;
 }
 try { const text = visit(value, 0); return truncated ? undefined : hash(text); } catch { return undefined; }
}
export class MonitorCollector {
 readonly snapshot: MonitorSnapshot;
 private pending = new Map<string, { tool: string; call?: string; file?: string; before?: string; at: number }>();
 private reads: Array<{ key: string; tool: string }> = [];
 private failures: string[] = [];
 constructor(identity: MonitorIdentity, now = Date.now()) {
  this.snapshot = { ...identity, v: 1, generation: randomUUID(), sequence: 0, sampledAt: now, startedAt: now, activityAt: now, phase: "starting", pendingTools: 0, repeatCount: 0, failureCount: 0, events: [] };
 }
 event(kind: string, summary: string, now = Date.now()): void {
  this.snapshot.activityAt = now;
  this.snapshot.events.push({ at: now, kind: monitorText(kind, 40), summary: monitorText(summary, 240) });
  this.snapshot.events = this.snapshot.events.slice(-MONITOR_MAX_EVENTS);
 }
 model(model: any, thinking?: string): void {
  if (model?.provider && model?.id) this.snapshot.selectedModel = monitorText(`${model.provider}/${model.id}`, 240);
  if (thinking) this.snapshot.thinking = monitorText(thinking, 40);
 }
 startTool(id: string, name: string, args: any, cwd: string, now = Date.now()): void {
  if (this.pending.size >= 64) return;
  const tool = monitorText(name, 80), read = ["read", "grep", "find", "ls"].includes(tool);
  const file = ["edit", "write"].includes(tool) && typeof args?.path === "string" ? resolve(cwd, args.path) : undefined;
  this.pending.set(id, { tool, call: read ? boundedFingerprint(args) : undefined, file, before: file ? fileDigest(file) : undefined, at: now });
  this.snapshot.phase = "tool"; this.snapshot.tool = tool; this.snapshot.toolStartedAt = Math.min(...[...this.pending.values()].map(x => x.at)); this.snapshot.pendingTools = this.pending.size;
  const target = typeof args?.path === "string" ? ` · ${monitorText(basename(args.path), 70)}` : "";
  this.event("tool-start", `${tool}${target}`, now);
 }
 finishTool(id: string, result: any, error: boolean, now = Date.now()): void {
  const pending = this.pending.get(id); if (!pending) return;
  this.pending.delete(id); this.snapshot.pendingTools = this.pending.size;
  if (pending.file && !error) {
   const after = fileDigest(pending.file);
   if (after && pending.before && after !== pending.before) { this.reads = []; this.failures = []; this.snapshot.repeatCount = 0; this.snapshot.failureCount = 0; delete this.snapshot.repeatedTool; }
  }
  const output = boundedFingerprint(result?.content ?? result);
  if (pending.call && output) {
   const key = `${pending.tool}:${pending.call}:${output}`; this.reads.push({ key, tool: pending.tool }); this.reads = this.reads.slice(-12);
   const most = this.reads.map(item => ({ ...item, count: this.reads.filter(x => x.key === item.key).length })).sort((a, b) => b.count - a.count)[0];
   this.snapshot.repeatCount = most?.count ?? 0;
   if (most && most.count >= 3) this.snapshot.repeatedTool = most.tool;
   else delete this.snapshot.repeatedTool;
  }
  if (output) {
   this.failures.push(error ? output : ""); this.failures = this.failures.slice(-12);
   this.snapshot.failureCount = Math.max(0, ...this.failures.filter(Boolean).map(item => this.failures.filter(x => x === item).length));
  }
  this.snapshot.phase = this.pending.size ? "tool" : "waiting-model";
  if (!this.pending.size) { delete this.snapshot.tool; delete this.snapshot.toolStartedAt; }
  else { this.snapshot.tool = [...this.pending.values()][0].tool; this.snapshot.toolStartedAt = Math.min(...[...this.pending.values()].map(x => x.at)); }
  this.event("tool-end", `${pending.tool} · ${error ? "error" : "returned"} · ${Math.max(0, now - pending.at)}ms`, now);
 }
 sample(now = Date.now()): MonitorSnapshot {
  this.snapshot.sampledAt = now; this.snapshot.sequence++;
  while (this.snapshot.events.length && Buffer.byteLength(JSON.stringify(this.snapshot)) > MONITOR_MAX_BYTES) this.snapshot.events.shift();
  return structuredClone(this.snapshot);
 }
}
function fileDigest(path: string): string | undefined {
 let fd: number | undefined;
 try { fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); const st = fstatSync(fd); if (!st.isFile() || st.size > 64 * 1024) return undefined; const b = Buffer.alloc(64 * 1024 + 1); const n = readSync(fd, b, 0, b.length, 0); return n > 64 * 1024 ? undefined : hash(b.subarray(0, n).toString("base64")); } catch (err: any) { return err?.code === "ENOENT" ? "absent" : undefined; } finally { if (fd !== undefined) closeSync(fd); }
}
export function buildMonitorRow(task: WorkTask, snapshot: MonitorSnapshot | undefined, requested: string | undefined, native?: MonitorNativeRuntime, now = Date.now(), retired = false): MonitorRow {
 if (native && (native.sessionId !== task.sessionId || native.runId !== task.runId)) native = undefined;
 const started = Number.isFinite(Date.parse(task.dispatchedAt ?? "")) ? Date.parse(task.dispatchedAt!) : undefined;
 const current = snapshot && snapshot.runId === task.runId && snapshot.sessionId === task.sessionId && (!started || snapshot.startedAt >= started - 2000) ? snapshot : undefined;
 const row: MonitorRow = { id: `${task.sessionId ?? task.id}:${task.runId ?? ""}`, taskId: task.id, title: monitorText(task.title), role: monitorText(task.role, 32), taskStatus: task.status, transport: task.executionTransport ?? "unknown", phase: "unknown", health: "unknown", reasons: [], requestedModel: native?.model ?? requested, requestedSource: native?.model ? "launch" : "current-role-config (not dispatch proof)", startedAt: native?.startedAt ?? started, pid: native?.completed ? undefined : native?.pid, events: [] };
 if (retired) { row.phase = "retired"; row.health = "normal"; return row; }
 if (current) {
  row.phase = current.phase; row.selectedModel = current.selectedModel; row.responseModel = current.responseModel; row.thinking = current.thinking;
  row.sampledAt = current.sampledAt; row.activityAt = current.activityAt; row.events = current.events; row.health = "normal";
  if (current.sampledAt > now + 10000) { row.health = "unknown"; row.reasons.push("Collector clock is ahead; sample age cannot be trusted"); }
  else if (["running", "uncertain"].includes(task.status) && now - current.sampledAt > 20000) { row.health = "telemetry-stale"; row.reasons.push("No collector heartbeat for 20s; this does not prove process death"); }
  if (current.repeatCount >= 3) { row.health = "repetition-observed"; row.reasons.push(`${current.repeatedTool}: same bounded input/result fingerprint ${current.repeatCount} times in 12 observations`); }
  if (current.failureCount >= 3) { row.health = "needs-attention"; row.reasons.push(`Same error fingerprint observed ${current.failureCount} times`); }
  if (current.phase === "waiting-model" && now - current.activityAt > 120000) { if (row.health === "normal") row.health = "needs-attention"; row.reasons.push("No model activity for 120s; network/backoff/long reasoning are possible"); }
  if (current.phase === "tool" && current.toolStartedAt && now - current.toolStartedAt > 180000) { if (row.health === "normal") row.health = "needs-attention"; row.reasons.push(`Tool ${current.tool} has been running >180s; long tools are not necessarily stuck`); }
 }
 const nativeExit = current?.nativeExit;
 if (native?.completed || nativeExit) {
  row.phase = "stopped";
  if (task.status === "running" || task.status === "uncertain") {
   row.health = "exit-unreconciled";
   const code = nativeExit?.signal ?? (nativeExit?.code === null || nativeExit?.code === undefined ? native?.exitCode ?? "signal" : `code ${nativeExit.code}`);
   row.reasons.push(`Runner observed process exit (${code}); report reconciliation pending`);
  }
 }
 if (!current) row.reasons.push("No current-attempt telemetry; requested/configured model is not proof of actual model");
 return row;
}

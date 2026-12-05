#!/usr/bin/env node
/** Bounded-heap, offline SDK proof. Only a NEW owned fork gets a continuation marker. */
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { defaultConfig, stateFromEntries, detectSubagentTaskAssignment } from "../extensions/team.ts";
import { projectChildLease } from "../team-ledger.ts";
import { TeamSidecarStore, LEASE_REF_TYPE, legacyPersistenceKind, restoreLegacyPersistenceEntry } from "../team-persistence.ts";
import { hashTeamSessionValue, scanTeamSession, streamTeamSessionRows } from "../team-session-compact.ts";
import { assertOutsideManagedSessions, checkPrivateParent, inventorySummary, writePrivateReport } from "./compact-team-session.mjs";

export function parseReopenArguments(argv) {
 const keys = new Set(["source", "candidate", "agent-directory", "sdk-index", "probe-directory", "report", "leaf"]), result = {};
 for (let i = 0; i < argv.length; i += 2) {
  const key = argv[i]?.slice(2);
  if (!argv[i]?.startsWith("--") || !keys.has(key) || !argv[i + 1] || argv[i + 1].startsWith("--") || result[key] !== undefined) throw new Error(`Unknown/duplicate/missing argument ${argv[i]}`);
  result[key] = argv[i + 1];
 }
 for (const key of keys) if (key !== "leaf" && (!result[key] || !isAbsolute(result[key]))) throw new Error(`--${key} must be an absolute path`);
 if (new Set([result.source, result.candidate, result.report].map(path => resolve(path))).size !== 3 || existsSync(result.report)) throw new Error("Proof report must be new and distinct from both journals");
 checkPrivateParent(result.report);
 for (const path of [result.candidate, result.report, result["probe-directory"]]) assertOutsideManagedSessions(path, result["agent-directory"], result.source);
 const directory = result["probe-directory"], stat = lstatSync(directory);
 if (realpathSync(directory) !== directory || !stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077)
  || (typeof process.getuid === "function" && stat.uid !== process.getuid())) throw new Error("Probe directory must be an owned real private directory");
 return result;
}
function selectedIds(inventory, leaf) {
 const nodes = new Map(inventory.nodes.map(node => [node.id, node])), selected = new Set();
 let id = leaf;
 while (id !== null) { const node = nodes.get(id); if (!node || selected.has(id)) throw new Error("Invalid original resume boundary"); selected.add(id); id = node.parentId; }
 return selected;
}
function decodedLease(entry, store, context) {
 if (entry.type !== "custom") return undefined;
 if (entry.customType === "team-child-lease") return entry.data;
 if (entry.customType === LEASE_REF_TYPE) return store.read(entry, context);
 if (legacyPersistenceKind(entry) === "legacy-lease") return restoreLegacyPersistenceEntry(entry, store.read(entry, context)).data;
 return undefined;
}
export function rememberLease(map, entry, store, context) {
 const data = decodedLease(entry, store, context);
 if (!data) return;
 if (typeof data.id !== "string" || !data.id || (data.runId !== undefined && typeof data.runId !== "string")) throw new Error("Malformed original lease identity");
 const key = JSON.stringify(typeof data.runId === "string" && data.runId.length > 0 ? ["run", data.runId] : ["scope-only", data.id]);
 map.set(key, { key, taskId: data.id, runId: data.runId ?? null, status: data.status ?? null, role: data.role ?? null,
  sessionId: data.sessionId ?? null, fullPayloadSha256: hashTeamSessionValue(data), scope: projectChildLease(data) });
}
function leaseProof(map) { return [...map.values()].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0); }
export function assertSdkSessionVersion(headerVersion, sdkVersion) {
 if (!Number.isSafeInteger(sdkVersion) || !Number.isSafeInteger(headerVersion) || headerVersion !== sdkVersion) throw new Error("SDK session-version migration is required/unsupported; candidate was not opened or rewritten");
}
function replayProof(replay) {
 return { state: replay.state, runs: replay.runs, roleModelAt: replay.roleModelAt, roleThinkingAt: replay.roleThinkingAt,
  lastUnavailableEntryAt: replay.lastUnavailableEntryAt, reconciled: replay.reconciled, preReconcile: replay.preReconcile ?? null };
}
function taskSummary(replay) {
 const tasks = replay.state.ledger?.tasks ?? [];
 return { boardId: replay.state.ledger?.id ?? null, boardRevision: replay.state.ledger?.revision ?? null,
  requests: replay.state.ledger?.requests?.length ?? 0, tasks: tasks.map(task => ({ id: task.id, role: task.role, status: task.status,
   runId: task.runId ?? null, sessionId: task.sessionId ?? null, deliveryVersion: task.deliveryVersion ?? null,
   executionObservations: task.structuredEvidence?.executions?.length ?? 0 })), runRecords: replay.runs.length };
}
// Keep the first SDK manager/entry arrays in a completed stack frame. Reopening the
// fork while both whole SDK graphs remain reachable can double cold-loader memory.
function qualifySdkAndCreateOwnedFork({ SessionManager, options, original, candidate, leaf, cfg, nowMs, store, baselineSha256, globalOriginalSha256, globalOriginal, progress }) {
 const manager = SessionManager.open(options.candidate, options["probe-directory"]);
 if (manager.getSessionId() !== original.header.id || resolve(manager.getSessionFile()) !== resolve(options.candidate)) throw new Error("SDK opened a different/new session");
 const sdkEntries = manager.getEntries();
 if (sdkEntries.length !== candidate.nodes.length || sdkEntries.some((entry, index) => entry.id !== candidate.nodes[index].id || entry.parentId !== candidate.nodes[index].parentId)) throw new Error("SDK dropped or moved original tree nodes");
 const current = { sessionId: manager.getSessionId(), sessionFile: options.candidate, header: manager.getHeader() };
 const globalCandidate = new Map();
 for (const entry of sdkEntries) rememberLease(globalCandidate, entry, store, current);
 if (globalOriginalSha256 !== hashTeamSessionValue(leaseProof(globalCandidate))) throw new Error("Global lease identity/scope/uncertain state changed");
 let replay = stateFromEntries(manager.getBranch(leaf), cfg, nowMs, { configMtimeMs: 0, resolvePersistence: entry => store.read(entry, current) });
 const candidateSha256 = hashTeamSessionValue(replayProof(replay));
 if (candidateSha256 !== baselineSha256) throw new Error("SDK candidate replay changed state, requests, reports, clocks, nonce, epoch, evidence or holds");
 replay = undefined; global.gc?.();
 const scopeChecks = [];
 for (const lease of globalOriginal.values()) {
  if (!["running", "uncertain", "reviewing"].includes(lease.status) || !lease.runId || !lease.sessionId) continue;
  const scope = { id: lease.taskId, writePaths: lease.scope.writePaths ?? [], isReadOnly: lease.role === "cp", runId: lease.runId };
  const oldMeta = [{ type: "custom", customType: "pi-web:subagent", data: { scope } }];
  const newMeta = [{ type: "custom", customType: "pi-web:subagent", data: { scope: { ...scope, persistenceVersion: 2, persistenceDirectory: options["agent-directory"] } } }];
  const before = detectSubagentTaskAssignment(oldMeta, options.source, { childSessionId: lease.sessionId });
  const after = detectSubagentTaskAssignment(newMeta, options.candidate, { childSessionId: lease.sessionId });
  if (hashTeamSessionValue(before) !== hashTeamSessionValue(after)) throw new Error(`Active child write/readonly scope changed for ${lease.taskId}`);
  scopeChecks.push({ taskId: lease.taskId, runId: lease.runId, scopeSha256: hashTeamSessionValue(after) });
 }
 progress(`Public SDK reopened every original node; ${scopeChecks.length} live/uncertain child scopes match.`);
 const forkFile = manager.createBranchedSession(leaf);
 if (!forkFile || resolve(forkFile) === resolve(options.source) || resolve(forkFile) === resolve(options.candidate)) throw new Error("SDK did not create an independent continuation fork");
 const forkContext = { sessionId: manager.getSessionId(), sessionFile: forkFile, header: manager.getHeader() };
 replay = stateFromEntries(manager.getBranch(), cfg, nowMs, { configMtimeMs: 0, resolvePersistence: entry => store.read(entry, forkContext) });
 if (hashTeamSessionValue(replayProof(replay)) !== baselineSha256) throw new Error("SDK fork changed original task state or authority");
 replay = undefined;
 const marker = "[pi-teams offline qualification] owned continuation marker";
 manager.appendMessage({ role: "user", content: marker, timestamp: nowMs });
 return { forkFile, marker, candidateSha256, scopeChecks };
}
export async function verifyTeamSessionReopen(options, progress = () => {}) {
 options = parseReopenArguments(Object.entries(options).flatMap(([key, value]) => ["--" + key, value]));
 const original = scanTeamSession(options.source), candidate = scanTeamSession(options.candidate);
 if (original.treeSha256 !== candidate.treeSha256 || original.entryCount !== candidate.entryCount || original.lastEntryId !== candidate.lastEntryId) throw new Error("Original/candidate trees are not identical");
 const leaf = options.leaf ?? original.lastEntryId;
 if (!leaf) throw new Error("Original has no resume boundary");
 const selected = selectedIds(original, leaf), store = new TeamSidecarStore(options["agent-directory"]);
 const context = { sessionId: String(original.header.id), sessionFile: options.source, header: original.header };
 const cfg = defaultConfig(), nowMs = Date.now(), globalOriginal = new Map();
 function* baselineEntries() {
  for (const row of streamTeamSessionRows(options.source, original.sourceSignature)) {
   if (row.header) continue;
   rememberLease(globalOriginal, row.entry, store, context);
   if (selected.has(row.entry.id)) yield row.entry;
  }
 }
 progress(`Streaming exact original replay at ${leaf}; no SDK loads the large original.`);
 let replay = stateFromEntries(baselineEntries(), cfg, nowMs, { configMtimeMs: 0, resolvePersistence: entry => store.read(entry, context) });
 const baselineSha256 = hashTeamSessionValue(replayProof(replay)), summary = taskSummary(replay), globalOriginalSha256 = hashTeamSessionValue(leaseProof(globalOriginal));
 replay = undefined;
 progress(`Original streamed replay and exact hashes completed; heapUsed=${process.memoryUsage().heapUsed}.`);
 global.gc?.();
 progress(`Importing public SDK; heapUsed=${process.memoryUsage().heapUsed}.`);
 const { SessionManager, CURRENT_SESSION_VERSION } = await import(pathToFileURL(options["sdk-index"]).href);
 progress(`Public SDK imported; heapUsed=${process.memoryUsage().heapUsed}.`);
 if (typeof SessionManager?.open !== "function") throw new Error("Use the real public SDK index.js, not the CLI bundle");
 assertSdkSessionVersion(candidate.header.version, CURRENT_SESSION_VERSION);
 const { forkFile, marker, candidateSha256, scopeChecks } = qualifySdkAndCreateOwnedFork({ SessionManager, options, original, candidate, leaf, cfg, nowMs, store, baselineSha256, globalOriginalSha256, globalOriginal, progress });
 global.gc?.();
 progress(`First SDK graph released before independent fork reopen; heapUsed=${process.memoryUsage().heapUsed}.`);
 const reopened = SessionManager.open(forkFile, options["probe-directory"]);
 if (reopened.getBranch().at(-1)?.message?.content !== marker) throw new Error("Owned continuation marker could not reopen");
 const reopenedContext = { sessionId: reopened.getSessionId(), sessionFile: forkFile, header: reopened.getHeader() };
 replay = stateFromEntries(reopened.getBranch(), cfg, nowMs, { configMtimeMs: 0, resolvePersistence: entry => store.read(entry, reopenedContext) });
 if (hashTeamSessionValue(replayProof(replay)) !== baselineSha256) throw new Error("Fresh SDK continuation reopen changed original task state or authority");
 replay = undefined; global.gc?.();
 const again = scanTeamSession(options.source), candidateAgain = scanTeamSession(options.candidate);
 if (again.sha256 !== original.sha256 || again.sourceSignature !== original.sourceSignature || candidateAgain.sha256 !== candidate.sha256) throw new Error("A writer changed a qualified source/candidate; nothing may be applied");
 const report = { mode: "offline-sdk-proof", sessionId: original.header.id, resumeBoundary: leaf, allOriginalNodesLoaded: true,
  baselineSha256, candidateSha256, globalLeaseSha256: globalOriginalSha256, globalLeaseCount: globalOriginal.size, activeScopeChecks: scopeChecks,
  exactTaskSummary: summary, sdkForkFile: forkFile, sdkForkEquivalent: true, ownedContinuationReopened: true,
  originalUnchanged: true, candidateUnchanged: true, originalReplaced: false, runtimeRpcCalled: false,
  sdkIndex: realpathSync(options["sdk-index"]), nowMs, heapLimit: (await import("node:v8")).getHeapStatistics().heap_size_limit,
  memory: process.memoryUsage(), original: inventorySummary(original), candidate: inventorySummary(candidate) };
 writePrivateReport(options.report, report);
 return report;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
 try { console.log(JSON.stringify(await verifyTeamSessionReopen(parseReopenArguments(process.argv.slice(2)), message => console.error(message)), null, 2)); }
 catch (error) { console.error(String(error?.stack ?? error)); process.exitCode = 1; }
}

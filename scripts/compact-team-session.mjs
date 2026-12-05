#!/usr/bin/env node
/** Offline only: creates verified private backups/candidates; NEVER replaces a session. */
import { constants, existsSync, closeSync, fsyncSync, lstatSync, openSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { TeamSidecarStore } from "../team-persistence.ts";
import { backupTeamSession, buildTeamSessionCandidate, createLegacyCandidateCodec, scanTeamSession } from "../team-session-compact.ts";

export const USAGE = `Offline pi-teams session qualification (no install, runtime RPC or replacement):
  node --experimental-strip-types scripts/compact-team-session.mjs inspect --source /absolute/session.jsonl
  node --experimental-strip-types scripts/compact-team-session.mjs prepare --source /absolute/session.jsonl \\
    --backup /private/backup.jsonl --candidate /private/candidate.jsonl \\
    --agent-directory /absolute/pi/agent --report /private/qualification.json
All output paths must be NEW, distinct, in existing owned 0700 directories
OUTSIDE both managed sessions/ and the source session's directory tree
(no duplicate IDs or giant backups auto-discovered by SDK/sessiond).
The complete source, conversation/tree and every legacy event are preserved.
A candidate is NOT safe to apply until the matching reader is installed and all
writers/cached runtimes are excluded. This command has no apply/replace mode.`;
const allowed = new Set(["source", "backup", "candidate", "agent-directory", "report"]);
export function parseCompactArguments(argv) {
 const command = argv[0];
 if (command === "--help" || command === "help") return { command: "help" };
 if (!["inspect", "prepare"].includes(command)) throw new Error("Use inspect or prepare; apply/replace is intentionally unavailable.");
 const result = { command };
 for (let i = 1; i < argv.length; i += 2) {
  const key = argv[i];
  if (!key?.startsWith("--") || !allowed.has(key.slice(2)) || !argv[i + 1] || argv[i + 1].startsWith("--")) throw new Error(`Unknown/missing argument ${key}`);
  if (result[key.slice(2)] !== undefined) throw new Error(`Duplicate argument ${key}`);
  result[key.slice(2)] = argv[i + 1];
 }
 const required = command === "prepare" ? [...allowed] : ["source"];
 for (const key of required) if (!result[key] || !isAbsolute(result[key])) throw new Error(`--${key} must be an absolute path`);
 if (command === "inspect" && Object.keys(result).some(key => !["command", "source"].includes(key))) throw new Error("inspect accepts --source only");
 if (command === "prepare") {
  const outputs = [result.backup, result.candidate, result.report];
  if (new Set([result.source, ...outputs].map(path => resolve(path))).size !== 4) throw new Error("Original, backup, candidate and report must be distinct");
  for (const path of outputs) { checkPrivateParent(path); assertOutsideManagedSessions(path, result["agent-directory"], result.source); if (existsSync(path)) throw new Error(`Never overwrite an existing output: ${path}`); }
 }
 return result;
}
export function assertOutsideManagedSessions(path, agentDirectory, sourceFile) {
 const original = join(realpathSync(agentDirectory), "sessions"), managed = existsSync(original) ? realpathSync(original) : original;
 const target = existsSync(path) ? realpathSync(path) : join(realpathSync(dirname(resolve(path))), basename(path));
 const roots = [managed, ...(sourceFile ? [dirname(realpathSync(sourceFile))] : [])];
 for (const root of roots) {
  const inside = relative(root, target);
  if (inside === "" || (!isAbsolute(inside) && inside !== ".." && !inside.startsWith(".." + sep))) throw new Error("Do not place qualification copies/forks inside managed/source session directories; SDK discovery must not see duplicate/unfinished work");
 }
}
export function checkPrivateParent(path) {
 const parent = dirname(resolve(path)), stat = lstatSync(parent);
 if (!isAbsolute(path) || realpathSync(parent) !== parent || !stat.isDirectory() || stat.isSymbolicLink()
  || (typeof process.getuid === "function" && stat.uid !== process.getuid()) || (stat.mode & 0o077)) throw new Error("Output parent must be a real private owned directory");
}
export function writePrivateReport(path, value) {
 checkPrivateParent(path);
 const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
 try { writeFileSync(fd, JSON.stringify(value, null, 2) + "\n"); fsyncSync(fd); } finally { closeSync(fd); }
 const dir = openSync(dirname(path), constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0));
 try { fsyncSync(dir); } finally { closeSync(dir); }
}
export function inventorySummary(inventory) {
 return { file: inventory.file, sessionId: inventory.header.id, sourceSignature: inventory.sourceSignature,
  bytes: inventory.bytes, sha256: inventory.sha256, treeSha256: inventory.treeSha256,
  entryCount: inventory.entryCount, largestLineBytes: inventory.largestLineBytes, lastEntryId: inventory.lastEntryId,
  roots: inventory.roots, leaves: inventory.leaves, branchPoints: inventory.branchPoints,
  counts: inventory.counts, customCounts: inventory.customCounts };
}
export function runCompactCommand(options, progress = () => {}) {
 options = parseCompactArguments([options.command, ...Object.entries(options).filter(([key]) => key !== "command").flatMap(([key, value]) => ["--" + key, value])]);
 if (options.command === "inspect") return { mode: "read-only", original: inventorySummary(scanTeamSession(options.source)) };
 progress("Creating and verifying a byte-identical private backup; original remains untouched.");
 const backup = backupTeamSession(options.source, options.backup);
 const store = new TeamSidecarStore(options["agent-directory"]), codec = createLegacyCandidateCodec(store);
 let count = 0;
 const wrapped = { decode: codec.decode, encode(entry, inventory) {
  const encoded = codec.encode(entry, inventory);
  if (++count % 500 === 0) progress(`Archived ${count} exact legacy events; still writing an independent candidate only.`);
  return encoded;
 } };
 const result = buildTeamSessionCandidate(options.source, options.candidate, wrapped);
 if (result.source.sha256 !== backup.source.sha256 || result.source.sourceSignature !== backup.source.sourceSignature) throw new Error("Source changed between backup and candidate; nothing was applied.");
 const report = { mode: "candidate-only", allOriginalRowsEquivalent: true, originalReplaced: false,
  installationChanged: false, runtimeRpcCalled: false, preparedAt: new Date().toISOString(),
  original: inventorySummary(result.source), backup: inventorySummary(backup.backup), candidate: inventorySummary(result.candidate),
  converted: result.converted, journalReduction: 1 - result.candidate.bytes / result.source.bytes,
  sidecarDirectory: store.baseDirectory, storage: store.stats,
  requiredBeforeReplacement: ["matching v2/typed-archive reader installed", "bounded-heap SDK reopen and all resume boundaries qualified", "all writers and cached runtimes excluded", "fresh source signature still matches the verified backup"] };
 writePrivateReport(options.report, report);
 progress("On-disk row/tree equivalence passed. No original or runtime was changed.");
 return report;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
 try {
  const options = parseCompactArguments(process.argv.slice(2));
  if (options.command === "help") console.log(USAGE);
  else console.log(JSON.stringify(runCompactCommand(options, message => console.error(message)), null, 2));
 } catch (error) { console.error(String(error?.stack ?? error)); process.exitCode = 1; }
}

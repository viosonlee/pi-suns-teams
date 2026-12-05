/**
 * Offline, bounded, non-destructive session qualification.
 * Every original node/parent/timestamp survives. This module NEVER replaces a live journal,
 * invokes session APIs, installs an extension, or deletes a backup/candidate.
 */
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, openSync, readSync, realpathSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, resolve } from "node:path";
import { TextDecoder, isDeepStrictEqual } from "node:util";
import {
 TeamPersistenceError, TeamSidecarStore, LEGACY_SOURCE_TYPES, legacyPersistenceKind,
 restoreLegacyPersistenceEntry, legacyLeaseSelector, persistenceKey, persistenceType, persistenceAnchor,
 type PersistenceEntry, type LegacyPersistenceKind,
} from "./team-persistence.ts";

export const COMPACTION_MAX_LINE_BYTES = 8 * 1024 * 1024;
export const LEGACY_TEAM_TYPES = new Set(["team-state", "team-state-delta", "team-child-lease", "team-run"]);
const UID = typeof process.getuid === "function" ? process.getuid() : undefined;
const decoder = new TextDecoder("utf-8", { fatal: true });
export interface SessionNode {
 id: string; parentId: string | null; type: string; timestamp?: string; customType?: string;
 offset: number; length: number;
}
export interface SessionInventory {
 file: string; header: Record<string, unknown>; sourceSignature: string; bytes: number; sha256: string;
 treeSha256: string; entryCount: number; largestLineBytes: number; lastEntryId: string | null;
 roots: string[]; leaves: string[]; branchPoints: string[]; nodes: SessionNode[];
 counts: Record<string, number>; customCounts: Record<string, number>;
}
export interface SessionRow { entry: PersistenceEntry; raw: Buffer; offset: number; header: boolean }
function fail(code: string, detail: string): never { throw new TeamPersistenceError(code, detail); }
function signature(stat: ReturnType<typeof lstatSync>): string {
 return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, stat.uid, stat.gid, stat.mode, stat.nlink].join(":");
}
function checkedFile(file: string): ReturnType<typeof lstatSync> {
 if (!isAbsolute(file)) fail("TEAM_COMPACTION_PATH", "use an absolute journal path");
 const stat = lstatSync(file);
 if (!stat.isFile() || stat.isSymbolicLink() || (UID !== undefined && stat.uid !== UID) || stat.nlink !== 1) fail("TEAM_COMPACTION_FILE", "journal must be a regular owned non-hardlinked file");
 return stat;
}
/** Canonical JSON equality matches SDK JSON.parse semantics, not lossy text summaries. */
export function canonicalSessionJson(value: unknown): string {
 if (Array.isArray(value)) return `[${value.map(canonicalSessionJson).join(",")}]`;
 if (value && typeof value === "object") return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => `${JSON.stringify(key)}:${canonicalSessionJson(item)}`).join(",")}}`;
 return JSON.stringify(value) ?? "null";
}
/** Same canonical value as above, hashed incrementally without a journal/state-sized string. */
export function hashTeamSessionValue(value: unknown): string {
 const digest = createHash("sha256");
 const walk = (item: unknown): void => {
  if (Array.isArray(item)) { digest.update("["); item.forEach((child, i) => { if (i) digest.update(","); walk(child); }); digest.update("]"); }
  else if (item && typeof item === "object") {
   digest.update("{");
   Object.entries(item as Record<string, unknown>).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).forEach(([key, child], i) => {
    if (i) digest.update(","); digest.update(JSON.stringify(key) + ":"); walk(child);
   });
   digest.update("}");
  } else digest.update(JSON.stringify(item) ?? "null");
 };
 walk(value); return digest.digest("hex");
}
function equalEntry(a: PersistenceEntry, b: PersistenceEntry): boolean { return isDeepStrictEqual(a, b); }
function writeAll(fd: number, raw: Buffer): void {
 let offset = 0;
 while (offset < raw.length) { const count = writeSync(fd, raw, offset, raw.length - offset); if (count <= 0) fail("TEAM_COMPACTION_WRITE", "short write"); offset += count; }
}
function privateDestination(path: string): number {
 const absolute = resolve(path), parent = dirname(absolute);
 if (!isAbsolute(path) || realpathSync(parent) !== parent) fail("TEAM_COMPACTION_PATH", "destination parent must be a real absolute directory");
 const stat = lstatSync(parent);
 if (!stat.isDirectory() || stat.isSymbolicLink() || (UID !== undefined && stat.uid !== UID) || (stat.mode & 0o077)) fail("TEAM_COMPACTION_DIRECTORY", "destination directory must be private and owned");
 if (existsSync(absolute)) fail("TEAM_COMPACTION_EXISTS", "never overwrite an existing backup or candidate");
 return openSync(absolute, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
}
function syncDirectory(path: string): void {
 const fd = openSync(path, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0));
 try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Lazy rows for original-vs-candidate replay. Pair with a verified inventory for tree proof. */
export function* streamTeamSessionRows(file: string, expectedSignature?: string): Generator<SessionRow> {
 const before = checkedFile(file), expected = signature(before);
 if (expectedSignature !== undefined && expectedSignature !== expected) fail("TEAM_COMPACTION_CHANGED", "source changed before streaming replay");
 const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
 let pending: Buffer[] = [], pendingBytes = 0, position = 0, rowOffset = 0, headerSeen = false;
 const parsed = (raw: Buffer): SessionRow => {
  let entry: PersistenceEntry;
  try { entry = JSON.parse(decoder.decode(raw)); } catch { fail("TEAM_COMPACTION_JSON", `invalid complete JSON row at ${rowOffset}`); }
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) fail("TEAM_COMPACTION_JSON", "journal row is not an object");
  const header = !headerSeen;
  if (header && (entry.type !== "session" || typeof entry.id !== "string" || !entry.id)) fail("TEAM_COMPACTION_HEADER", "first row must identify its session");
  headerSeen = true;
  return { entry, raw, offset: rowOffset, header };
 };
 try {
  if (signature(fstatSync(fd)) !== expected) fail("TEAM_COMPACTION_CHANGED", "source changed before streaming capture");
  const chunk = Buffer.alloc(128 * 1024);
  while (position < before.size) {
   const bytes = readSync(fd, chunk, 0, Math.min(chunk.length, before.size - position), position);
   if (bytes <= 0) fail("TEAM_COMPACTION_CHANGED", "source was truncated");
   const current = chunk.subarray(0, bytes); position += bytes;
   let start = 0;
   for (let end = current.indexOf(10); end !== -1; end = current.indexOf(10, start)) {
    pending.push(Buffer.from(current.subarray(start, end + 1))); pendingBytes += end + 1 - start;
    if (pendingBytes > COMPACTION_MAX_LINE_BYTES) fail("TEAM_COMPACTION_SIZE", "oversized session row");
    const raw = Buffer.concat(pending, pendingBytes); pending = []; pendingBytes = 0; start = end + 1;
    yield parsed(raw); rowOffset += raw.length;
   }
   if (start < current.length) { pending.push(Buffer.from(current.subarray(start))); pendingBytes += current.length - start; }
   if (pendingBytes > COMPACTION_MAX_LINE_BYTES) fail("TEAM_COMPACTION_SIZE", "oversized session row");
  }
  if (pendingBytes || !headerSeen) fail("TEAM_COMPACTION_PARTIAL", "journal must end with a complete newline-terminated row");
  if (signature(fstatSync(fd)) !== expected || signature(checkedFile(file)) !== expected) fail("TEAM_COMPACTION_CHANGED", "source changed during streaming replay");
 } finally { closeSync(fd); }
}

/** Reads one captured prefix, rejects partial/changed journals, and retains metadata ONLY. */
export function scanTeamSession(file: string, visit?: (row: SessionRow) => void): SessionInventory {
 const before = checkedFile(file), expected = signature(before);
 const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
 const digest = createHash("sha256"), tree = createHash("sha256"), nodes: SessionNode[] = [];
 const seen = new Map<string, SessionNode>(), children = new Map<string, number>();
 const counts: Record<string, number> = Object.create(null), customCounts: Record<string, number> = Object.create(null);
 let header: Record<string, unknown> | undefined, pending: Buffer[] = [], pendingBytes = 0, rowOffset = 0, position = 0, largestLineBytes = 0;
 const accept = (raw: Buffer) => {
  largestLineBytes = Math.max(largestLineBytes, raw.length);
  let entry: PersistenceEntry;
  try { entry = JSON.parse(decoder.decode(raw)); } catch { fail("TEAM_COMPACTION_JSON", `invalid complete JSON row at ${rowOffset}`); }
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) fail("TEAM_COMPACTION_JSON", "journal row is not an object");
  const isHeader = header === undefined;
  if (isHeader) {
   if (entry.type !== "session" || typeof entry.id !== "string" || !entry.id) fail("TEAM_COMPACTION_HEADER", "first row must identify its session");
   header = entry as Record<string, unknown>;
  } else {
   if (entry.type === "session" || typeof entry.id !== "string" || !entry.id || seen.has(entry.id)) fail("TEAM_COMPACTION_ID", "missing/duplicate tree node id");
   if (entry.parentId !== null && typeof entry.parentId !== "string") fail("TEAM_COMPACTION_PARENT", "every node must have its explicit original parent");
   if (typeof entry.parentId === "string" && !seen.has(entry.parentId)) fail("TEAM_COMPACTION_PARENT", "dangling/forward/cyclic parent");
   if (typeof entry.type !== "string" || !entry.type) fail("TEAM_COMPACTION_TYPE", "missing node type");
   if (entry.timestamp !== undefined && typeof entry.timestamp !== "string") fail("TEAM_COMPACTION_TIMESTAMP", "invalid original timestamp");
   const node: SessionNode = { id: entry.id, parentId: entry.parentId, type: entry.type, offset: rowOffset, length: raw.length,
    ...(typeof entry.timestamp === "string" ? { timestamp: entry.timestamp } : {}), ...(typeof entry.customType === "string" ? { customType: entry.customType } : {}) };
   nodes.push(node); seen.set(node.id, node); children.set(node.id, 0);
   if (node.parentId) children.set(node.parentId, (children.get(node.parentId) ?? 0) + 1);
   counts[node.type] = (counts[node.type] ?? 0) + 1;
   if (node.type === "custom" && node.customType) customCounts[node.customType] = (customCounts[node.customType] ?? 0) + 1;
   tree.update(canonicalSessionJson({ id: node.id, parentId: node.parentId, type: node.type, timestamp: node.timestamp ?? null }) + "\n");
  }
  visit?.({ entry, raw, offset: rowOffset, header: isHeader }); rowOffset += raw.length;
 };
 try {
  if (signature(fstatSync(fd)) !== expected) fail("TEAM_COMPACTION_CHANGED", "source changed before capture");
  const chunk = Buffer.alloc(128 * 1024);
  while (position < before.size) {
   const bytes = readSync(fd, chunk, 0, Math.min(chunk.length, before.size - position), position);
   if (bytes <= 0) fail("TEAM_COMPACTION_CHANGED", "source was truncated");
   const current = chunk.subarray(0, bytes); digest.update(current); position += bytes;
   let start = 0;
   for (let end = current.indexOf(10); end !== -1; end = current.indexOf(10, start)) {
    const part = Buffer.from(current.subarray(start, end + 1)); pendingBytes += part.length;
    if (pendingBytes > COMPACTION_MAX_LINE_BYTES) fail("TEAM_COMPACTION_SIZE", "oversized session row");
    pending.push(part); accept(Buffer.concat(pending, pendingBytes)); pending = []; pendingBytes = 0; start = end + 1;
   }
   if (start < current.length) { const part = Buffer.from(current.subarray(start)); pending.push(part); pendingBytes += part.length; }
   if (pendingBytes > COMPACTION_MAX_LINE_BYTES) fail("TEAM_COMPACTION_SIZE", "oversized session row");
  }
  if (pendingBytes || !header) fail("TEAM_COMPACTION_PARTIAL", "journal must end with a complete newline-terminated row");
  if (signature(fstatSync(fd)) !== expected || signature(checkedFile(file)) !== expected) fail("TEAM_COMPACTION_CHANGED", "source changed during qualification");
  return { file, header, sourceSignature: expected, bytes: before.size, sha256: digest.digest("hex"), treeSha256: tree.digest("hex"),
   entryCount: nodes.length, largestLineBytes, lastEntryId: nodes.at(-1)?.id ?? null, nodes,
   roots: nodes.filter(node => node.parentId === null).map(node => node.id),
   leaves: nodes.filter(node => children.get(node.id) === 0).map(node => node.id), branchPoints: nodes.filter(node => (children.get(node.id) ?? 0) > 1).map(node => node.id), counts, customCounts };
 } finally { closeSync(fd); }
}

/** Never overwrites the source. A failed unverified copy is retained, never silently applied. */
export function backupTeamSession(source: string, destination: string): { source: SessionInventory; backup: SessionInventory } {
 if (resolve(source) === resolve(destination)) fail("TEAM_COMPACTION_PATH", "backup cannot be the original");
 const out = privateDestination(destination);
 let original: SessionInventory;
 try { original = scanTeamSession(source, row => writeAll(out, row.raw)); fsyncSync(out); } finally { closeSync(out); }
 syncDirectory(dirname(destination));
 const backup = scanTeamSession(destination);
 if (backup.sha256 !== original.sha256 || backup.treeSha256 !== original.treeSha256) fail("TEAM_COMPACTION_BACKUP", "backup is not byte-identical");
 if (signature(checkedFile(source)) !== original.sourceSignature) fail("TEAM_COMPACTION_CHANGED", "original changed after backup");
 return { source: original, backup };
}

export interface CandidateCodec {
 /** ONLY recognized legacy team payloads may be replaced. */
 encode(entry: PersistenceEntry, inventory: SessionInventory): PersistenceEntry;
 /** Must verify ownership/checksums and reconstruct the entire original row. */
 decode(entry: PersistenceEntry, inventory: SessionInventory): PersistenceEntry;
}
export interface CandidateQualification { source: SessionInventory; candidate: SessionInventory; converted: number; allOriginalRowsEquivalent: true }
/** Archive exact legacy events, not a fabricated final state. Typed roots retain replay clocks/order. */
export function createLegacyCandidateCodec(store: TeamSidecarStore): CandidateCodec {
 let previous: SessionInventory | undefined, index = new Map<string, SessionNode>();
 const context = (inventory: SessionInventory) => ({ sessionId: String(inventory.header.id), sessionFile: inventory.file, header: inventory.header });
 return {
  encode(entry, inventory) {
   if (previous !== inventory) { previous = inventory; index = new Map(inventory.nodes.map(node => [node.id, node])); }
   const kind = (Object.keys(LEGACY_SOURCE_TYPES) as LegacyPersistenceKind[]).find(key => LEGACY_SOURCE_TYPES[key] === entry.customType);
   if (!kind) fail("TEAM_COMPACTION_KIND", "only recognized legacy events may be archived");
   const task = entry.data as { id?: string; runId?: string };
   if (kind === "legacy-lease" && (!task || typeof task.id !== "string" || !task.id || (task.runId !== undefined && typeof task.runId !== "string"))) fail("TEAM_COMPACTION_LEASE", "invalid original lease identity");
   const identity = kind === "legacy-lease" ? { entityKey: legacyLeaseSelector(task as { id: string; runId?: string }), taskKey: persistenceKey(task.id!) } : {};
   const anchor = persistenceAnchor({ getLeafId: () => entry.parentId ?? null, getEntry: id => index.get(id) });
   const reference = store.prepare(kind, entry.data, context(inventory), anchor, identity);
   return { ...entry, customType: persistenceType(kind), data: reference };
  },
  decode(entry, inventory) {
   if (!legacyPersistenceKind(entry)) fail("TEAM_COMPACTION_KIND", "candidate must contain typed legacy references");
   return restoreLegacyPersistenceEntry(entry, store.read(entry, context(inventory)));
  },
 };
}
/** Lossless row-by-row proof implies every original tree prefix has the same replay semantics. */
export function buildTeamSessionCandidate(source: string, destination: string, codec: CandidateCodec): CandidateQualification {
 if (resolve(source) === resolve(destination)) fail("TEAM_COMPACTION_PATH", "candidate cannot be the original");
 const inventory = scanTeamSession(source), out = privateDestination(destination);
 let converted = 0;
 try {
  const again = scanTeamSession(source, row => {
   if (row.header || row.entry.type !== "custom" || !LEGACY_TEAM_TYPES.has(row.entry.customType ?? "")) { writeAll(out, row.raw); return; }
   const encoded = codec.encode(row.entry, inventory), decoded = codec.decode(encoded, inventory);
   if (!equalEntry(row.entry, decoded)) fail("TEAM_COMPACTION_EQUIVALENCE", `payload or metadata changed at ${row.entry.id}`);
   if (encoded.id !== row.entry.id || encoded.parentId !== row.entry.parentId || encoded.timestamp !== row.entry.timestamp || encoded.type !== "custom") fail("TEAM_COMPACTION_TREE", "encoded row must preserve the exact original tree position");
   const raw = Buffer.from(JSON.stringify(encoded) + "\n");
   if (raw.length > COMPACTION_MAX_LINE_BYTES) fail("TEAM_COMPACTION_SIZE", "encoded row exceeds maximum");
   writeAll(out, raw); converted++;
  });
  if (again.sha256 !== inventory.sha256 || again.sourceSignature !== inventory.sourceSignature) fail("TEAM_COMPACTION_CHANGED", "source changed between passes");
  fsyncSync(out);
 } finally { closeSync(out); }
 syncDirectory(dirname(destination));
 // Verify the actual bytes AFTER serialization, not merely the encode/decode objects in memory.
 const originalFd = openSync(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
 let candidate: SessionInventory, index = 0;
 const readOriginal = (offset: number, length: number): Buffer => {
  const bytes = Buffer.alloc(length); let total = 0;
  while (total < length) { const count = readSync(originalFd, bytes, total, length - total, offset + total); if (count <= 0) fail("TEAM_COMPACTION_CHANGED", "original was truncated during final comparison"); total += count; }
  return bytes;
 };
 try {
  if (signature(fstatSync(originalFd)) !== inventory.sourceSignature) fail("TEAM_COMPACTION_CHANGED", "original changed before final comparison");
  candidate = scanTeamSession(destination, row => {
   if (row.header) {
    const headerBytes = inventory.nodes[0]?.offset ?? inventory.bytes;
    if (!row.raw.equals(readOriginal(0, headerBytes))) fail("TEAM_COMPACTION_HEADER", "candidate header changed");
    return;
   }
   const node = inventory.nodes[index++];
   if (!node) fail("TEAM_COMPACTION_TREE", "candidate contains an extra row");
   const originalRaw = readOriginal(node.offset, node.length);
   const originalEntry = JSON.parse(decoder.decode(originalRaw)) as PersistenceEntry;
   if (originalEntry.type === "custom" && LEGACY_TEAM_TYPES.has(originalEntry.customType ?? "")) {
    if (!equalEntry(originalEntry, codec.decode(row.entry, inventory))) fail("TEAM_COMPACTION_EQUIVALENCE", `on-disk payload differs at ${node.id}`);
   } else if (!row.raw.equals(originalRaw)) fail("TEAM_COMPACTION_EQUIVALENCE", "non-team rows must remain byte-identical");
  });
  if (signature(fstatSync(originalFd)) !== inventory.sourceSignature) fail("TEAM_COMPACTION_CHANGED", "original changed during final comparison");
 } finally { closeSync(originalFd); }
 if (candidate.treeSha256 !== inventory.treeSha256 || candidate.lastEntryId !== inventory.lastEntryId || candidate.entryCount !== inventory.entryCount || index !== inventory.entryCount
  || canonicalSessionJson(candidate.leaves) !== canonicalSessionJson(inventory.leaves) || canonicalSessionJson(candidate.branchPoints) !== canonicalSessionJson(inventory.branchPoints)) fail("TEAM_COMPACTION_TREE", "candidate changed original branches or resume leaf");
 if (signature(checkedFile(source)) !== inventory.sourceSignature) fail("TEAM_COMPACTION_CHANGED", "original changed after candidate qualification");
 return { source: inventory, candidate, converted, allOriginalRowsEquivalent: true };
}

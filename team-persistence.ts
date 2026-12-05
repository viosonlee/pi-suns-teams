/**
 * Versioned, owner/branch-bound team persistence. Session journals contain references, not task bodies.
 * Objects are immutable and content-addressed. Missing/corrupt data is an error, never an empty board.
 * This module performs no session rewriting, installation, process control or automatic garbage collection.
 */
import {
	closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync,
	openSync, readFileSync, readSync, realpathSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";

export const PERSISTENCE_VERSION = 2;
export const STATE_REF_TYPE = "team-state-ref";
export const LEASE_REF_TYPE = "team-child-lease-ref";
export const RUN_REF_TYPE = "team-run-ref";
export const PERSISTENCE_INLINE_BYTES = 4096;
export const PERSISTENCE_ARRAY_CHUNK = 64;
export const PERSISTENCE_CHUNK_VALUE_BYTES = 64 * 1024;
export const PERSISTENCE_MAX_OBJECT_BYTES = 8 * 1024 * 1024;
export const PERSISTENCE_MAX_REFERENCE_BYTES = 2048;
const MAX_HEADER_BYTES = 64 * 1024;
const MAX_GRAPH_DEPTH = 128;
const MAX_GRAPH_READS = 1_000_000;
const MAX_CACHE_BYTES = 2 * 1024 * 1024;
const MAX_CACHE_ITEMS = 1024;
const HASH_RE = /^[a-f0-9]{64}$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const UID = typeof process.getuid === "function" ? process.getuid() : undefined;

export const LEGACY_REFERENCE_TYPES = {
	"legacy-state": "team-state-legacy-ref", "legacy-delta": "team-state-delta-legacy-ref",
	"legacy-lease": "team-child-lease-legacy-ref", "legacy-run": "team-run-legacy-ref",
} as const;
export const LEGACY_SOURCE_TYPES = {
	"legacy-state": "team-state", "legacy-delta": "team-state-delta",
	"legacy-lease": "team-child-lease", "legacy-run": "team-run",
} as const;
export type LegacyPersistenceKind = keyof typeof LEGACY_REFERENCE_TYPES;
export type PersistenceKind = "state" | "lease" | "run" | LegacyPersistenceKind;
const PERSISTENCE_KINDS = ["state", "lease", "run", ...Object.keys(LEGACY_REFERENCE_TYPES)];
export function legacyPersistenceKind(entry: PersistenceEntry): LegacyPersistenceKind | undefined {
	return (Object.keys(LEGACY_REFERENCE_TYPES) as LegacyPersistenceKind[]).find(kind => entry.type === "custom" && entry.customType === LEGACY_REFERENCE_TYPES[kind]);
}
/** Call only after the store verifies the reference/envelope. No synthesized snapshot or clocks. */
export function restoreLegacyPersistenceEntry(entry: PersistenceEntry, payload: unknown): PersistenceEntry {
	const kind = legacyPersistenceKind(entry);
	if (!kind) throw new TeamPersistenceError("TEAM_PERSISTENCE_LEGACY", "not a typed legacy reference");
	return { ...entry, customType: LEGACY_SOURCE_TYPES[kind], data: payload };
}
export function legacyLeaseSelector(task: { id: string; runId?: string }): string {
	return persistenceKey(task.runId || `legacy-task:${task.id}`);
}
export interface PersistenceContext {
	sessionId: string;
	sessionFile: string;
	header: Record<string, unknown>;
}
export interface PersistenceEntry {
	id?: string;
	parentId?: string | null;
	type?: string;
	customType?: string;
	timestamp?: string;
	data?: unknown;
	[key: string]: unknown;
}
export interface PersistenceReference {
	v: 2;
	kind: PersistenceKind;
	ownerSessionId: string;
	anchorParentId: string | null;
	checkpointId: string;
	hash: string;
	/** A bounded, hashed selector. It is verified against the root envelope, not trusted as data. */
	entityKey?: string;
	taskKey?: string;
}
export interface PersistenceAnchor { parentId: string | null; forkParentId: string | null }
export interface PersistenceIdentity { entityKey?: string; taskKey?: string }
interface RootNode {
	v: 2; t: "root"; kind: PersistenceKind; context: PersistenceContext;
	anchorParentId: string | null; forkParentId: string | null; checkpointId: string;
	body: string; entityKey?: string; taskKey?: string;
}
type DataNode =
	| { v: 2; t: "value"; value: unknown }
	| { v: 2; t: "object"; fields: Array<[string, string]> }
	| { v: 2; t: "array"; length: number; chunks: string[] }
	| { v: 2; t: "chunk"; items: string[] }
	| { v: 2; t: "chunk-values"; items: unknown[] };
type StoreNode = RootNode | DataNode;
interface OwnerRecord { v: 2; context: PersistenceContext; checksum: string }
interface ReadTransaction { files: Map<string, string>; directories: Map<string, string>; reads: number }
interface CacheItem { node: StoreNode; signature: string; bytes: number }

export class TeamPersistenceError extends Error {
	constructor(code: string, detail: string) { super(`${code}: ${detail}`); this.name = "TeamPersistenceError"; }
}
function fail(code: string, detail: string): never { throw new TeamPersistenceError(code, detail); }
export function persistenceKey(value: string): string { return createHash("sha256").update(value).digest("hex"); }

/** Fresh mutable JSON containers, but immutable string primitives are safe to share.
 * structuredClone duplicated every large observation string on every task occurrence and
 * again during normalization; that transient expansion can OOM a bounded cold reader.
 */
export function clonePersistenceJson<T>(value: T): T {
	const ancestors = new WeakSet<object>();
	const copy = (item: unknown): unknown => {
		if (item === null || typeof item !== "object") {
			if (["function", "symbol", "bigint"].includes(typeof item)) fail("TEAM_PERSISTENCE_JSON", "non-JSON clone input");
			return item;
		}
		if (ancestors.has(item)) fail("TEAM_PERSISTENCE_JSON", "cyclic clone input");
		const prototype = Object.getPrototypeOf(item);
		if (!Array.isArray(item) && prototype !== Object.prototype && prototype !== null) fail("TEAM_PERSISTENCE_JSON", "non-plain clone input");
		ancestors.add(item);
		try { return Array.isArray(item) ? item.map(copy) : Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, copy(entry)])); }
		finally { ancestors.delete(item); }
	};
	return copy(value) as T;
}

/** Read only the immutable SDK header, never a legacy multi-hundred-MB journal. */
export function readPersistenceSessionHeader(file: string): Record<string, unknown> { return readHeader(file); }

/**
 * Bounded streaming selection. SDK rows put scalar identity/type keys before data. Proven
 * unrelated rows are discarded; reordered/unknown rows hit an explicit limit and fail closed.
 * Callers must project/index each selected row, not retain full legacy lease history.
 */
export function streamPersistenceEntries(file: string, wanted: ReadonlySet<string>, consume: (entry: PersistenceEntry) => void, maxLineBytes = 8 * 1024 * 1024): void {
	const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	try {
		const before = fstatSync(fd);
		if (!before.isFile() || (UID !== undefined && before.uid !== UID)) fail("TEAM_PERSISTENCE_JOURNAL", "untrusted streaming source");
		const scalar = '(?:"(?:[^"\\\\]|\\\\.)*"|null|true|false|-?[0-9]+(?:[.][0-9]+)?)';
		const firstType = new RegExp('^\\s*\\{\\s*(?:"(?:id|parentId|timestamp)"\\s*:\\s*' + scalar + '\\s*,\\s*)*"type"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"');
		const firstCustom = new RegExp('^\\s*\\{\\s*(?:"(?:type|id|parentId|timestamp)"\\s*:\\s*' + scalar + '\\s*,\\s*)*"customType"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"');
		let parts: Buffer[] = [], prefix = Buffer.alloc(0), bytes = 0, keep: boolean | undefined;
		const classify = (): void => {
			const text = prefix.toString("utf8"), type = firstType.exec(text), custom = firstCustom.exec(text);
			if (type && JSON.parse(`"${type[1]}"`) !== "custom") keep = false;
			else if (custom) keep = wanted.has(JSON.parse(`"${custom[1]}"`));
		};
		const piece = (segment: Buffer): void => {
			bytes += segment.length;
			if (keep === undefined && prefix.length < 4096) { prefix = Buffer.concat([prefix, segment.subarray(0, 4096 - prefix.length)]); classify(); }
			if (keep === false) { parts = []; return; }
			if (bytes > maxLineBytes) fail("TEAM_PERSISTENCE_JOURNAL_LIMIT", "unclassified/relevant row exceeds the streaming limit");
			parts.push(Buffer.from(segment));
		};
		const finish = (): void => {
			if (keep !== false && bytes) {
				let row: unknown;
				try { row = JSON.parse(Buffer.concat(parts).toString("utf8")); }
				catch { fail("TEAM_PERSISTENCE_JOURNAL_PARSE", "incomplete or corrupt relevant journal row"); }
				if (plain(row) && row.type === "custom" && typeof row.customType === "string" && wanted.has(row.customType)) consume(row as PersistenceEntry);
			}
			parts = []; prefix = Buffer.alloc(0); bytes = 0; keep = undefined;
		};
		// Read a captured prefix. Later appends invalidate the caller's index; do not chase a writer.
		let offset = 0;
		while (offset < before.size) {
			const buffer = Buffer.alloc(Math.min(64 * 1024, before.size - offset));
			const count = readSync(fd, buffer, 0, buffer.length, offset); if (!count) break;
			offset += count;
			let start = 0;
			for (let i = 0; i < count; i++) if (buffer[i] === 10) { piece(buffer.subarray(start, i)); finish(); start = i + 1; }
			if (start < count) piece(buffer.subarray(start, count));
		}
		if (bytes) finish();
		const current = lstatSync(file), after = fstatSync(fd);
		if (current.isSymbolicLink() || directorySignature(before) !== directorySignature(after) || directorySignature(after) !== directorySignature(current) || after.size < before.size || (after.size === before.size && signature(after) !== signature(before))) fail("TEAM_PERSISTENCE_UNSTABLE", "streaming journal was replaced, truncated or rewritten");
	} finally { closeSync(fd); }
}
export function persistenceType(kind: PersistenceKind): string {
	return kind === "state" ? STATE_REF_TYPE : kind === "lease" ? LEASE_REF_TYPE : kind === "run" ? RUN_REF_TYPE : LEGACY_REFERENCE_TYPES[kind];
}
export function isPersistenceEntry(entry: PersistenceEntry): boolean {
	return entry.type === "custom" && [STATE_REF_TYPE, LEASE_REF_TYPE, RUN_REF_TYPE, ...Object.values(LEGACY_REFERENCE_TYPES)].includes(entry.customType ?? "");
}
function plain(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}
function stable(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
	if (plain(value)) return `{${Object.keys(value).filter(key => value[key] !== undefined && typeof value[key] !== "function" && typeof value[key] !== "symbol").sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(",")}}`;
	return JSON.stringify(value) ?? "null";
}
function hash(bytes: string | Buffer): string { return createHash("sha256").update(bytes).digest("hex"); }
function safeId(value: unknown, label: string): asserts value is string {
	if (typeof value !== "string" || !ID_RE.test(value)) fail("TEAM_PERSISTENCE_ID", `invalid ${label}`);
}
function safeHash(value: unknown): asserts value is string {
	if (typeof value !== "string" || !HASH_RE.test(value)) fail("TEAM_PERSISTENCE_HASH", "invalid object hash");
}
function signature(stat: ReturnType<typeof lstatSync>): string {
	return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, stat.uid, stat.mode, stat.nlink].join(":");
}
function directorySignature(stat: ReturnType<typeof lstatSync>): string {
	// Adding other immutable objects legitimately changes directory times, not its ownership/inode.
	return [stat.dev, stat.ino, stat.uid, stat.mode].join(":");
}
function privateDirectory(path: string, create = false, tx?: ReadTransaction): void {
	if (create && !existsSync(path)) mkdirSync(path, { mode: 0o700 });
	const stat = lstatSync(path);
	if (!stat.isDirectory() || stat.isSymbolicLink() || (UID !== undefined && stat.uid !== UID) || (stat.mode & 0o077)) {
		fail("TEAM_PERSISTENCE_DIRECTORY", `unsafe private directory ${path}`);
	}
	tx?.directories.set(path, directorySignature(stat));
}
function syncDirectory(path: string): void {
	const fd = openSync(path, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0));
	try { fsyncSync(fd); } finally { closeSync(fd); }
}
function normalizedFile(path: string): string {
	if (!isAbsolute(path)) fail("TEAM_PERSISTENCE_CONTEXT", "sessionFile must be absolute");
	if (existsSync(path)) {
		const stat = lstatSync(path);
		if (!stat.isFile() || stat.isSymbolicLink()) fail("TEAM_PERSISTENCE_JOURNAL", `unsafe session file ${path}`);
		return realpathSync(path);
	}
	return join(realpathSync(dirname(path)), basename(path));
}
export function normalizePersistenceContext(context: PersistenceContext): PersistenceContext {
	safeId(context.sessionId, "owner session id");
	if (!plain(context.header) || context.header.type !== "session" || context.header.id !== context.sessionId) {
		fail("TEAM_PERSISTENCE_CONTEXT", "header does not identify the owner session");
	}
	const sessionFile = normalizedFile(context.sessionFile), header = JSON.parse(stable(context.header));
	if (existsSync(sessionFile) && stable(readHeader(sessionFile)) !== stable(header)) fail("TEAM_PERSISTENCE_CONTEXT", "SDK header does not match the real journal");
	return { sessionId: context.sessionId, sessionFile, header };
}
/** SDK fork removes label entries and re-chains retained entries; both anchors are bound before append. */
export function persistenceAnchor(manager: { getLeafId(): string | null; getEntry(id: string): PersistenceEntry | undefined }): PersistenceAnchor {
	const parentId = manager.getLeafId();
	let forkParentId = parentId;
	const seen = new Set<string>();
	while (forkParentId) {
		if (seen.has(forkParentId)) fail("TEAM_PERSISTENCE_ANCHOR", "cyclic label ancestry");
		seen.add(forkParentId);
		const entry = manager.getEntry(forkParentId);
		if (!entry) fail("TEAM_PERSISTENCE_ANCHOR", "anchor entry is unavailable");
		if (entry.type !== "label") break;
		forkParentId = entry.parentId ?? null;
	}
	return { parentId, forkParentId };
}
function readHeader(path: string): Record<string, unknown> {
	const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	try {
		const before = fstatSync(fd);
		if (!before.isFile() || (UID !== undefined && before.uid !== UID)) fail("TEAM_PERSISTENCE_ANCESTRY", "unsafe ancestor journal");
		const bytes = Buffer.alloc(Math.min(MAX_HEADER_BYTES, before.size));
		const length = readSync(fd, bytes, 0, bytes.length, 0), end = bytes.subarray(0, length).indexOf(10);
		if (end < 0) fail("TEAM_PERSISTENCE_ANCESTRY", "missing or oversized session header");
		const header = JSON.parse(bytes.subarray(0, end).toString("utf8"));
		if (!plain(header) || header.type !== "session" || typeof header.id !== "string") fail("TEAM_PERSISTENCE_ANCESTRY", "invalid session header");
		const after = fstatSync(fd), again = Buffer.alloc(end + 1);
		readSync(fd, again, 0, again.length, 0);
		if (directorySignature(before) !== directorySignature(after) || !again.equals(bytes.subarray(0, end + 1))) fail("TEAM_PERSISTENCE_UNSTABLE", "ancestor header changed while reading");
		return header;
	} finally { closeSync(fd); }
}
/** Early-abort probe prevents serializing a giant ledger at every recursion depth. */
function smallJson(value: unknown, limit = PERSISTENCE_INLINE_BYTES): string | undefined {
	const exceeded = Symbol("inline-budget"); let remaining = limit;
	try {
		const json = JSON.stringify(value, (_key, item) => {
			if (typeof item === "string") remaining -= Buffer.byteLength(item) + 2;
			else if (item && typeof item === "object") remaining -= 2 + Object.keys(item).reduce((n, key) => n + Buffer.byteLength(key) + 4, 0);
			else remaining -= 8;
			if (remaining < 0) throw exceeded;
			return item;
		});
		return json !== undefined && Buffer.byteLength(json) <= limit ? json : undefined;
	} catch (error) { if (error === exceeded) return undefined; throw error; }
}

export class TeamSidecarStore {
	readonly baseDirectory: string;
	readonly stats = { writtenObjects: 0, reusedObjects: 0, writtenBytes: 0, cacheBytes: 0 };
	private cache = new Map<string, CacheItem>();
	constructor(agentDirectory: string) { this.baseDirectory = join(realpathSync(agentDirectory), "team-persistence-v2"); }
	private ownerDirectory(owner: string, create = false, tx?: ReadTransaction): string {
		safeId(owner, "owner session id");
		privateDirectory(this.baseDirectory, create, tx);
		const dir = join(this.baseDirectory, owner); privateDirectory(dir, create, tx);
		return dir;
	}
	objectDirectory(owner: string): string { return join(this.ownerDirectory(owner), "objects"); }
	objectPath(owner: string, objectHash: string): string { safeHash(objectHash); return join(this.objectDirectory(owner), `${objectHash}.json`); }
	private readPrivate(path: string, maxBytes: number, expectedHash?: string, tx?: ReadTransaction, durable = false): Buffer {
		const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
		try {
			const before = fstatSync(fd);
			if (!before.isFile() || (UID !== undefined && before.uid !== UID) || (before.mode & 0o077)) fail("TEAM_PERSISTENCE_FILE", `unsafe object ${path}`);
			if (before.size > maxBytes) fail("TEAM_PERSISTENCE_SIZE", `oversized object ${path}`);
			const bytes = readFileSync(fd);
			if (bytes.length !== before.size || signature(before) !== signature(fstatSync(fd))) fail("TEAM_PERSISTENCE_UNSTABLE", `object changed while reading ${path}`);
			if (expectedHash && hash(bytes) !== expectedHash) fail("TEAM_PERSISTENCE_CORRUPT", `hash mismatch ${path}`);
			if (durable) fsyncSync(fd);
			tx?.files.set(path, signature(before));
			return bytes;
		} finally { closeSync(fd); }
	}
	private atomicFile(path: string, bytes: Buffer): void {
		const temp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
		let fd: number | undefined, created = false;
		try {
			fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
			created = true;
			writeFileSync(fd, bytes); fsyncSync(fd); closeSync(fd); fd = undefined;
			// Atomic no-replace publication: never overwrite a corrupt or unrelated existing object.
			try { linkSync(temp, path); }
			catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				const existing = this.readPrivate(path, PERSISTENCE_MAX_OBJECT_BYTES, hash(bytes), undefined, true);
				if (!existing.equals(bytes)) fail("TEAM_PERSISTENCE_COLLISION", "content-addressed object differs");
			}
		} finally {
			if (fd !== undefined) closeSync(fd);
			// Only this call's newly-created temporary name is removed. No unknown/orphan cleanup.
			if (created) try { unlinkSync(temp); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
		}
	}
	private registerOwner(rawContext: PersistenceContext): PersistenceContext {
		const context = normalizePersistenceContext(rawContext), owner = this.ownerDirectory(context.sessionId, true);
		privateDirectory(join(owner, "objects"), true);
		const path = join(owner, "owner.json");
		if (existsSync(path)) {
			const previous = this.readOwner(context.sessionId);
			if (stable(previous.context.header) !== stable(context.header)) fail("TEAM_PERSISTENCE_OWNER", "owner id reused with a different header");
		} else {
			const record: OwnerRecord = { v: 2, context, checksum: hash(stable(context)) };
			this.atomicFile(path, Buffer.from(JSON.stringify(record)));
		}
		syncDirectory(owner); syncDirectory(this.baseDirectory); syncDirectory(dirname(this.baseDirectory));
		return context;
	}
	private readOwner(owner: string, tx?: ReadTransaction): OwnerRecord {
		const dir = this.ownerDirectory(owner, false, tx);
		const record = JSON.parse(this.readPrivate(join(dir, "owner.json"), MAX_HEADER_BYTES, undefined, tx).toString("utf8"));
		if (!plain(record) || record.v !== 2 || !plain(record.context) || record.context.sessionId !== owner
			|| typeof record.checksum !== "string" || record.checksum !== hash(stable(record.context))) fail("TEAM_PERSISTENCE_OWNER", "invalid owner registry");
		const context = record.context as unknown as PersistenceContext;
		if (!plain(context.header) || context.header.type !== "session" || context.header.id !== owner || !isAbsolute(context.sessionFile)) fail("TEAM_PERSISTENCE_OWNER", "invalid registered header");
		return record as unknown as OwnerRecord;
	}
	private writeNode(owner: string, node: StoreNode, written: Set<string>): string {
		const bytes = Buffer.from(JSON.stringify(node));
		if (bytes.length > PERSISTENCE_MAX_OBJECT_BYTES) fail("TEAM_PERSISTENCE_SIZE", "single JSON value exceeds the object limit; data was not truncated");
		const objectHash = hash(bytes);
		if (written.has(objectHash)) { this.stats.reusedObjects++; return objectHash; }
		const path = this.objectPath(owner, objectHash);
		if (existsSync(path)) { this.readPrivate(path, PERSISTENCE_MAX_OBJECT_BYTES, objectHash, undefined, true); this.stats.reusedObjects++; }
		else { this.atomicFile(path, bytes); this.stats.writtenObjects++; this.stats.writtenBytes += bytes.length; }
		written.add(objectHash);
		return objectHash;
	}
	private encode(owner: string, value: unknown, written: Set<string>, parents: Set<object>, depth = 0): string {
		if (depth > MAX_GRAPH_DEPTH) fail("TEAM_PERSISTENCE_DEPTH", "payload nesting exceeds limit");
		const inline = smallJson(value);
		if (inline !== undefined) return this.writeNode(owner, { v: 2, t: "value", value: JSON.parse(inline) }, written);
		if (typeof value === "string" || typeof value === "number" || value === null || value instanceof Date) {
			const json = JSON.stringify(value);
			if (json === undefined) fail("TEAM_PERSISTENCE_VALUE", "unsupported scalar");
			return this.writeNode(owner, { v: 2, t: "value", value: JSON.parse(json) }, written);
		}
		if (!value || typeof value !== "object" || (!Array.isArray(value) && !plain(value))) fail("TEAM_PERSISTENCE_VALUE", "only JSON-compatible payloads are supported");
		if (parents.has(value)) fail("TEAM_PERSISTENCE_CYCLE", "cyclic payload");
		parents.add(value);
		try {
			if (Array.isArray(value)) {
				const chunks: string[] = [];
				for (let i = 0; i < value.length; i += PERSISTENCE_ARRAY_CHUNK) {
					const slice = Array.from({ length: Math.min(PERSISTENCE_ARRAY_CHUNK, value.length - i) }, (_, offset) => {
						const item = value[i + offset];
						return item === undefined || typeof item === "function" || typeof item === "symbol" ? null : item;
					});
					// Keep ordinary observed rows together instead of allocating one inode per scalar/row.
					// Larger task chunks still use refs, so a state change never rewrites heavy executions.
					const packed = smallJson(slice, PERSISTENCE_CHUNK_VALUE_BYTES);
					if (packed !== undefined) chunks.push(this.writeNode(owner, { v: 2, t: "chunk-values", items: JSON.parse(packed) }, written));
					else {
						const items = slice.map(item => this.encode(owner, item, written, parents, depth + 1));
						chunks.push(this.writeNode(owner, { v: 2, t: "chunk", items }, written));
					}
				}
				return this.writeNode(owner, { v: 2, t: "array", length: value.length, chunks }, written);
			}
			const fields: Array<[string, string]> = [];
			for (const [key, item] of Object.entries(value)) {
				if (item === undefined || typeof item === "function" || typeof item === "symbol") continue; // JSON object omission, not evidence truncation.
				fields.push([key, this.encode(owner, item, written, parents, depth + 1)]);
			}
			return this.writeNode(owner, { v: 2, t: "object", fields }, written);
		} finally { parents.delete(value); }
	}
	prepare(kind: PersistenceKind, payload: unknown, rawContext: PersistenceContext, anchor: PersistenceAnchor, identity: PersistenceIdentity = {}): PersistenceReference {
		if (!PERSISTENCE_KINDS.includes(kind)) fail("TEAM_PERSISTENCE_KIND", "unsupported record kind");
		for (const id of [anchor.parentId, anchor.forkParentId]) if (id !== null) safeId(id, "anchor id");
		if (Object.keys(identity).some(key => !["entityKey", "taskKey"].includes(key))) fail("TEAM_PERSISTENCE_IDENTITY", "unexpected identity field");
		for (const key of [identity.entityKey, identity.taskKey]) if (key !== undefined) safeHash(key);
		const context = this.registerOwner(rawContext), written = new Set<string>(), checkpointId = randomUUID();
		const body = this.encode(context.sessionId, payload, written, new Set());
		const root: RootNode = { v: 2, t: "root", kind, context, anchorParentId: anchor.parentId, forkParentId: anchor.forkParentId, checkpointId, body, ...identity };
		const objectHash = this.writeNode(context.sessionId, root, written);
		syncDirectory(this.objectDirectory(context.sessionId));
		const reference: PersistenceReference = { v: 2, kind, ownerSessionId: context.sessionId, anchorParentId: anchor.parentId, checkpointId, hash: objectHash, ...identity };
		if (Buffer.byteLength(JSON.stringify(reference)) > PERSISTENCE_MAX_REFERENCE_BYTES) fail("TEAM_PERSISTENCE_REFERENCE_SIZE", "reference metadata exceeds budget");
		return reference;
	}
	private node(owner: string, objectHash: string, tx: ReadTransaction): StoreNode {
		safeHash(objectHash);
		if (++tx.reads > MAX_GRAPH_READS) fail("TEAM_PERSISTENCE_READ_LIMIT", "graph read limit exceeded");
		const ownerDir = this.ownerDirectory(owner, false, tx), objects = join(ownerDir, "objects"); privateDirectory(objects, false, tx);
		const path = join(objects, `${objectHash}.json`), current = lstatSync(path);
		if (!current.isFile() || current.isSymbolicLink() || (UID !== undefined && current.uid !== UID) || (current.mode & 0o077)) fail("TEAM_PERSISTENCE_FILE", "unsafe cached object");
		const key = `${owner}/${objectHash}`, sig = signature(current), cached = this.cache.get(key);
		if (cached?.signature === sig) {
			this.cache.delete(key); this.cache.set(key, cached); tx.files.set(path, sig); return cached.node;
		}
		const bytes = this.readPrivate(path, PERSISTENCE_MAX_OBJECT_BYTES, objectHash, tx);
		const node = JSON.parse(bytes.toString("utf8"));
		if (!plain(node) || node.v !== 2 || !["root", "value", "object", "array", "chunk", "chunk-values"].includes(String(node.t))) fail("TEAM_PERSISTENCE_NODE", "invalid object node");
		if (cached) { this.stats.cacheBytes -= cached.bytes; this.cache.delete(key); }
		if (bytes.length <= MAX_CACHE_BYTES) {
			this.cache.set(key, { node: node as unknown as StoreNode, signature: sig, bytes: bytes.length }); this.stats.cacheBytes += bytes.length;
			while (this.stats.cacheBytes > MAX_CACHE_BYTES || this.cache.size > MAX_CACHE_ITEMS) {
				const first = this.cache.entries().next().value!; this.cache.delete(first[0]); this.stats.cacheBytes -= first[1].bytes;
			}
		}
		return node as unknown as StoreNode;
	}
	private finishRead(tx: ReadTransaction): void {
		for (const [path, before] of tx.files) if (signature(lstatSync(path)) !== before) fail("TEAM_PERSISTENCE_UNSTABLE", `object changed before recovery completed ${path}`);
		for (const [path, before] of tx.directories) if (directorySignature(lstatSync(path)) !== before) fail("TEAM_PERSISTENCE_UNSTABLE", `directory identity changed ${path}`);
	}
	private ancestorAllowed(origin: PersistenceContext, current: PersistenceContext, tx: ReadTransaction): boolean {
		if (origin.sessionId === current.sessionId) return true;
		let header = current.header;
		const seen = new Set<string>();
		for (let depth = 0; depth < 64; depth++) {
			if (typeof header.parentSession !== "string") return false;
			const path = normalizedFile(header.parentSession);
			if (seen.has(path)) fail("TEAM_PERSISTENCE_ANCESTRY", "cyclic owner ancestry");
			seen.add(path);
			if (path === origin.sessionFile) return true;
			try { header = readHeader(path); }
			catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				const id = basename(path).match(/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\.jsonl$/i)?.[1];
				if (!id) return false;
				const registered = this.readOwner(id, tx);
				if (registered.context.sessionFile !== path) return false;
				header = registered.context.header;
			}
			if (header.id === origin.sessionId) {
				if (stable(header) !== stable(origin.header)) fail("TEAM_PERSISTENCE_ANCESTRY", "ancestor owner header changed");
				return true;
			}
		}
		fail("TEAM_PERSISTENCE_ANCESTRY", "owner ancestry exceeds limit");
	}
	private decode(owner: string, objectHash: string, tx: ReadTransaction, parents: Set<string>, depth = 0): unknown {
		if (depth > MAX_GRAPH_DEPTH || parents.has(objectHash)) fail("TEAM_PERSISTENCE_DEPTH", "invalid/cyclic object graph");
		parents.add(objectHash);
		try {
			const node = this.node(owner, objectHash, tx);
			// Never return shared mutable cache objects: JSON snapshots have independent occurrences.
			if (node.t === "value") {
				if (!Object.prototype.hasOwnProperty.call(node, "value")) fail("TEAM_PERSISTENCE_NODE", "value node has no value");
				return clonePersistenceJson(node.value);
			}
			if (node.t === "object") {
				if (!Array.isArray(node.fields) || node.fields.some(field => !Array.isArray(field) || field.length !== 2 || typeof field[0] !== "string")) fail("TEAM_PERSISTENCE_NODE", "invalid object fields");
				if (new Set(node.fields.map(field => field[0])).size !== node.fields.length) fail("TEAM_PERSISTENCE_NODE", "duplicate object field");
				return Object.fromEntries(node.fields.map(([key, child]) => [key, this.decode(owner, child, tx, parents, depth + 1)]));
			}
			if (node.t === "array") {
				if (!Number.isSafeInteger(node.length) || node.length < 0 || !Array.isArray(node.chunks)) fail("TEAM_PERSISTENCE_NODE", "invalid array node");
				const items: unknown[] = [];
				for (const chunkHash of node.chunks) {
					const chunk = this.node(owner, chunkHash, tx);
					if ((chunk.t !== "chunk" && chunk.t !== "chunk-values") || !Array.isArray(chunk.items) || chunk.items.length > PERSISTENCE_ARRAY_CHUNK) fail("TEAM_PERSISTENCE_NODE", "invalid array chunk");
					if (chunk.t === "chunk-values") items.push(...clonePersistenceJson(chunk.items));
					else for (const child of chunk.items) items.push(this.decode(owner, child, tx, parents, depth + 1));
				}
				if (items.length !== node.length) fail("TEAM_PERSISTENCE_NODE", "array length mismatch");
				return items;
			}
			fail("TEAM_PERSISTENCE_NODE", "root/chunk used as a data value");
		} finally { parents.delete(objectHash); }
	}
	read(entry: PersistenceEntry, rawCurrent: PersistenceContext): unknown {
		const reference = entry.data;
		if (!isPersistenceEntry(entry) || !plain(reference) || reference.v !== 2 || !PERSISTENCE_KINDS.includes(String(reference.kind))) fail("TEAM_PERSISTENCE_REFERENCE", "invalid/unsupported reference");
		if (Object.keys(reference).some(key => !["v", "kind", "ownerSessionId", "anchorParentId", "checkpointId", "hash", "entityKey", "taskKey"].includes(key))
			|| Buffer.byteLength(JSON.stringify(reference)) > PERSISTENCE_MAX_REFERENCE_BYTES) fail("TEAM_PERSISTENCE_REFERENCE", "unexpected or oversized reference metadata");
		const ref = reference as unknown as PersistenceReference;
		for (const key of [ref.entityKey, ref.taskKey]) if (key !== undefined) safeHash(key);
		if (entry.customType !== persistenceType(ref.kind)) fail("TEAM_PERSISTENCE_REFERENCE", "kind/type mismatch");
		safeId(ref.ownerSessionId, "reference owner"); safeId(ref.checkpointId, "checkpoint id"); safeHash(ref.hash);
		if (ref.anchorParentId !== null) safeId(ref.anchorParentId, "parent anchor");
		const current = normalizePersistenceContext(rawCurrent), tx: ReadTransaction = { files: new Map(), directories: new Map(), reads: 0 };
		const node = this.node(ref.ownerSessionId, ref.hash, tx);
		if (node.t !== "root" || node.kind !== ref.kind || node.context?.sessionId !== ref.ownerSessionId || node.anchorParentId !== ref.anchorParentId
			|| node.checkpointId !== ref.checkpointId || node.entityKey !== ref.entityKey || node.taskKey !== ref.taskKey) fail("TEAM_PERSISTENCE_BINDING", "reference does not match its immutable envelope");
		if (!plain(node.context.header) || node.context.header.id !== ref.ownerSessionId || node.context.header.type !== "session" || !isAbsolute(node.context.sessionFile)) fail("TEAM_PERSISTENCE_CONTEXT", "invalid immutable owner context");
		if (node.forkParentId !== null) safeId(node.forkParentId, "fork parent anchor");
		const registered = this.readOwner(ref.ownerSessionId, tx);
		if (current.sessionId === ref.ownerSessionId && stable(current.header) !== stable(registered.context.header)) fail("TEAM_PERSISTENCE_OWNER", "current SDK header differs from the published owner");
		if (stable(registered.context.header) !== stable(node.context.header)) fail("TEAM_PERSISTENCE_OWNER", "envelope/header ownership mismatch");
		if (!this.ancestorAllowed(node.context, current, tx)) fail("TEAM_PERSISTENCE_OWNER", "reference belongs to another session family");
		const parent = entry.parentId ?? null;
		if (parent !== ref.anchorParentId && !(ref.ownerSessionId !== current.sessionId && parent === node.forkParentId)) fail("TEAM_PERSISTENCE_ANCHOR", "reference moved to another branch position");
		const payload = this.decode(ref.ownerSessionId, node.body, tx, new Set());
		this.finishRead(tx);
		return payload;
	}
}

/** Explicit durability barrier. Setup-only SDK entries may be buffered, but never authorize launch. */
export function syncPersistenceJournal(file: string, expectedEntry?: PersistenceEntry, required = true): boolean {
	if (!existsSync(file)) {
		if (required) fail("TEAM_PERSISTENCE_NOT_DURABLE", "SDK setup entries have not reached a session file; no child may launch");
		return false;
	}
	const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || (UID !== undefined && stat.uid !== UID)) fail("TEAM_PERSISTENCE_JOURNAL", "unsafe session journal");
		if (expectedEntry) {
			const size = Math.min(stat.size, MAX_HEADER_BYTES), tail = Buffer.alloc(size);
			readSync(fd, tail, 0, size, stat.size - size);
			const last = tail.toString("utf8").trimEnd().split("\n").at(-1);
			let parsed: PersistenceEntry;
			try { parsed = JSON.parse(last ?? ""); } catch { fail("TEAM_PERSISTENCE_NOT_DURABLE", "journal tail is incomplete or invalid"); }
			if (parsed.id !== expectedEntry.id || parsed.parentId !== expectedEntry.parentId || parsed.type !== expectedEntry.type || parsed.customType !== expectedEntry.customType || stable(parsed.data) !== stable(expectedEntry.data)) {
				fail("TEAM_PERSISTENCE_NOT_DURABLE", "reference was not appended to the real journal");
			}
		}
		fsyncSync(fd);
	} finally { closeSync(fd); }
	syncDirectory(dirname(file));
	return true;
}

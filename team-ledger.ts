/** Persistent additive work ledger. No model calls or host lifecycle rewrites. */
import { resolve, isAbsolute, relative, dirname, join } from "node:path";
import { normalizeScopePath, scopeBase, overlap as scopeOverlap, scopePathsConflict, isDirScope, scopeAllowsWrite } from "./team-scope.ts";
import { existsSync, statSync, lstatSync, realpathSync, readFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";

export type WorkStatus = "planned" | "ready" | "queued" | "running" | "uncertain" | "reported" | "reviewing" | "done" | "blocked" | "cancelled" | "superseded" | "failed";
export type RequestStatus = "open" | "done" | "cancelled" | "superseded";
export type ReviewVerdict = "PASS" | "REWORK" | "ESCALATE" | "INCOMPLETE" | "STALE";
export type TaskKind = "work" | "gate";
export type DepMode = "accepted" | "artifact_ready";
export type TaskDep = string | { taskId: string; mode?: DepMode };
export const dependencyId = (dep: TaskDep): string => typeof dep === "string" ? dep : dep.taskId;
export const dependencyMode = (dep: TaskDep): DepMode => typeof dep === "string" ? "accepted" : dep.mode ?? "accepted";
export const dependencyIds = (deps: readonly TaskDep[]): string[] => deps.map(dependencyId);
export const formatDependency = (dep: TaskDep): string => dependencyMode(dep) === "artifact_ready" ? `${dependencyId(dep)}@artifact_ready` : dependencyId(dep);

/** One parser for registration, splitting, amendments and schema-backed calls. Never coerce objects to strings. */
export function parseDependencies(value: unknown, field = "dependsOn"): TaskDep[] {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value)) throw new Error(`${field} must be a dependency array.`);
	const result: TaskDep[] = []; const seen = new Map<string, DepMode>();
	for (const raw of value) {
		let dep: TaskDep;
		if (typeof raw === "string" && raw.trim()) dep = raw.trim();
		else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
			const node = raw as Record<string, unknown>;
			if (Object.keys(node).some(key => key !== "taskId" && key !== "mode") || typeof node.taskId !== "string" || !node.taskId.trim()
				|| (node.mode !== undefined && node.mode !== "accepted" && node.mode !== "artifact_ready")) throw new Error(`${field}: invalid dependency object; use { taskId, mode: accepted | artifact_ready }.`);
			dep = { taskId: node.taskId.trim(), ...(node.mode === undefined ? {} : { mode: node.mode as DepMode }) };
		} else throw new Error(`${field}: every dependency must be a non-empty task id or { taskId, mode }.`);
		const id = dependencyId(dep), mode = dependencyMode(dep);
		if (seen.has(id)) { if (seen.get(id) !== mode) throw new Error(`${field}: conflicting dependency modes for ${id}.`); continue; }
		seen.set(id, mode); result.push(dep);
	}
	return result;
}
export interface ArtifactSnapshot { path: string; mtimeMs: number; size: number; sha256: string }
export interface ArtifactPublication { deliveryVersion: string; cwd: string; logicalCwd: string; at: string; reportPath: string; reportSha256: string; artifacts: ArtifactSnapshot[]; contractHash: string; pathsHash: string }
export interface DependencyPin { taskId: string; cwd: string; logicalCwd: string; deliveryVersion: string; contractHash: string; reportSha256: string; artifacts: ArtifactSnapshot[]; pathsHash: string }
export interface GateManifestMember { taskId: string; deliveryVersion: string; contractHash: string; acceptance: string[]; writePaths: string[]; deliverables: string[]; pathsHash: string; reportPath?: string; role?: string; cwd?: string; dispatchedAt?: string; executions: Array<{ command: string; exitCode: number }> }
export interface GateManifest { version: 1; gateId: string; epoch: number; contractHash: string; members: GateManifestMember[]; checkCommand?: string; baseSha?: string }
export interface LedgerRuntime { cwd: string; enableArtifactReadyDep?: boolean; worktree?: boolean }


/**
 * Immutable history of ONE closed review attempt epoch of a canonical reviewer slot.
 * `evidence` keeps that epoch's own evidence lines verbatim (never prefixed, sliced, or truncated);
 * lineage lines of older epochs are NOT copied in here, so repeated slot reuse cannot duplicate text.
 */
export interface ReviewAttemptHistory {
	attemptId: string;
	epoch: number;
	status: WorkStatus;
	deliveryVersion: string;
	fingerprint?: string;
	reviewerRunId?: string;
	reviewerSessionId?: string;
	reviewerRole: string;
	openedAt?: string;
	closedAt: string;
	lastVerdict?: ReviewVerdict;
	receiptOrdinals: number[];
	evidence: string[];
}
export interface WorkRequest {
	id: string; text: string; source: string;
	/** "feedback" (Batch 2 §2.4): gratitude/status chatter absorbed as a visible, non-blocking note —
	 *  never an obligation: excluded from completionBlockers, uncoveredRequests and the prompt queue. */
	kind: "user" | "goal" | "feedback";
	status: RequestStatus; evidence: string[]; reason?: string; replacementIds?: string[]; archivedAt?: string;
}
export interface WorkTask {
	id: string; title: string; requestIds: string[]; role: string;
	/** Parent-selected routing metadata; absent on legacy ledger rows. */
	workflowMode?: "quick" | "team";
	riskTier?: "low" | "high";
	crossModule?: boolean;
	routingReason?: string;
	dependsOn: TaskDep[]; readPaths: string[]; writePaths: string[]; acceptance: string[];
	kind?: TaskKind; gateId?: string; gateTaskIds?: string[]; gateCheckCommand?: string;
	/** Explicit link for a NEW targeted repair; terminal original slices are never reopened. */
	gateFixFor?: string;
	/** Weak-edge writers must opt in; runtime narrows all speculative child tools to file-only operations. */
	artifactReadyReversible?: boolean;
	/** Engine-owned materialization and provenance. Public registration/amendment cannot supply these. */
	_gateAggregateFor?: string; _gateWorkspace?: string; _gateEpoch?: number; _gateManifestHash?: string;
	_gateManifestPath?: string; _gateManifestArtifactHash?: string; _gateBaseSha?: string;
	_gateManifest?: GateManifest; _gateReviewSessionId?: string; _gateAffectedTaskIds?: string[];
	/** Trusted clean completion proof, retained before safe worktree/branch cleanup and bound to one delivery. */
	_worktreeCommitProof?: { sha: string; deliveryVersion: string; contractHash: string; commonDir: string; capturedAt: string; pathsHash?: string };
	_artifactPublication?: ArtifactPublication; _dependencyPins?: DependencyPin[]; _inputStale?: string[];
	_finishedDelivery?: { deliveryVersion: string; at: string; reportSha256: string; reportPath?: string; cwd?: string; logicalCwd?: string; pathsHash?: string; contractHash?: string };
	_dependencyPinHistory?: Array<{ at: string; reason: string; pins: DependencyPin[] }>;
	_pendingSettlement?: { kind: "deterministic" | "review"; deliveryVersion: string; attemptId?: string; fingerprint?: string };
	_contractPath?: string; _contractHash?: string;
	status: WorkStatus; evidence: string[]; reason?: string; replacementIds?: string[];
	/** Read liveness policy for read-only tasks: "strict" (default) waits for in-flight writers; "snapshot" reads may run concurrently with in-flight writers. */
	readMode?: "strict" | "snapshot";
	/** Auto-worktree provenance: this task was granted a task-owned git worktree by the conflict scheduler. */
	worktreeOwned?: boolean;
	/** Auto-worktree branch (auto-created by conflict scheduler; cleanup uses non-force git branch -d only). */
	worktreeBranch?: string;
	/** A failed auto-provision attempt is sticky: keep serial scope checks and do not retry each pump. */
	autoWorktreeFailedAt?: string;
	sessionId?: string; runId?: string; dispatchedAt?: string; archivedAt?: string; queueNote?: string; completedAt?: string;
	/** Persisted transport: new pi-web children are host-managed; legacy process children stay native. */
	executionTransport?: "hosted" | "native";
	/** Last attempt runId whose completion notice or synchronous retrieval has already been consumed by parent. */
	completedNotifiedRunId?: string;
	/**
	 * Per-task manual-dispatch hold. A held task stays in readyTasks() so an explicit Agent launch still
	 * validates dependencies/scope, but the automatic scheduler (daemon, completion pump, reload) must not
	 * launch it. Set by team_tasks add/update with autoDispatch:false and by requeue/ready of a task that
	 * already owns a prior child (preserving the old-child resume intention). Cleared only by an explicit
	 * dispatch: markDispatched(), team_dispatch, or team_tasks action dispatch/update with autoDispatch:true.
	 * reason/evidence text never releases the hold.
	 */
	manualDispatch?: boolean;
	manualDispatchReason?: string;
	manualDispatchAt?: string;
	reviewTier?: "deterministic" | "llm" | "none" | "advisory"; reviewerRole?: string; parentTaskId?: string; autoAccept?: boolean;
	isolation?: "worktree" | "none"; declaredReadOnly?: boolean; retryCount?: number; stage?: "draft" | "publish";
	sharedResources?: string[]; worktreePath?: string; splitWaiverReason?: string;
	/** Mutable working brief (Batch 1): injected into dispatch/resume prompts; acceptance remains the hard verification contract. */
	brief?: string;
	/** Append-only history of brief/amendment changes (Batch 1 amend action). */
	briefHistory?: Array<{ at: string; reason: string; brief?: string; fields?: string[]; by?: string; prior?: Record<string, unknown> }>;
	/** Delivery version this review task is bound to; a newer delivery needs a new review. */
	reviewedDeliveryVersion?: string;
	/** Artefact fingerprint (git sha + diff hash) captured when this review was opened. */
	reviewFingerprint?: string;
	/** How many settled review receipts this canonical reviewer id has consumed (attempts are never capped). */
	reviewAttempts?: number;
	/**
	 * Immutable identity of the CURRENT review attempt epoch. A new id is minted whenever the slot is
	 * recycled for a newer delivery or explicitly requeued; archived ids stay in `reviewHistory`.
	 * Receipts must be stamped with it (`reviewAttemptIdentity`) to be attributable after a requeue.
	 */
	reviewAttemptId?: string;
	/** 1-based attempt-epoch counter of this canonical slot. */
	reviewEpoch?: number;
	/** Exact history of every closed attempt epoch of this slot. Append-only; never truncated. */
	reviewHistory?: ReviewAttemptHistory[];
	/**
	 * D5 tombstone of a TERMINAL legacy duplicate slot: the canonical reviewer id that now owns the slot.
	 * The retired task keeps its status, reason, evidence, receipts and archived epochs verbatim in the ledger
	 * (nothing is deleted); only canonical ownership/cardinality decisions ignore it, so exactly ONE executable
	 * slot can exist. See retireDuplicateReviewSlots() and retainedDuplicatePlan().
	 */
	retiredInto?: string;
	/** Batch 2 §2.1: first-class structured acceptance evidence, kept separate from clipped prose. */
	structuredEvidence?: StructuredEvidence;
	/** v1.3.1: per-criterion machine verdicts from the latest autoAcceptTask evaluation (PASS/FAIL lines). */
	acceptanceAudit?: string[];
	/** v1.3.1 Stage 2: exact output paths this task owes (first-class deliverables). */
	deliverables?: string[];
	/** Batch 2 §2.2: reviewTier "advisory" — feedback is recorded but NEVER gates worker settlement. */
	reviewAdvisory?: boolean;
	/**
	 * D5 archival rename: the ORIGINAL canonical reviewer id this tombstone was retired away from.
	 * A retired slot is renamed to `<originalId>~retired-<n>` (a namespace that `addTasks` ids can never
	 * occupy), so its id can never collide with the executable canonical slot or with a later registration —
	 * `addTasks` enforces global id uniqueness and the persistence delta is keyed by `task.id`. The original id
	 * stays discoverable here and in the `[DUPLICATE RETIRED]` evidence line; the canonical pointer is
	 * `retiredInto`.
	 */
	retiredFrom?: string;
}
export interface WorkLedger {
	version: 1; revision: number; nextRequest: number; nextTask: number;
	requests: WorkRequest[]; tasks: WorkTask[]; pendingInputIds?: string[]; pendingInternalPrompts?: string[];
	reviewRecords?: ReviewRecord[];
	/** Parent-supplied scheduling facts; persisted independently from child/model report data. */
	_runtime?: LedgerRuntime;
}
const digest = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");
const taskContractDigest = (task: WorkTask): string => digest(JSON.stringify({ acceptance: task.acceptance, readPaths: task.readPaths, writePaths: task.writePaths, deliverables: task.deliverables ?? [] }));
export const hasArtifactReadyDependencies = (task: WorkTask): boolean => task.dependsOn.some(dep => dependencyMode(dep) === "artifact_ready");

/** Explicit runtime facts originate in the parent, never in a worker completion report. */
export function configureLedgerRuntime(board: WorkLedger, runtime: LedgerRuntime): void {
	board._runtime = { cwd: resolve(runtime.cwd), enableArtifactReadyDep: runtime.enableArtifactReadyDep !== false, worktree: runtime.worktree };
}

export interface StaticTaskContract { path: string; summary: string; hash?: string; error?: string }
export function readStaticTaskContract(cwd: string): StaticTaskContract {
	const path = resolve(cwd, ".pi-team/TASK_CONTRACT.md");
	try {
		const stat = lstatSync(path);
		if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536) throw new Error("contract must be a regular file of at most 64 KiB");
		assertWorkspacePath(cwd, path);
		const content = readFileSync(path, "utf8").replace(/\r\n/g, "\n");
		if (content.trimEnd().split("\n").length > 40) throw new Error("contract exceeds 40 lines");
		const headings = [/^(?:#{1,4}\s+)?Goal\s*:?\s*$/im, /^(?:#{1,4}\s+)?Non-Goals\s*:?\s*$/im, /^(?:#{1,4}\s+)?(?:Core\s+)?Invariants\s*(?:&|\/|and)\s*Interfaces\s*:?\s*$/im, /^(?:#{1,4}\s+)?Final Verification Commands\s*:?\s*$/im];
		const sections = headings.map(header => header.exec(content));
		if (sections.some(section => !section)) throw new Error("contract requires Goal / Non-Goals / Invariants & Interfaces / Final Verification Commands headings");
		for (let i = 0; i < sections.length; i++) {
			const start = sections[i]!.index + sections[i]![0].length, end = sections[i + 1]?.index ?? content.length;
			if (end <= start || !content.slice(start, end).trim()) throw new Error("contract sections must be ordered and nonempty (use explicit None when appropriate)");
		}
		return { path, summary: content.slice(0, 1200), hash: digest(content) };
	} catch (error) {
		return { path, summary: "TASK_CONTRACT unavailable: Williams must write the <=40-line static contract before a complex/new-feature graph.", error: String((error as Error).message ?? error) };
	}
}

/** Reject escaping/symlink ancestors before provenance reads; paths remain within the declared workspace. */
function assertWorkspacePath(cwd: string, path: string): void {
	const root = resolve(cwd), full = resolve(path), rel = relative(root, full);
	if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) throw new Error(`path escapes workspace: ${path}`);
	let ancestor = full;
	while (!existsSync(ancestor)) { const parent = dirname(ancestor); if (parent === ancestor) throw new Error(`unreadable workspace path: ${path}`); ancestor = parent; }
	const realRoot = realpathSync(root), realAncestor = realpathSync(ancestor), realRel = relative(realRoot, realAncestor);
	if (realRel === ".." || realRel.startsWith("../") || isAbsolute(realRel)) throw new Error(`symlink escapes workspace: ${path}`);
}
function artifactSnapshot(cwd: string, path: string, start?: number, end?: number): ArtifactSnapshot {
	const full = resolve(cwd, path); assertWorkspacePath(cwd, full);
	const stat = lstatSync(full);
	if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > 64 * 1024 * 1024) throw new Error(`artifact must be a nonempty regular file <=64 MiB: ${path}`);
	if (start !== undefined && (stat.mtimeMs < start || (end !== undefined && stat.mtimeMs > end))) throw new Error(`artifact is outside current attempt window: ${path}`);
	return { path, mtimeMs: stat.mtimeMs, size: stat.size, sha256: digest(readFileSync(full)) };
}
function logicalTaskScopePath(task: WorkTask, raw: string, cwd: string): string {
	const path = scopeBase(raw);
	if (!isAbsolute(path)) return path;
	if (task.worktreePath) { const rel = relative(resolve(task.worktreePath), path).replace(/\\/g, "/"); if (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel)) return rel; }
	return relative(resolve(cwd), path).replace(/\\/g, "/");
}
function primaryTaskWritePaths(task: WorkTask, cwd: string): string[] {
	return task.writePaths.map(path => resolve(cwd, logicalTaskScopePath(task, path, cwd)) + (isDirScope(path) ? "/" : ""));
}
function publicationPathsHash(task: WorkTask, executionCwd: string, logicalCwd: string): string {
	const paths = task.writePaths.map(path => logicalTaskScopePath(task, path, logicalCwd));
	return digest(JSON.stringify(gateScopeFiles(executionCwd, paths).map(path => [path, existsSync(resolve(executionCwd, path)) ? digest(readFileSync(resolve(executionCwd, path))) : "MISSING"])));
}
function publicationMatches(task: WorkTask): boolean {
	const pub = task._artifactPublication;
	if (!pub || pub.deliveryVersion !== deliveryVersionOf(task) || pub.contractHash !== taskContractDigest(task) || task._inputStale?.length || !["reported", "reviewing", "done"].includes(task.status)) return false;
	try {
		const reportStat = lstatSync(pub.reportPath);
		if (!reportStat.isFile() || reportStat.isSymbolicLink() || digest(readFileSync(pub.reportPath)) !== pub.reportSha256 || pub.artifacts.length === 0 || pub.artifacts.length !== (task.deliverables ?? []).length) return false;
		if (!pub.pathsHash || !pub.logicalCwd || publicationPathsHash(task, pub.cwd, pub.logicalCwd) !== pub.pathsHash) return false;
		return pub.artifacts.every(pin => { const live = artifactSnapshot(pub.cwd, pin.path); return live.sha256 === pin.sha256 && live.size === pin.size && live.mtimeMs === pin.mtimeMs; });
	} catch { return false; }
}

/** Frozen terminal bytes apply to every declared write scope, even when deliverables is empty. */
function finishedDeliveryMatches(task: WorkTask): boolean {
	const finished = task._finishedDelivery;
	if (!finished || finished.deliveryVersion !== deliveryVersionOf(task) || !finished.pathsHash || !finished.cwd || !finished.logicalCwd || !finished.reportPath
		|| finished.contractHash !== taskContractDigest(task) || !["reported", "reviewing", "done"].includes(task.status)) return false;
	try {
		const stat = lstatSync(finished.reportPath);
		return stat.isFile() && !stat.isSymbolicLink() && digest(readFileSync(finished.reportPath)) === finished.reportSha256
			&& publicationPathsHash(task, finished.cwd, finished.logicalCwd) === finished.pathsHash;
	} catch { return false; }
}

/** Capture immutable ancestry evidence, NEVER cleanup permission or report-prose evidence. */
export function captureWorktreeCommitProof(task: WorkTask, cwd: string): boolean {
	const version = deliveryVersionOf(task), contractHash = taskContractDigest(task), finished = task._finishedDelivery;
	if (task._worktreeCommitProof?.deliveryVersion === version && task._worktreeCommitProof.contractHash === contractHash
		&& Boolean(finished?.pathsHash) && task._worktreeCommitProof.pathsHash === finished?.pathsHash) return true;
	delete task._worktreeCommitProof;
	if (!task.worktreeOwned || !task.worktreePath || !finishedDeliveryMatches(task)) return false;
	try {
		const source = resolve(task.worktreePath), env = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
		const git = (directory: string, args: string[]) => execFileSync("git", args, { cwd: directory, env, timeout: 4000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
		const commonDir = realpathSync(resolve(cwd, git(cwd, ["rev-parse", "--git-common-dir"])));
		if (commonDir !== realpathSync(resolve(source, git(source, ["rev-parse", "--git-common-dir"])))) return false;
		if (git(source, ["status", "--porcelain=v1", "--untracked-files=all"])) return false;
		const sha = git(source, ["rev-parse", "HEAD"]);
		if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(sha)) return false;
		const gitRoot = realpathSync(git(source, ["rev-parse", "--show-toplevel"]));
		const scoped = gateScopeFiles(source, task.writePaths.map(path => logicalTaskScopePath(task, path, cwd)));
		for (const path of scoped) {
			const full = resolve(source, path), objectPath = relative(gitRoot, full).replace(/\\/g, "/");
			const present = existsSync(full);
			try {
				const committed = execFileSync("git", ["cat-file", "blob", `${sha}:${objectPath}`], { cwd: source, env, timeout: 4000, stdio: ["ignore", "pipe", "ignore"] });
				if (!present || digest(committed) !== digest(readFileSync(full))) return false;
			} catch { if (present) return false; } // Ignored/untracked bytes are not in this commit.
		}
		task._worktreeCommitProof = { sha, deliveryVersion: version, contractHash, commonDir, capturedAt: new Date().toISOString(), pathsHash: finished!.pathsHash };
		return true;
	} catch { return false; }
}

/** Called ONLY after an attributable, clean, terminal harness report has been persisted. */
export function recordArtifactPublication(board: WorkLedger, task: WorkTask, cwd: string, cleanExit: boolean): boolean {
	delete task._artifactPublication;
	const start = Date.parse(task.dispatchedAt ?? ""), end = Date.now(), reportPath = task.structuredEvidence?.fullReportPath;
	if (!cleanExit || !Number.isFinite(start) || !reportPath || !["reported", "reviewing", "done"].includes(task.status)) return false;
	const executionCwd = task.worktreePath ? resolve(task.worktreePath) : resolve(cwd), version = deliveryVersionOf(task);
	try {
		const reportStat = lstatSync(reportPath);
		if (!reportStat.isFile() || reportStat.isSymbolicLink() || !reportStat.size || reportStat.mtimeMs < start) return false;
		const reportSha256 = digest(readFileSync(reportPath));
		// Re-probing one completed attempt must never re-freeze later bytes under its old identity.
		if (task._finishedDelivery?.deliveryVersion === version) {
			if (task._finishedDelivery.reportSha256 !== reportSha256 || !finishedDeliveryMatches(task)) return false;
		} else {
			task._finishedDelivery = { deliveryVersion: version, at: new Date(end).toISOString(), reportSha256, reportPath, cwd: executionCwd, logicalCwd: resolve(cwd),
				contractHash: taskContractDigest(task), pathsHash: publicationPathsHash(task, executionCwd, resolve(cwd)) };
		}
		captureWorktreeCommitProof(task, cwd);
		if (!task.deliverables?.length) return false;
		const finished = task._finishedDelivery;
		task._artifactPublication = { deliveryVersion: version, cwd: executionCwd, logicalCwd: resolve(cwd), at: finished.at, reportPath,
			reportSha256, contractHash: taskContractDigest(task), pathsHash: finished.pathsHash!,
			artifacts: task.deliverables.map(path => artifactSnapshot(executionCwd, path, start, Date.parse(finished.at) + 1)) };
		return true;
	} catch { return false; }
}

/** File-only capability allowlist, not a job-title heuristic. Native and Hosted enforce it at launch. */
export function speculativeTaskProblem(task: WorkTask, cwd: string): string | undefined {
	if (!hasArtifactReadyDependencies(task)) return undefined;
	if (task.acceptance.some(criterion => EXIT_ASSERTION_RE.test(criterion))) return `${task.id}: artifact_ready authoring is file-only; put command execution in a separate accepted-edge verification task.`;
	if (task.kind === "gate" || task._gateAggregateFor || isReviewTask(task)) return `${task.id}: gates/review targets cannot use artifact_ready edges.`;
	if (task.sharedResources?.length || task.isolation === "worktree" || task.worktreePath) return `${task.id}: artifact_ready is limited to reversible, shared-workspace file-only work (no resources/worktrees).`;
	if (task.declaredReadOnly && task.writePaths.length === 0) return undefined;
	if (task.artifactReadyReversible !== true || !["ayton", "cameron"].includes(task.role)) return `${task.id}: artifact_ready writers require artifactReadyReversible:true and an authoring-only ayton/cameron lane.`;
	if (!task.writePaths.length) return `${task.id}: authoring tasks must declare exact output files.`;
	for (const raw of task.writePaths) {
		const path = isAbsolute(raw) ? relative(resolve(cwd), raw).replace(/\\/g, "/") : raw.replace(/\\/g, "/").replace(/^\.\//, "");
		if (/[\/]$/.test(raw) || path === ".." || path.startsWith("../") || isAbsolute(path)) return `${task.id}: speculative outputs must be exact workspace files.`;
		if (task.role === "ayton" && !/^(?:tests?|__tests__|artifacts)\//i.test(path)) return `${task.id}: speculative ayton may only author tests/artifacts, not product or device state.`;
		if (task.role === "cameron" && !/\.(?:md|mdx|rst|txt|csv)$/i.test(path)) return `${task.id}: speculative cameron may only author documentation, not builds/packages/deployments.`;
		try { assertWorkspacePath(cwd, resolve(cwd, path)); if (existsSync(resolve(cwd, path)) && !lstatSync(resolve(cwd, path)).isFile()) throw new Error("not regular"); } catch { return `${task.id}: unsafe speculative output ${path}.`; }
	}
	return undefined;
}

function dependencyPinMatches(board: WorkLedger, pin: DependencyPin): boolean {
	const upstream = board.tasks.find(task => task.id === pin.taskId);
	if (!upstream || !publicationMatches(upstream)) return false;
	const pub = upstream._artifactPublication!;
	return pub.cwd === pin.cwd && pub.logicalCwd === pin.logicalCwd && pub.pathsHash === pin.pathsHash && pub.deliveryVersion === pin.deliveryVersion && pub.contractHash === pin.contractHash && pub.reportSha256 === pin.reportSha256
		&& JSON.stringify(pub.artifacts) === JSON.stringify(pin.artifacts);
}
function stageAccepted(board: WorkLedger, candidate: WorkTask, upstream: WorkTask): boolean {
	const gate = gateForSlice(board, upstream);
	if (!gate || candidate.id === gate.id || candidate.gateId === gate.id || gate.gateTaskIds?.includes(candidate.id) || candidate._gateAggregateFor === gate.id) return true;
	return gate.status === "done" && gateHasAcceptedProof(board, gate);
}
/** Shared launch/settlement interpretation. The review-target exception never waives other dependencies. */
export function dependencyBlockers(board: WorkLedger, task: WorkTask, settle = false): string[] {
	const blockers: string[] = [];
	if (task._contractHash && readStaticTaskContract(board._runtime?.cwd ?? process.cwd()).hash !== task._contractHash) blockers.push("static_contract_drifted: restore the dispatch contract or explicitly replan; never silently accept under a different contract");
	for (const edge of task.dependsOn) {
		const id = dependencyId(edge), upstream = board.tasks.find(candidate => candidate.id === id);
		if (!upstream) { blockers.push(`unknown dependency ${id}`); continue; }
		const reviewTarget = task.parentTaskId === id && task.id === reviewerTaskId(id, board);
		if (reviewTarget && !settle && ["reported", "reviewing", "done"].includes(upstream.status)) continue;
		const weak = dependencyMode(edge) === "artifact_ready" && board._runtime?.enableArtifactReadyDep !== false;
		if (weak && !settle) { if (!publicationMatches(upstream)) blockers.push(`artifact_ready ${id}: no fresh authenticated publication`); continue; }
		if (upstream.status !== "done") blockers.push(`dependency ${id} is ${upstream.status}, not accepted`);
		else if (!stageAccepted(board, task, upstream)) blockers.push(`dependency ${id}: phase gate is not accepted`);
	}
	if (settle) {
		if (task._inputStale?.length) blockers.push(`upstream_fingerprint_drifted: ${task._inputStale.join(", ")}`);
		for (const pin of task._dependencyPins ?? []) if (!dependencyPinMatches(board, pin)) blockers.push(`upstream_fingerprint_drifted: ${pin.taskId}`);
		if ((task._dependencyPins?.length || task._dependencyPinHistory?.length) && !finishedDeliveryMatches(task)) blockers.push("current_delivery_artifact_drifted: the speculative output/report no longer matches its finished attempt; rerun authoring after a stale reset before accepting");
	}
	return blockers;
}
function captureDependencyPins(board: WorkLedger, task: WorkTask): void {
	if (board._runtime?.enableArtifactReadyDep === false) return;
	const pins = task.dependsOn.filter(dep => dependencyMode(dep) === "artifact_ready").map(dep => {
		const upstream = board.tasks.find(candidate => candidate.id === dependencyId(dep))!;
		if (!publicationMatches(upstream)) throw new Error(`${task.id}: artifact_ready publication drifted before dispatch (${upstream.id}).`);
		const pub = upstream._artifactPublication!;
		return { taskId: upstream.id, cwd: pub.cwd, logicalCwd: pub.logicalCwd, pathsHash: pub.pathsHash, deliveryVersion: pub.deliveryVersion, contractHash: pub.contractHash, reportSha256: pub.reportSha256, artifacts: structuredClone(pub.artifacts) };
	});
	if (pins.length) task._dependencyPins = pins;
}

/** Provenance-only invalidation. Never clear an executing/uncertain owner or a live associated reviewer. */
export function reconcileSpeculativeInputs(board: WorkLedger): boolean {
	let changed = false, again = true;
	while (again) {
		again = false;
		for (const task of board.tasks) {
			if (terminalWork(task.status) || !task._dependencyPins?.length) continue;
			const ownDrift = task._finishedDelivery?.deliveryVersion === deliveryVersionOf(task) && !finishedDeliveryMatches(task);
			const drifted = [...task._dependencyPins.filter(pin => !dependencyPinMatches(board, pin)).map(pin => pin.taskId), ...(ownDrift ? ["current_delivery_artifact_drifted"] : [])];
			if (drifted.length && drifted.some(id => !task._inputStale?.includes(id))) {
				task._inputStale = [...new Set([...(task._inputStale ?? []), ...drifted])];
				task.evidence.push(`[UPSTREAM STALE] upstream_fingerprint_drifted: ${drifted.join(", ")}`);
				changed = again = true;
			}
			if (!task._inputStale?.length || !["reported", "reviewing", "ready", "queued"].includes(task.status)) continue;
			const reviewLive = board.tasks.some(review => review.parentTaskId === task.id && !terminalWork(review.status)
				&& (review.status === "running" || review.status === "uncertain" || Boolean(review.runId || review.sessionId || review.dispatchedAt)));
			if (reviewLive) continue;
			// A publication is terminal harness evidence for the old writer; without it keep its identity.
			if ((task.runId || task.sessionId || task.dispatchedAt) && task._finishedDelivery?.deliveryVersion !== deliveryVersionOf(task)) continue;
			task._dependencyPinHistory = [...(task._dependencyPinHistory ?? []), { at: new Date().toISOString(), reason: "upstream_fingerprint_drifted", pins: structuredClone(task._dependencyPins) }];
			task.reason = `upstream_fingerprint_drifted: ${task._inputStale.join(", ")}; rerun reversible authoring against a fresh publication`;
			task.status = "ready"; task.retryCount = (task.retryCount ?? 0) + 1;
			delete task.runId; delete task.sessionId; delete task.dispatchedAt; delete task._artifactPublication; delete task._pendingSettlement; delete task._finishedDelivery;
			delete task.structuredEvidence; delete task.acceptanceAudit; delete task._dependencyPins; delete task._inputStale;
			preserveManualDispatchOnReadyReturn(task);
			changed = again = true;
		}
	}
	if (changed) board.revision++;
	return changed;
}

/** Reciprocal, unique, engine-owned Gate aliases. A malformed pair NEVER falls back to a new W-rev slot. */
function gateForAggregate(board: WorkLedger, aggregate: WorkTask): WorkTask | undefined {
	const candidates = board.tasks.filter(task => task.kind === "gate" && task.parentTaskId === aggregate.id);
	if (!aggregate._gateAggregateFor && !candidates.length) return undefined;
	const gate = board.tasks.find(task => task.id === aggregate._gateAggregateFor);
	if (aggregate.role !== "parent" || isReviewTask(aggregate) || candidates.length !== 1 || gate !== candidates[0]
		|| gate.role !== "cp" || gate.declaredReadOnly !== true || gate.writePaths.length || gate.retiredInto
		|| board.tasks.filter(task => task.id === aggregate.id).length !== 1 || board.tasks.filter(task => task.id === gate.id).length !== 1
		|| board.tasks.some(task => task.id === legacyReviewerTaskId(aggregate.id) && !task.retiredInto)) {
		throw new Error(`${aggregate.id}: malformed/competing Phase Gate ownership; Williams must repair the reciprocal pair.`);
	}
	return gate;
}
export function gateForSlice(board: WorkLedger, slice: WorkTask): WorkTask | undefined {
	if (slice.kind === "gate" || slice._gateAggregateFor) return undefined;
	const explicit = slice.gateId ? board.tasks.find(task => task.id === slice.gateId && task.kind === "gate") : undefined;
	const candidates = board.tasks.filter(task => task.kind === "gate" && task.gateTaskIds?.includes(slice.id) && task.status !== "cancelled" && task.status !== "superseded");
	if (slice.gateId && !explicit) throw new Error(`${slice.id}: gateId does not identify a registered gate.`);
	if (candidates.length > 1 || (explicit && !explicit.gateTaskIds?.includes(slice.id))) throw new Error(`${slice.id}: conflicting/incomplete Phase Gate membership.`);
	const gate = explicit ?? candidates[0];
	if (gate) {
		const aggregate = board.tasks.find(task => task.id === gate.parentTaskId);
		if (!aggregate || gateForAggregate(board, aggregate) !== gate) throw new Error(`${slice.id}: unowned Phase Gate.`);
	}
	return gate;
}
function gateHasAcceptedProof(board: WorkLedger, gate: WorkTask): boolean {
	const aggregate = board.tasks.find(task => task.id === gate.parentTaskId);
	// Historical accepted phases retain their frozen proof; later authorized phase edits are not drift.
	// Reuse the accepted delivery/attempt proof rather than comparing current filesystem bytes.
	return Boolean(aggregate && gateForAggregate(board, aggregate) === gate && aggregate.status === "done"
		&& aggregate._gateManifestHash && hasValidReview(board, aggregate));
}
/** Bounded directory snapshots retain old legal directory scopes without silently hashing the whole repository. */
function gateScopeFiles(cwd: string, paths: string[]): string[] {
	const files = new Set<string>(); let bytes = 0;
	const walk = (path: string, depth = 0): void => {
		const full = resolve(cwd, path); assertWorkspacePath(cwd, full);
		if (!existsSync(full)) { files.add(path); return; }
		const stat = lstatSync(full);
		if (stat.isSymbolicLink()) throw new Error(`Gate scope cannot traverse a symlink: ${path}`);
		if (stat.isDirectory()) {
			if (depth > 20) throw new Error("Gate scope nesting exceeds 20; declare exact files.");
			for (const entry of readdirSync(full).sort()) {
				if ([".git", "node_modules", ".pi-team"].includes(entry)) continue;
				walk(`${path.replace(/\/$/, "")}/${entry}`, depth + 1);
			}
		} else if (stat.isFile()) {
			bytes += stat.size; files.add(path);
			if (files.size > 1000 || bytes > 64 * 1024 * 1024) throw new Error("Gate scope exceeds 1000 files/64 MiB; declare exact files.");
		} else throw new Error(`Gate scope must contain regular files/directories: ${path}`);
	};
	for (const path of paths) walk(path);
	return [...files].sort();
}
function gateManifestOf(board: WorkLedger, gate: WorkTask, epoch: number): GateManifest {
	const cwd = gate._gateWorkspace ?? board._runtime?.cwd;
	if (!cwd) throw new Error(`${gate.id}: missing authoritative Gate workspace.`);
	const anchor = readStaticTaskContract(cwd);
	if (!anchor.hash) throw new Error(`${gate.id}: ${anchor.error}`);
	if (gate._contractHash && anchor.hash !== gate._contractHash) throw new Error(`${gate.id}: static task contract drifted after registration.`);
	const ids = [...new Set([...(gate.gateTaskIds ?? []), ...dependencyIds(gate.dependsOn).filter(id => id !== gate.parentTaskId)])];
	const members = ids.map(id => {
		const task = board.tasks.find(candidate => candidate.id === id);
		if (!task || task.status !== "done") throw new Error(`${gate.id}: bundled task ${id} is not accepted.`);
		if (task.kind === "gate") {
			if (!gateHasAcceptedProof(board, task)) throw new Error(`${gate.id}: predecessor gate ${id} has no valid PASS.`);
			return { taskId: id, deliveryVersion: task.reviewedDeliveryVersion ?? "", contractHash: task._contractHash ?? "", acceptance: [], writePaths: [], deliverables: [], pathsHash: task._gateManifestHash ?? "", executions: [] };
		}
		const executionCwd = task.worktreePath ? resolve(task.worktreePath) : resolve(cwd);
		const reads = task.readPaths.filter(path => { const rel = logicalTaskScopePath(task, path, cwd); return rel !== ".." && !rel.startsWith("../"); });
		const ownedPaths = [...new Set([...(task.deliverables ?? []), ...task.writePaths.map(path => logicalTaskScopePath(task, path, cwd))])];
		const scopePaths = [...new Set([...ownedPaths, ...reads.map(path => logicalTaskScopePath(task, path, cwd))])];
		const repairs = board.tasks.filter(fix => fix.gateId === gate.id && fix.gateFixFor === id && fix.status === "done");
		if (executionCwd !== resolve(cwd)) {
			let merged = false;
			const proof = task._worktreeCommitProof;
			if (proof?.deliveryVersion === deliveryVersionOf(task) && proof.contractHash === taskContractDigest(task) && Boolean(task._finishedDelivery?.pathsHash)
				&& proof.pathsHash === task._finishedDelivery?.pathsHash && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(proof.sha)) {
				try {
					const common = execFileSync("git", ["rev-parse", "--git-common-dir"], { cwd, timeout: 4000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
					if (realpathSync(resolve(cwd, common)) === proof.commonDir) { execFileSync("git", ["merge-base", "--is-ancestor", proof.sha, "HEAD"], { cwd, timeout: 4000, stdio: "ignore" }); merged = true; }
				} catch { /* Missing/stale/unmerged proof fails closed; retain existing source checks. */ }
			}
			// Branch ancestry alone proves neither terminal bytes nor a clean delivery. A copy/cherry-pick
			// needs the still-present source to match the frozen attempt before scoped byte comparison.
			if (!merged) {
				if (!existsSync(executionCwd)) throw new Error(`${gate.id}: worktree source ${id} is unavailable and its delivery is not proven integrated; do not infer PASS.`);
				if (!finishedDeliveryMatches(task)) throw new Error(`${gate.id}: worktree delivery ${id} no longer matches its frozen terminal bytes.`);
				const owned = new Set([...gateScopeFiles(executionCwd, ownedPaths), ...gateScopeFiles(cwd, ownedPaths)]);
				for (const path of owned) {
					const integrated = resolve(cwd, path); assertWorkspacePath(cwd, integrated);
					if (repairs.some(fix => primaryTaskWritePaths(fix, cwd).some(scope => scopeAllowsWrite(scope, integrated)))) continue;
					const source = resolve(executionCwd, path); assertWorkspacePath(executionCwd, source);
					const sourceHash = existsSync(source) ? digest(readFileSync(source)) : "MISSING";
					const integratedHash = existsSync(integrated) ? digest(readFileSync(integrated)) : "MISSING";
					if (sourceHash !== integratedHash) throw new Error(`${gate.id}: unintegrated worktree delivery ${id}:${path}.`);
				}
			}
		}
		const pathsHash = digest(JSON.stringify(gateScopeFiles(cwd, scopePaths).map(path => {
			const full = resolve(cwd, path); assertWorkspacePath(cwd, full);
			return [path, existsSync(full) ? digest(readFileSync(full)) : "MISSING"];
		})));
		return { taskId: id, deliveryVersion: deliveryVersionOf(task), contractHash: taskContractDigest(task), acceptance: [...task.acceptance], writePaths: primaryTaskWritePaths(task, cwd), deliverables: [...(task.deliverables ?? [])], pathsHash,
			reportPath: task.structuredEvidence?.fullReportPath, role: task.role, cwd: executionCwd, dispatchedAt: task.dispatchedAt, executions: structuredClone(task.structuredEvidence?.executions ?? []) };
	});
	if (gate.gateCheckCommand) {
		const normalized = gate.gateCheckCommand.trim();
		const codeScopes = members.flatMap(member => member.writePaths).map(path => isAbsolute(scopeBase(path)) ? relative(cwd, scopeBase(path)) : scopeBase(path))
			.filter(path => !/^(?:artifacts|logs|reports|docs)\//.test(path) && !/\.(?:md|mdx|rst|txt|csv)$/.test(path));
		const latestCodeWrite = Math.max(0, ...gateScopeFiles(cwd, codeScopes).filter(path => existsSync(resolve(cwd, path))).map(path => statSync(resolve(cwd, path)).mtimeMs));
		const eligible = members.some(member => {
			const start = Date.parse(member.dispatchedAt ?? "");
			if (!["ayton", "cameron"].includes(member.role ?? "") || member.cwd !== resolve(cwd) || !Number.isFinite(start) || start + 1 < latestCodeWrite) return false;
			const matches = member.executions.filter(execution => executionMatchesCriterionCommand(normalized, execution.command));
			return matches.length > 0 && matches.at(-1)!.exitCode === 0;
		});
		if (!eligible) throw new Error(`${gate.id}: gateCheckCommand needs an accepted integrated-workspace QA/build attempt started after the current code writes, with exact harness-observed exit 0 (${gate.gateCheckCommand}).`);
	}
	return { version: 1, gateId: gate.id, epoch, contractHash: anchor.hash, members, ...(gate._gateBaseSha ? { baseSha: gate._gateBaseSha } : {}), ...(gate.gateCheckCommand ? { checkCommand: gate.gateCheckCommand } : {}) };
}
export function gateReviewFingerprint(board: WorkLedger, aggregate: WorkTask): string | undefined {
	const gate = gateForAggregate(board, aggregate);
	if (!gate || !aggregate._gateEpoch) return undefined;
	if (aggregate._gateManifestPath) {
		const stat = lstatSync(aggregate._gateManifestPath);
		if (!stat.isFile() || stat.isSymbolicLink() || !aggregate._gateManifestArtifactHash || digest(readFileSync(aggregate._gateManifestPath)) !== aggregate._gateManifestArtifactHash) throw new Error(`${gate.id}: persisted Gate manifest artifact drifted; never reuse its old PASS.`);
	}
	return digest(JSON.stringify(gateManifestOf(board, gate, aggregate._gateEpoch)));
}

/** Materialize only unleased ready Gates. A blocked Gate never silently rearms, even after targeted fixes. */
export function refreshPhaseGates(board: WorkLedger): boolean {
	let changed = false;
	for (const gate of board.tasks.filter(task => task.kind === "gate")) {
		const aggregate = board.tasks.find(task => task.id === gate.parentTaskId);
		if (!aggregate || gateForAggregate(board, aggregate) !== gate) throw new Error(`${gate.id}: missing reciprocal aggregate.`);
		if (gate.status !== "ready" && gate.status !== "queued") continue;
		if (gate.runId || gate.sessionId || gate.dispatchedAt) continue;
		if (dependencyIds(aggregate.dependsOn).some(id => board.tasks.find(task => task.id === id)?.status !== "done")) continue;
		if (gate._gateAffectedTaskIds?.some(id => !board.tasks.some(task => task.gateId === gate.id && task.gateFixFor === id && task.status === "done"))) {
			gate.reason = "Phase Gate is waiting for accepted targeted repair tasks for each affected slice"; continue;
		}
		try {
			const epoch = aggregate._gateEpoch ?? 1;
			let manifest = gateManifestOf(board, gate, epoch), hash = digest(JSON.stringify(manifest));
			if (aggregate._gateManifestHash && aggregate._gateManifestHash !== hash) { manifest = gateManifestOf(board, gate, epoch + 1); hash = digest(JSON.stringify(manifest)); }
			if (aggregate._gateManifestHash !== hash) {
				delete aggregate._gateManifestPath; delete aggregate._gateManifestArtifactHash;
				delete gate._gateManifestPath; delete gate._gateManifestArtifactHash;
				aggregate._gateEpoch = manifest.epoch; aggregate._gateManifest = manifest; aggregate._gateManifestHash = hash;
				aggregate._contractHash = manifest.contractHash; aggregate._contractPath = readStaticTaskContract(gate._gateWorkspace!).path;
				aggregate.writePaths = [...new Set(manifest.members.flatMap(member => member.writePaths))];
				aggregate.deliverables = [...new Set(manifest.members.flatMap(member => member.deliverables))];
				aggregate.acceptance = [...gate.acceptance, ...manifest.members.flatMap(member => member.acceptance.map((criterion, index) => `[${member.taskId} AC${index + 1}] ${criterion}`))];
				aggregate.structuredEvidence = { commands: manifest.members.flatMap(member => member.executions.map(execution => ({ command: execution.command, exitCode: execution.exitCode }))), artifacts: manifest.members.flatMap(member => member.deliverables), executions: manifest.members.flatMap(member => member.executions), sourceLength: 0, extractedAt: new Date().toISOString() };
				aggregate.evidence = [`[GATE MANIFEST] epoch=${manifest.epoch} hash=${hash}`, ...manifest.members.map(member => `${member.taskId} delivery=${member.deliveryVersion} report=${member.reportPath ?? "manual/no harness report"} commands=${member.executions.map(execution => `${execution.command} => ${execution.exitCode}`).join("; ") || "none"}`)];
				aggregate.status = "reported"; changed = true;
			}
			if (aggregate.status !== "reported") { aggregate.status = "reported"; changed = true; }
			const reviewer = createReviewerTask(board, aggregate, "cp", hash);
			reviewer.readPaths = [...new Set([...(reviewer.readPaths ?? []), ...aggregate.writePaths, ...manifest.members.flatMap(member => member.reportPath ? [member.reportPath] : []), aggregate._contractPath!])];
			reviewer.dependsOn = [...new Set([aggregate.id, ...dependencyIds(aggregate.dependsOn)])];
			reviewer._contractPath = aggregate._contractPath; reviewer._contractHash = manifest.contractHash;
			reviewer._gateManifestHash = hash; reviewer._gateEpoch = manifest.epoch;
		} catch (error) {
			const reason = `Phase Gate not materializable: ${(error as Error).message}`;
			if (gate.reason !== reason) { gate.reason = reason; changed = true; }
		}
	}
	if (changed) board.revision++;
	return changed;
}

/** Preserve object identity and immutable receipts/history while committing an all-or-nothing draft. */
function commitLedgerDraft(board: WorkLedger, draft: WorkLedger): void {
	const oldTasks = board.tasks, oldRequests = board.requests;
	draft.requests = draft.requests.map((next, index) => { const prior = oldRequests[index]; if (!prior) return next; Object.assign(prior, next); return prior; });
	const tasks = draft.tasks.map((next, index) => {
		const prior = oldTasks[index]; if (!prior) return next;
		for (const key of ["reviewHistory", "briefHistory"] as const) {
			const before = prior[key]; const after = next[key];
			if (before && after) (next as any)[key] = after.map((entry, pos) => JSON.stringify(before[pos]) === JSON.stringify(entry) ? before[pos] : entry);
		}
		for (const key of Object.keys(prior)) if (!(key in next)) delete (prior as any)[key];
		Object.assign(prior, next); return prior;
	});
	if (board.reviewRecords && draft.reviewRecords) draft.reviewRecords = draft.reviewRecords.map((entry, index) => JSON.stringify(board.reviewRecords![index]) === JSON.stringify(entry) ? board.reviewRecords![index] : entry);
	Object.assign(board, draft); board.tasks = tasks;
}

function normalizePhaseGraph(board: WorkLedger, cwd: string, newGateIds = new Set<string>()): void {
	const gates = board.tasks.filter(task => task.kind === "gate");
	const hasNewFeatures = gates.length > 0 || board.tasks.some(task => hasArtifactReadyDependencies(task));
	if (hasNewFeatures) {
		const anchor = readStaticTaskContract(cwd);
		if (!anchor.hash) throw new Error(`New Gate/artifact_ready graphs require a valid .pi-team/TASK_CONTRACT.md: ${anchor.error}`);
		if (!board._runtime) configureLedgerRuntime(board, { cwd });
	}
	for (const gate of gates) {
		if (gate.role !== "cp" || gate.writePaths.length || gate.readMode === "snapshot") throw new Error(`${gate.id}: Gate must be strict read-only CP.`);
		if (!gate.parentTaskId) {
			if (!newGateIds.has(gate.id)) throw new Error(`${gate.id}: missing engine-owned aggregate; refusing inferred repair of an existing Gate.`);
			const id = `W-gate-bundle-${gate.id.replace(/^W-/, "")}`;
			if (board.tasks.some(task => task.id === id || task.id === legacyReviewerTaskId(id))) throw new Error(`${gate.id}: aggregate/canonical namespace collision.`);
			const aggregate: WorkTask = { id, title: `Engine evidence aggregate for ${gate.id}`, role: "parent", kind: "work", requestIds: [...gate.requestIds],
				dependsOn: [], readPaths: [], writePaths: [], acceptance: [...gate.acceptance], status: "planned", evidence: [],
				_gateAggregateFor: gate.id, _gateWorkspace: resolve(cwd), reviewTier: "llm", autoAccept: false };
			gate.parentTaskId = id; gate.declaredReadOnly = true; gate.reviewTier = "llm"; gate.autoAccept = false; gate.readMode = "strict";
			gate._gateWorkspace = resolve(cwd); gate.gateTaskIds = gate.gateTaskIds ?? [];
			const anchor = readStaticTaskContract(cwd); gate._contractHash = anchor.hash; gate._contractPath = anchor.path;
			try { const sha = execFileSync("git", ["rev-parse", "--verify", "HEAD"], { cwd, encoding: "utf8", timeout: 4000, stdio: ["ignore", "pipe", "ignore"] }).trim(); if (/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(sha)) gate._gateBaseSha = sha; } catch { /* Non-Git scopes still receive file/command provenance and semantic review. */ }
			board.tasks.push(aggregate); board.revision++;
		}
		const aggregate = board.tasks.find(task => task.id === gate.parentTaskId);
		if (!aggregate || gateForAggregate(board, aggregate) !== gate) throw new Error(`${gate.id}: malformed reciprocal aggregate.`);
	}
	for (const task of board.tasks) {
		const speculative = speculativeTaskProblem(task, cwd);
		if (speculative) throw new Error(speculative);
		if ((task.gateId || hasArtifactReadyDependencies(task)) && !task._contractHash) { const anchor = readStaticTaskContract(cwd); task._contractHash = anchor.hash; task._contractPath = anchor.path; }
		if (!task.gateId || task.kind === "gate" || task._gateAggregateFor) continue;
		const gate = gates.find(candidate => candidate.id === task.gateId);
		if (!gate) throw new Error(`${task.id}: gateId must reference an existing kind:gate task.`);
		if (!gate.gateTaskIds?.includes(task.id)) {
			const targetedRepair = gate.status === "blocked" && Boolean(task.gateFixFor && gate._gateAffectedTaskIds?.includes(task.gateFixFor))
				&& (board.reviewRecords ?? []).some(record => record.reviewTaskId === gate.id && record.verdict === "REWORK" && !record.discarded && attemptAttributionOf(record) === gate.reviewAttemptId);
			if (!targetedRepair && (terminalWork(gate.status) || gate.runId || gate.sessionId || gate.dispatchedAt)) throw new Error(`${gate.id}: cannot add membership to a terminal/live Gate.`);
			gate.gateTaskIds = [...(gate.gateTaskIds ?? []), task.id]; board.revision++;
		}
		if (task.gateFixFor && !gate._gateAffectedTaskIds?.includes(task.gateFixFor)) throw new Error(`${task.id}: gateFixFor must identify an actual unresolved Gate defect.`);
	}
	for (const gate of gates) {
		const ids = [...new Set(gate.gateTaskIds ?? [])];
		if (!ids.length) throw new Error(`${gate.id}: Gate must aggregate at least one work slice.`);
		const members = ids.map(id => {
			const member = board.tasks.find(task => task.id === id);
			if (!member || member.kind === "gate" || member._gateAggregateFor || isReviewTask(member)) throw new Error(`${gate.id}: invalid work slice ${id}.`);
			if (member.gateId && member.gateId !== gate.id) throw new Error(`${id}: conflicting gateId membership.`);
			if (!member.gateId) {
				if (liveWork(member.status) || terminalWork(member.status)) throw new Error(`${id}: never retroactively bind live/accepted historical work; use an accepted dependency or register the Gate before dispatch.`);
				member.gateId = gate.id; member._contractHash = gate._contractHash; member._contractPath = gate._contractPath;
			}
			if (!terminalWork(gate.status) && member.requestIds.some(requestId => board.requests.find(request => request.id === requestId)?.status !== "open")) throw new Error(`${gate.id}: historical closed-request work must be an accepted dependency, not a new bundled obligation.`);
			return member;
		});
		if (!terminalWork(gate.status)) {
			gate.gateTaskIds = ids;
			const aggregate = board.tasks.find(task => task.id === gate.parentTaskId)!;
			const extraDeps = dependencyIds(gate.dependsOn).filter(id => id !== aggregate.id && !ids.includes(id));
			aggregate.dependsOn = [...new Set([...ids, ...extraDeps])];
			gate.dependsOn = [aggregate.id, ...dependencyIds(aggregate.dependsOn)];
			aggregate.readPaths = [...new Set(members.flatMap(member => member.readPaths))];
		}
	}
	// Full transitive cycle check includes the synthetic target edge and optional integration/QA tasks.
	const visiting = new Set<string>(), visited = new Set<string>();
	const visit = (id: string) => {
		if (visiting.has(id)) throw new Error(`Phase/dependency cycle involving ${id}.`);
		if (visited.has(id)) return;
		const task = board.tasks.find(candidate => candidate.id === id); if (!task) throw new Error(`Unknown dependency ${id}.`);
		visiting.add(id); for (const dep of dependencyIds(task.dependsOn)) visit(dep); visiting.delete(id); visited.add(id);
	};
	for (const task of board.tasks) visit(task.id);
	for (const task of board.tasks) if (task.gateId) gateForSlice(board, task);
}

/** Pending PASS is immutable history, not permission to ignore an unaccepted producer or drift. */
export function reconcilePendingSettlements(board: WorkLedger, options?: { fingerprint?: (task: WorkTask) => string | undefined }): boolean {
	let changed = false;
	for (const task of board.tasks) {
		const pending = task._pendingSettlement;
		if (!pending || task.status !== "reported" || pending.deliveryVersion !== deliveryVersionOf(task) || dependencyBlockers(board, task, true).length) continue;
		if (pending.kind === "deterministic") {
			const completed = task._finishedDelivery?.deliveryVersion === deliveryVersionOf(task);
			if (autoAcceptTask(board, task.id, task.evidence, { cleanExit: completed, deliveryVersion: pending.deliveryVersion, cwd: board._runtime?.cwd })) changed = true;
		} else if (options?.fingerprint) {
			const current = options.fingerprint(task), slots = canonicalReviewSlots(board, reviewerTaskId(task.id, board));
			if (current === undefined || !pending.attemptId || !pending.fingerprint || slots.length !== 1
				|| slots[0].reviewAttemptId !== pending.attemptId || slots[0].reviewFingerprint !== pending.fingerprint
				|| current !== pending.fingerprint || !hasValidReview(board, task)) continue;
			if (acceptanceAuditFailures(task).length) continue;
			task.status = "done"; task.archivedAt = new Date().toISOString(); task.reason = "Pending independent PASS settled after upstream acceptance and fingerprint revalidation";
			delete task._pendingSettlement; changed = true;
		}
	}
	if (changed) { board.revision++; refreshPhaseGates(board); }
	return changed;
}

export const terminalWork = (status: WorkStatus | RequestStatus): boolean => ["done", "cancelled", "superseded"].includes(status);

/** 受入を否定している機械監査行を返す。 */
export function acceptanceAuditFailures(task: Pick<WorkTask, "acceptanceAudit">): string[] {
	return Array.isArray(task.acceptanceAudit)
		? task.acceptanceAudit.filter(line => /^FAIL /.test(line))
		: [];
}

/** 新規派発がなくても、実行中の子を定期照合する必要があるか。 */
export function needsLifecycleReconciliation(board: WorkLedger): boolean {
	return board.tasks.some(task =>
		!terminalWork(task.status)
		&& (task.status === "running" || task.status === "uncertain" || task.status === "reviewing")
		&& Boolean(task.runId || task.sessionId),
	);
}

export const liveWork = (status: WorkStatus): boolean => status === "running" || status === "uncertain" || status === "reviewing";
/**
 * Concurrency-slot occupancy. A task waiting for review is NOT executing anything,
 * so it must release its slot; the reviewer is dispatched as its own running task
 * and therefore takes a slot naturally. liveWork() keeps its old meaning because
 * dependency and conflict rules rely on "reviewing" still being an active attempt.
 */
export const occupiesSlot = (status: WorkStatus): boolean => status === "running";

/**
 * Bound on how long an undispatched / never-leased `reviewing` hold may keep pinning
 * write scopes. Past this grace the review can never conclude without parent action,
 * so readyTasks must stop treating the zombie as live. 30 minutes matches a stuck
 * reviewer that the scheduler never picked up (the live failure mode), without
 * reclaiming a review the parent is about to dispatch.
 */
export const REVIEW_STALE_MS = 30 * 60_000;

/** Reviewer statuses that can never produce a verdict for the current hold. */
function reviewerCannotConclude(status: WorkStatus | undefined): boolean {
	return !status || status === "failed" || status === "blocked" || terminalWork(status);
}

/**
 * Anchor used to measure reviewing-hold age. Prefer the reviewer's own dispatch
 * stamp; fall back to the worker's delivery stamp. Missing both means there is no
 * live lease clock at all.
 */
export function reviewHoldSinceMs(task: WorkTask, reviewer?: WorkTask): number {
	const raw = reviewer?.dispatchedAt || task.dispatchedAt;
	if (!raw) return 0;
	const ms = Date.parse(raw);
	return Number.isFinite(ms) ? ms : 0;
}

/**
 * Pure predicate: should this `reviewing` task still block sibling write scopes?
 * Returns false (reclaimable) when the review can never conclude:
 * - reviewer task missing / failed / cancelled / superseded / blocked; OR
 * - reviewer is ready/queued with empty runId and the hold is older than REVIEW_STALE_MS; OR
 * - reviewing with no usable lease/dispatch clock (treated as already past grace).
 * Still true for a genuinely live review (reviewer running/uncertain/reviewing/reported,
 * or ready/queued inside the grace window).
 */
export function isActiveReviewHold(board: WorkLedger, task: WorkTask, now = Date.now()): boolean {
	if (task.status !== "reviewing") return false;
	const reviewer = canonicalReviewSlots(board, reviewerTaskId(task.id, board))[0];
	if (reviewer?.reviewAdvisory || reviewerCannotConclude(reviewer?.status)) return false;
	const rev = reviewer!;
	if (rev.status === "running" || rev.status === "uncertain" || rev.status === "reviewing" || rev.status === "reported") {
		return true;
	}
	// ready / queued — only an undispatched reviewer can go stale.
	if (rev.runId) return true;
	const since = reviewHoldSinceMs(task, rev);
	if (!since) return false; // no live lease clock at all → do not pin forever
	return (now - since) < REVIEW_STALE_MS;
}

/**
 * Scope-conflict liveness used by readyTasks/dispatch. running/uncertain always
 * block; reviewing blocks only while isActiveReviewHold says the review is alive.
 * Does NOT change liveWork() — update/lease guards still see reviewing as live
 * until reclaimStaleReviews settles the zombie to reported.
 */
export function scopeBlockingLive(board: WorkLedger, task: WorkTask, now = Date.now()): boolean {
	if (task.status === "running" || task.status === "uncertain") return true;
	if (task.status === "reviewing") return isActiveReviewHold(board, task, now);
	return false;
}

/**
 * Settle reclaimable `reviewing` tasks to `reported` so the normal settlement path
 * applies. Never marks them done. Pure observation sites (dispatch gate, scheduler)
 * should call this; there is no background timer.
 */
export function reclaimStaleReviews(board: WorkLedger, now = Date.now()): WorkTask[] {
	const reclaimed: WorkTask[] = [];
	for (const task of board.tasks) {
		if (task.status !== "reviewing") continue;
		if (isActiveReviewHold(board, task, now)) continue;
		const revId = reviewerTaskId(task.id, board);
		const reviewer = board.tasks.find(t => t.id === revId);
		const why = !reviewer
			? `reviewer ${revId} missing`
			: reviewerCannotConclude(reviewer.status)
				? `reviewer ${revId} is ${reviewer.status}`
				: `reviewer ${revId} never dispatched past REVIEW_STALE_MS`;
		task.status = "reported";
		task.reason = `Review hold reclaimed (${why}); settle via normal reported path.`;
		const reclaimSuffix = `:${why}`;
		if (!(task.evidence ?? []).some(e => e.startsWith("review-reclaimed:") && e.endsWith(reclaimSuffix))) {
			task.evidence = [...(task.evidence ?? []), `review-reclaimed:${new Date(now).toISOString()}${reclaimSuffix}`];
		}
		reclaimed.push(task);
	}
	if (reclaimed.length) board.revision++;
	return reclaimed;
}

/** One completed review of one delivery version. Evidence here is append-only and never truncated. */
export interface ReviewRecord {
	reviewTaskId: string; workerTaskId: string;
	/** Effective disposition. STALE is not a reviewer opinion: it means the receipt could not be applied to the live delivery. */
	verdict: ReviewVerdict;
	checks: Array<{ criterion: string; status: "pass" | "fail" | "unverified"; evidence: string }>;
	defects: string[]; nextActions: string[];
	/** Full reviewer report verbatim; never sliced. */
	raw: string;
	parsed: boolean; reasons: string[];
	/** Delivery version the reviewer was asked to review (pinned when the review was opened). */
	deliveryVersion: string;
	/** Delivery version that was live in the ledger when the verdict arrived. */
	observedDeliveryVersion?: string;
	/** Machine re-check of the reviewer's citations against the real artefacts. */
	evidenceAudit?: { verified: string[]; failed: string[]; unverifiable: string[]; ok: boolean };
	reviewerSessionId?: string; reviewerRunId?: string; reviewerRole?: string;
	/** 1-based attempt ordinal of this review receipt for the canonical reviewer id. */
	attempt?: number;
	/** Caller-stamped attempt identity (W77 contract; see reviewAttemptIdentity). Never overwritten by the ledger. */
	attemptId?: string;
	/** Attempt identity the ledger attributed this receipt to when the caller did not stamp `attemptId`. */
	resolvedAttemptId?: string;
	/** Caller receipt id. Replaying it with identical content is idempotent; different content fails closed. */
	reportId?: string;
	/** Ledger-assigned digest of the complete submitted envelope; the basis for replay idempotency and reportId conflicts. */
	submittedKey?: string;
	/** The caller's verdict when normalization changed the effective disposition (e.g. drift -> STALE). */
	originalVerdict?: ReviewVerdict;
	/** True when the receipt is retained for lineage but intentionally applied to no live task. */
	discarded?: boolean;
	createdAt: string;
}

/**
 * Raised when a reused reportId carries a DIFFERENT submitted envelope. The rejected envelope and the
 * stored receipt travel with the error (`.rejected`, `.existing`) so a parent/W77 caller can preserve and
 * inspect the FULL report instead of losing it; no part of either payload is truncated.
 */
export class ReviewReceiptConflictError extends Error {
	readonly rejected: ReviewRecord;
	readonly existing: ReviewRecord;
	readonly reportId: string;
	constructor(message: string, rejected: ReviewRecord, existing: ReviewRecord, reportId: string) {
		super(message);
		this.name = "ReviewReceiptConflictError";
		this.rejected = structuredClone(rejected);
		this.existing = structuredClone(existing);
		this.reportId = reportId;
	}
}

/**
 * Raised when a receipt cannot be attributed safely (malformed/contradictory origin, ambiguous or unknown
 * owner). The complete submitted envelope travels with the error as `.rejected`; no ledger state, obligation,
 * lease, or newer owner was changed before this throw.
 */
export class ReviewReceiptOriginError extends Error {
	readonly rejected: ReviewRecord;
	constructor(message: string, rejected: ReviewRecord) {
		super(message);
		this.name = "ReviewReceiptOriginError";
		this.rejected = structuredClone(rejected);
	}
}

/**
 * TOP-LEVEL ledger-assigned/derived receipt metadata. These names are excluded from receipt identity and
 * stripped from caller input before any semantic use; nested fields with the same names are ordinary
 * submitted payload. Nothing else is projected, renamed, or dropped.
 */
const LEDGER_DERIVED_RECEIPT_FIELDS = [
	"attempt", "resolvedAttemptId", "observedDeliveryVersion", "discarded", "originalVerdict", "submittedKey",
] as const;

/** Deterministic JSON serialization: object keys sorted recursively, array order preserved. */
function canonicalReceiptJson(value: unknown): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return `[${value.map(item => canonicalReceiptJson(item)).join(",")}]`;
	switch (typeof value) {
		case "string": return JSON.stringify(value);
		case "number": return Number.isFinite(value) ? JSON.stringify(value) : "null";
		case "boolean": return value ? "true" : "false";
		case "object": {
			const object = value as Record<string, unknown>;
			const entries = Object.keys(object)
				.filter(key => object[key] !== undefined)
				.sort()
				.map(key => `${JSON.stringify(key)}:${canonicalReceiptJson(object[key])}`);
			return `{${entries.join(",")}}`;
		}
		default: return "null";
	}
}

/**
 * Digest of the COMPLETE JSON-compatible caller-submitted review envelope, used ONLY for idempotency and
 * reportId conflict detection. The whole structure participates recursively (unknown root/check/audit/deeper
 * fields, citation evidence, arrays in submitted order). Only the documented TOP-LEVEL ledger-derived names
 * are removed; there is no fixed projection and no recursive field-name dropping. Ledger normalization can
 * therefore never make a genuine replay conflict, while any changed submitted field is a distinct payload.
 */
export function reviewReceiptKey<T extends { verdict: string; raw: string }>(record: T): string {
	const submitted: Record<string, unknown> = { ...(record as unknown as Record<string, unknown>) };
	for (const field of LEDGER_DERIVED_RECEIPT_FIELDS) delete submitted[field];
	// JSON normalization first (drop undefined object values, NaN -> null, Date -> ISO string), then a
	// deterministic recursive canonicalization. Non-JSON values throw instead of being silently rewritten.
	return canonicalReceiptJson(JSON.parse(JSON.stringify(submitted)) as unknown);
}

export function newLedger(): WorkLedger {
	return { version: 1, revision: 0, nextRequest: 1, nextTask: 1, requests: [], tasks: [], reviewRecords: [] };
}
export function addRequest(board: WorkLedger, text: string, source: string, kind: WorkRequest["kind"] = "user"): WorkRequest {
	const existing = board.requests.find(r => r.source === source);
	if (existing) return existing;
	// rework-R3/R4/R5-hygiene: feedback entries are absorbed AT INGESTION — registered as closed
	// bookkeeping (status done) rather than open obligations. They never appear in open queues,
	// never need a resolution path, and no token/entry can leak forever; the ledger retains the
	// full text verbatim for audit (team_tasks archive). This implements the reviewer's
	// "absorb-or-settle" option as absorb-at-ingestion.
	const absorbed = kind === "feedback";
	const request: WorkRequest = {
		id: `Q-${board.nextRequest++}`,
		text: text.trim(),
		source,
		kind,
		status: absorbed ? "done" : "open",
		evidence: absorbed ? ["[FEEDBACK ABSORBED AT INGESTION] visible bookkeeping only — never an obligation, no resolution required"] : [],
	};
	if (!request.text) throw new Error("Request text must be nonempty.");
	board.requests.push(request); board.revision++;
	return request;
}
function strings(value: unknown, name: string, nonempty = false): string[] {
	if (!Array.isArray(value) || value.some(v => typeof v !== "string" || !v.trim())) throw new Error(`${name} must be an array of nonempty strings.`);
	const result = [...new Set((value as string[]).map(v => v.trim()))];
	if (nonempty && !result.length) throw new Error(`${name} must be nonempty.`);
	return result;
}
function text(value: unknown, name: string): string {
	if (typeof value !== "string" || !value.trim()) throw new Error(`${name} must be nonempty text.`);
	return value.trim();
}
function paths(value: unknown, name: string, cwd: string): string[] {
	return strings(value, name).map(p => {
		// Explicit directory markers (`dir/`, `dir/**`) are preserved by normalization; a bare path
		// stays one concrete file path, so it can never silently widen to its parent directory.
		if (/[\*?\[\]{}]/.test(scopeBase(p))) throw new Error(`${name}: use concrete file/directory paths, not globs.`);
		return normalizeScopePath(p, cwd);
	});
}
/** Explicit line-leading assignment; inline goal text is allowed, ambiguous/partial IDs fail closed. */
export function parseTeamTaskId(prompt: string): string | undefined {
	const ids = new Set<string>();
	for (const line of prompt.split(/\r?\n/)) {
		const declaration = line.trim();
		if (!declaration.startsWith("TEAM_TASK:")) continue;
		const match = /^TEAM_TASK:[ \t]*(W-[A-Za-z0-9_-]+)(?=$|[ \t]|[.,;:!?](?=[ \t]|$)|[。，；：！？])/.exec(declaration);
		if (!match) {
			throw new Error("Invalid TEAM_TASK assignment. Use TEAM_TASK: W-id on its own line or followed by goal text; assign exactly one task per Agent call.");
		}
		ids.add(match[1]);
	}
	if (ids.size > 1) throw new Error("Conflicting TEAM_TASK assignments. Dispatch each task in a separate Agent call.");
	return ids.values().next().value;
}
export interface TaskSpec {
	id?: string; title: string; requestIds: string[]; role: string;
	dependsOn: TaskDep[]; readPaths: string[]; writePaths: string[]; acceptance: string[];
	kind?: TaskKind; gateId?: string; gateTaskIds?: string[]; gateCheckCommand?: string; gateFixFor?: string;
	artifactReadyReversible?: boolean;
	/** v1.3.1: exact output paths this task owes. Each becomes a machine artifact: acceptance criterion and must be covered by writePaths. */
	deliverables?: string[];
	splitWaiverReason?: string;
	/** Mutable operator/working brief; injected into dispatch prompts. Acceptance stays the hard verification contract. */
	brief?: string;
}
/** Validate the whole batch before mutating; IDs support dependencies inside a batch. */
/** Options for addTasks; `manualDispatch` persists a per-task hold instead of pausing the scheduler. */
export interface AddTasksOptions {
	manualDispatch?: boolean;
	manualDispatchReason?: string;
	/** Phase B 交付 2: when true, coarse tasks are automatically expanded into parallel part tasks + an integration task instead of throwing. */
	autoSplit?: boolean;
}

/**
 * Is a `splitWaiverReason` substantive enough to justify an indivisible task?
 *
 * A bare `"x"` used to waive every granularity guard, which let the parent keep giant multi-file
 * bundles. A real waiver must name the concrete shared file/symbol that makes splitting impossible.
 */
export function isSubstantiveWaiver(reason: string | undefined | null): boolean {
	const value = (reason ?? "").trim();
	if (value.length < 40) return false;
	if (/^(?:x|n\/?a|none|nope|not needed|needed|required|todo|tbd|indivisible|same file)\.?$/i.test(value)) return false;
	// A concrete anchor: a path segment, a file extension, a call, or a CamelCase symbol.
	const hasPath = /[\w.-]+\/[\w.-/]+/.test(value) || /\.[a-z]{1,5}\b/i.test(value);
	const hasSymbol = /[a-z_$][\w$]*\s*\(/.test(value) || /\b[A-Z][a-z0-9]+[A-Z]\w*\b/.test(value);
	return hasPath || hasSymbol;
}

export interface SuggestedSplitTask {
	title: string;
	role: string;
	writePaths: string[];
	acceptance: string[];
}

/**
 * Deterministic copy-pasteable split proposal for an over-coarse task spec.
 *
 * The granularity guards used to only say "split it"; the parent then guessed and produced a
 * W-66 -> W-73 chained dead task. Returning concrete JSON turns the error into an action.
 */
export function suggestTaskSplit(spec: {
	title?: unknown;
	role?: unknown;
	writePaths?: unknown;
	acceptance?: unknown;
}): { reason: string; tasks: SuggestedSplitTask[] } | undefined {
	const title = typeof spec.title === "string" && spec.title.trim() ? spec.title.trim() : "task";
	const role = typeof spec.role === "string" && spec.role.trim() ? spec.role.trim() : "bridges";
	const acceptanceRaw = Array.isArray(spec.acceptance) ? spec.acceptance.filter((a): a is string => typeof a === "string" && a.trim().length > 0).map(a => a.trim()) : [];
	const writePaths = Array.isArray(spec.writePaths) ? spec.writePaths.filter((p): p is string => typeof p === "string" && p.trim().length > 0).map(p => p.trim()) : [];
	const acceptanceChunks = (perTask: number): string[][] => {
		const chunks: string[][] = [];
		for (let i = 0; i < acceptanceRaw.length; i += perTask) chunks.push(acceptanceRaw.slice(i, i + perTask));
		return chunks;
	};
	const finish = (parts: SuggestedSplitTask[], reason: string) => {
		if (parts.length < 2) return undefined;
		return {
			reason,
			tasks: [...parts, { title: `${title} (integration)`, role: "bridges", writePaths: [], acceptance: ["all parts merged and the full suite passes (exit code 0)"] }],
		};
	};

	if (writePaths.length >= 6) {
		const groups: string[][] = [];
		for (let i = 0; i < writePaths.length; i += 3) groups.push(writePaths.slice(i, i + 3));
		const acs = acceptanceRaw.length > 3 ? acceptanceChunks(Math.max(1, Math.ceil(acceptanceRaw.length / groups.length))) : [acceptanceRaw];
		const parts = groups.map((paths, index) => ({
			title: `${title} (part ${index + 1}/${groups.length})`,
			role,
			writePaths: paths,
			acceptance: (acs[index] ?? acceptanceRaw).slice(0, 3),
		}));
		return finish(parts, `${writePaths.length} writePaths exceed the 3-file slice limit; chunked into ${groups.length} parallel parts of <=3 files.`);
	}

	const dirKey = (path: string): string => {
		const parts = String(path).replace(/\\/g, "/").split("/").filter(Boolean);
		return parts.length >= 2 ? parts[parts.length - 2]! : "(root)";
	};
	const dirs = [...new Set(writePaths.map(dirKey))];
	if (writePaths.length >= 2 && dirs.length >= 2) {
		const parts = dirs.map((dir, index) => ({
			title: `${title} (part ${index + 1}/${dirs.length}, ${dir})`,
			role,
			writePaths: writePaths.filter(path => dirKey(path) === dir),
			acceptance: acceptanceRaw.length <= 3 ? acceptanceRaw : acceptanceRaw.slice(0, 3),
		}));
		return finish(parts, `writePaths span ${dirs.length} directories (${dirs.join(", ")}); grouped one task per directory.`);
	}

	if (acceptanceRaw.length > 3) {
		const chunks = acceptanceChunks(2);
		const parts = chunks.map((acs, index) => ({
			title: `${title} (part ${index + 1}/${chunks.length})`,
			role,
			writePaths,
			acceptance: acs,
		}));
		const note = writePaths.length >= 1
			? ` ${acceptanceRaw.length} acceptance criteria exceed the 3-AC limit and every part touches the same files (${writePaths.join(", ")}): run these parts serially, or isolate each part in its own worktree.`
			: "";
		return finish(parts, `${acceptanceRaw.length} acceptance criteria exceed the 3-AC limit; chunked 2 ACs per part.${note}`);
	}

	return undefined;
}

/** Render a copy-pasteable split proposal appended to a granularity error. */
function splitProposalHint(spec: { title?: unknown; role?: unknown; writePaths?: unknown; acceptance?: unknown }): string {
	const proposal = suggestTaskSplit(spec);
	if (!proposal) return "";
	return `\n\nAuto-split proposal (copy-paste into team_tasks add):\n${JSON.stringify(proposal.tasks, null, 2)}\nWhy: ${proposal.reason}\nRegister the parts first, then set the integration task's dependsOn to their W-* ids.`;
}
export function addTasks(board: WorkLedger, values: unknown, cwd: string, options: AddTasksOptions = {}): WorkTask[] {
	const draft = structuredClone(board);
	const created = addTasksMutable(draft, values, cwd, options);
	normalizePhaseGraph(draft, cwd, new Set(created.filter(task => task.kind === "gate").map(task => task.id)));
	refreshPhaseGates(draft);
	commitLedgerDraft(board, draft);
	return created.map(task => board.tasks.find(current => current.id === task.id)!);
}
function addTasksMutable(board: WorkLedger, values: unknown, cwd: string, options: AddTasksOptions = {}): WorkTask[] {
	if (!Array.isArray(values) || values.length === 0) throw new Error("tasks must be a nonempty array.");
	let next = board.nextTask;
	// Phase B 交付 2 + 两阶段 scouting: expand `autoSplit: true` coarse specs and `scouting: true` intent specs before validation.
	const expandedValues: Record<string, unknown>[] = [];
	for (const raw of values) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid task object.");
		const spec = raw as Record<string, unknown>;
		if (Object.keys(spec).some(key => key.startsWith("_"))) throw new Error("Private engine materialization/provenance fields cannot be registered.");
		if (typeof spec.id === "string" && spec.id.startsWith("W-gate-bundle-")) throw new Error("W-gate-bundle-* is reserved for engine-owned non-dispatchable aggregates.");
		if (spec.kind !== undefined && spec.kind !== "work" && spec.kind !== "gate") throw new Error("kind must be work or gate.");
		if (spec.kind === "gate") {
			if (spec.parentTaskId || spec.gateId || spec.scouting || spec.autoSplit || spec.isolation === "worktree" || spec.readMode === "snapshot") throw new Error("A Gate cannot claim an external parent, scouting, snapshot or worktree isolation.");
			if (spec.reviewTier !== undefined && spec.reviewTier !== "llm") throw new Error("A Gate requires blocking independent CP review; no none/advisory/deterministic waiver.");
			expandedValues.push(spec); continue;
		}
		const wantsScouting = spec.scouting === true || spec.stage === "scouting";
		if (wantsScouting) {
			const targetId = spec.id === undefined ? `W-${next++}` : text(spec.id, "id");
			if (/^W-\d+$/.test(targetId)) next = Math.max(next, Number(targetId.slice(2)) + 1);
			const scoutId = `W-scout-${targetId.replace(/^W-/, "")}`;
			const title = text(spec.title, "title");
			const rawReads = Array.isArray(spec.readPaths) ? spec.readPaths : [];
			const rawWrites = Array.isArray(spec.writePaths) ? spec.writePaths : [];
			const baseDeps = parseDependencies(spec.dependsOn);
			expandedValues.push({
				id: scoutId,
				title: `Scout exact files for: ${title}`,
				role: "bridges",
				declaredReadOnly: true,
				reviewTier: "none",
				requestIds: spec.requestIds,
				dependsOn: baseDeps,
				readPaths: [...new Set([...rawReads, ...rawWrites])],
				writePaths: [],
				acceptance: [`List exact target file paths for "${title}" so the parent can amend ${targetId} with concrete writePaths`],
			});
			expandedValues.push({
				...spec,
				id: targetId,
				stage: "draft",
				scouting: undefined,
				dependsOn: [...baseDeps, scoutId],
				writePaths: [],
				declaredReadOnly: true,
				brief: `${typeof spec.brief === "string" && spec.brief.trim() ? `${spec.brief.trim()}\n` : ""}[SCOUTING INTENT] Waiting for ${scoutId} to report concrete writePaths; call team_tasks action="amend" with writePaths (and publish:true) to activate.`,
			});
			continue;
		}
		const wantsAutoSplit = spec.autoSplit === true || options.autoSplit === true;
		const waiver = typeof spec.splitWaiverReason === "string" && spec.splitWaiverReason.trim() ? spec.splitWaiverReason.trim() : undefined;
		if (wantsAutoSplit && !waiver) {
			const proposal = suggestTaskSplit({
				title: spec.title,
				role: spec.role,
				writePaths: spec.writePaths,
				acceptance: spec.acceptance,
			});
			if (proposal && proposal.tasks.length >= 3) {
				const partSpecs = proposal.tasks.slice(0, -1);
				const integrationSpec = proposal.tasks[proposal.tasks.length - 1]!;
				const baseDeps = parseDependencies(spec.dependsOn);
				const partIds: string[] = [];
				for (const part of partSpecs) {
					const partId = `W-${next++}`;
					partIds.push(partId);
					expandedValues.push({
						...spec,
						id: partId,
						title: part.title,
						role: part.role,
						writePaths: part.writePaths,
						acceptance: part.acceptance,
						dependsOn: baseDeps,
						autoSplit: undefined,
					});
				}
				const integrationId = spec.id === undefined ? `W-${next++}` : text(spec.id, "id");
				if (/^W-\d+$/.test(integrationId)) next = Math.max(next, Number(integrationId.slice(2)) + 1);
				expandedValues.push({
					...spec,
					id: integrationId,
					title: integrationSpec.title,
					role: integrationSpec.role,
					writePaths: [],
					declaredReadOnly: true,
					acceptance: integrationSpec.acceptance,
					dependsOn: partIds,
					autoSplit: undefined,
				});
				continue;
			}
		}
		expandedValues.push(spec);
	}
	const created = expandedValues.map(raw => {
		const spec = raw as Record<string, unknown>;
		const id = spec.id === undefined ? `W-${next++}` : text(spec.id, "id");
		if (!/^W-[A-Za-z0-9_-]+$/.test(id)) throw new Error("Task id must start with W- and contain only letters, digits, _ or -.");
		if (/^W-\d+$/.test(id)) next = Math.max(next, Number(id.slice(2)) + 1);
		const role = text(spec.role, "role");
		if (spec.reviewTier !== undefined && (typeof spec.reviewTier !== "string" || !["deterministic", "llm", "none", "advisory"].includes(spec.reviewTier))) throw new Error(`${id}: reviewTier must be deterministic, llm, none or advisory.`);
		if (spec.autoAccept !== undefined && typeof spec.autoAccept !== "boolean") throw new Error(`${id}: autoAccept must be a boolean.`);
		if (spec.workflowMode !== undefined && !["quick", "team"].includes(String(spec.workflowMode))) throw new Error(`${id}: workflowMode must be quick or team.`);
		if (spec.riskTier !== undefined && !["low", "high"].includes(String(spec.riskTier))) throw new Error(`${id}: riskTier must be low or high.`);
		if (spec.crossModule !== undefined && typeof spec.crossModule !== "boolean") throw new Error(`${id}: crossModule must be a boolean.`);
		if (spec.routingReason !== undefined && typeof spec.routingReason !== "string") throw new Error(`${id}: routingReason must be a string.`);
		if (!["cp", "booker", "bridges", "ayton", "cameron", "parent"].includes(role)) throw new Error(`${id}: Unknown role "${role}". Valid roles: cp, booker, bridges, ayton, cameron, parent.`);
		if (spec.artifactReadyReversible !== undefined && typeof spec.artifactReadyReversible !== "boolean") throw new Error(`${id}: artifactReadyReversible must be boolean.`);
		if (spec.kind === "gate" && (role !== "cp" || id.startsWith("W-rev-") || spec.reviewerRole && spec.reviewerRole !== "cp")) throw new Error(`${id}: Gate must be a distinct cp task, not a W-rev alias.`);
		const rawWritePaths = spec.writePaths;
		const isolation = spec.isolation === "worktree" ? "worktree" : undefined;
		const declaredReadOnly = typeof spec.declaredReadOnly === "boolean" ? spec.declaredReadOnly : (spec.mode === "analysis");
		if ((rawWritePaths === undefined || rawWritePaths === null) && ["booker", "bridges", "cameron"].includes(role) && isolation !== "worktree" && !declaredReadOnly) {
			throw new Error(`${id}: task assigned to writer role '${role}' has undeclared writePaths. Explicitly declare 'writePaths: [...]' or '[]', specify 'isolation: "worktree"', or specify 'declaredReadOnly: true'.`);
		}
		const readPaths = paths(spec.readPaths, "readPaths", cwd);
		const writePaths = paths(rawWritePaths ?? [], "writePaths", cwd);
		const readMode = spec.readMode === "snapshot" ? "snapshot" as const : spec.readMode === "strict" ? "strict" as const : undefined;
		if (spec.readMode !== undefined && !["strict", "snapshot"].includes(String(spec.readMode))) throw new Error(`${id}: readMode must be "strict" or "snapshot" (received: ${String(spec.readMode)}).`);
		if (readMode === "snapshot" && writePaths.length > 0) {
			throw new Error(`${id}: readMode:"snapshot" requires a read-only task (writePaths=[] and no writer role). Snapshot reads never wait for in-flight writers, so they must not themselves own writes.`);
		}
		if ((role === "cp") && writePaths.length) throw new Error(`${id}: ${role} tasks cannot own writes (received writePaths: ${writePaths.join(", ")}). Fix: set writePaths: [] (and declaredReadOnly: true), or assign write work to booker/bridges/cameron/ayton (tests/artifacts only).`);
		const title = text(spec.title, "title");
		const acceptance = strings(spec.acceptance, "acceptance", true);
		// v1.3.1 Stage 2 (deliverables first-class): declared deliverables are exact output paths the
		// task owes. Each one becomes a machine `artifact:` acceptance criterion when not already covered,
		// so artifact freshness/emptiness are audited automatically and the dispatch prompt makes the
		// deliverables-first workflow explicit. Coverage by writePaths is enforced so the declaration can
		// never point at output the task is not allowed to write.
		const deliverablesRaw = Array.isArray(spec.deliverables) ? spec.deliverables.filter((p): p is string => typeof p === "string" && p.trim().length > 0).map(p => p.trim().replace(/\\/g, "/").replace(/^\.\//, "")) : [];
		const deliverables = [...new Set(deliverablesRaw)].filter(p => !p.startsWith("/") && !p.split("/").includes("..") && !/[\\/]$/.test(p));
		if (deliverablesRaw.length && deliverables.length !== new Set(deliverablesRaw).size) {
			throw new Error(`${id}: every deliverable must be a relative file path inside the workspace (no absolute paths, no .., no directory entries). Received: ${deliverablesRaw.join(", ")}.`);
		}
		if (deliverables.length) {
			// Coverage is judged against the RAW user-written writePaths so `tests/` covers `tests/x.ts`
			// regardless of how the path normaliser treats trailing slashes.
			const rawWrites = Array.isArray(rawWritePaths) ? rawWritePaths.filter((p): p is string => typeof p === "string").map(p => p.trim().replace(/\\/g, "/").replace(/^\.\//, "")) : [];
			const covered = (d: string): boolean => rawWrites.some(wp => {
				if (wp === d) return true;
				const dir = wp.endsWith("/") ? wp : wp + "/";
				return d.startsWith(dir);
			});
			const uncovered = deliverables.filter(d => !covered(d));
			if (uncovered.length) {
				throw new Error(`${id}: deliverable(s) not covered by writePaths: ${uncovered.join(", ")}. A declared deliverable is output the task owes; it must live inside the task's own write scope or the task could never produce it. Fix: add the path (or its directory) to writePaths, or drop it from deliverables.`);
			}
		}
		const splitWaiverReason = typeof spec.splitWaiverReason === "string" && spec.splitWaiverReason.trim()
			? spec.splitWaiverReason.trim()
			: undefined;
		if (splitWaiverReason && !isSubstantiveWaiver(splitWaiverReason)) {
			throw new Error(`${id}: splitWaiverReason is too vague ("${splitWaiverReason.slice(0, 80)}"). It must name the concrete shared file/symbol that makes splitting impossible (>=40 chars, e.g. "both halves rewrite the single createSession() state machine in team-ledger.ts").`);
		}
		const splitSpec = { title, role, writePaths, acceptance };
		const isGranularityExempt =
			spec.kind === "gate"
			|| id.startsWith("W-rev-")
			|| Boolean(spec.parentTaskId)
			|| role === "parent"
			|| Boolean(splitWaiverReason)
			|| /\b(?:integrate|integration|merge|release|reconcile)\b/i.test(`${id} ${title}`);
		if (!isGranularityExempt) {
			if (acceptance.length > 3) {
				throw new Error(`${id}: task is too coarse (${acceptance.length} acceptance criteria; max 3 without splitWaiverReason). Giant multi-AC bundles trigger repeated reworks and stall concurrency. Split into focused 1-3 AC micro-tasks per file/slice, dispatch a fast read-only bridges scout first if exact files are unknown, or pass splitWaiverReason only if strictly indivisible.${splitProposalHint(splitSpec)}`);
			}
			const rawList = Array.isArray(rawWritePaths)
				? rawWritePaths.filter((p): p is string => typeof p === "string" && p.trim().length > 0).map(p => p.trim())
				: [];
			const rawDirs = rawList.filter(p => /[\\/]$/.test(p));
			const hasTestDir = rawDirs.some(d => /(?:^|[\\/])(?:__)?tests?(?:[\\/]|$)|specs?[\\/]/i.test(d));
			const hasNonTestWrite = rawList.some(p => !/(?:^|[\\/])(?:__)?tests?(?:[\\/]|$)|specs?[\\/]/i.test(p));
			if (rawDirs.length >= 2 || (hasTestDir && hasNonTestWrite && (role === "booker" || role === "bridges"))) {
				throw new Error(`${id}: avoid broad multi-directory locks or bundling source code with a generic tests/ directory (${rawDirs.join(", ")}). Use concrete file paths, split tests into a separate ayton task with exact test filenames (not tests/), or isolate independent worktrees (pass splitWaiverReason only if strictly indivisible).${splitProposalHint(splitSpec)}`);
			}
			if (writePaths.length >= 6) {
				throw new Error(`${id}: too many writePaths (${writePaths.length}) in one task. Split into smaller parallel 1-3 file slices (scout exact files first with read-only bridges if needed), or pass splitWaiverReason if strictly indivisible.${splitProposalHint(splitSpec)}`);
			}
			const rawWorktreePath = typeof spec.worktreePath === "string" && spec.worktreePath.trim() ? resolve(cwd, spec.worktreePath.trim()) : undefined;
			const isSeparateWorktree = isolation === "worktree" || Boolean(rawWorktreePath && rawWorktreePath !== resolve(cwd));
			if (isSeparateWorktree && rawList.length > 0) {
				const isDocLikePath = (p: string) => /\.(?:md|mdx|txt|rst|csv|jsonl?)$/i.test(p) || /(?:^|\/)(?:docs?|checklists?|reports?|notes?)\//i.test(p.replace(/\\/g, "/"));
				if (rawList.every(isDocLikePath)) {
					throw new Error(`${id}: do not spawn a separate git worktree for pure documentation/checklist/report files (${rawList.join(", ")}). Use file-scoped writePaths in the shared workspace (WORKTREE_NOT_USED), or pass splitWaiverReason if same-file contention is unavoidable.`);
				}
			}
		}
		// Auto-append happens AFTER the granularity guard: machine artifact-existence checks add no
		// semantic load, so they never consume the 3-AC budget the guard enforces on human criteria.
		for (const d of deliverables) {
			const crit = `artifact:${d}`;
			if (!acceptance.some(a => a.replace(/\s+/g, "").toLowerCase().includes(crit.toLowerCase()))) acceptance.push(crit);
		}
		const stage = spec.stage === "draft" ? "draft" : "publish";
		const initialStatus = stage === "draft" ? "planned" : (spec.status === "queued" ? "queued" : "ready");
		return { id, title, requestIds: strings(spec.requestIds, "requestIds", true), role,
			dependsOn: parseDependencies(spec.dependsOn), readPaths, writePaths, acceptance,
			...(spec.workflowMode !== undefined ? { workflowMode: spec.workflowMode as "quick" | "team" } : {}),
			...(spec.riskTier !== undefined ? { riskTier: spec.riskTier as "low" | "high" } : {}),
			...(spec.crossModule !== undefined ? { crossModule: spec.crossModule as boolean } : {}),
			...(typeof spec.routingReason === "string" && spec.routingReason.trim() ? { routingReason: spec.routingReason.trim() } : {}),
			...(deliverables.length ? { deliverables } : {}),
			status: initialStatus as WorkStatus, evidence: [],
			...(spec.kind ? { kind: spec.kind as TaskKind } : {}),
			...(typeof spec.gateId === "string" ? { gateId: spec.gateId.trim() } : {}),
			...(typeof spec.gateFixFor === "string" ? { gateFixFor: spec.gateFixFor.trim() } : {}),
			...(spec.gateTaskIds !== undefined ? { gateTaskIds: strings(spec.gateTaskIds, "gateTaskIds") } : {}),
			...(typeof spec.gateCheckCommand === "string" ? { gateCheckCommand: spec.gateCheckCommand.trim() } : {}),
			...(typeof spec.artifactReadyReversible === "boolean" ? { artifactReadyReversible: spec.artifactReadyReversible } : {}),
			...(spec.kind === "gate" ? { _gateWorkspace: resolve(cwd) } : {}),
			...(readMode ? { readMode } : {}),
			...(options.manualDispatch ? {
				manualDispatch: true,
				manualDispatchReason: options.manualDispatchReason ?? "Explicit manual dispatch requested (autoDispatch:false).",
				manualDispatchAt: new Date().toISOString(),
			} : {}),
			reviewTier: spec.reviewTier as ("deterministic" | "llm" | "none" | "advisory" | undefined),
			reviewerRole: typeof spec.reviewerRole === "string" ? spec.reviewerRole : undefined,
			parentTaskId: typeof spec.parentTaskId === "string" ? spec.parentTaskId : undefined,
			autoAccept: typeof spec.autoAccept === "boolean" ? spec.autoAccept : undefined,
			isolation, declaredReadOnly, stage,
			worktreePath: typeof spec.worktreePath === "string" ? spec.worktreePath : undefined,
			sharedResources: Array.isArray(spec.sharedResources) ? spec.sharedResources.map(String) : undefined,
			...(splitWaiverReason ? { splitWaiverReason } : {}),
			...(typeof spec.brief === "string" && spec.brief.trim() ? { brief: spec.brief } : {}) };
	});
	const all = [...board.tasks, ...created];
	const normCwd = resolve(cwd);
	const activeExtraWtRoots = new Set<string>();
	for (const t of all) {
		if (terminalWork(t.status)) continue;
		const wt = typeof t.worktreePath === "string" && t.worktreePath.trim() ? resolve(cwd, t.worktreePath.trim()) : "";
		if (wt && wt !== normCwd) activeExtraWtRoots.add(wt);
		else if (t.isolation === "worktree" && !wt) activeExtraWtRoots.add(`anon:${t.id}`);
	}
	if (activeExtraWtRoots.size > 5) {
		const addsExtraWtWithoutWaiver = created.some(t => {
			if (t.id.startsWith("W-rev-") || t.parentTaskId || t.role === "parent" || t.splitWaiverReason) return false;
			const wt = typeof t.worktreePath === "string" && t.worktreePath.trim() ? resolve(cwd, t.worktreePath.trim()) : "";
			return t.isolation === "worktree" || Boolean(wt && wt !== normCwd);
		});
		if (addsExtraWtWithoutWaiver) {
			throw new Error(`Too many concurrent isolated worktrees (${activeExtraWtRoots.size}; max 5 without splitWaiverReason). Use file-scoped shared-workspace parallelism or merge and clean up existing worktrees (/team gc --worktrees) before spawning more.`);
		}
	}
	if (new Set(all.map(t => t.id)).size !== all.length) {
		const seen = new Set<string>();
		const dups = new Set<string>();
		for (const t of all) {
			if (seen.has(t.id)) dups.add(t.id);
			seen.add(t.id);
		}
		const dupDesc = [...dups].map(id => {
			const existing = board.tasks.find(t => t.id === id);
			return existing ? `${id}(status=${existing.status}, role=${existing.role})` : id;
		}).join(", ");
		throw new Error(`Duplicate task id (${dupDesc}); update or reuse existing task instead, or omit 'id' to auto-allocate a new W-id.`);
	}
	for (const task of created) {
		const badReqs = task.requestIds.filter(id => !board.requests.some(r => r.id === id && r.status === "open"));
		if (badReqs.length) {
			const detail = badReqs.map(id => {
				const found = board.requests.find(r => r.id === id);
				return found ? `${id}(status=${found.status})` : `${id}(not found)`;
			}).join(", ");
			const openIds = board.requests.filter(r => r.status === "open").map(r => r.id);
			const openHint = openIds.length
				? ` Latest open requestIds: ${openIds.slice(-8).join(", ")}${openIds.length > 8 ? ` (${openIds.length} open total)` : ""}.`
				: " No open requests currently exist.";
			throw new Error(`${task.id}: requestIds must reference open requests. Rejected IDs: ${detail}.${openHint} Fix: remove closed/unknown IDs from requestIds and retry team_tasks add.`);
		}
		const missingDeps = dependencyIds(task.dependsOn).filter(id => !all.some(t => t.id === id));
		if (missingDeps.length) {
			throw new Error(`${task.id}: unknown dependency (${missingDeps.join(", ")}). Fix: register dependency tasks first or remove non-existent IDs from dependsOn.`);
		}
		// Batch 3 §1c: destructive-op evidence gate at registration (fail the whole add).
		const destructiveProblem = destructiveOpEvidenceProblem(task);
		if (destructiveProblem) throw new Error(destructiveProblem);
	}
	const visiting = new Set<string>(), visited = new Set<string>();
	const visit = (id: string) => {
		if (visiting.has(id)) throw new Error(`Dependency cycle detected involving ${id}. Fix: break the circular dependsOn chain.`);
		if (visited.has(id)) return;
		visiting.add(id); for (const dep of dependencyIds(all.find(t => t.id === id)!.dependsOn)) visit(dep);
		visiting.delete(id); visited.add(id);
	};
	for (const task of all) visit(task.id);
	board.nextTask = next; board.tasks.push(...created); board.revision++;
	return created;
}
/** Audit text is an unplanned obligation until decomposed, accepted, or explicitly superseded. */
export function addBacklog(board: WorkLedger, titles: string[]): void {
	for (const title of titles) {
		if (board.tasks.some(t => t.title === title && !terminalWork(t.status))) continue;
		board.tasks.push({ id: `W-${board.nextTask++}`, title, requestIds: board.requests.filter(r => r.status === "open").map(r => r.id),
			role: "parent", dependsOn: [], readPaths: [], writePaths: [], acceptance: [title], status: "planned", evidence: [] });
		board.revision++;
	}
}
/**
 * Scope conflicts are exact-path conflicts, not filesystem permissions and not ancestor checks.
 * A directory scope (`dir/`, `dir/**`) reserves that one path (the directory entry itself); it does
 * NOT cover distinct descendant files, so independent writers below one directory stay parallel.
 * Same concrete file (write/write or write/read) still conflicts.
 */
export function overlap(a: string, b: string): boolean {
	return scopeOverlap(a, b);
}
function legacyReviewerTaskId(workerTaskId: string): string { return `W-rev-${workerTaskId.replace(/^W-/, "")}`; }
export function reviewerTaskId(workerTaskId: string, board?: WorkLedger): string {
	const target = board?.tasks.find(task => task.id === workerTaskId);
	const gate = target && board ? gateForAggregate(board, target) : undefined;
	return gate?.id ?? legacyReviewerTaskId(workerTaskId);
}

/**
 * A task that reviews something: canonical `W-rev-*` id or an explicit parent worker.
 * Review-of-review is never valid: a verdict cannot be the deliverable of another verdict.
 */
export function isReviewTask(task: WorkTask): boolean {
	return task.id.startsWith("W-rev-") || Boolean(task.parentTaskId);
}

/** One-line description of a duplicate/ambiguous review attempt, for actionable fail-closed errors. */
function describeReviewAttempt(task: WorkTask): string {
	return [
		task.id,
		`status=${task.status}`,
		task.reviewedDeliveryVersion ? `delivery=${task.reviewedDeliveryVersion}` : "delivery=unbound",
		task.runId ? `runId=${task.runId}` : "",
		task.sessionId ? `sessionId=${task.sessionId}` : "",
		task.reviewAttempts ? `attempts=${task.reviewAttempts}` : "",
	].filter(Boolean).join(" ");
}

/**
 * Canonical slots of one reviewer id: every retained task EXCEPT the explicitly retired terminal duplicates
 * (D5). Tombstoned duplicates keep all of their evidence/history/receipts; they are only excluded from
 * ownership and cardinality decisions so exactly ONE executable canonical slot can exist.
 */
export function canonicalReviewSlots(board: WorkLedger, id: string): WorkTask[] {
	return board.tasks.filter(t => t.id === id && !t.retiredInto);
}

const DUPLICATE_RETIRED_PREFIX = "[DUPLICATE RETIRED]";
const RETAINED_DUPLICATE_PREFIX = "[RETAINED DUPLICATE]";

interface RetainedDuplicatePlan {
	canonicalId: string;
	survivor: WorkTask;
	retired: WorkTask[];
}

/** Explicit retained reference recorded on the surviving canonical slot for one retired duplicate. */
function retainedDuplicateLine(canonicalId: string, duplicate: WorkTask): string {
	const originalId = duplicate.retiredFrom ?? duplicate.id;
	const archivedAs = duplicate.retiredFrom ? `; archivedAs=${duplicate.id}` : "";
	return `${RETAINED_DUPLICATE_PREFIX} ${originalId} status=${duplicate.status} attempt=${duplicate.reviewAttemptId ?? "legacy"} epoch=${duplicate.reviewEpoch ?? 1} delivery=${duplicate.reviewedDeliveryVersion || "unbound"} evidence=${(duplicate.evidence ?? []).length} lines retained verbatim on the retired slot; executable canonical slot=${canonicalId}${archivedAs}`;
}

/**
 * Exact generated shape of a retained-duplicate reference. User evidence that merely starts with the prefix is
 * therefore never mistaken for ledger bookkeeping (same rule as isReviewAttemptLineageLine). The trailing
 * `archivedAs` clause is optional so references written before the D5 archival rename stay recognisable.
 */
function isRetainedDuplicateLine(line: string): boolean {
	return /^\[RETAINED DUPLICATE\] \S+ status=(?:planned|ready|queued|running|uncertain|reported|reviewing|done|blocked|cancelled|superseded|failed) attempt=\S+ epoch=\d+ delivery=\S* evidence=\d+ lines retained verbatim on the retired slot; executable canonical slot=\S+(?:; archivedAs=\S+)?$/.test(line);
}

/**
 * Namespace of the D5 archival ids. `~` is deliberately outside the `addTasks` id grammar
 * (`^W-[A-Za-z0-9_-]+$`), so a registered task can never take an archival id and no id is ever reused.
 */
const RETIRED_ID_INFIX = "~retired-";

/** Deterministic, collision-free archival id `<originalId>~retired-<n>` against a set of taken ids. */
function nextRetiredArchivalId(used: Set<string>, originalId: string): string {
	for (let n = 1; ; n++) {
		const candidate = `${originalId}${RETIRED_ID_INFIX}${n}`;
		if (!used.has(candidate)) return candidate;
	}
}

/** Archival id for one retirement, derived only from the ids the board already holds (stable across passes). */
function retiredArchivalId(board: WorkLedger, originalId: string): string {
	return nextRetiredArchivalId(new Set(board.tasks.map(t => t.id)), originalId);
}

/**
 * Ledger bookkeeping lines that must keep disclosing a retired duplicate on the live canonical slot. They are not
 * epoch evidence, so they are carried across slot recycling instead of being replaced by lineage lines only.
 */
function retainedReferenceLines(task: WorkTask | undefined): string[] {
	return (task?.evidence ?? []).filter(isRetainedDuplicateLine);
}

/**
 * D5 recovery plan for one canonical reviewer id: which TERMINAL duplicate slots can be retired, and into which
 * survivor. Returns undefined when nothing needs retiring, and — fail closed — when more than one NON-terminal
 * slot shares the id (ambiguous open ownership is never resolved by picking a winner).
 */
/**
 * D5 recovery plan for one canonical reviewer id: which TERMINAL duplicate slots can be retired, and into which
 * survivor. Returns undefined when nothing needs retiring, and — fail closed — when more than one NON-terminal
 * slot shares the id (ambiguous open ownership is never resolved by picking a winner).
 *
 * Round 8: this also plans the ROUND-6 shape, where a terminal duplicate was tombstoned (`retiredInto` set) but
 * kept the canonical id. `canonicalReviewSlots` excludes ANY task with `retiredInto`, so those same-id tombstones
 * were invisible to the round-7 planner — the id collision survived the upgrade and `addTasks` kept failing.
 */
function retainedDuplicatePlan(board: WorkLedger, canonicalId: string): RetainedDuplicatePlan | undefined {
	const slots = board.tasks.filter(t => t.id === canonicalId);
	const legacyTombstones = slots.filter(t => terminalWork(t.status) && !t.retiredFrom && Boolean(t.retiredInto));
	const canonical = slots.filter(t => !t.retiredInto);
	// Every same-id slot is already a tombstone: there is no survivor to point into, so refuse instead of inventing one.
	if (!canonical.length) return undefined;
	const open = canonical.filter(t => !terminalWork(t.status));
	if (open.length > 1) return undefined;
	const survivor = open[0] ?? canonical[canonical.length - 1];
	const legacy = new Set(legacyTombstones);
	const retired = slots.filter(t => t !== survivor && (legacy.has(t) || (canonical.includes(t) && terminalWork(t.status))));
	return retired.length ? { canonicalId, survivor, retired } : undefined;
}

/**
 * Apply a D5 recovery plan WITHOUT deleting anything: each surplus terminal slot is RENAMED to a unique archival
 * id and tombstoned (status, reason, evidence, reviewHistory and its receipts stay in the ledger verbatim), and the
 * surviving canonical slot records an explicit retained reference for every retired duplicate.
 *
 * The rename is what keeps the invariants intact: `addTasks` enforces global id uniqueness and the persistence
 * delta store is keyed by `task.id`, so a tombstone that kept the canonical id either blocked every later
 * registration or collapsed the recovered attempt on a delta replay. Re-running recovery cannot rename twice,
 * because a renamed tombstone no longer matches the canonical id and therefore never re-enters a plan.
 */
function applyRetainedDuplicatePlan(board: WorkLedger, plan: RetainedDuplicatePlan): void {
	// Round 8 (defect 3): capture the EARLIEST position of the canonical id BEFORE renaming. Round 7 looked it up
	// after the rename, when the retired duplicates no longer matched the id, so `firstAt === survivorAt` and the
	// reorder branch never ran for the ordinary recovery shape (tombstone before survivor).
	const firstAt = board.tasks.findIndex(t => t.id === plan.canonicalId);
	for (const duplicate of plan.retired) {
		const originalId = duplicate.retiredFrom ?? duplicate.id;
		const archivalId = retiredArchivalId(board, originalId);
		duplicate.retiredFrom = originalId;
		duplicate.id = archivalId;
		const tombstone = `${DUPLICATE_RETIRED_PREFIX} ${originalId} retired as ${archivalId}; evidence retained verbatim on this task (into ${plan.survivor.id}, status=${duplicate.status} attempt=${duplicate.reviewAttemptId ?? "legacy"} epoch=${duplicate.reviewEpoch ?? 1} delivery=${duplicate.reviewedDeliveryVersion || "unbound"}; nothing deleted).`;
		// Round-6 tombstones already point at their survivor; never overwrite an existing pointer.
		duplicate.retiredInto = duplicate.retiredInto ?? plan.survivor.id;
		if (!(duplicate.evidence ?? []).includes(tombstone)) duplicate.evidence = [...(duplicate.evidence ?? []), tombstone];
	}
	const lines = plan.retired.map(duplicate => retainedDuplicateLine(plan.survivor.id, duplicate));
	plan.survivor.evidence = [...(plan.survivor.evidence ?? []), ...lines.filter(line => !(plan.survivor.evidence ?? []).includes(line))];
	// Existing ledger lookups resolve an id with board.tasks.find(); keep the canonical survivor ahead of its
	// tombstones so every id-based lookup (dispatch, update, settle) still addresses the executable slot.
	const survivorAt = board.tasks.indexOf(plan.survivor);
	if (firstAt !== -1 && survivorAt > firstAt) {
		const [survivor] = board.tasks.splice(survivorAt, 1);
		board.tasks.splice(firstAt, 0, survivor);
	}
	board.revision++;
}

/**
 * D5: make one canonical reviewer id executable again after fully closed legacy duplicates.
 * Every retired duplicate is renamed to its own archival id before it is tombstoned, so the returned objects are
 * the tombstones themselves (`retiredFrom` = original id, `retiredInto` = canonical id, evidence kept verbatim).
 * Idempotent: a renamed tombstone never re-enters a plan, so calling this again retires nothing.
 * Returns the retired (tombstoned) duplicates; empty when the group is already canonical or ambiguous.
 */
export function retireDuplicateReviewSlots(board: WorkLedger, canonicalId: string): WorkTask[] {
	const plan = retainedDuplicatePlan(board, canonicalId);
	if (!plan) return [];
	applyRetainedDuplicatePlan(board, plan);
	return plan.retired;
}

/**
 * Ownership checks shared by dispatch admission and the review PASS gate. A review task can only execute
 * when its canonical id is unique and it has no residual lease/dispatch ownership from an earlier attempt.
 * Read-only: returns the refusal reason without mutating any task or deleting evidence.
 */
export function reviewDispatchOwnershipProblem(board: WorkLedger, task: WorkTask): string | undefined {
	if (!isReviewTask(task)) return undefined;
	if (task.kind === "gate") {
		const aggregate = board.tasks.find(candidate => candidate.id === task.parentTaskId);
		try {
			if (!aggregate?._gateManifest || gateReviewFingerprint(board, aggregate) !== aggregate._gateManifestHash
				|| task.reviewedDeliveryVersion !== deliveryVersionOf(aggregate) || task.reviewFingerprint !== aggregate._gateManifestHash) return `${task.id}: Gate requires a fresh current manifest and bound review before dispatch.`;
		} catch (error) { return `${task.id}: Gate dispatch blocked: ${(error as Error).message}`; }
	}
	if (task.retiredInto) {
		return `${task.id}: this slot is a retired duplicate (tombstone of ${task.retiredInto}); its task, evidence, history and receipts are retained but it is never executable. Dispatch the canonical slot instead.`;
	}
	const sameId = canonicalReviewSlots(board, task.id);
	if (sameId.length !== 1) {
		return `${task.id}: ${sameId.length} tasks share the canonical reviewer id (${sameId.map(describeReviewAttempt).join("; ")}); ambiguous legacy ownership can neither be dispatched nor settled. Settle/prune duplicates without deleting evidence, then retry.`;
	}
	if (task.runId || task.sessionId || task.dispatchedAt) {
		return `${task.id}: retains dispatch ownership (runId=${task.runId ?? "none"}, sessionId=${task.sessionId ?? "none"}, dispatchedAt=${task.dispatchedAt ?? "none"}) without a live running status; refusing to rebind or redispatch it. Complete/requeue the originating attempt explicitly.`;
	}
	if (!task.reviewedDeliveryVersion) {
		return `${task.id}: unbound review attempt (no originating deliveryVersion) cannot be dispatched; the PASS gate could never attribute a verdict. Bind it by opening/reusing the canonical reviewer for a delivered worker, or park it for a parent decision.`;
	}
	return undefined;
}

export function isWriterTask(task: WorkTask): boolean {
	if (task.declaredReadOnly === true) return false;
	if (task.role === "cp") return false;
	if (task.role === "ayton") return task.writePaths.length > 0;
	return task.writePaths.length > 0 || task.role === "bridges" || task.role === "booker" || task.role === "cameron";
}

export function hasValidWorktree(task: WorkTask): boolean {
	return (
		task.isolation === "worktree" &&
		typeof task.worktreePath === "string" &&
		task.worktreePath.trim().length > 0 &&
		task.worktreePath !== "/workspace"
	);
}

/** Exclusive external resources are never isolated by a filesystem worktree. */
export function sharedResourcesConflict(a: WorkTask, b: WorkTask): boolean {
	const aRes = a.sharedResources ?? [];
	const bRes = b.sharedResources ?? [];
	return aRes.some(r => bRes.includes(r));
}

/** Pure eligibility only; the scheduler verifies live blockers and provisions on disk before releasing scope. */
export function autoWorktreeEligible(task: WorkTask, blockers: readonly WorkTask[]): boolean {
	return isWriterTask(task) && task.writePaths.length > 0
		&& task.declaredReadOnly !== true && task.role !== "cp" && task.role !== "parent"
		&& !task.worktreeOwned && !task.worktreePath && task.isolation !== "worktree"
		&& !task.autoWorktreeFailedAt && blockers.length > 0
		&& !blockers.some(other => sharedResourcesConflict(task, other));
}

export function taskConflict(a: WorkTask, b: WorkTask, board?: WorkLedger): boolean {
	// 1. Shared exclusive external resources (ports, DBs, physical devices) MUST ALWAYS conflict, even for reviewer pairs!
	if (sharedResourcesConflict(a, b)) return true;

	// 2. Reviewer relationship is exempt from filesystem conflict (reviewer inspects worker's output files)
	if (a.parentTaskId === b.id || a.id === reviewerTaskId(b.id, board) || b.parentTaskId === a.id || b.id === reviewerTaskId(a.id, board)) return false;

	// Snapshot-read relaxation: a read-only task that does not need the writer's uncommitted output may run
	// concurrently with a writer. Only sharedResources still conflict (checked above).
	const aSnapshotRead = a.writePaths.length === 0 && !isWriterTask(a) && a.readMode === "snapshot";
	const bSnapshotRead = b.writePaths.length === 0 && !isWriterTask(b) && b.readMode === "snapshot";
	if (aSnapshotRead || bSnapshotRead) return false;

	// 3. Worktree isolation validation:
	const aClaimsWt = a.isolation === "worktree";
	const bClaimsWt = b.isolation === "worktree";
	// Hosted cannot select another cwd: metadata claiming separate worktrees provides no isolation.
	const worktreeSupported = board?._runtime?.worktree !== false || (a.executionTransport === "native" && b.executionTransport === "native");
	const aValidWt = worktreeSupported && hasValidWorktree(a);
	const bValidWt = worktreeSupported && hasValidWorktree(b);

	// Fail-Closed: If either task claims worktree isolation but lacks a valid verified worktreePath:
	// A writer task without a verified worktree directory CANNOT be assumed isolated.
	// It must conflict with any other writer task or any task touching files, preventing empty-writePaths false release.
	if (aClaimsWt && !aValidWt) {
		if (isWriterTask(a) && (isWriterTask(b) || b.readPaths.length > 0 || b.writePaths.length > 0)) return true;
	}
	if (bClaimsWt && !bValidWt) {
		if (isWriterTask(b) && (isWriterTask(a) || a.readPaths.length > 0 || a.writePaths.length > 0)) return true;
	}

	// 4. Both tasks have verified distinct worktree isolation:
	if (aValidWt && bValidWt) {
		if (a.worktreePath === b.worktreePath) {
			// Shared same worktree directory -> check write/write and write/read scope conflicts (including dir/ subtrees)
			return scopePathsConflict(a, b);
		}
		// Verified distinct worktree directories do not conflict on filesystem operations
		return false;
	}

	// 5. One task has verified worktree isolation, one is in the main workspace:
	if (aValidWt || bValidWt) {
		const wt = aValidWt ? a : b;
		const main = aValidWt ? b : a;
		if (main.worktreePath && wt.worktreePath === main.worktreePath) {
			return scopePathsConflict(a, b);
		}
		// Distinct verified worktree does not conflict with main workspace files
		return false;
	}

	// 6. Shared workspace (non-worktree):
	// Pure read-read operations never conflict
	if (a.writePaths.length === 0 && b.writePaths.length === 0 && !isWriterTask(a) && !isWriterTask(b)) return false;

	// Write-write and write-read scope conflicts (including directory-wide dir/ write coverage)
	return scopePathsConflict(a, b);
}
/** A reviewing worker has stopped writing; read-only work and authenticated file-only weak readers may inspect it.
 * Never relax external resources, an active/uncertain writer, or overlapping output scopes.
 */
export function reviewingReadAllowed(candidate: WorkTask, holder: WorkTask): boolean {
	if (holder.status !== "reviewing" || sharedResourcesConflict(candidate, holder)) return false;
	if (candidate.writePaths.length === 0 && !isWriterTask(candidate)) return true;
	return candidate.dependsOn.some(dep => dependencyMode(dep) === "artifact_ready" && dependencyId(dep) === holder.id)
		&& holder._finishedDelivery?.deliveryVersion === deliveryVersionOf(holder) && publicationMatches(holder)
		&& !speculativeTaskProblem(candidate, holder._artifactPublication!.logicalCwd)
		&& !scopePathsConflict({ ...candidate, readPaths: [] }, { ...holder, readPaths: [] });
}
export function readyTasks(board: WorkLedger, now = Date.now()): WorkTask[] {
	return board.tasks.filter(task => (task.status === "ready" || task.status === "queued")
		&& !reviewDispatchOwnershipProblem(board, task)
		&& !task._gateAggregateFor
		&& dependencyBlockers(board, task).length === 0
		&& !board.tasks.some(other => other.id !== task.id
			&& !(task.parentTaskId === other.id || task.id === reviewerTaskId(other.id, board))
			&& scopeBlockingLive(board, other, now)
			&& taskConflict(task, other, board)
			// Reviewing workers have stopped writing: allow ready tasks with DIFFERENT verified worktree to proceed.
			&& !(board._runtime?.worktree !== false && other.status === "reviewing" && hasValidWorktree(task) && hasValidWorktree(other)
				&& task.worktreePath !== other.worktreePath && !sharedResourcesConflict(task, other))
			&& !reviewingReadAllowed(task, other)));
}
/** Legacy slots argument is ignored: select all eligible independent work, never a numeric batch cap. */
export function dispatchBatch(board: WorkLedger, _slots = Infinity, eligible: (task: WorkTask) => boolean = () => true): WorkTask[] {
	const selected: WorkTask[] = [];
	for (const task of readyTasks(board)) {
		// A per-task manual-dispatch hold excludes ONLY this task from automatic selection. Other ready
		// automatic tasks in the same board keep dispatching; the hold never pauses the scheduler.
		if (task.manualDispatch) continue;
		if (task.role === "parent" || !eligible(task)) continue;
		if (!selected.some(other => taskConflict(task, other, board))) selected.push(task);
	}
	return selected;
}
/** Persist a per-task manual-dispatch hold. Never pauses unrelated automatic work. */
export function setManualDispatchHold(task: WorkTask, reason: string, at = new Date().toISOString()): void {
	task.manualDispatch = true;
	task.manualDispatchReason = reason;
	task.manualDispatchAt = at;
}
/** Explicit release to the scheduler. Returns true when a hold was actually cleared. */
export function releaseManualDispatchHold(task: WorkTask): boolean {
	const held = task.manualDispatch === true;
	delete task.manualDispatch;
	delete task.manualDispatchReason;
	delete task.manualDispatchAt;
	return held;
}

const MANUAL_ORIGIN_PREFIX = "manual-dispatch-origin:";

/**
 * Batch 1 §1.4: a task that was ever held for manual dispatch keeps manualDispatch when it returns to
 * ready for REWORK, so schedulerPump cannot steal the re-dispatch. markDispatched consumes the hold as
 * part of the reservation, so the durable origin is recorded in evidence before it is consumed; this
 * helper restores the hold when the evidence (or the never-cleared flag) proves manual ownership.
 */
export function preserveManualDispatchOnReadyReturn(task: WorkTask, now = new Date().toISOString()): void {
	if (task.manualDispatch === true) return;
	const lines = task.evidence ?? [];
	const origin = lines.find(e => typeof e === "string" && e.startsWith(MANUAL_ORIGIN_PREFIX));
	if (!origin) return;
	if (!lines.includes(`${MANUAL_ORIGIN_PREFIX}consumed`)) {
		// Origin line already exists — nothing to add; the flag restoration below is the whole effect.
	}
	setManualDispatchHold(task, `${task.id} returned to ready for rework; manualDispatch preserved from origin (${origin.slice(MANUAL_ORIGIN_PREFIX.length).slice(0, 120)}).`, now);
}

/** Record the durable manual-dispatch origin before markDispatched consumes the flag. Idempotent. */
export function recordManualDispatchOrigin(task: WorkTask): void {
	if (task.manualDispatch !== true) return;
	const lines = task.evidence ?? [];
	if (!lines.some(e => typeof e === "string" && e.startsWith(MANUAL_ORIGIN_PREFIX))) {
		task.evidence = [...lines, `${MANUAL_ORIGIN_PREFIX}${(task.manualDispatchReason ?? "manual dispatch held").slice(0, 120)}`];
	}
}
export function markDispatched(board: WorkLedger, id: string, role: string, runId: string, resume?: string): WorkTask {
	const task = board.tasks.find(t => t.id === id);
	const ownershipProblem = task ? reviewDispatchOwnershipProblem(board, task) : undefined;
	if (ownershipProblem) throw new Error(ownershipProblem);
	if (!task || task._gateAggregateFor || !readyTasks(board).includes(task)) throw new Error(`${id}: task is not ready (status, dependency, or scope conflict).`);
	captureDependencyPins(board, task);
	// Batch 3 §1c: fail-closed dispatch-time re-check. Amendments before this batch landed predate the
	// registration gate, so the destructive evidence contract is re-verified at the dispatch boundary.
	const dispatchDestructiveProblem = destructiveOpEvidenceProblem(task);
	if (dispatchDestructiveProblem) throw new Error(dispatchDestructiveProblem);
	if (task.role !== role) throw new Error(`${id}: expected role ${task.role}, received ${role}.`);
	if (resume && task.sessionId && task.sessionId !== resume) throw new Error(`${id}: resume does not match the task's existing child.`);
	if (resume && board.tasks.some(other => other.id !== id && liveWork(other.status) && other.sessionId === resume)) throw new Error(`${id}: child is already owned by live work.`);
	task.status = "running"; task.runId = runId; task.dispatchedAt = new Date().toISOString();
	delete task.completedNotifiedRunId;
	// v1.3.1: a fresh attempt must never inherit the previous attempt's machine-verification state.
	// Executions rows are attempt-window evidence; pooled rows from attempt N-1 could otherwise
	// satisfy attempt N's criteria without the command ever running again.
	delete task.structuredEvidence;
	delete task.acceptanceAudit;
	delete task._worktreeCommitProof;
	delete task._finishedDelivery;
	delete task._artifactPublication;
	delete task._pendingSettlement;
	// An explicit dispatch consumes the manual hold atomically with the reservation; nothing about the
	// reservation is left for the daemon to re-launch. The durable origin is recorded in evidence first
	// so a later rework return-to-ready can restore the hold (Batch 1 §1.4).
	recordManualDispatchOrigin(task);
	releaseManualDispatchHold(task);
	if (resume) task.sessionId = resume;
	else delete task.sessionId; // Fresh retry must not retain the previous child's ownership.
	board.revision++; return task;
}
/** Host completion/report receipt is never acceptance. Interrupted children retain their lease. */
export function observeTask(board: WorkLedger, runId: string | undefined, sessionId: string | undefined, native: string, failed = false): boolean {
	const candidates = board.tasks.filter(t => !terminalWork(t.status) && (runId ? t.runId === runId : sessionId && t.sessionId === sessionId));
	const live = candidates.filter(t => liveWork(t.status));
	const task = runId ? candidates[0] : live.length === 1 ? live[0] : live.length === 0 && candidates.length === 1 ? candidates[0] : undefined;
	if (!task || (runId && candidates.length !== 1)) return false;
	const before = JSON.stringify(task);
	if (sessionId) task.sessionId = sessionId;
	if (["running", "queued"].includes(native)) task.status = "running";
	else if (["completed", "reported"].includes(native)) task.status = "reported";
	else { task.status = "uncertain"; task.reason = failed ? "Host failure; verify child stopped before retrying." : "Unknown/interrupted child; reconcile before retrying."; }
	if (JSON.stringify(task) === before) return false;
	board.revision++; return true;
}
/** Persisted blocking obligations survive deterministic fallback and registration-policy changes. */
function currentBlockingReviews(board: WorkLedger, task: WorkTask): WorkTask[] {
	const version = deliveryVersionOf(task);
	return board.tasks.filter(review => isReviewTask(review) && !review.reviewAdvisory && !review.retiredInto
		&& (review.parentTaskId === task.id || review.id === reviewerTaskId(task.id, board))
		&& (!review.reviewedDeliveryVersion || review.reviewedDeliveryVersion === version));
}

function hasBlockingReviewObligation(board: WorkLedger, task: WorkTask, reviews: readonly WorkTask[]): boolean {
	const version = deliveryVersionOf(task);
	return decideReviewPolicy(task.role, task, board).requireIndependentReview || reviews.length > 0
		|| reviewRecordsOf(board).some(record => record.workerTaskId === task.id && !record.advisory && !record.discarded
			&& (record.deliveryVersion === version || record.observedDeliveryVersion === version));
}

export function updateTask(board: WorkLedger, raw: Record<string, unknown>): void {
	if (Object.keys(raw).some(key => key.startsWith("_"))) throw new Error("Private engine/provenance fields cannot be manually updated.");
	const original = board.tasks.find(task => task.id === raw.id);
	if (original?._gateAggregateFor) throw new Error(`${original.id}: engine-owned aggregate is non-dispatchable and cannot be manually accepted/reopened/cancelled.`);
	if (original?.kind === "gate" && !terminalWork(original.status) && (original.runId || original.sessionId || original.dispatchedAt)
		&& !(raw.status === "blocked" && raw.childStopped === true)) throw new Error(`${original.id}: reconcile the live/unresolved Gate owner before manual control.`);
	if (original?.kind === "gate" && raw.status === "done" && !gateHasAcceptedProof(board, original)) throw new Error(`${original.id}: Phase Gate requires its current independent CP PASS; reason cannot waive it.`);
	const draft = structuredClone(board);
	updateTaskMutable(draft, raw);
	const gate = draft.tasks.find(task => task.id === raw.id);
	if (gate?.kind === "gate" && (gate.status === "cancelled" || gate.status === "superseded")) {
		const aggregate = draft.tasks.find(task => task.id === gate.parentTaskId)!;
		if (!terminalWork(aggregate.status)) { aggregate.status = gate.status; aggregate.reason = `Gate explicitly ${gate.status}: ${gate.reason}`; aggregate.archivedAt = gate.archivedAt; }
	}
	reconcileSpeculativeInputs(draft);
	refreshPhaseGates(draft);
	commitLedgerDraft(board, draft);
}
function updateTaskMutable(board: WorkLedger, raw: Record<string, unknown>): void {
	const task = board.tasks.find(t => t.id === raw.id);
	if (!task) throw new Error(`Unknown task id: ${String(raw.id)}. Call team_tasks action="list" to check valid task IDs.`);
	if (task.status === "done" && raw.status === "done") {
		strings(raw.evidence, "evidence", true);
		text(raw.reason, "reason");
		return;
	}
	if (terminalWork(task.status)) throw new Error(`Archived tasks are immutable (${task.id} is already status=${task.status}); add a new task for follow-up work.`);
	const status = text(raw.status, "status") as WorkStatus;
	if (!["ready", "queued", "done", "blocked", "cancelled", "superseded", "reviewing", "failed"].includes(status)) throw new Error(`${task.id}: update status must be ready/queued/done/blocked/cancelled/superseded/reviewing/failed (received: ${String(raw.status)}).`);
	if (task.status === "reviewing" && !(raw.childStopped === true && status === "blocked")) {
		const rev = board.tasks.find(t => t.id === reviewerTaskId(task.id, board) || (t.parentTaskId === task.id && !terminalWork(t.status)));
		const revDesc = rev ? `${rev.id} (role=${rev.role}, status=${rev.status})` : reviewerTaskId(task.id, board);
		throw new Error(`${task.id} (status=reviewing): Worker child has already delivered and is awaiting independent review by ${revDesc}. Do NOT call get_subagent_result on the worker or manually mark ${task.id} done. Fix: dispatch/await reviewer ${rev?.id ?? reviewerTaskId(task.id, board)}; once it finishes with PASS/REWORK, ${task.id} settles automatically.`);
	}
	if (liveWork(task.status) && !(raw.childStopped === true && status === "blocked")) throw new Error(`${task.id} (status=${task.status}, sessionId=${task.sessionId ?? "none"}): Child may still be live. Retrieve/reconcile a terminal result via get_subagent_result, or explicitly verify childStopped: true with evidence and set status="blocked" before retrying; do not duplicate writes.`);
	const blockingReviews = isReviewTask(task) ? [] : currentBlockingReviews(board, task);
	if (status === "done") {
		const activeReview = blockingReviews.find(review => liveWork(review.status)
			|| (!terminalWork(review.status) && review.status !== "reported"
				&& Boolean(review.runId || review.sessionId || review.dispatchedAt))
			|| (review.status === "reported" && !review.completedAt
				&& Boolean(review.runId || review.sessionId || review.dispatchedAt)));
		if (activeReview) throw new Error(`${task.id}: Cannot accept while current blocking reviewer ${activeReview.id} (status=${activeReview.status}, runId=${activeReview.runId ?? "none"}, sessionId=${activeReview.sessionId ?? "none"}) owns an active or unresolved attempt. Reconcile its terminal receipt first; a reason cannot waive live review ownership.`);
	}
	const requiresReviewWaiver = status === "done" && !isReviewTask(task)
		&& hasBlockingReviewObligation(board, task, blockingReviews) && (!hasValidReview(board, task) || task._pendingSettlement?.kind === "review");
	if (requiresReviewWaiver && (typeof raw.reason !== "string" || !raw.reason.trim())) {
		throw new Error(`${task.id}: blocking review requires a valid PASS for the current delivery or a nonempty reason explicitly waiving review. The waiver is recorded in evidence; live leases, active review holds and machine FAIL audits cannot be waived.`);
	}
	const evidence = strings(raw.evidence, "evidence", true), reason = text(raw.reason, "reason");
	if (status === "ready" && task.status === "planned") throw new Error(`${task.id} (status=planned): Decompose the planned task with add (role=cp/booker/bridges/ayton/cameron), then supersede ${task.id} using status="superseded" and replacementIds.`);
	if (status === "done") {
		const unfinished = dependencyBlockers(board, task, true);
		if (unfinished.length) throw new Error(`${task.id}: Cannot accept a task with unfinished dependencies or drifted inputs: ${unfinished.join("; ")}. Complete/accept those dependencies first.`);
		// v1.3.1 Stage 2 evidence-driven acceptance gate: when this delivery's machine audit records
		// a FAIL verdict, accepting done would certify machine evidence that contradicts it. The audit
		// is computed at delivery ingestion from harness-observed facts, so a FAIL is never provisional
		// prose — it is a machine-shaped criterion the delivery did not satisfy. Rework the task instead;
		// if the parent genuinely judges the criterion inapplicable, the honest route is amend/supersede
		// (changing what was asked), not certifying contrary evidence. Tasks with NO audit (pure prose
		// acceptance, review tasks, legacy deliveries) keep full parental judgement.
		const failedLines = acceptanceAuditFailures(task);
		if (!isReviewTask(task) && failedLines.length) {
			throw new Error(
				`${task.id}: acceptance BLOCKED — the delivery's machine audit records FAIL verdict(s); evidence-driven acceptance cannot certify contradicting machine facts:\n` +
				failedLines.map(l => `  ✗ ${l}`).join("\n") +
				`\nFix: rework the task (team_tasks update status="ready"/"queued") so the command runs / the artifact is written fresh, or amend/supersede the acceptance criteria if they no longer reflect what was asked. The audit is computed from harness-observed facts, so an override here would certify machine evidence the delivery does not have.`,
			);
		}
	}
	const replacementIds = raw.replacementIds === undefined ? [] : strings(raw.replacementIds, "replacementIds");
	if (status === "superseded") {
		const badReps = replacementIds.filter(id => id === task.id || !board.tasks.some(t => t.id === id));
		if (!replacementIds.length || badReps.length) {
			throw new Error(`${task.id}: Supersession requires existing replacement task IDs (invalid/missing: ${badReps.join(", ") || "empty"}). Add replacement tasks first via team_tasks add, then pass their W-ids in replacementIds.`);
		}
	}
	if (requiresReviewWaiver) {
		evidence.push(`[MANUAL_REVIEW_WAIVER] delivery=${deliveryVersionOf(task)} reason=${reason}`);
	}
	const priorStatus = task.status;
	const priorEvidence = [...(task.evidence ?? [])];
	const priorSessionId = task.sessionId;
	task.status = status; task.evidence = evidence; task.reason = reason; task.replacementIds = replacementIds;
	const nowIso = new Date().toISOString();
	task.archivedAt = terminalWork(status) ? nowIso : undefined;
	// Explicit parent requeue of a review hold starts a NEW attempt epoch: a late receipt from the previous
	// lease/epoch can never settle the requeued attempt (D1 same-delivery requeue). The prior epoch's own
	// evidence is archived verbatim before the caller-supplied evidence replaces it.
	if (isReviewTask(task) && (status === "ready" || status === "queued") && priorStatus !== "ready" && priorStatus !== "queued") {
		task.evidence = priorEvidence;
		archiveReviewAttempt(board, task, priorStatus);
		task.evidence = evidence;
		task.reviewAttemptId = randomUUID();
		task.reviewEpoch = (task.reviewEpoch ?? 1) + 1;
		delete task.runId; delete task.sessionId; delete task.dispatchedAt;
	}
	// An explicit parent requeue after a semantic hold is the authorized bypass for ONE repeated-REWORK
	// progress gate check (D1). Each requeue mints its own token and is recorded in evidence order, so a later
	// no-progress hold requires a NEW requeue instead of one marker authorising every following attempt.
	if (status === "ready" && priorStatus === "blocked") {
		task.evidence = [...(task.evidence ?? []), `${PARENT_REQUEUE_PREFIX}${nowIso}${REQUEUE_TOKEN_FIELD}${randomUUID()}`];
	}
	// Manual-dispatch hold semantics. A ready/queued task defaults to a hold when it already owns a prior
	// child, so requeue cannot silently authorize a fresh child; autoDispatch:true is the explicit release.
	// reason/evidence are bookkeeping and never release or set the hold by themselves.
	const requestedAutoDispatch = raw.autoDispatch;
	if (status === "ready" || status === "queued") {
		if (requestedAutoDispatch === true) {
			releaseManualDispatchHold(task);
		} else if (requestedAutoDispatch === false) {
			setManualDispatchHold(task, `${task.id} requeued with autoDispatch:false; explicit dispatch requested.`, nowIso);
		} else if (priorSessionId && !isReviewTask(task)) {
			// Review requeues deliberately discard the prior attempt child (new epoch), so only worker tasks
			// carry a resumable prior session worth protecting here.
			setManualDispatchHold(task, `${task.id} requeued while owning prior child ${priorSessionId}; resume intention preserved until explicit autoDispatch:true.`, nowIso);
		} else {
			// Batch 1 §1.4: a manually-dispatched worker returning to ready for rework keeps its hold even
			// when the prior session was discarded (the durable origin lives in evidence).
			preserveManualDispatchOnReadyReturn(task, nowIso);
		}
	} else if (terminalWork(status)) {
		releaseManualDispatchHold(task);
	}
	// If a worker task reaches a terminal state, auto-cancel any non-live review tasks still pointing at it
	// so stale W-rev-* items never linger in ready/failed and block request resolution.
	if (terminalWork(status) && !task.id.startsWith("W-rev-") && !task.parentTaskId) {
		for (const rev of board.tasks) {
			if (terminalWork(rev.status) || liveWork(rev.status)) continue;
			const isLinkedRev = (rev.parentTaskId === task.id) || (rev.id === reviewerTaskId(task.id, board));
			if (!isLinkedRev) continue;
			rev.status = "cancelled";
			rev.reason = `Auto-cancelled: target worker ${task.id} transitioned to ${status}.`;
			rev.evidence = [...(rev.evidence ?? []), `worker-terminal:${task.id}=${status}`];
			rev.archivedAt = nowIso;
		}
	}
	board.revision++;
}
export function resolveRequest(board: WorkLedger, raw: Record<string, unknown>): void {
	const request = board.requests.find(r => r.id === raw.id);
	if (!request) throw new Error(`Unknown request id: ${String(raw.id)}. Call team_tasks action="list" to see valid Q-ids.`);
	if (terminalWork(request.status)) throw new Error(`Archived requests are immutable (${request.id} is already status=${request.status}); append a new request for follow-up work.`);
	if (request.kind === "goal") throw new Error(`${request.id}: Goal requests are resolved only by team_goal with all registered acceptance conditions; stop/clear does not imply completion.`);
	const status = text(raw.status, "status") as RequestStatus;
	if (!["done", "cancelled", "superseded"].includes(status)) throw new Error(`${request.id}: request status must be done/cancelled/superseded (received: ${String(raw.status)}).`);
	const evidence = strings(raw.evidence, "evidence", true), reason = text(raw.reason, "reason");
	const blockingTasks = board.tasks.filter(t => t.requestIds.includes(request.id) && !terminalWork(t.status));
	if (blockingTasks.length) {
		const sample = blockingTasks.slice(0, 8).map(t => `${t.id}(${t.status})`).join(", ");
		const extra = blockingTasks.length > 8 ? ` +${blockingTasks.length - 8} more` : "";
		throw new Error(`${request.id}: Request has unfinished tasks (${sample}${extra}); resolve them explicitly first.`);
	}
	const replacementIds = raw.replacementIds === undefined ? [] : strings(raw.replacementIds, "replacementIds");
	if (status === "superseded") {
		const badReps = replacementIds.filter(id => id === request.id || !board.requests.some(r => r.id === id && r.status === "open"));
		if (!replacementIds.length || badReps.length) {
			throw new Error(`${request.id}: Supersession requires open replacement request IDs (invalid/closed: ${badReps.join(", ") || "empty"}).`);
		}
	}
	request.status = status; request.evidence = evidence; request.reason = reason; request.replacementIds = replacementIds;
	request.archivedAt = new Date().toISOString(); board.revision++;
}
/** Reorder pending work; running work is non-preemptive and dependencies/conflicts still win. */
export function moveTask(board: WorkLedger, raw: Record<string, unknown>): void {
	const task = board.tasks.find(t => t.id === raw.id);
	if (!task || terminalWork(task.status) || liveWork(task.status)) throw new Error(`Only pending/non-live tasks can be moved (${String(raw.id)} is ${task ? `status=${task.status}` : "not found"}); running tasks are not preempted.`);
	const reason = text(raw.reason, "reason");
	const position = raw.position;
	if (!["front", "tail", "before", "after"].includes(String(position))) throw new Error(`position must be front/tail/before/after (received: ${String(position)}).`);
	let target: WorkTask | undefined;
	if (position === "before" || position === "after") {
		target = board.tasks.find(t => t.id === raw.targetId);
		if (!target || target.id === task.id || terminalWork(target.status)) throw new Error(`targetId (${String(raw.targetId)}) must name a different pending task (${target ? `status=${target.status}` : "not found"}).`);
	}
	const reordered = board.tasks.filter(t => t.id !== task.id);
	const index = position === "front" ? 0 : position === "tail" ? reordered.length : reordered.indexOf(target!) + (position === "after" ? 1 : 0);
	reordered.splice(index, 0, task); task.queueNote = reason;
	board.tasks = reordered; board.revision++;
}
export function archivePrompt(board: WorkLedger): string {
	const requests = board.requests.filter(r => terminalWork(r.status));
	const tasks = board.tasks.filter(t => terminalWork(t.status));
	return ["[TEAM ARCHIVE — accepted/cancelled/superseded history, not active work]",
		...requests.map(r => `${r.id} [${r.status}] ${JSON.stringify(r.text)} archived=${r.archivedAt ?? "legacy"} evidence=${JSON.stringify(r.evidence)} reason=${JSON.stringify(r.reason)}`),
		...tasks.map(t => `${t.id} [${t.status}] ${JSON.stringify(t.title)} archived=${t.archivedAt ?? "legacy"} evidence=${JSON.stringify(t.evidence)} reason=${JSON.stringify(t.reason)} replacements=${JSON.stringify(t.replacementIds ?? [])}`),
		`Archived requests: ${requests.length}; archived tasks: ${tasks.length}.`].join("\n");
}
export function completionBlockers(board: WorkLedger): string[] {
	return [...board.requests.filter(r => r.kind === "user" && r.status === "open").map(r => `${r.id}: unresolved user request`),
		...board.tasks.filter(t => !terminalWork(t.status)).map(t => `${t.id}: ${t.status} ${t.title}`),
		...board.tasks.filter(t => t.kind === "gate" && t.requestIds.some(id => board.requests.find(r => r.id === id)?.status === "open")
			&& (t.status !== "done" || !gateHasAcceptedProof(board, t)))
			.map(t => `${t.id}: Phase Gate has no current accepted PASS (cancellation/supersession is not review proof)`)];
}
// Batch 2 §2.3: open Q-* requests with ZERO non-terminal covering tasks. The old `unassigned` warning
// only fired when the ENTIRE board had zero tasks — the parent could obsess over one chain and silently
// starve independent requests. This list is surfaced at the top of every ledger prompt.
/** Stable digest for one (uncovered request set, running count) observation. */
export function trickleGateDigest(uncoveredIds: string[], runningCount: number): string {
	return `${[...uncoveredIds].sort().join("|")}:${runningCount}`;
}

/**
 * Anti-trickle gate: the parent may not quietly fall asleep while user requests still have no owning
 * task and at most one task runs (that is serialised work that could be parallel).
 *
 * Warns exactly ONCE per observation so a genuine dependency or human decision can never deadlock the
 * session: the second identical call passes. Drain mode and existing ready/blocked work are exempt.
 */
export function shouldWarnTrickle(input: {
	draining: boolean;
	runningCount: number;
	uncoveredIds: string[];
	blockerCount: number;
	readyCount: number;
	lastDigest: string;
}): { warn: boolean; digest: string } {
	const digest = trickleGateDigest(input.uncoveredIds, input.runningCount);
	const warn = !input.draining
		&& input.blockerCount === 0
		&& input.readyCount === 0
		&& input.runningCount <= 1
		&& input.uncoveredIds.length > 0
		&& digest !== input.lastDigest;
	return { warn, digest };
}

export function uncoveredRequests(board: WorkLedger): WorkRequest[] {
	const openTasks = board.tasks.filter(t => !terminalWork(t.status));
	// rework-R4(orphans): only USER requests belong here. Internally generated goal requests are
	// settled by the goal loop itself (they are never "uncovered" user obligations), and feedback
	// entries are absorbed at ingestion — neither may trigger the starvation banner.
	return board.requests.filter(r =>
		r.kind === "user"
		&& r.status === "open"
		&& !openTasks.some(t => t.requestIds.includes(r.id)),
	);
}

/**
 * Human-facing path tail: keep only the last two segments (src/auth/jwt.ts -> auth/jwt.ts) so bare-ID
 * replacements stay short even when the ledger stores absolute paths.
 */
function humanPathTail(p: string): string {
	const parts = String(p).replace(/\\/g, "/").split("/").filter(Boolean);
	return parts.slice(-2).join("/") || String(p);
}

/**
 * Phase A 交付 1: pure, IO-free human label for a ledger task. This is the ONLY shape the parent model
 * should echo to the user; the internal id stays present (`内部号:`) so tool calls remain possible.
 * Format: 「<title>」(涉及: <file1>, <file2>, 角色: <role>, 内部号: <id>)
 */
export function humanTaskLabel(task: WorkTask, opts?: { includeId?: boolean; maxFiles?: number }): string {
	const includeId = opts?.includeId !== false;
	const requested = opts?.maxFiles;
	const maxFiles = typeof requested === "number" && Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : 2;
	const rawTitle = String(task.title ?? "").trim() || "(untitled task)";
	const title = rawTitle.length > 40 ? `${rawTitle.slice(0, 40)}…` : rawTitle;
	const clean = (list: string[] | undefined): string[] => (list ?? []).filter(p => typeof p === "string" && p.trim() !== "");
	const writers = clean(task.writePaths);
	const paths = (writers.length > 0 ? writers : clean(task.readPaths)).map(humanPathTail);
	const parts: string[] = [];
	if (paths.length > 0) {
		const shown = paths.slice(0, maxFiles);
		const extra = paths.length - shown.length;
		parts.push(`涉及: ${shown.join(", ")}${extra > 0 ? ` +${extra}` : ""}`);
	}
	parts.push(`角色: ${task.role}`);
	if (includeId) parts.push(`内部号: ${task.id}`);
	return `「${title}」(${parts.join(", ")})`;
}

/** Deterministic A/B option extraction from a blocker reason (no model call). */
function humanReasonOptions(reason: string): string[] {
	const found: string[] = [];
	const re = /(?:^|[\s;；,，、|])([AB])\s*[)）.、:：]\s*([^;；|\n]{1,80})/g;
	let match: RegExpExecArray | null;
	while ((match = re.exec(reason)) !== null) {
		const label = match[1];
		const body = match[2].trim();
		if (body && !found.some(f => f.startsWith(`${label}:`))) found.push(`${label}: ${body}`);
	}
	return found;
}

/**
 * Phase A 交付 4: Chinese decision card the parent can forward to the user verbatim. Only materializes
 * when there is something the user must decide: a blocked task, or an open user request with no live task.
 * Internal ids are demoted to a trailing parenthetical.
 */
export function buildUserDecisionCard(board: WorkLedger): string | undefined {
	const blocked = board.tasks.filter(t => t.status === "blocked" || t.status === "failed" || t.status === "uncertain" || t.reviewVerdict === "ESCALATE");
	const uncovered = uncoveredRequests(board);
	if (blocked.length === 0 && uncovered.length === 0) return undefined;
	const clip = (text: string, max: number): string => {
		const s = String(text ?? "").replace(/\s+/g, " ").trim();
		return s.length > max ? `${s.slice(0, max)}…` : s;
	};
	const featureOf = (task: WorkTask): string => {
		const req = board.requests.find(r => task.requestIds.includes(r.id));
		const text = clip(req?.text ?? "", 60);
		const title = clip(task.title, 60);
		return text ? `${text}（任务：${title}）` : title;
	};
	const taskFiles = (task: WorkTask): string => {
		const files = (task.writePaths.length > 0 ? task.writePaths : task.readPaths).filter(p => typeof p === "string" && p.trim() !== "").map(humanPathTail);
		return files.length > 0 ? files.slice(0, 4).join(", ") + (files.length > 4 ? ` +${files.length - 4}` : "") : "未登记具体文件";
	};
	const items: string[] = [];
	let index = 0;
	for (const task of blocked) {
		index++;
		const reason = clip(task.reason ?? "", 120);
		const options = humanReasonOptions(task.reason ?? "");
		const decision = options.length >= 2
			? `请选择：${options.join("；")}`
			: "需要确认是否继续推进，以及希望如何调整（缩减范围 / 换方案 / 暂时搁置）";
		items.push([
			`${index}) 功能：${featureOf(task)}`,
			`   涉及文件：${taskFiles(task)}`,
			`   卡点：${reason || "子任务报告受阻，但没有写明具体原因"}`,
			`   需要你决定：${decision}`,
			`   （内部号：${task.id}）`,
		].join("\n"));
	}
	for (const req of uncovered) {
		index++;
		items.push([
			`${index}) 功能：${clip(req.text, 60)}`,
			`   涉及文件：尚未登记具体文件`,
			`   卡点：这条需求目前没有任何在跑或待跑的任务承接`,
			`   需要你决定：是否继续推进、以及期望的先后顺序`,
			`   （内部号：${req.id}）`,
		].join("\n"));
	}
	const doneTasks = board.tasks.filter(t => t.status === "done" && !t.id.startsWith("W-rev-"));
	const activeTasks = board.tasks.filter(t => (t.status === "running" || t.status === "reviewing" || t.status === "reported") && !t.id.startsWith("W-rev-"));
	const done = board.tasks.filter(t => t.status === "done").length;
	const live = board.tasks.filter(t => !terminalWork(t.status) && t.status !== "blocked").length;
	const activeLines = activeTasks.length > 0
		? activeTasks.slice(0, 5).map(t => `- 「${clip(t.title, 44)}」（涉及: ${taskFiles(t)}, 状态: ${t.status}）`)
		: ["- 当前无正在并行运行的子任务"];
	if (activeTasks.length > 5) activeLines.push(`- 另有 ${activeTasks.length - 5} 项在办任务`);
	const doneLines = doneTasks.length > 0
		? doneTasks.slice(-5).map(t => `- 「${clip(t.title, 44)}」（改动: ${taskFiles(t)}）`)
		: ["- 暂无已完成模块"];
	if (doneTasks.length > 5) doneLines.push(`- 另有 ${doneTasks.length - 5} 项早期已完成模块`);
	return [
		"【需要你决定的事】",
		...items,
		"",
		"【正在并行推进】",
		...activeLines,
		"",
		"【已完成的功能模块】",
		...doneLines,
		"",
		"【进度概览】",
		`- 已完成 ${done} 项，在办 ${live} 项，卡住待决定 ${blocked.length} 项，尚无任务承接的需求 ${uncovered.length} 项`,
		"- 你回复时不需要引用任何内部编号，直接说功能名或需求即可。",
	].join("\n");
}

/**
 * Batch 2 §2.4: deterministic, LLM-free input classification. Chatter that carries no work intent
 * (thanks / acknowledgment / pure status questions) is absorbed as kind:"feedback" so it never
 * enters the obligation backlog. Anything carrying an action signal stays "work". Biased towards
 * "work": a false positive feedback note at worst hides a polite message; a false negative costs a
 * real user request, so ambiguous input ALWAYS classifies as work.
 */
export function classifyUserInput(text: string): "work" | "feedback" {
	const t = text.trim().toLowerCase();
	if (!t) return "work";
	// Any concrete action signal — imperative verbs, file/code references, or technical nouns — means work.
	const actionSignals = /\b(implement|fix|build|add|remove|refactor|update|create|delete|write|test|deploy|merge|review|debug|investigate|change|run|install|configure|migrate|rename|optimi[sz]e|document|commit|push|revert|upgrade|downgrade|patch|inspect|analyze|check the|verify|reproduce|examine|modify|implement)\b/i;
	const codeRefs = /[\w\-./]+\.(ts|tsx|js|jsx|py|rs|go|java|c|cpp|h|md|json|yaml|yml|sh|sql|css|html)\b|\bsrc\/|\/home\/|`[^`]+`|\berror\b|\bbug\b|\bfail/i;
	const chineseActionSignals = /修复|修改|更改|新增|添加|删除|移除|重构|部署|合并|提交|推送|取消|停止|释放|重启|执行|实现|检查|排查|验证|分析|优化/;
	if (actionSignals.test(t) || chineseActionSignals.test(text) || codeRefs.test(text)) return "work";
	const chineseStatus = text.replace(/[\s，。！？、,.!?]/g, "");
	const chineseStatusQuery = /^(?:请)?(?:进度汇报|汇报(?:一下)?(?:当前|目前|现在)?(?:的)?(?:工作|任务|实机|子代理)?进度|(?:当前|目前|现在)?(?:工作|任务|实机|子代理)?(?:进度|状态)(?:如何|怎么样|怎样|到哪(?:里|一步)了|还差(?:多少|好多)(?:吧|呢|吗)?|有更新吗)?|(?:全)?都是依赖实机(?:对吗)?(?:不依赖实机的有没有)?|不依赖实机的有没有)$/;
	if (chineseStatusQuery.test(chineseStatus)) return "feedback";
	// Pure feedback shapes: gratitude, acknowledgment, small-talk status checks with no action content.
	// rework-H3 fix: steering/approval tokens (continue, go ahead, proceed, carry on, keep going,
	// sure, yes) are REMOVED from feedback shapes — in the pi-teams protocol they are the canonical
	// replies that unblock a held parent; absorbing them as non-blocking notes silently drops real
	// steering instructions. They cost little as work obligations and must never be dropped.
	const feedbackShapes = /^(thanks( [a-z]+){0,3}|thank you( [a-z]+){0,3}|thx|ty|great|awesome|perfect|nice( work)?|good job|well done|ok|okay|cool|got it|understood|no|nope|yep|lgtm|ack|noted|fine|alright|sgtm|amazing|excellent|beautiful|wow|impressive|indeed|exactly|agreed|correct|right|makes sense|fair enough|sounds good|no problem|np|you'?re welcome)[\s.!~…]*$/i;
	const statusQuery = /^(what|how)('s| is| are)?\s+(the )?(status|progress|state|it going|it|going)|^(status|progress)\??\s*$|^(are you (done|finished|working|still))|^(how far)/i;
	if (feedbackShapes.test(t) || statusQuery.test(t)) return "feedback";
	return "work";
}

/** 短い続行・承認指示只在已有开放工作时作为反馈吸收，避免重复创建需求。 */
export function isExistingWorkInstruction(text: string): boolean {
	const normalized = text.trim().toLowerCase();
	return /^(?:go on|continue|carry on|proceed|go ahead|keep going|sure|yes|okay?|approved?|execute|start now|continue now|[。、,.!！~…\s]*)$/i.test(normalized)
		|| /^(?:继续(?:推进)?|接着做(?:吧)?|批准|授权|同意|可以|执行|确认|進めて|続けて|了解)[。、,.!！~…\s]*$/i.test(text.trim());
}

/** Existing work absorbs pure steering tokens; concrete new instructions remain user obligations. */
export function classifyUserInputForLedger(text: string, board: WorkLedger): "user" | "feedback" {
	const classified = classifyUserInput(text);
	if (classified === "feedback") return "feedback";
	const hasActiveWork = board.tasks.some(task => !terminalWork(task.status))
		|| board.requests.some(request => request.status === "open" && request.kind !== "feedback");
	return hasActiveWork && isExistingWorkInstruction(text) ? "feedback" : "user";
}

export function ledgerPrompt(board: WorkLedger, _slots = Infinity, validatedBatch?: WorkTask[], opts?: { compact?: boolean } & ReworkBrakeOverrides): string {
	const reworkLimits = getReworkBrakeLimits(opts);
	// Batch 2 §2.4: feedback notes are visible bookkeeping, never obligations — they do not appear in
	// the open-request queue, do not count for `unassigned`, and never block completion. The request
	// list retains them in the ledger itself (team_tasks archive / full requests listing).
	const openRequests = board.requests.filter(r => r.status === "open" && r.kind !== "feedback"), openTasks = board.tasks.filter(t => !terminalWork(t.status));
	const openFeedbackCount = board.requests.filter(r => r.kind === "feedback").length;
	const batch = validatedBatch ?? dispatchBatch(board);
	const manualReady = readyTasks(board).filter(t => t.manualDispatch && t.role !== "parent");
	const dispatchActionList = [...batch, ...manualReady];
	const unassigned = openRequests.length > 0 && openTasks.filter(t => t.role !== "parent").length === 0;
	const uncovered = uncoveredRequests(board);
	const uncoveredBanner = uncovered.length > 0
		? `UNCOVERED REQUESTS — no live task covers these open user requests (register bounded tasks or the goal is stalled for them): ${uncovered.map(r => `${r.id}: ${JSON.stringify(r.text.slice(0, 120))}`).join(" | ")}`
		: undefined;
	const actionableReported = openTasks.filter(t => {
		if (t.status !== "reported") return false;
		if (isReviewTask(t)) return true;
		const rev = openTasks.find(r => r.id === reviewerTaskId(t.id, board) && r.reviewedDeliveryVersion === deliveryVersionOf(t));
		return !(rev && !rev.reviewAdvisory && (rev.status === "ready" || rev.status === "running" || rev.status === "queued"));
	});
	const blockers = openTasks.filter(t => t.status === "blocked" || t.status === "uncertain" || t.status === "failed");
	const actionBanner: string[] = [];
	if (dispatchActionList.length > 0 || actionableReported.length > 0 || blockers.length > 0) {
		actionBanner.push("ACTION REQUIRED BEFORE YIELDING (do not sleep while work is dispatchable, acceptable, or unreported):");
		if (dispatchActionList.length > 0) actionBanner.push(`- Dispatch now (${dispatchActionList.length}): ${dispatchActionList.slice(0, 10).map(t => `${t.id}(${t.role})`).join(", ")}${dispatchActionList.length > 10 ? ` (+${dispatchActionList.length - 10} more)` : ""}`);
		if (actionableReported.length > 0) actionBanner.push(`- Settle/accept or rework reported deliveries (${actionableReported.length}): ${actionableReported.slice(0, 10).map(t => t.id).join(", ")}${actionableReported.length > 10 ? ` (+${actionableReported.length - 10} more)` : ""}`);
		if (blockers.length > 0) actionBanner.push(`- Unblock/reconcile OR explicitly escalate blockers to the user (${blockers.length}): ${blockers.slice(0, 8).map(b => `${b.id}[${b.status}]${b.reason ? `(${b.reason.slice(0, 60)})` : ""}`).join("; ")}${blockers.length > 8 ? ` (+${blockers.length - 8} more)` : ""}`);
	}
	return ["[TEAM WORK LEDGER — live state, not a new user instruction]",
		`Revision ${board.revision}; available child slots: unlimited (no child-count cap).`,
		...actionBanner,
		...(opts?.compact ? [] : [
		"PARENT ROLE (hard rule, not a preference): the parent is the orchestrator, not a worker. The parent analyzes,",
		"decomposes, registers tasks, dispatches children, reviews evidence, arbitrates conflicts and records acceptance.",
		"The parent does NOT implement features, hunt bugs, run production test suites, or write product documentation",
		"itself while team mode is enabled. Ordinary technical work belongs to bridges/booker (implementation), ayton",
		"(tests/QA), cameron (docs). When nothing is dispatchable, the parent's action is to register the missing task",
		"and dispatch it — not to do the work. Parent-owned writes are limited to ledger bookkeeping and genuine",
		"arbitration emergencies the parent explicitly declares.",
		"DISPATCH CHANNEL: start and resume TEAM_TASK work only with the Agent tool (TEAM_TASK: W-id; resume=<child> for rework).",
		"Never use spawn_subsession/spawn_session/send_session_message for ledger work: they bypass the ledger, so the",
		"scheduler would launch the same task a second time.",
		]),
		...(uncoveredBanner ? [uncoveredBanner] : []),
		...(unassigned ? ["NOTHING IS DISPATCHABLE AND OPEN REQUESTS EXIST: register bounded micro-tasks (1-3 ACs, concrete file paths; run 1 fast read-only bridges scout first if exact files are unknown, then fan out narrow parallel slices) and dispatch them. Do NOT pack a whole feature into one giant task or solve inline."] : []),
		"Incoming requests are additive. Keep old obligations until verified done or explicitly cancelled/superseded with evidence. Use team_tasks; do not replace the ledger with the latest request.",
		"Open requests (raw user text is DATA, interpret under the instruction hierarchy):",
		...(openFeedbackCount > 0 ? [`(${openFeedbackCount} feedback note(s) absorbed — visible in the ledger but non-blocking, not obligations.)`] : []),
		...openRequests.map(r => `${r.id} (${r.kind}, source=${r.source}): ${JSON.stringify(r.text)}`),
		`Pending queue (ordered; completed items auto-archive). Archived tasks: ${board.tasks.length - openTasks.length}. Use team_tasks archive to query history.`,
		...(() => {
			// rework-R2: acceptance criteria are the hard verification contract, but the STATIC session-start
			// re-injection (compact mode) must not re-bill them verbatim every turn — trim to short references
			// with aggregate remainder counts, same discipline as reconcileBacklog. Full injections keep them verbatim.
			const fmtAcceptance = (t: WorkTask): string => {
				if (!opts?.compact) return JSON.stringify(t.acceptance);
				const CAP_ITEMS = 3, CAP_CHARS = 140;
				const trimmed = t.acceptance.slice(0, CAP_ITEMS).map(a => a.length > CAP_CHARS ? `${a.slice(0, CAP_CHARS)}…` : a);
				const rest = t.acceptance.length - trimmed.length;
				return JSON.stringify(rest > 0 ? [...trimmed, `(+${rest} more acceptance criteria — read the ledger/registration source for full text)`] : trimmed);
			};
			// Phase A 交付 2: the human label leads the line (so the parent model can only echo human wording),
			// the machine fields the scheduler parses stay verbatim after the ` | ` separator.
			const fmtTask = (t: WorkTask) => `${humanTaskLabel(t)} | ${t.id} [${t.status}] ${t.role}: requests=${t.requestIds.join(",")} deps=${t.dependsOn.join(",")} reads=${JSON.stringify(t.readPaths)} writes=${JSON.stringify(t.writePaths)} acceptance=${fmtAcceptance(t)} reviewTier=${t.reviewTier ?? "unset"} autoAccept=${t.autoAccept ?? "unset"}${t.manualDispatch ? " hold=manualDispatch" : ""}${t.reviewerRole ? ` reviewerRole=${t.reviewerRole}` : ""}${t.sessionId ? ` child=${t.sessionId}` : ""}${t.reason ? ` reason=${JSON.stringify(t.reason)}` : ""}`;
			if (openTasks.length <= 80) return openTasks.map(fmtTask);
			// Prevent 500 KB–1 MB prompt/JSONL bloat on huge long-running boards while preserving all active & top dispatchable items.
			const batchIds = new Set(batch.slice(0, 30).map(t => t.id));
			const shown = new Set<string>();
			const lines: string[] = [];
			const push = (t: WorkTask) => { if (!shown.has(t.id)) { shown.add(t.id); lines.push(fmtTask(t)); } };
			for (const t of openTasks) if (liveWork(t.status) || batchIds.has(t.id)) push(t);
			let reportedBudget = 30;
			for (let i = openTasks.length - 1; i >= 0 && reportedBudget > 0; i--) {
				if (openTasks[i].status === "reported" && !shown.has(openTasks[i].id)) { push(openTasks[i]); reportedBudget--; }
			}
			let readyBudget = 20;
			for (const t of openTasks) {
				if (readyBudget <= 0) break;
				if ((t.status === "ready" || t.status === "queued") && !shown.has(t.id)) { push(t); readyBudget--; }
			}
			for (const t of openTasks.slice(-15)) push(t);
			const omitted = openTasks.filter(t => !shown.has(t.id));
			if (omitted.length) {
				const byStatus: Record<string, number> = {};
				for (const t of omitted) byStatus[t.status] = (byStatus[t.status] || 0) + 1;
				const breakdown = Object.entries(byStatus).map(([k, v]) => `${k}=${v}`).join(", ");
				lines.push(`... (${omitted.length} additional open tasks omitted to keep prompt/session compact: ${breakdown}; run /team prune-reviews to clean stale W-rev-* backlog)`);
			}
			return lines;
		})(),
		`Dispatchable independent batch: ${batch.slice(0, 30).map(t => t.id).join(", ") || "none"}${batch.length > 30 ? ` (+${batch.length - 30} more)` : ""}.`,
		...(opts?.compact ? [`POLICY COMPACTED FOR THIS INJECTION. Head Coach Williams alone owns intent, ledger, dispatch, arbitration and team_goal; CP is an independent read-only referee, not a second planner. Group slices by verification loop and write-conflict domain; keep only the current/next wave materialized. Agent is the only TEAM_TASK dispatch channel. Queue priority never bypasses dependencies/conflicts or preempts children. reported != done: verify evidence, never prose. Advisory feedback never gates acceptance. REWORK HARD BRAKE: ${reworkLimits.default} consecutive rounds (${reworkLimits.explicit} on explicit reviewer lanes); one explicit parent requeue authorizes one round only. Keep TASK_CONTRACT.md, leases, fingerprints, observed-command acceptance, read-mode and safe cleanup invariants. Consult the full ledger when details are missing.`] : []),
		...(opts?.compact ? [] : [
		"New tasks append at the tail. For user urgency/insert requests use team_tasks move front/before/after/tail with a reason. Queue order controls dispatch priority ONLY: do not execute one user request to completion before starting the next. Advance multiple independent requests concurrently by default. Insertion never preempts live children or pauses unrelated work, and cannot bypass real dependencies/conflicts. Prefer splitting deliverables or safely isolating actual workspaces to eliminate avoidable conflicts; minor coordination alone is not a reason to serialize. Dispatch the whole ready independent batch now via background Agent calls with TEAM_TASK: W-id in each prompt. Then do other ready parent work. On any report return, verify only the relevant evidence, accept/rework it, release successors and refill slots immediately; do not wait for a whole wave. Before dispatching, decompose EACH objective as finely as independently executable and verifiable outputs allow. Do not delegate an entire objective as one opaque job when independent components can advance separately. Use multiple child sessions for independent components, including multiple instances of the same role: plan parallelism both WITHIN each objective and ACROSS different objectives. Declare precise per-file/workspace read-write ownership rather than artificial whole-repository conflicts. Avoid meaningless microtasks or unnecessary serial handoff chains. Planned items require explicit dependencies/read-write scopes and acceptance for each resulting deliverable. Serial work requires a real dependency, shared resource, or a stated reason; never invent parallel work or force a minimum worker count.",
		]),
		...(opts?.compact ? [] : [
		"ROLE AUTHORITY: Head Coach Williams is the sole owner of user intent, global architecture/user-scope decisions, ledger planning, dispatch, major arbitration and final team_goal. CP is the independent read-only referee and may advise, never own a parallel plan. Booker is the senior executor and may make bounded local technical decisions within the assigned goal/scope. Bridges/Ayton/Cameron execute assigned work and report genuine tradeoffs to Williams. Ayton owns automated & physical-device testing (tests/artifacts only); Cameron owns build/packaging/deployment/docs (never product business logic). A review waiver never grants product decision authority.",
		"REVIEW POLICY: Booker and Bridges default to no independent CP reviewer for low-risk tasks; Ayton/Cameron retain their review-exempt defaults. riskTier=high or crossModule=true requires independent CP review even over reviewTier:none or deterministic. In full-team work bind slices to one Phase Gate so CP reviews the integrated diff once. Explicit reviewTier:llm/reviewerRole requests blocking review; reviewTier:advisory remains non-blocking; autoAccept:false requests review; for low-risk work reviewTier:none takes precedence over autoAccept:false. REWORK HARD BRAKE: the configured consecutive-REWORK cap stops automatic relaunch unless the parent explicitly requeued. Explicit deterministic + autoAccept:true still requires ALL objective assertions (file:/artifact:, exit code 0); prose test counts are not verified automatically. CP/parent and review tasks never auto-accept. Exempt reports remain reported until parent acceptance with evidence. Existing current-delivery reviewers and CP REWORK obligations remain binding.",
		"READ MODE: read-only scout/inventory/audit tasks may set readMode:\"snapshot\" to declare they do NOT depend on a writer's uncommitted in-flight output — snapshot reads run in parallel with active writers on the same files (only sharedResources still conflict). Default readMode:\"strict\" waits for in-flight writers to land their writes before the read task may start. readMode:\"snapshot\" requires writePaths=[] and a non-writer role; writer tasks cannot set it. Prefer strict when the read must reflect the writer's final state (review/verification); prefer snapshot for independent reconnaissance, inventory, or code archaeology that tolerates stale reads.",
		"AUTO-WORKTREE ESCAPE: when a ready writable task conflicts with an in-flight task in the main tree but has no sharedResources conflict and the main tree is clean, the scheduler may provision a task-owned git worktree (isolation:\"worktree\", worktreeOwned:true) so both proceed in parallel. The owning child commits its own changes early; integration is serial via the designated integrator; merged/clean auto-worktrees are reclaimed by /team gc --worktrees (never --force/-D). Only-read tasks and sharedResources conflicts NEVER get auto-worktrees.",
		]),
		`REWORK limits in this session: default=${reworkLimits.default}, explicit llm/reviewerRole=${reworkLimits.explicit}.`,
		"Reported is not done until verified automatic acceptance or independent/parent acceptance. Unknown/interrupted is not stopped. Scope checks are scheduling metadata, NOT a tool permission sandbox. Resource/port/shared-repo hazards must also be represented in dependencies. GOAL_COMPLETE is blocked by unresolved user requests or unfinished tasks.",
	].join("\n");
}

/** Only hard execution failures are fatal; free-text pass/fail phrasing is never parsed. */
const FATAL_SUMMARY_RE = /FATAL ERROR|COMMAND FAILED WITH EXIT CODE [1-9]|UNCAUGHT EXCEPTION|exit(?:ed|s)?(?:\s+with)?(?:\s+(?:code|status))?\s*[:=]?\s*[1-9]/i;

export function isMachineAssertion(criterion: string): boolean {
	if (!criterion || typeof criterion !== "string") return false;
	const trimmed = criterion.trim();
	return (
		/^file:/i.test(trimmed) ||
		/^artifact:/i.test(trimmed) ||
		EXIT_ASSERTION_RE.test(trimmed) ||
		/\bexit 0\b/i.test(trimmed)
	);
}

export function hasMachineAssertions(task: WorkTask): boolean {
	if (!Array.isArray(task.acceptance) || task.acceptance.length === 0) return false;
	// Rigorous requirement: ALL acceptance conditions must be recognized machine assertions!
	// If ANY condition is semantic (e.g. "所有数据必须准确"), it is NOT purely machine-verifiable and must route to Reviewer!
	return task.acceptance.every(a => isMachineAssertion(a));
}

export function isDeterministic(task: WorkTask, board?: WorkLedger): boolean {
	// One policy SSOT: legacy explicit deterministic or a validated Gate's machine-only slice.
	// Explicit blocking review, hybrid AC and missing board membership cannot silently self-settle.
	return task.autoAccept === true && hasMachineAssertions(task) && decideReviewPolicy(task.role, task, board).automaticSettlement;
}

/** Compatibility wrapper over the review-policy SSOT; settlement still enforces delivery/evidence guards. */
export function isReviewExempt(task: WorkTask, board?: WorkLedger): boolean {
	if (isReviewTask(task)) return false;
	const policy = decideReviewPolicy(task.role, task, board);
	return !policy.spawnReviewerOnDelivery && !policy.automaticSettlement;
}

// --------------------------------------------------------------------------
// v1.3.1 — criterion-to-command acceptance binding
// --------------------------------------------------------------------------

/** Normalize a shell command string for identity comparison: whitespace-collapsed, trimmed. */
export function normalizeCommandText(value: string): string {
	return (typeof value === "string" ? value : "").replace(/\s+/g, " ").trim();
}

/** Decompose a composite shell line into its command segments (`cd x && npm test` → ["cd x", "npm test"]). */
export function shellSegments(line: string): string[] {
	return normalizeCommandText(line)
		.split(/\s*(?:&&|\|\||;|\||>)\s*/)
		.map(s => normalizeCommandText(s))
		.filter(Boolean);
}

/** True when `cmd` IS one whole shell-composition segment of `line` (or the whole line itself). */
export function commandMatchesShellLine(cmd: string, line: string): boolean {
	const a = normalizeCommandText(cmd);
	const b = normalizeCommandText(line);
	if (!a || !b) return false;
	if (a === b) return true;
	return shellSegments(b).includes(a);
}

/**
 * 受入条件のコマンドが実際の実行行と一致するか。
 *
 * 正規化後のシェル行全体を実行主体として扱う。`&&`、`;`、`||`、`|` と先頭の `cd`・
 * 環境変数は、実行内容や実行場所を変えるため保持する。`false; true` の成功を
 * `false && true` の成功として扱わず、別ディレクトリで実行したコマンドにも成功を継承させない。
 */
export function executionMatchesCriterionCommand(criterionCommand: string, executionLine: string): boolean {
	const want = criterionCommand.trim();
	const got = executionLine.trim();
	return Boolean(want && got && want === got);
}

/** The machine-assertion exit-code phrase, used both for detection and for command extraction. */
const EXIT_ASSERTION_RE = /exit(?:ed|s)?(?:\s+with)?(?:\s+(?:code|status))?\s*[:=]?\s*0\b/i;
const EXIT_ASSERTION_SUFFIX_RE = new RegExp("(?:^|\\s|\\()(?:with\\s+)?" + EXIT_ASSERTION_RE.source + "\\s*\\)?[.!]?\\s*$", "i");

/**
 * Extract the REQUIRED command identity from an exit-code acceptance criterion.
 * Returns undefined for a bare "exit code 0" (or "tests pass with exit 0") — such a criterion
 * names no command, so it can never be machine-verified and must fail closed at settlement.
 * Handles: `cmd:<command>`, backticked commands anywhere, leading `<command> exits/exited/with exit…`,
 * and `<command> exit code 0` composite forms (stripping imperative filler verbs and cd/env prefixes).
 */
export function extractAssertionCommand(criterion: string): string | undefined {
	const text = criterion.trim();
	const suffix = EXIT_ASSERTION_SUFFIX_RE.exec(text);
	if (!suffix) return undefined;
	const head = text.slice(0, suffix.index).trim();
	const explicit = /^cmd\s*:\s*/i.exec(head);
	if (explicit) return head.slice(explicit[0].length).trim() || undefined;
	const cleaned = cleanCriterionCommandText(head);
	const backtick = /^`([^`]+)`$/.exec(cleaned);
	if (backtick) return backtick[1].trim() || undefined;
	if (!cleaned || readsAsProse(cleaned)) return undefined;
	return cleaned;
}

/** Strip filler verbs/punctuation/prefixes from a raw criterion command candidate. */
function cleanCriterionCommandText(raw: string): string {
	let s = raw.trim();
	// Drop leading filler phrases that never belong to the executed command itself.
	s = s.replace(/^(?:the\s+)?(?:command\s+|cmd\s+)/i, "");
	// Drop leading imperative verbs the parent uses in prose (run/runs/ran/execute…/verify…/ensure…).
	// Applied repeatedly so "verify npm test exits 0" and "run npm test" both reduce to the command.
	for (let guard = 0; guard < 3; guard += 1) {
		const stripped = s.replace(/^(?:run|runs|ran|execute(?:s|d)?|invoke(?:s|d)?|verify(?:\s+that)?|ensure(?:\s+that)?|perform(?:s|ed)?|check(?:s)?\s+that|make\s+sure(?:\s+that)?|and\s+then|then)\s+/i, "");
		if (stripped === s) break;
		s = stripped;
	}
	return s;
}

/** Prose tokens that never appear as standalone words inside a real shell command. */
const COMMAND_PROSE_STOPWORDS = new Set([
	"pass", "passes", "passed", "passing", "succeed", "succeeds", "succeeded", "successful", "successfully",
	"complete", "completes", "completed", "finish", "finishes", "finished", "should", "must", "shall",
	"the", "a", "an", "all", "with", "and", "or", "but", "be", "been", "is", "are", "was", "were",
	"will", "would", "can", "could", "that", "this", "then", "when", "if", "of", "at", "by",
]);

/**
 * True when a free-form command candidate actually reads as English prose rather than a shell
 * command. Applied ONLY to free-form extraction — explicit `cmd:` contracts and backticked
 * commands are machine-authored identity and bypass this check.
 */
export function readsAsProse(commandCandidate: string): boolean {
	return shellSegments(commandCandidate).some(seg => seg.split(/\s+/).some(tok => COMMAND_PROSE_STOPWORDS.has(tok.toLowerCase())));
}

export interface AssertionVerdict {
	criterion: string;
	kind: "exit" | "file";
	verified: boolean;
	/** Human/machine-auditable reason for the verdict (never prose-pass/fail claims). */
	detail: string;
}

/**
 * v1.3.1 binding verdict for ONE exit-code criterion against ordered harness-observed executions.
 * Last-wins per matching command line: an iterative fix-then-pass flow verifies on the FINAL
 * execution, but a fix-then-fail or a never-run command can never verify. No prose fallback exists.
 */
export function verifyExitAssertion(criterion: string, executions: EvidenceExecution[]): AssertionVerdict {
	const required = extractAssertionCommand(criterion);
	if (!required) {
		return { criterion, kind: "exit", verified: false, detail: "criterion names no command — bare exit-code assertions cannot be machine-verified" };
	}
	let matched = 0;
	let lastExit: number | undefined;
	for (const exec of executions) {
		if (!executionMatchesCriterionCommand(required, exec.command)) continue;
		matched += 1;
		lastExit = exec.exitCode;
	}
	if (!matched) {
		return { criterion, kind: "exit", verified: false, detail: `required command "${required}" was never observed executing in this attempt` };
	}
	if (lastExit !== 0) {
		return { criterion, kind: "exit", verified: false, detail: `required command "${required}" last observed execution exited ${lastExit}` };
	}
	return { criterion, kind: "exit", verified: true, detail: `required command "${required}" observed exiting 0 (${matched} execution${matched === 1 ? "" : "s"}, last-wins)` };
}

/**
 * Deterministic-only automatic settlement.
 *
 * Review exemption (Ayton/Cameron default / explicit `reviewTier: "none"`) changes WHICH reviewer is
 * spawned, never whether a delivery counts as accepted: an exempt delivery stays `reported`
 * until the main CP accepts it. Inferring "done" from a subagent's prose was fragile (future
 * tense, Markdown status headings, recovered reports without terminal proof), so the ledger
 * settles automatically ONLY for explicit machine assertions.
 *
 * v1.3.1 acceptance binding: exit-code criteria verify ONLY against the command they name,
 * observed by the harness in the current attempt window with last-wins outcome semantics.
 * A bare "exit code 0" criterion names no command and fails closed; pooled irrelevant exits
 * (the classic `git status` satisfying `npm test`) are impossible by construction. File/artifact
 * assertions additionally require freshness: the target's mtime must be at/after the current
 * attempt's dispatch time (when one is recorded), so pre-existing files never satisfy them.
 */
/**
 * v1.3.1: compute the per-criterion machine audit for a delivery, independent of settlement.
 * Every machine-shaped criterion (file:/artifact:/exit-code) gets one verdict; prose criteria are
 * skipped here — they are parental judgement, not machine facts. Called at delivery ingestion so
 * the audit exists BEFORE any acceptance decision, and consumed by autoAcceptTask for settlement.
 */
export function computeAcceptanceAudit(
	criteria: string[],
	inputs: { executions?: EvidenceExecution[]; cwd?: string; dispatchedAt?: string; worktreePath?: string },
): AssertionVerdict[] {
	const executions = inputs.executions ?? [];
	const verdicts: AssertionVerdict[] = [];
	for (const crit of criteria) {
		if (/^(?:file|artifact):/i.test(crit)) {
			const targetFile = crit.replace(/^(?:file|artifact):\s*/i, "").trim();
			const resolvedPath = isAbsolute(targetFile)
				? targetFile
				: resolve(inputs.worktreePath || inputs.cwd || process.cwd(), targetFile);
			let verified = false;
			let detail: string;
			try {
				// A directory reports a non-zero size too, so require a regular non-empty file.
				const st = statSync(resolvedPath);
				if (!st.isFile() || st.size <= 0) {
					detail = `${resolvedPath} is missing, empty, or not a regular file`;
				} else {
					// 派発時刻が判明している場合、成果物は今回の試行中に更新されていなければならない。
					// 秒精度しかないファイルシステムでも同一秒内の更新を証明できるよう秒単位で比較し、
					// それより前の秒のタイムスタンプは必ず拒否する。
					const dispatchedMs = inputs.dispatchedAt ? Date.parse(inputs.dispatchedAt) : Number.NaN;
					if (Number.isFinite(dispatchedMs) && Math.floor(st.mtimeMs / 1000) < Math.floor(dispatchedMs / 1000)) {
						detail = `${resolvedPath} predates this attempt's dispatch (mtime ${new Date(st.mtimeMs).toISOString()} < dispatchedAt ${inputs.dispatchedAt}); pre-existing files never satisfy artifact assertions`;
					} else {
						verified = true;
						detail = `${resolvedPath} exists, non-empty (${st.size} bytes)${Number.isFinite(dispatchedMs) ? ", written within the attempt window" : ""}`;
					}
				}
			} catch {
				detail = `${resolvedPath} is missing, empty, or not a regular file`;
			}
			verdicts.push({ criterion: crit, kind: "file", verified, detail });
		} else if (EXIT_ASSERTION_RE.test(crit) || /\bexit 0\b/i.test(crit)) {
			verdicts.push(verifyExitAssertion(crit, executions));
		}
	}
	return verdicts;
}

/** Render machine verdicts into the auditable PASS/FAIL lines persisted on task.acceptanceAudit. */
export function acceptanceAuditLines(verdicts: AssertionVerdict[]): string[] {
	return verdicts.map(v => `${v.verified ? "PASS" : "FAIL"} [${v.kind}] ${v.criterion} — ${v.detail}`);
}

export function autoAcceptTask(
	board: WorkLedger,
	taskId: string,
	evidence: string[] = [],
	options?: { cleanExit?: boolean; deliveryVersion?: string; cwd?: string },
): boolean {
	const task = board.tasks.find(t => t.id === taskId);
	if (!task || isReviewTask(task) || !["booker", "bridges", "ayton", "cameron"].includes(task.role)) return false;
	// An explicit review request always wins over any automatic route.
	if (task.autoAccept === false || task.reviewerRole?.trim() || task.reviewTier === "llm") return false;
	if (!isDeterministic(task, board)) return false;
	// 1. Must have reached a completed terminal state (reported), never running/ready/etc.
	if (task.status !== "reported") return false;
	// 2. Fence a late report from an older delivery of the same task.
	const version = deliveryVersionOf(task);
	if (options?.deliveryVersion !== undefined && options.deliveryVersion !== version) return false;
	if (board.tasks.some(t => (t.parentTaskId === task.id || t.id === reviewerTaskId(task.id, board))
		&& (t.reviewedDeliveryVersion === version || (!t.reviewedDeliveryVersion && !terminalWork(t.status))))) return false;
	if ((board.reviewRecords ?? []).some(record => record.workerTaskId === task.id && !record.discarded && record.verdict !== "STALE"
		&& record.deliveryVersion === version)) return false;
	// 3. Settlement must respect the same dependency invariant as an explicit done update.
	// Dependency settlement is evaluated after machine audit, so pending is never confused with a failed assertion.
	// 4. cleanExit MUST be explicitly true. Undefined, false, or missing fails closed immediately.
	if (options?.cleanExit !== true) return false;
	if (!Array.isArray(evidence) || !evidence.every(e => typeof e === "string")) return false;
	const evText = evidence.join("\n");
	if (!evText.trim() || FATAL_SUMMARY_RE.test(evText)) return false;

	// 5. Concrete item-by-item verification of every required machine assertion.
	// v1.3.1: every verdict is recorded into task.acceptanceAudit regardless of the outcome,
	// so a refused settlement is diagnosable from the ledger instead of silently re-reviewing.
	const verdicts = computeAcceptanceAudit(task.acceptance, {
		executions: task.structuredEvidence?.executions ?? [],
		cwd: options?.cwd,
		dispatchedAt: task.dispatchedAt,
		worktreePath: task.worktreePath,
	});
	if (!verdicts.every(v => v.verified)) {
		task.acceptanceAudit = acceptanceAuditLines(verdicts);
		return false;
	}

	const pending = dependencyBlockers(board, task, true);
	if (pending.length) {
		task.acceptanceAudit = acceptanceAuditLines(verdicts);
		task._pendingSettlement = { kind: "deterministic", deliveryVersion: version };
		task.reason = `Machine assertions passed; settlement waits for accepted inputs: ${pending.join("; ")}`;
		return false;
	}
	delete task._pendingSettlement;
	task.status = "done";
	// Validate against the full evidence above, but never re-inject its unbounded prose into the ledger.
	task.evidence = evidence.map(line => line.slice(0, REPORT_INLINE_CLIP));
	if (task.structuredEvidence?.fullReportPath) {
		task.evidence.push(`Full report stored at artifact: ${task.structuredEvidence.fullReportPath} (${task.structuredEvidence.sourceLength} chars; inline copy clipped to ${REPORT_INLINE_CLIP})`);
	}
	task.acceptanceAudit = acceptanceAuditLines(verdicts);
	task.reason = "Deterministic auto-acceptance verified by machine assertions (criterion-bound, harness-observed)";
	task.archivedAt = new Date().toISOString();
	board.revision++;
	refreshPhaseGates(board);
	return true;
}

/** Exportable identity contract for W77 admission/refresh integration. */
export interface ReviewAttemptIdentity {
	attemptId: string;
	reviewTaskId: string;
	epoch: number;
	deliveryVersion: string;
	fingerprint?: string;
	reviewerRunId?: string;
	reviewerSessionId?: string;
	openedAt?: string;
}

/**
 * Current attempt identity of a review task (W77 contract).
 *
 * Receipt provenance REQUIRED for a safe settlement after a requeue/slot reuse:
 * - `ReviewRecord.attemptId` = the `attemptId` captured when THIS reviewer lease was opened/dispatched
 *   (read it from `reviewAttemptIdentity(reviewTask).attemptId`);
 * - `ReviewRecord.deliveryVersion` = `reviewTask.reviewedDeliveryVersion` captured at dispatch;
 * - `reviewerRunId` / `reviewerSessionId` = the reviewer lease that produced the report.
 * With all three stamped, a receipt from a closed attempt is attributable and is recorded as a discarded
 * STALE disposition (never applied). Without `attemptId`, the legacy-safe boundary accepts a receipt only
 * when exactly ONE attempt has ever reviewed that delivery and the lease does not contradict the current
 * slot; same-delivery requeues and ambiguous legacy duplicate ids fail closed instead of guessing.
 */
export function reviewAttemptIdentity(task: WorkTask): ReviewAttemptIdentity | undefined {
	if (!task.reviewAttemptId) return undefined;
	return {
		attemptId: task.reviewAttemptId,
		reviewTaskId: task.id,
		epoch: task.reviewEpoch ?? 1,
		deliveryVersion: task.reviewedDeliveryVersion ?? "",
		fingerprint: task.reviewFingerprint,
		reviewerRunId: task.runId,
		reviewerSessionId: task.sessionId,
		openedAt: task.dispatchedAt,
	};
}

const REVIEW_LINEAGE_PREFIX = "[PRIOR ATTEMPT ";

/** True only for the exact generated lineage line shape; user evidence that merely starts with the prefix is preserved. */
function isReviewAttemptLineageLine(line: string): boolean {
	return /^\[PRIOR ATTEMPT W-[A-Za-z0-9_-]+ status=(?:planned|ready|queued|running|uncertain|reported|reviewing|done|blocked|cancelled|superseded|failed) attempt=\S+ epoch=\d+ delivery=\S* last_verdict=(?:PASS|REWORK|ESCALATE|INCOMPLETE|STALE|none) evidence=\d+\]$/.test(line);
}

function reviewAttemptHistoryOf(task: WorkTask): ReviewAttemptHistory[] {
	// Read-only: a missing history is not materialized here, so fail-closed settlement never mutates a task.
	return Array.isArray(task.reviewHistory) ? task.reviewHistory : [];
}

const REWORK_HELD_PREFIX = "[REWORK HELD]";
const PARENT_REQUEUE_PREFIX = "review-rework-parent-requeue:";
const REQUEUE_CONSUMED_PREFIX = "review-rework-parent-requeue-consumed:";
const REQUEUE_TOKEN_FIELD = "|token=";

/** Findings that prove review progress; raw prose alone is not a new finding. */
function reworkFindingsSignature(record: ReviewRecord): string {
	return canonicalReceiptJson({
		checks: record.checks ?? [],
		defects: record.defects ?? [],
		nextActions: record.nextActions ?? [],
		reasons: record.reasons ?? [],
	});
}

/** Token of one parent-requeue authorisation; legacy markers without a token are identified by their stamp. */
function reworkRequeueToken(line: string): string {
	const body = line.slice(PARENT_REQUEUE_PREFIX.length);
	const at = body.indexOf(REQUEUE_TOKEN_FIELD);
	return at === -1 ? body : body.slice(at + REQUEUE_TOKEN_FIELD.length);
}

interface ReworkRequeueAuthorization {
	token: string;
	source: WorkTask;
}

/**
 * D1: ONE parent requeue authorises exactly ONE following attempt, never an unlimited bypass.
 *
 * An authorisation is pending only while it is the newest requeue marker of its task, it sits after that task's
 * newest no-progress hold, and no attempt has consumed it yet. Consumption is recorded as an append-only
 * evidence line on the WORKER task (durable across review-slot recycling) that names the epoch which used it,
 * so a second unchanged round perceives the authorisation as spent and holds again. Never a numeric cap: each
 * explicit parent requeue mints its own token and is therefore independently consumable.
 */
function pendingReworkRequeue(workerTask: WorkTask, reviewTask: WorkTask): ReworkRequeueAuthorization | undefined {
	const consumed = new Set<string>();
	for (const task of [workerTask, reviewTask]) {
		for (const line of task.evidence ?? []) {
			if (!line.startsWith(REQUEUE_CONSUMED_PREFIX)) continue;
			const token = (line.slice(REQUEUE_CONSUMED_PREFIX.length).split(REQUEUE_TOKEN_FIELD)[1] ?? "").split("|")[0];
			if (token) consumed.add(token);
		}
	}
	for (const task of [workerTask, reviewTask]) {
		const evidence = task.evidence ?? [];
		let requeueAt = -1, heldAt = -1;
		for (let i = evidence.length - 1; i >= 0; i--) {
			if (requeueAt === -1 && evidence[i].startsWith(PARENT_REQUEUE_PREFIX)) requeueAt = i;
			if (heldAt === -1 && evidence[i].startsWith(REWORK_HELD_PREFIX)) heldAt = i;
			if (requeueAt !== -1 && heldAt !== -1) break;
		}
		if (requeueAt === -1 || requeueAt <= heldAt) continue;
		const token = reworkRequeueToken(evidence[requeueAt]);
		if (!consumed.has(token)) return { token, source: task };
	}
	return undefined;
}

/** Spend one requeue authorisation on the attempt that is settling now (epoch-scoped, append-only). */
function consumeReworkRequeue(workerTask: WorkTask, reviewTask: WorkTask, authorization: ReworkRequeueAuthorization): void {
	const stamp = new Date().toISOString();
	const line = `${REQUEUE_CONSUMED_PREFIX}${stamp}${REQUEUE_TOKEN_FIELD}${authorization.token}|review=${reviewTask.id}|attempt=${reviewTask.reviewAttemptId ?? "none"}|epoch=${reviewTask.reviewEpoch ?? 1}`;
	if (!(workerTask.evidence ?? []).includes(line)) workerTask.evidence = [...(workerTask.evidence ?? []), line];
}

interface ReworkProgressGate {
	held: boolean;
	authorization?: ReworkRequeueAuthorization;
}

/**
 * A repeated REWORK must make progress before relaunching the worker: either the artefact fingerprint changed
 * or the reviewer's findings changed. Same fingerprint + same findings is a parent-decision hold, not a loop.
 * A pending parent requeue authorises exactly this one attempt; the caller consumes that authorisation.
 */
function reworkProgressGate(board: WorkLedger, reviewTask: WorkTask, incoming: ReviewRecord, workerTask: WorkTask): ReworkProgressGate {
	const authorization = pendingReworkRequeue(workerTask, reviewTask);
	const history = reviewAttemptHistoryOf(reviewTask);
	const priorEntry = [...history].reverse().find(entry => entry.lastVerdict === "REWORK");
	const records = reviewRecordsOf(board);
	const priorRecord = priorEntry
		? records.find(record => record !== incoming && record.reviewTaskId === reviewTask.id
			&& record.verdict === "REWORK" && !record.discarded
			&& (record.resolvedAttemptId ?? record.attemptId) === priorEntry.attemptId)
		// Same unarchived slot reused after a prior REWORK: the slot's fingerprint field is unchanged, so only
		// changed findings can prove progress.
		: [...records].reverse().find(record => record !== incoming && record.reviewTaskId === reviewTask.id
			&& record.verdict === "REWORK" && !record.discarded);
	if (!priorRecord) return { held: false, authorization };
	const priorFp = priorEntry?.fingerprint;
	const currentFp = reviewTask.reviewFingerprint;
	const artifactChanged = Boolean(priorFp && currentFp && priorFp !== currentFp);
	if (artifactChanged) return { held: false, authorization };
	if (reworkFindingsSignature(priorRecord) !== reworkFindingsSignature(incoming)) return { held: false, authorization };
	return authorization ? { held: false, authorization } : { held: true };
}

/**
 * Batch 2 §2.2: consecutive REWORK rounds for ONE worker, counting backwards through the immutable
 * receipt ledger across all review epochs for that worker. Any non-REWORK verdict (PASS/ESCALATE/
 * INCOMPLETE/STALE) resets the run; advisory verdicts never count because they never sent the worker
 * back. A requeue through a NEW delivery (retryAsRework/amend/parent requeue that closed the receipt
 * run with a PASS/INCOMPLETE/ESCALATE) therefore resets naturally; an unbroken rework treadmill does not.
 */
export const CONSECUTIVE_REWORK_BRAKE = 1;
/** Explicit llm/reviewerRole lanes get one additional round, never an unbounded rephrase loop. */
export const CONSECUTIVE_REWORK_BRAKE_EXPLICIT = 2;

export interface ReworkBrakeOverrides { reworkBrakeDefault?: number; reworkBrakeExplicit?: number }
/** Positive integer overrides preserve the hard brake; 0/NaN/fractions never silently disable it. */
export function getReworkBrakeLimits(overrides?: ReworkBrakeOverrides): { default: number; explicit: number } {
	const valid = (value: number | undefined, fallback: number) => Number.isSafeInteger(value) && value! >= 1 ? value! : fallback;
	return {
		default: valid(overrides?.reworkBrakeDefault, CONSECUTIVE_REWORK_BRAKE),
		explicit: valid(overrides?.reworkBrakeExplicit, CONSECUTIVE_REWORK_BRAKE_EXPLICIT),
	};
}
export function consecutiveReworkCount(board: WorkLedger, workerTaskId: string): number {
	const records = reviewRecordsOf(board).filter(record => record.workerTaskId === workerTaskId && !record.discarded);
	let count = 0;
	for (let i = records.length - 1; i >= 0; i--) {
		const record = records[i];
		const slot = board.tasks.find(t => t.id === record.reviewTaskId);
		if (record.advisory || slot?.reviewAdvisory) continue; // durable advisory receipts never brake, even after slot reuse
		if (record.verdict === "REWORK") { count++; continue; }
		break;
	}
	return count;
}

const REWORK_BRAKE_PREFIX = "[REWORK HARD BRAKE]";
export { REWORK_BRAKE_PREFIX };

/** Receipt attribution: caller stamp wins over ledger-derived attribution. */
function attemptAttributionOf(record: ReviewRecord): string | undefined {
	// One identity rule (W75 round 8): the attempt stamp is compared in canonical form, exactly like the
	// run/session leases and the PASS gate, so a padded/blank legacy stamp can never resolve an owner while
	// failing hasValidReview (the round-7 trust hole).
	return canonicalReviewIdentity(record.attemptId) ?? canonicalReviewIdentity(record.resolvedAttemptId);
}

/** One deterministic lineage line per archived epoch; never nests and never repeats evidence text. */
function reviewAttemptLineageLine(task: WorkTask, entry: ReviewAttemptHistory): string {
	return `${REVIEW_LINEAGE_PREFIX}${task.id} status=${entry.status} attempt=${entry.attemptId} epoch=${entry.epoch} delivery=${entry.deliveryVersion || "unbound"} last_verdict=${entry.lastVerdict ?? "none"} evidence=${entry.evidence.length}]`;
}

function ensureReviewAttemptId(task: WorkTask): string {
	if (!task.reviewAttemptId) {
		task.reviewAttemptId = randomUUID();
		task.reviewEpoch = task.reviewEpoch ?? reviewAttemptHistoryOf(task).length + 1;
	}
	return task.reviewAttemptId;
}

/**
 * Archive the CURRENT attempt epoch of a review slot into immutable history.
 * Only that epoch's own evidence lines are stored (lineage summaries are excluded), so repeated reuse
 * neither loses first-only evidence nor duplicates text. Returns the archived entry.
 */
function archiveReviewAttempt(board: WorkLedger, task: WorkTask, closedStatus?: WorkStatus): ReviewAttemptHistory {
	const history = task.reviewHistory ?? (task.reviewHistory = []);
	const attemptId = task.reviewAttemptId ?? `legacy-${task.id}-${task.reviewEpoch ?? 1}`;
	const existing = history.find(entry => entry.attemptId === attemptId);
	if (existing) return existing;
	const own = (task.evidence ?? []).filter(line => !isReviewAttemptLineageLine(line));
	const records = reviewRecordsOf(board).filter(record => record.reviewTaskId === task.id && attemptAttributionOf(record) === attemptId);
	const fallback = reviewRecordsOf(board).filter(record => record.reviewTaskId === task.id);
	const ordinals = [...new Set([...records, ...(task.reviewAttemptId ? [] : fallback)]
		.map(record => record.attempt)
		.filter((value): value is number => typeof value === "number"))].sort((a, b) => a - b);
	const entry: ReviewAttemptHistory = {
		attemptId,
		epoch: task.reviewEpoch ?? history.length + 1,
		status: closedStatus ?? task.status,
		deliveryVersion: task.reviewedDeliveryVersion ?? "",
		fingerprint: task.reviewFingerprint,
		reviewerRunId: task.runId,
		reviewerSessionId: task.sessionId,
		reviewerRole: task.role,
		openedAt: task.dispatchedAt,
		closedAt: new Date().toISOString(),
		lastVerdict: (records.length ? records : fallback).at(-1)?.verdict,
		receiptOrdinals: ordinals,
		evidence: [...own],
	};
	if (!task.reviewAttemptId) {
		task.reviewAttemptId = attemptId;
		task.reviewEpoch = entry.epoch;
	}
	history.push(entry);
	return entry;
}

/** Rebuild a slot's evidence from lineage lines only (full text lives in reviewHistory). */
function lineageEvidence(task: WorkTask): string[] {
	return reviewAttemptHistoryOf(task).map(entry => reviewAttemptLineageLine(task, entry));
}

/**
 * Open (or re-open) the canonical reviewer task for one worker delivery.
 *
 * Invariants (W75 round 2):
 * - reviewerTaskId() stays unique: an open attempt is reused, a closed attempt's slot is recycled, and a
 *   duplicate open attempt is never created. ESCALATE → requeue → redelivery therefore keeps ONE id.
 * - Every recycle/requeue mints a NEW `reviewAttemptId`; the closed epoch is archived verbatim.
 * - A review task is never reviewed (review-of-review is rejected here, before any mutation).
 * - Ambiguous legacy duplicate ownership fails closed: no winner is picked, nothing is deleted or mutated.
 * - A live attempt is never replaced by a newer delivery, and a LIVE attempt with no originating delivery
 *   is never bound by inference (D3): its lease is preserved and it is parked for a parent decision.
 */
export function createReviewerTask(board: WorkLedger, workerTask: WorkTask, reviewerRole?: string, fingerprint?: string): WorkTask {
	if (isReviewTask(workerTask)) {
		throw new Error(`Cannot open a review of ${workerTask.id}: it is itself a review task (parent=${workerTask.parentTaskId ?? "none"}). A verdict is never the deliverable of another verdict. Fix: review the worker task ${workerTask.parentTaskId ?? "that owns this review"} instead, or register a bounded parent task for meta-review.`);
	}
	const revId = reviewerTaskId(workerTask.id, board);
	if (workerTask._gateAggregateFor && board.tasks.find(task => task.id === revId)?.status === "done") throw new Error(`${revId}: accepted Gate history is immutable; register a follow-up Gate instead of reopening it.`);
	const version = deliveryVersionOf(workerTask);
	const role = reviewerRole || "cp";
	// D5: fully closed legacy duplicates. The ownership guard refuses EVERY duplicate id regardless of terminal
	// status, so recycling one of several terminal slots used to leave the canonical id permanently
	// undispatchable (and prune_reviews ignores terminal tasks). Retire the surplus terminal slots as explicit
	// tombstones — status/reason/evidence/history/receipts stay in the ledger verbatim, nothing is deleted — so
	// exactly ONE executable canonical slot remains. Ambiguous open duplicates are still left untouched above.
	const duplicatePlan = retainedDuplicatePlan(board, revId);
	if (duplicatePlan) applyRetainedDuplicatePlan(board, duplicatePlan);
	const retainedLines = duplicatePlan ? duplicatePlan.retired.map(duplicate => retainedDuplicateLine(revId, duplicate)) : [];
	const sameId = canonicalReviewSlots(board, revId);
	// W75 round 9 (HIGH-2): `canonicalReviewSlots` is empty both when the id is genuinely free and when EVERY
	// same-id task is a retired tombstone (`retiredInto` set, `retiredFrom` unset). Round 8 read the second shape
	// as "no slot exists" and inserted a brand-new same-id ready task beside the tombstones, leaving three tasks
	// with one id and poisoning the whole ledger (`addTasks` then refuses every registration with "Duplicate task
	// id"). AC1: opening a reviewer must never break id uniqueness. The retention planner refuses to pick a
	// survivor for an all-tombstone group (nothing is deleted to manufacture one), so there is no supported
	// survivor to migrate to; fail closed with NO mutation. A genuinely fresh id has no same-id task at all and is
	// unaffected.
	const idHolders = board.tasks.filter(t => t.id === revId);
	if (!sameId.length && idHolders.length) {
		throw new Error(`${revId}: every task holding the canonical reviewer id is a retired tombstone (${idHolders.map(t => `status=${t.status} retiredInto=${t.retiredInto ?? "?"} attempt=${t.reviewAttemptId ?? "legacy"}`).join("; ")}); no executable canonical slot exists. Creating a reviewer beside them would give ${idHolders.length + 1} tasks one id and make the ledger reject every registration (addTasks requires unique ids), so nothing was created or mutated. Fix: reconcile the tombstones first (restore/verify the canonical survivor or correct their retiredInto pointers), then retry; or register the reviewer under a fresh id.`);
	}
	// 1. Ambiguous legacy duplicates: two open attempts for one canonical id cannot both own the review.
	const open = sameId.filter(t => !terminalWork(t.status));
	if (open.length > 1) {
		throw new Error(`${revId}: ${open.length} open review tasks share the canonical reviewer id (${open.map(describeReviewAttempt).join("; ")}). Ambiguous duplicate ownership: refusing to pick a winner, mutate, or delete any attempt. Fix: settle each duplicate with recordReview (or updateTask cancelled/superseded with evidence and replacementIds) — or run team_tasks prune_reviews — then retry.`);
	}

	let reusable: WorkTask | undefined;
	const current = open[0];
	if (current) {
		ensureReviewAttemptId(current);
		// Reuse an open review ONLY for the same delivery version; a newer delivery always gets a fresh attempt.
		const bound = current.reviewedDeliveryVersion;
		if (!bound) {
			if (liveWork(current.status) || current.runId || current.sessionId || current.dispatchedAt) {
				// D3: a running reviewer with no originating delivery cannot be attributed. Never rebind it by
				// guessing: keep its actual run/session/lease untouched and park the decision with the parent.
				const note = "[REVIEW UNBOUND] This live reviewer has no originating deliveryVersion; the ledger cannot infer which delivery it is reviewing. Parent decision required: prove the delivery and stamp the receipt with attemptId, or cancel the attempt with childStopped=true, then retry.";
				if (!(current.evidence ?? []).includes(note)) {
					current.evidence = [...(current.evidence ?? []), note];
					board.revision++;
				}
				return current;
			}
			// Idle legacy hold with no lease: safe to bind, because no executing child can be misattributed.
			current.reviewedDeliveryVersion = version;
			if (fingerprint && !current.reviewFingerprint) current.reviewFingerprint = fingerprint;
			return current;
		}
		if (bound === version) {
			if (fingerprint && !current.reviewFingerprint) current.reviewFingerprint = fingerprint;
			return current;
		}
		if (liveWork(current.status) || current.runId || current.sessionId) {
			// A live review of another delivery is NEVER replaced, superseded, or duplicated here: its verdict will
			// be discarded as STALE by recordReview, and only then does this slot reopen for the newer delivery.
			// Returning it unchanged (instead of throwing) keeps scheduler refresh ticks from failing hard while
			// still refusing to stack a second reviewer on one worker.
			return current;
		}
		if (current.dispatchedAt) {
			// D2: a dispatch stamp with no verifiable run/session lease is STILL ownership. Replacing this attempt
			// with a newer delivery would leave an unreconciled dispatch behind while a fresh slot became
			// dispatchable, so the attempt is preserved and parked for an explicit parent decision.
			const note = "[REVIEW DISPATCH OWNERSHIP] This review attempt is bound to an older delivery and retains dispatchedAt without a verifiable run/session lease; a newer delivery is never substituted and nothing was reconciled. Parent decision required: complete/requeue this attempt explicitly with proof of its originating lease, or cancel it with childStopped=true, then retry.";
			if (!(current.evidence ?? []).includes(note)) {
				current.evidence = [...(current.evidence ?? []), note];
				board.revision++;
			}
			return current;
		}
		// Idle leftover bound to an older delivery: close it (evidence archived) and rebind this slot below.
		current.status = "superseded";
		current.reason = `Superseded by a newer delivery of ${workerTask.id} (${bound} -> ${version}).`;
		current.evidence = [...(current.evidence ?? []), `review-attempt-closed:newer_delivery:${bound}->${version}`];
		current.archivedAt = new Date().toISOString();
		archiveReviewAttempt(board, current, "superseded");
		reusable = current;
	}

	// 2. Recycle a closed attempt's slot so the canonical id stays unique; earlier attempts keep their records.
	if (!reusable) {
		const closed = sameId.filter(t => terminalWork(t.status));
		// The newest closed record is recycled; any other terminal duplicate was already tombstoned above with a
		// retained reference in evidence (never deleted).
		reusable = closed[closed.length - 1];
		if (reusable) archiveReviewAttempt(board, reusable);
	}
	const priorHistory = reusable ? reviewAttemptHistoryOf(reusable) : [];
	// `reusable` already carries the retained references written by applyRetainedDuplicatePlan; the freshly
	// derived `retainedLines` are the same strings, so each bookkeeping line is carried exactly once.
	const carriedReferences = [...retainedReferenceLines(reusable), ...retainedLines].filter((line, i, all) => all.indexOf(line) === i);
	const reviewTask: WorkTask = {
		id: revId,
		title: `Review output of ${workerTask.id} (${workerTask.title})`,
		requestIds: [...workerTask.requestIds],
		role,
		dependsOn: [workerTask.id],
		// Protect delivered writePaths during review, but avoid inheriting broad worker readPaths
		// that cause unrelated writers on other files in the same directory to stall behind a review.
		readPaths: workerTask.writePaths.length > 0 ? [...workerTask.writePaths] : [],
		writePaths: [],
		acceptance: workerTask.acceptance.length
			? workerTask.acceptance.map((a, i) => `AC${i + 1}. ${a}`)
			: [`Verify deliverable of ${workerTask.id}`],
		status: "ready",
		evidence: [
			...(reusable ? priorHistory.map(entry => reviewAttemptLineageLine(reusable!, entry)) : []),
			...carriedReferences,
		],
		reviewTier: "llm",
		parentTaskId: workerTask.id,
		autoAccept: false,
		// Batch 2 §2.2: advisory feedback is collected through the same reviewer lane but never gates.
		...(decideReviewPolicy(workerTask.role, workerTask).advisory ? { reviewAdvisory: true } : {}),
		declaredReadOnly: true,
		// Batch 1 §1.1: reviewers are read-only cp tasks using snapshot reads; staleness is already
		// handled by deliveryVersion/artefactFingerprint STALE logic, never by strict-write waiting.
		readMode: "snapshot",
		// Batch 1 §1.4: a manually-dispatched worker keeps control of its review lifecycle.
		...(workerTask.manualDispatch ? {
			manualDispatch: true,
			manualDispatchReason: `Inherited manualDispatch from worker ${workerTask.id}; schedulerPump must not steal reviewer dispatch.`,
			manualDispatchAt: new Date().toISOString(),
		} : {}),
		reviewedDeliveryVersion: version,
		reviewFingerprint: fingerprint,
		reviewAttempts: reusable?.reviewAttempts ?? 0,
		reviewAttemptId: randomUUID(),
		reviewEpoch: (reusable?.reviewEpoch ?? 0) + 1,
		reviewHistory: reusable?.reviewHistory,
	};
	if (reusable) {
		const slot = board.tasks.indexOf(reusable);
		if (reusable.kind === "gate") {
			// A recycled reviewer epoch is still the SAME first-class Gate, not a generic W-rev task.
			// Preserve phase ownership/contract/member metadata and its original (unexpanded) AC.
			const next: WorkTask = { ...reviewTask, kind: "gate", title: reusable.title, acceptance: [...reusable.acceptance], readMode: "strict",
				gateTaskIds: [...(reusable.gateTaskIds ?? [])], gateCheckCommand: reusable.gateCheckCommand,
				_gateWorkspace: reusable._gateWorkspace, _gateBaseSha: reusable._gateBaseSha,
				_gateAffectedTaskIds: reusable._gateAffectedTaskIds, _gateReviewSessionId: reusable._gateReviewSessionId,
				_contractPath: reusable._contractPath, _contractHash: reusable._contractHash };
			for (const key of Object.keys(reusable)) if (!(key in next)) delete (reusable as any)[key];
			Object.assign(reusable, next); board.tasks[slot] = reusable; board.revision++;
			return reusable;
		}
		board.tasks[slot] = reviewTask;
	} else {
		// Keep the executable canonical slot ahead of any tombstoned duplicate so id-based ledger lookups
		// (board.tasks.find(id)) keep resolving the settleable task.
		const tombstoneAt = board.tasks.findIndex(t => t.id === revId);
		if (tombstoneAt === -1) board.tasks.push(reviewTask);
		else board.tasks.splice(tombstoneAt, 0, reviewTask);
	}
	board.revision++;
	return reviewTask;
}

/** Stable identity of one worker delivery attempt. Changes on re-dispatch or rework, so a stale PASS cannot apply. */
export function deliveryVersionOf(task: WorkTask): string {
	if (task._gateAggregateFor) return [task.id, "gate-manifest", String(task._gateEpoch ?? 0), task._gateManifestHash ?? "unmaterialized"].join("|");
	return [task.id, task.runId ?? "", task.sessionId ?? "", task.dispatchedAt ?? "", String(task.retryCount ?? 0)].join("|");
}

export function reviewRecordsOf(board: WorkLedger): ReviewRecord[] {
	if (!Array.isArray(board.reviewRecords)) board.reviewRecords = [];
	return board.reviewRecords;
}
/**
 * W75 round 8 — ONE identity rule for reviewer identity bytes (attemptId, reviewerRunId, reviewerSessionId).
 *
 * `canonicalReviewIdentity` is the only normalisation the ledger applies: trim surrounding whitespace and treat
 * an empty result as absent. It is used by attempt attribution, by the PASS gate (hasValidReview) and by origin
 * resolution (resolveReviewOwner), so the settlement path and the gate can never disagree about the same receipt.
 *
 * `suppliedIdentityProblem` additionally rejects a caller-supplied identity that is not already canonical
 * (blank-only or padded) BEFORE any mutation. Rejecting is deliberate over silently trimming: a receipt is
 * immutable evidence, so the stored bytes must be the submitted bytes; trimming on the way in would let a
 * mutated/fabricated origin settle a worker while the stored receipt still fails the gate's byte comparison (the
 * round-7 defect: origin resolution trimmed, hasValidReview compared exactly, so `workerStatus=done` with
 * `validReview=false`). A padded origin is a copy defect the caller must fix, not something the ledger guesses.
 */
function canonicalReviewIdentity(value: string | undefined): string | undefined {
	const trimmed = (value ?? "").trim();
	return trimmed || undefined;
}

function identityEquals(a: string | undefined, b: string | undefined): boolean {
	return canonicalReviewIdentity(a) === canonicalReviewIdentity(b);
}

function suppliedIdentityProblem(field: string, value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	if (value === canonicalReviewIdentity(value)) return undefined;
	return `${field} ${JSON.stringify(value)} is not a canonical reviewer identity (blank or padded). Reviewer identity is compared byte-for-byte between the receipt, the registered attempt and the PASS gate, so a padded or blank-only origin could settle a worker without a valid PASS. Nothing was created or mutated. Fix: stamp the identity exactly as reviewAttemptIdentity() or the dispatch lease produced it.`;
}

/**
 * True only when a PASS record exists for THIS worker delivery pin and an attempt epoch that can be uniquely
 * attributed. Ownership is enumerated: duplicate canonical reviewer slots, a missing/foreign originating pin,
 * residual run/session ownership, or an unbound/reused slot never authorise the gate.
 */
export function hasValidReview(board: WorkLedger, workerTask: WorkTask): boolean {
	const version = deliveryVersionOf(workerTask);
	const owners = canonicalReviewSlots(board, reviewerTaskId(workerTask.id, board));
	if (owners.length !== 1) return false;
	const slot = owners[0];
	if (slot.reviewAdvisory) return false; // non-gating feedback can never authorize mandatory review
	if (!slot.reviewedDeliveryVersion || slot.reviewedDeliveryVersion !== version) return false;
	// A dispatch stamp without any verifiable lease is residual ownership, never a settleable attempt.
	if (slot.dispatchedAt && !slot.runId && !slot.sessionId) return false;
	const history = reviewAttemptHistoryOf(slot);
	const residualOwnership = Boolean(slot.runId || slot.sessionId || slot.dispatchedAt);
	// Legacy unattributed receipts are safe only for a single, unowned, non-executing first epoch.
	const legacyAttributable = !residualOwnership && history.length === 0 && (slot.reviewEpoch ?? 1) === 1;
	const currentAttempt = slot.reviewAttemptId;
	return (board.reviewRecords ?? []).some(record => {
		if (record.workerTaskId !== workerTask.id) return false;
		// D4: the PASS gate must honour the receipt's own reviewer identity. Records persisted on disk before
		// ingestion-time canonical validation existed would otherwise authorise a slot they never reviewed.
		if (record.reviewTaskId !== slot.id) return false;
		if (record.verdict !== "PASS" || record.discarded || record.advisory) return false;
		if (!record.deliveryVersion || !record.observedDeliveryVersion) return false;
		if (record.deliveryVersion !== version || record.observedDeliveryVersion !== version) return false;
		const claimed = attemptAttributionOf(record);
		if (claimed) {
			if (!currentAttempt || claimed !== currentAttempt) return false;
			// Any supplied lease provenance must agree with the current slot; stale identities never authorise.
			// W75 round 8: compared through the ONE canonical identity rule shared with origin resolution.
			if (record.reviewerRunId && !identityEquals(record.reviewerRunId, slot.runId)) return false;
			if (record.reviewerSessionId && !identityEquals(record.reviewerSessionId, slot.sessionId)) return false;
			// A slot that retains a known lease must be fully covered by the receipt: an unattributed/partial
			// receipt never proves ownership of that lease.
			if (slot.runId && !identityEquals(record.reviewerRunId, slot.runId)) return false;
			if (slot.sessionId && !identityEquals(record.reviewerSessionId, slot.sessionId)) return false;
			if (!slot.runId && record.reviewerRunId) return false;
			if (!slot.sessionId && record.reviewerSessionId) return false;
			return true;
		}
		return legacyAttributable;
	});
}

type ReviewOwnerResolution =
	| { kind: "current"; slot: WorkTask }
	| { kind: "historical"; slot: WorkTask; attemptId?: string; reason: string }
	| { kind: "closed"; slot: WorkTask; reason: string }
	| { kind: "ambiguous"; message: string }
	| { kind: "unknown"; message: string };

/**
 * Decide whether a receipt may settle the canonical slot at all (D1/D2/D3).
 *
 * Fail-closed rules, in order:
 * 1. More than one task on the canonical id = ambiguous legacy ownership: never pick a winner.
 * 2. A stamped attemptId must carry its originating delivery pin; a current-attempt stamp must also satisfy
 *    every known run/session lease of that attempt, and an archived stamp must agree with the archived epoch.
 * 3. An unbound attempt (no originating delivery) cannot be attributed: never infer (D3).
 * 4. A receipt whose delivery/lease belongs to an archived epoch is historical: retained, never applied.
 * 5. A lease contradicting/failing to cover the current slot is ambiguous; partial or foreign leases and
 *    unattributed receipts on a slot that retains any ownership never settle.
 * 6. A terminal slot never re-settles: the receipt is retained as closed/discarded.
 * 7. Origin presence is not validity: status alone never proves the absence of ownership.
 */
function resolveReviewOwner(board: WorkLedger, record: ReviewRecord, candidates: WorkTask[]): ReviewOwnerResolution {
	if (candidates.length > 1) {
		return { kind: "ambiguous", message: `${record.reviewTaskId}: ${candidates.length} tasks share the canonical reviewer id (${candidates.map(describeReviewAttempt).join("; ")}). Refusing to choose which owner receives this receipt. Fix: settle or prune the duplicates (prune_reviews) before recording verdicts.` };
	}
	const slot = candidates[0];
	const history = reviewAttemptHistoryOf(slot);
	// W75 round 9 (HIGH-1): compare the delivery pin byte-for-byte here too. Trimming it made the owner surface a
	// different rule than the PASS gate (`record.deliveryVersion !== version`), so a padded pin could settle both
	// tasks with hasValidReview() === false. Non-canonical bytes are rejected up front in recordReview.
	const delivery = record.deliveryVersion ?? "";
	const inRun = canonicalReviewIdentity(record.reviewerRunId);
	const inSess = canonicalReviewIdentity(record.reviewerSessionId);
	const attempt = canonicalReviewIdentity(record.attemptId);
	const slotDelivery = slot.reviewedDeliveryVersion ?? "";
	const slotRun = slot.runId;
	const slotSess = slot.sessionId;
	const historical = (entry: ReviewAttemptHistory, reason: string): ReviewOwnerResolution => ({
		kind: "historical", slot, attemptId: entry.attemptId,
		reason: `${reason}; archived epoch ${entry.epoch} status=${entry.status} delivery=${entry.deliveryVersion || "unbound"}`,
	});
	const archivedLeaseProblems = (entry: ReviewAttemptHistory): string[] => {
		const problems: string[] = [];
		if (inRun) {
			if (!entry.reviewerRunId) problems.push(`runId ${inRun} is not recorded for archived attempt ${entry.attemptId}`);
			else if (inRun !== entry.reviewerRunId) problems.push(`runId ${inRun} != archived ${entry.reviewerRunId}`);
		}
		if (inSess) {
			if (!entry.reviewerSessionId) problems.push(`sessionId ${inSess} is not recorded for archived attempt ${entry.attemptId}`);
			else if (inSess !== entry.reviewerSessionId) problems.push(`sessionId ${inSess} != archived ${entry.reviewerSessionId}`);
		}
		return problems;
	};
	const currentLeaseProblems = (): string[] => {
		const problems: string[] = [];
		if (slotRun) {
			if (!inRun) problems.push(`missing runId (current=${slotRun})`);
			else if (inRun !== slotRun) problems.push(`runId ${inRun} != current ${slotRun}`);
		} else if (inRun) problems.push(`runId ${inRun} is not recorded for the current attempt`);
		if (slotSess) {
			if (!inSess) problems.push(`missing sessionId (current=${slotSess})`);
			else if (inSess !== slotSess) problems.push(`sessionId ${inSess} != current ${slotSess}`);
		} else if (inSess) problems.push(`sessionId ${inSess} is not recorded for the current attempt`);
		if (slot.dispatchedAt && !slotRun && !slotSess) problems.push("dispatchedAt is present without a verifiable run/session lease");
		return problems;
	};
	// A lease-bound (no attemptId) receipt may settle current only when it covers every slot-owned identity field.
	const currentLeaseMatches = (): boolean => Boolean(inRun || inSess)
		&& (slotRun ? inRun === slotRun : inRun === undefined)
		&& (slotSess ? inSess === slotSess : inSess === undefined);

	if (!slot.reviewedDeliveryVersion) {
		// D3: a missing originating delivery is never inferred, not even from a caller-stamped attemptId: the
		// actual old run/session/lease stays owned by the live reviewer and the parent must prove the delivery.
		return { kind: "unknown", message: `${slot.id} is an unbound review attempt (no originating deliveryVersion). Missing delivery cannot be inferred; a parent must prove the delivery (or cancel with childStopped=true), then record the receipt with attemptId.` };
	}
	if (attempt) {
		if (!delivery) {
			return { kind: "unknown", message: `Receipt stamps attemptId ${attempt} without its originating deliveryVersion; a partial origin is never accepted. Capture reviewCompletionOrigin(reviewTask) (attempt + delivery at dispatch) or call reviewAttemptIdentity.` };
		}
		const archived = history.find(entry => entry.attemptId === attempt);
		if (archived) {
			if (!archived.deliveryVersion) {
				return { kind: "unknown", message: `Archived attempt ${attempt} of ${slot.id} has no delivery pin; the receipt cannot be validated against it.` };
			}
			if (delivery !== archived.deliveryVersion) {
				return { kind: "ambiguous", message: `Attempt ${attempt} is archived for delivery ${archived.deliveryVersion} but the receipt claims ${delivery}; refusing a contradictory origin.` };
			}
			const problems = archivedLeaseProblems(archived);
			if (problems.length) {
				return { kind: "ambiguous", message: `Receipt origin for archived attempt ${attempt} contradicts its recorded ownership (${problems.join("; ")}); refusing.` };
			}
			return historical(archived, `receipt belongs to closed attempt ${archived.attemptId}`);
		}
		if (attempt !== slot.reviewAttemptId) {
			return { kind: "unknown", message: `attemptId ${attempt} is not the current attempt of ${slot.id} (current=${slot.reviewAttemptId ?? "none"}, archived=${history.map(entry => entry.attemptId).join(", ") || "none"}). Fix: stamp receipts with reviewAttemptIdentity(reviewTask).attemptId captured at dispatch, or settle the owning attempt explicitly.` };
		}
		if (!delivery || delivery !== slotDelivery) {
			return { kind: "ambiguous", message: `Attempt ${attempt} is bound to delivery ${slotDelivery} but the receipt claims ${delivery || "unset"}; refusing to settle a contradictory receipt.` };
		}
		const problems = currentLeaseProblems();
		if (problems.length) {
			return { kind: "ambiguous", message: `Origin for current attempt ${attempt} of ${slot.id} does not prove current ownership (${problems.join("; ")}); supplied identity contradicted the slot even though the attemptId matched. Capture the full run/session lease at dispatch; a matching attemptId alone is not enough.` };
		}
		if (terminalWork(slot.status)) return { kind: "closed", slot, reason: `attempt ${attempt} is already closed (${slot.status})` };
		return { kind: "current", slot };
	}

	// No attemptId: a lease may identify the current or an archived epoch, but it must be complete and known.
	const runKnown = inRun === undefined || slotRun === inRun || history.some(entry => entry.reviewerRunId === inRun);
	const sessKnown = inSess === undefined || slotSess === inSess || history.some(entry => entry.reviewerSessionId === inSess);
	const leaseKnown = Boolean(inRun || inSess);
	if (!runKnown || !sessKnown) {
		return { kind: "unknown", message: `Receipt lease (runId=${inRun ?? "none"}, sessionId=${inSess ?? "none"}) is not recorded for ${slot.id} or any archived attempt; refusing to settle an unknown owner.` };
	}

	if (leaseKnown && delivery === slotDelivery) {
		if (currentLeaseMatches()) {
			if (terminalWork(slot.status)) return { kind: "closed", slot, reason: `attempt ${slot.reviewAttemptId ?? "none"} is already closed (${slot.status})` };
			return { kind: "current", slot };
		}
		const archivedOwner = history.find(entry => entry.deliveryVersion === delivery && archivedLeaseProblems(entry).length === 0
			&& (!inRun || entry.reviewerRunId === inRun) && (!inSess || entry.reviewerSessionId === inSess));
		if (archivedOwner) return historical(archivedOwner, "receipt lease belongs to a closed attempt");
		return { kind: "ambiguous", message: `Receipt lease (runId=${inRun ?? "none"}, sessionId=${inSess ?? "none"}) does not cover the current ownership of ${slot.id} (runId=${slotRun ?? "none"}, sessionId=${slotSess ?? "none"}); a partial/foreign lease is never accepted for the current owner.` };
	}

	if (delivery !== slotDelivery) {
		const archived = delivery ? history.find(entry => entry.deliveryVersion === delivery) : undefined;
		if (archived) {
			const problems = archivedLeaseProblems(archived);
			if (problems.length) {
				return { kind: "ambiguous", message: `Receipt delivery/lease contradicts archived attempt ${archived.attemptId} (${problems.join("; ")}); refusing.` };
			}
			return historical(archived, "receipt delivery/lease belongs to a closed attempt");
		}
		if (!delivery) {
			if (leaseKnown) {
				const byLease = history.find(entry => (!inRun || entry.reviewerRunId === inRun) && (!inSess || entry.reviewerSessionId === inSess));
				if (byLease && archivedLeaseProblems(byLease).length === 0) return historical(byLease, "receipt lease belongs to a closed attempt");
			}
			return { kind: "unknown", message: `${slot.id} is bound to delivery ${slotDelivery} but the receipt names no originating delivery; refusing to infer which delivery it reviewed.` };
		}
		return { kind: "unknown", message: `Receipt delivery ${delivery} matches no attempt of ${slot.id} (current=${slotDelivery}, archived=${history.map(entry => entry.deliveryVersion || "unbound").join(", ") || "none"}); refusing to settle.` };
	}

	// Unattributed, unleased receipt on the current delivery: only the unique, unowned first epoch is safe.
	if (slotRun || slotSess || slot.dispatchedAt) {
		return { kind: "ambiguous", message: `${slot.id} retains ownership evidence (runId=${slotRun ?? "none"}, sessionId=${slotSess ?? "none"}, dispatchedAt=${slot.dispatchedAt ?? "none"}); an unattributed legacy receipt cannot settle it. Capture reviewCompletionOrigin(reviewTask) at dispatch.` };
	}
	const sameDeliveryHistory = history.filter(entry => entry.deliveryVersion === delivery);
	if (sameDeliveryHistory.length > 0) {
		return { kind: "ambiguous", message: `${slot.id} has ${sameDeliveryHistory.length + 1} attempt epochs for delivery ${delivery} (${[slot.reviewAttemptId ?? "unattributed", ...sameDeliveryHistory.map(entry => entry.attemptId)].join(", ")}); a receipt without attemptId or a matching lease cannot be attributed to one. Stamp attemptId from reviewAttemptIdentity(reviewTask) before recording.` };
	}
	if (history.length > 0 || (slot.reviewEpoch ?? 1) !== 1) {
		return { kind: "ambiguous", message: `${slot.id} already has ${history.length + 1} attempt epoch(s) (current epoch ${slot.reviewEpoch ?? 1}); an unattributed legacy receipt is only accepted for the unique first epoch. Capture attemptId + delivery pin at dispatch.` };
	}
	if (terminalWork(slot.status)) return { kind: "closed", slot, reason: `attempt ${slot.reviewAttemptId ?? "none"} is already closed (${slot.status})` };
	return { kind: "current", slot };
}

/** Batch 1 Rework R4: currency classification of a reviewer's pinned artefact fingerprint. */
export type ReviewCurrency = "current" | "drifted" | "artefact-missing" | "unpinned";

/**
 * Classify whether a review verdict is being validated against the exact artefact it reviewed.
 * artefactFingerprint() pins files on disk and appends `#N` when at least one scoped file exists,
 * so a pinned fingerprint WITH a file-count suffix whose current evaluation yields NO suffix means
 * every artefact file vanished or became unreadable after the review was pinned.
 * - drifted: both sides have readable artefacts and the fingerprints differ -> verdict is STALE.
 * - artefact-missing: artefacts existed when pinned but are gone/unreadable now -> the verdict is
 *   NOT silently discarded as stale; it must be escalated for re-verification (never proven stale).
 * - unpinned: no fingerprint was pinned (legacy/unsupervised review) -> no currency information.
 * - current: fingerprints match exactly.
 */
export function classifyReviewCurrency(
	pinned: string | undefined,
	current: string | undefined,
): { currency: ReviewCurrency; detail: string } {
	if (!pinned) return { currency: "unpinned", detail: "no artefact fingerprint was pinned at review creation" };
	if (pinned === current) return { currency: "current", detail: "pinned artefact fingerprint matches the current artefact" };
	const pinnedHasFiles = /#\d+$/.test(pinned);
	const currentHasFiles = typeof current === "string" && /#\d+$/.test(current);
	if (pinnedHasFiles && !currentHasFiles) {
		return { currency: "artefact-missing", detail: `artefact files present at pin time (${pinned}) are missing or unreadable at validation time (${current ?? "no fingerprint"}); cannot validate currency` };
	}
	return { currency: "drifted", detail: `artefact changed since review pin: ${pinned} != ${current ?? "no fingerprint"}` };
}

/**
 * Apply a structured review outcome to the ledger.
 * PASS -> worker done; REWORK -> worker ready again; ESCALATE -> worker blocked for the parent;
 * INCOMPLETE -> worker stays reported and the review is held for an explicit parent requeue;
 * STALE -> the receipt could not be applied to the live delivery; no ownership is touched.
 *
 * `current` carries what the ledger looks like NOW. A receipt whose originating delivery (or attempt
 * identity) is not the live attempt is recorded as a discarded STALE disposition instead of being applied.
 *
 * D5: the caller's object is cloned on entry and never mutated; every stored receipt stays immutable.
 */
export function recordReview(
	board: WorkLedger,
	record: ReviewRecord,
	current?: { deliveryVersion?: string; fingerprint?: string } & ReworkBrakeOverrides
): { workerTask: WorkTask; reviewTask: WorkTask } {
	const submitted = structuredClone(record);
	const incoming = structuredClone(record);
	// Ledger-derived metadata is never trusted from the caller: strip it before any semantic decision or
	// stored-envelope use. `.rejected` still carries the complete submitted payload for recovery.
	for (const field of LEDGER_DERIVED_RECEIPT_FIELDS) delete (incoming as unknown as Record<string, unknown>)[field];
	// W75 round 8 — ONE identity rule, applied before the first read or mutation: a supplied reviewer identity
	// must already be canonical (never blank-only, never padded). Round 7 resolved owners from trimmed identities
	// while the PASS gate compared stored bytes exactly, so a padded/blank receipt settled the worker (done)
	// without ever producing a valid PASS. Rejecting here makes both sides see the same bytes by construction.
	const suppliedIdentities: Array<[string, string | undefined]> = [
		["attemptId", incoming.attemptId],
		["reviewerRunId", incoming.reviewerRunId],
		["reviewerSessionId", incoming.reviewerSessionId],
	];
	for (const [field, value] of suppliedIdentities) {
		const identityProblem = suppliedIdentityProblem(field, value);
		if (identityProblem) throw new ReviewReceiptOriginError(`${incoming.reviewTaskId ?? "(missing)"}: ${identityProblem}`, submitted);
	}
	// W75 round 9 (HIGH-1): `deliveryVersion` is an origin field with exactly the same hazard, and the two sides of
	// the ledger disagreed about it: resolveReviewOwner() trimmed it while hasValidReview() compares the stored
	// bytes exactly, so " " + delivery + " " (or a tab/NBSP pad) still resolved a current owner and settled
	// worker+reviewer to `done` while hasValidReview() stayed false. The trim below is gone; this gate is the ONE
	// rule and it fails closed before any read or mutation. An absent/empty delivery stays legal: legacy receipts
	// legitimately carry no delivery pin, and an empty value cannot be padded.
	const suppliedDelivery = incoming.deliveryVersion;
	if (suppliedDelivery !== undefined && suppliedDelivery.trim() !== suppliedDelivery) {
		throw new ReviewReceiptOriginError(`${incoming.reviewTaskId ?? "(missing)"}: deliveryVersion ${JSON.stringify(suppliedDelivery)} is not canonical (padded or whitespace-only). The ledger compares the delivery pin byte-for-byte between the receipt, the reviewed attempt and the PASS gate, so a padded value could settle a worker without a valid PASS. Nothing was created or mutated. Fix: stamp deliveryVersion exactly as deliveryVersionOf() produced it (or omit it for a legacy receipt with no pin).`, submitted);
	}
	const submittedVerdict = incoming.verdict;
	// D3 (W75 round 7): a rejected receipt must leave the board byte-identical. A legacy board has no
	// `reviewRecords` array at all, so the receipt store stays unmaterialized while the supplied origin is being
	// validated; it is created only where a receipt is actually stored (below).
	const records: ReviewRecord[] = Array.isArray(board.reviewRecords) ? board.reviewRecords : [];
	const idMatches = canonicalReviewSlots(board, incoming.reviewTaskId);
	const knownSlot = idMatches.find(t => !terminalWork(t.status)) ?? idMatches[0];
	const targetId = incoming.workerTaskId || knownSlot?.parentTaskId || (incoming.reviewTaskId ?? "").replace(/^W-rev-/, "W-");
	const workerTask = board.tasks.find(t => t.id === targetId);
	if (!workerTask) throw new Error(`Target worker task ${targetId} not found`);
	if (isReviewTask(workerTask)) {
		throw new Error(`Cannot record a verdict for ${workerTask.id}: a review task is never the deliverable of another review (parent=${workerTask.parentTaskId ?? "none"}). Fix: record the verdict against ${workerTask.parentTaskId ?? "the reviewed worker task"}, or reject the review-of-review instead of settling it.`);
	}
	// Identity is canonical both ways: a receipt may not name a foreign review slot for this worker, and a
	// bogus W-rev-* must never fall through to auto-creating a new reviewer. No mutation has happened yet.
	const canonicalReviewId = reviewerTaskId(workerTask.id, board);
	const phaseGate = gateForAggregate(board, workerTask);
	if (phaseGate && (!knownSlot || knownSlot !== phaseGate || !incoming.attemptId || !incoming.deliveryVersion || !incoming.reviewerRunId || !incoming.reviewerSessionId)) {
		throw new ReviewReceiptOriginError(`${incoming.reviewTaskId}: Phase Gate needs a pre-registered reciprocal CP slot and a complete dispatch origin; legacy/originless PASS is forbidden.`, submitted);
	}
	if (incoming.reviewTaskId !== canonicalReviewId) {
		throw new ReviewReceiptOriginError(`${incoming.reviewTaskId ?? "(missing)"}: receipt does not name the canonical reviewer of ${workerTask.id} (${canonicalReviewId}). A verdict can only settle its own worker's review slot; no reviewer was created or touched.`, submitted);
	}

	// ── Receipt identity: genuine replays are idempotent, never destructive. ──
	const receiptKey = reviewReceiptKey(incoming);
	const storedReceiptKey = (stored: ReviewRecord): string => stored.submittedKey ?? reviewReceiptKey(stored);
	if (incoming.reportId) {
		const sameReport = records.filter(stored => stored.reportId === incoming.reportId);
		if (sameReport.length) {
			const identical = sameReport.find(stored => storedReceiptKey(stored) === receiptKey);
			if (!identical) {
				throw new ReviewReceiptConflictError(
					`reportId ${incoming.reportId} was already recorded with a different submitted payload (checks/citation evidence/reasons/verdict/raw/lease/envelope differ). Receipts are immutable: the rejected envelope is attached as .rejected and the stored one as .existing; submit a new reportId instead of overwriting an existing report.`,
					submitted, sameReport[0], incoming.reportId);
			}
			return { workerTask, reviewTask: knownSlot ?? workerTask };
		}
	}
	const duplicate = records.find(stored => storedReceiptKey(stored) === receiptKey);
	if (duplicate) return { workerTask, reviewTask: knownSlot ?? workerTask };

	// ── Owner resolution (fail closed BEFORE any mutation) ──
	let resolution: ReviewOwnerResolution;
	if (!idMatches.length) {
		const liveVersion = deliveryVersionOf(workerTask);
		if (!incoming.deliveryVersion || incoming.deliveryVersion !== liveVersion) {
			throw new ReviewReceiptOriginError(`${incoming.reviewTaskId}: no registered review attempt exists and the receipt delivery (${incoming.deliveryVersion || "unset"}) does not match the live delivery of ${workerTask.id} (${liveVersion}); refusing to create or settle a review from unknown origin.`, submitted);
		}
		if (submittedVerdict === "STALE") {
			throw new ReviewReceiptOriginError(`${incoming.reviewTaskId}: STALE is derived by the ledger from the live ownership comparison; a caller cannot declare an attempt stale when no registered attempt exists. Nothing was created.`, submitted);
		}
		// D3: with no registered attempt NOTHING could have produced this receipt's attempt identity or reviewer
		// lease. Creating a slot from an invented origin would mark the receipt as the CURRENT attempt of a slot
		// that never ran, settling the worker against an unverifiable provenance (and hasValidReview then refuses
		// that settlement: an inconsistent ledger instead of a fail-closed rejection). Validate before any mutation.
		const suppliedAttempt = (incoming.attemptId ?? "").trim();
		const suppliedLeases = [
			(incoming.reviewerRunId ?? "").trim() ? `reviewerRunId=${(incoming.reviewerRunId ?? "").trim()}` : "",
			(incoming.reviewerSessionId ?? "").trim() ? `reviewerSessionId=${(incoming.reviewerSessionId ?? "").trim()}` : "",
		].filter(Boolean);
		if (suppliedAttempt || suppliedLeases.length) {
			throw new ReviewReceiptOriginError(`${incoming.reviewTaskId}: no review attempt is registered for ${workerTask.id}, so the supplied origin cannot be validated (attemptId=${suppliedAttempt || "none"}${suppliedLeases.length ? `, ${suppliedLeases.join(", ")}` : ""}). A missing reviewer slot is never created from an invented attempt or a foreign lease. Nothing was created or mutated. Fix: open the reviewer at dispatch (createReviewerTask/reviewCompletionOrigin) and stamp the receipt with that identity, or submit a receipt with no supplied origin.`, submitted);
		}
		const created = createReviewerTask(board, workerTask, incoming.reviewerRole, current?.fingerprint);
		resolution = { kind: "current", slot: created };
	} else {
		resolution = resolveReviewOwner(board, incoming, idMatches);
	}
	if (resolution.kind === "ambiguous" || resolution.kind === "unknown") throw new ReviewReceiptOriginError(resolution.message, submitted);
	const reviewTask = resolution.slot;
	const discarded = resolution.kind !== "current";

	// ── Normalize the effective disposition WITHOUT mutating caller input. ──
	const liveVersion = current?.deliveryVersion ?? deliveryVersionOf(workerTask);
	const pinnedVersion = reviewTask.reviewedDeliveryVersion ?? liveVersion;
	const workerExecuting = workerTask.status === "running" || workerTask.status === "uncertain";
	const reasons: string[] = [...(incoming.reasons ?? [])];
	let effective: ReviewVerdict = incoming.verdict;
	if (resolution.kind === "historical") {
		effective = "STALE";
		reasons.push(`receipt_for_closed_attempt:${resolution.attemptId ?? "unattributed"}`, resolution.reason);
	} else if (resolution.kind === "closed") {
		reasons.push(`attempt_already_closed:${reviewTask.id}`, resolution.reason);
	} else {
		const versionDrift = pinnedVersion !== liveVersion;
		// Batch 1 Rework R4: split fingerprint mismatch-with-artefact (STALE discard) from artefact
		// missing/unreadable (escalation, never silent discard). When `current` is omitted entirely the
		// caller supplied no artefact evaluation (legacy/test callers); currency checking is skipped.
		// artefact-missing converts the verdict to INCOMPLETE with an explicit escalation reason unless
		// the caller already submitted INCOMPLETE/ESCALATE — so the review cannot vanish silently and
		// the parent is forced to re-verify rather than the verdict settling against nothing on disk.
		const currency = current === undefined
			? { currency: "unpinned" as ReviewCurrency, detail: "no artefact evaluation supplied by caller" }
			: classifyReviewCurrency(reviewTask.reviewFingerprint, current.fingerprint);
		const fingerprintDrift = currency.currency === "drifted";
		const artefactMissing = currency.currency === "artefact-missing";
		if (versionDrift || fingerprintDrift) {
			effective = "STALE";
			if (versionDrift) reasons.push(`delivery_version_drift:${pinnedVersion}!=${liveVersion}`);
			if (fingerprintDrift) reasons.push(`artefact_fingerprint_drift:${reviewTask.reviewFingerprint}!=${current?.fingerprint}`);
		} else if (artefactMissing && incoming.verdict !== "STALE" && incoming.verdict !== "INCOMPLETE" && incoming.verdict !== "ESCALATE") {
			effective = "INCOMPLETE";
			reasons.push(`artefact_missing_or_unreadable:${currency.detail}`);
		} else if (workerExecuting && incoming.verdict !== "STALE") {
			// Every verdict branch protects a newer executing owner, not just STALE.
			effective = "STALE";
			reasons.push(`worker_still_executing:${workerTask.status}`);
		} else if (submittedVerdict === "STALE") {
			// STALE is never a reviewer opinion: the ledger derives it only from actual drift/ownership loss.
			// A caller-supplied STALE on a still-matching current attempt could otherwise demote a live reviewer.
			throw new ReviewReceiptOriginError(`${reviewTask.id}: caller-supplied STALE is not authoritative while the current attempt still matches delivery ${pinnedVersion}. STALE is derived by the ledger from delivery/fingerprint drift or a newer executing owner; no status or lease was changed.`, submitted);
		}
	}
	if (resolution.kind === "current" && effective === "PASS" && !reviewTask.reviewAdvisory) {
		const auditFailures = acceptanceAuditFailures(workerTask);
		if (auditFailures.length) {
			effective = "INCOMPLETE";
			reasons.push(...auditFailures);
		}
	}
	incoming.verdict = effective;
	incoming.observedDeliveryVersion = liveVersion;
	incoming.reasons = reasons.filter(Boolean);
	if (reviewTask.kind === "gate" && resolution.kind === "current" && effective === "REWORK") {
		const ids = [...new Set(incoming.nextActions.flatMap(action => action.match(/\bW-[A-Za-z0-9_-]+\b/g) ?? []))];
		if (!ids.length || ids.some(id => !reviewTask.gateTaskIds?.includes(id))) {
			effective = "INCOMPLETE"; incoming.verdict = effective;
			incoming.reasons = [...(incoming.reasons ?? []), "Gate REWORK NEXT must identify exact bundled slice taskIds, not foreign tasks"];
		}
	}
	if (effective !== submittedVerdict) incoming.originalVerdict = submittedVerdict;
	// A non-current receipt is retained for lineage only: it is never applied to any live task.
	if (resolution.kind !== "current") incoming.discarded = true;

	// ── Immutable per-attempt receipt (append-only; attempts are never capped or truncated). ──
	const priorOrdinal = Math.max(0, ...records.filter(stored => stored.reviewTaskId === reviewTask.id).map(stored => stored.attempt ?? 0));
	const attempt = Math.max(priorOrdinal, reviewTask.reviewAttempts ?? 0) + 1;
	incoming.attempt = attempt;
	if (resolution.kind === "historical") {
		if (resolution.attemptId) incoming.resolvedAttemptId = resolution.attemptId;
	} else if (resolution.kind === "closed") {
		if (reviewTask.reviewAttemptId) incoming.resolvedAttemptId = reviewTask.reviewAttemptId;
	} else {
		incoming.resolvedAttemptId = ensureReviewAttemptId(reviewTask);
		reviewTask.reviewAttempts = attempt;
	}
	incoming.submittedKey = receiptKey;
	// rework-M2: stamp the durable advisory flag at record time — the slot task can be retyped or
	// recreated later, so the receipt itself must carry whether its verdict gates.
	if (reviewTask.reviewAdvisory) incoming.advisory = true;
	reviewRecordsOf(board).push(incoming);

	if (resolution.kind !== "current") {
		// Discarded receipts are retained verbatim, but they never touch task status/ownership/evidence.
		board.revision++;
		return { workerTask, reviewTask };
	}

	// Batch 2 §2.2: advisory verdicts are recorded verbatim in the receipt store AND evidence but
	// NEVER gate settlement — the worker stays exactly where it is (reported, awaiting the parent's
	// own acceptance lane), while the review slot closes so a slow advisory round can never wedge it.
	if (reviewTask.reviewAdvisory) {
		const advisoryLines = [
			`[ADVISORY VERDICT — NON-GATING] Verdict: ${effective}`,
			...(incoming.defects.length ? [`Defects: ${incoming.defects.join(" | ")}`] : []),
			...(incoming.nextActions.length ? [`Next: ${incoming.nextActions.join(" | ")}`] : []),
			...(incoming.reasons.length ? [`Reasons: ${incoming.reasons.join(", ")}`] : []),
		];
		if (!terminalWork(workerTask.status)) {
			// Repair historical advisory deliveries incorrectly parked in reviewing. Never touch a
			// running/uncertain owner or resurrect terminal work; origin/currency guards already ran.
			if (workerTask.status === "reviewing") workerTask.status = "reported";
			workerTask.evidence.push(...advisoryLines);
			if (effective === "ESCALATE") workerTask.reason = `Advisory review ESCALATE recorded (non-gating): ${incoming.defects[0] || incoming.reasons[0] || "see review evidence"}`;
		}
		reviewTask.evidence.push(...advisoryLines, "[ADVISORY REVIEW CLOSED] feedback recorded verbatim; worker settlement lane unchanged");
		reviewTask.status = "done";
		reviewTask.archivedAt = incoming.createdAt;
		archiveReviewAttempt(board, reviewTask, "done");
		delete reviewTask.sessionId;
		delete reviewTask.runId;
		delete reviewTask.dispatchedAt;
		board.revision++;
		return { workerTask, reviewTask };
	}

	const evidenceLines = [
		`Verdict: ${effective}`,
		`Delivery version: ${incoming.deliveryVersion}`,
		...(incoming.observedDeliveryVersion && incoming.observedDeliveryVersion !== incoming.deliveryVersion ? [`Observed live version: ${incoming.observedDeliveryVersion}`] : []),
		...(incoming.reasons.length ? [`Reasons: ${incoming.reasons.join(", ")}`] : []),
		...(incoming.evidenceAudit ? [`Evidence audit: verified=${incoming.evidenceAudit.verified.length} failed=${incoming.evidenceAudit.failed.length} unverifiable=${incoming.evidenceAudit.unverifiable.length}${incoming.evidenceAudit.failed.length ? ` failed_refs=[${incoming.evidenceAudit.failed.join("; ")}]` : ""}`] : []),
		...(incoming.defects.length ? [`Defects: ${incoming.defects.join(" | ")}`] : []),
		...(incoming.nextActions.length ? [`Next: ${incoming.nextActions.join(" | ")}`] : []),
		`Checks: ${incoming.checks.map(c => `${c.criterion}=${c.status}${c.evidence ? ` (${c.evidence})` : ""}`).join("; ") || "none"}`,
	];

	// Every branch below runs only for the CURRENT attempt epoch (resolveReviewOwner already proved it).
	// A newer executing owner was converted to STALE above, so PASS/REWORK/ESCALATE can never demote it.
	switch (effective) {
		case "PASS": {
			const unfinished = dependencyBlockers(board, workerTask, true);
			workerTask.evidence.push(...evidenceLines);
			if (unfinished.length) {
				workerTask.status = "reported";
				workerTask.reason = `Valid independent PASS retained; settlement waits for accepted inputs: ${unfinished.join("; ")}`;
				workerTask._pendingSettlement = { kind: "review", deliveryVersion: deliveryVersionOf(workerTask), attemptId: incoming.resolvedAttemptId, fingerprint: reviewTask.reviewFingerprint };
			} else {
				workerTask.status = "done"; workerTask.archivedAt = incoming.createdAt;
				workerTask.reason = `Independent review PASS by ${reviewTask.role}`;
				delete workerTask._pendingSettlement;
			}
			reviewTask.status = "done";
			reviewTask.archivedAt = incoming.createdAt;
			reviewTask.evidence.push(...evidenceLines);
			break;
		}
		case "REWORK": {
			if (reviewTask.kind === "gate") {
				reviewTask._gateAffectedTaskIds = [...new Set(incoming.nextActions.flatMap(action => action.match(/\bW-[A-Za-z0-9_-]+\b/g) ?? []))];
				reviewTask._gateReviewSessionId = reviewTask.sessionId;
				reviewTask.status = "blocked"; workerTask.status = "blocked";
				reviewTask.reason = `Williams must register targeted gateFixFor repairs for: ${reviewTask._gateAffectedTaskIds.join(", ")}; terminal original slices are never reopened`;
				workerTask.reason = reviewTask.reason;
				reviewTask.evidence.push(...evidenceLines); workerTask.evidence.push(...evidenceLines);
				archiveReviewAttempt(board, reviewTask, "blocked");
				delete reviewTask.sessionId; delete reviewTask.runId; delete reviewTask.dispatchedAt;
				break;
			}
			const gate = reworkProgressGate(board, reviewTask, incoming, workerTask);
			// D1: spending the authorisation names THIS epoch, so the next unchanged round holds again.
			if (gate.authorization) consumeReworkRequeue(workerTask, reviewTask, gate.authorization);
			if (gate.held) {
				// Same artefact fingerprint and identical findings: reopening the worker would relaunch the same
				// review forever. Keep the obligation and every receipt, but require a parent decision/requeue.
				if (!terminalWork(workerTask.status)) workerTask.status = "blocked";
				workerTask.reason = `Review REWORK at attempt ${attempt} reported no progress (same artefact fingerprint and identical findings); automatic relaunch disabled. Parent decision required: change the artefact or the findings, then explicitly requeue with team_tasks update {id: "${workerTask.id}", status: "ready", evidence: [...], reason: ...}.`;
				workerTask.evidence.push(...evidenceLines, `${REWORK_HELD_PREFIX} attempt=${attempt} fingerprint=${reviewTask.reviewFingerprint ?? "unbound"}`);
				reviewTask.status = "blocked";
				reviewTask.reason = `Review REWORK at attempt ${attempt} made no progress (same artefact fingerprint and identical findings); the reviewer hold is blocked for a parent decision and will not auto-relaunch. Explicitly requeue the worker or this review after changing the artefact/findings.`;
				reviewTask.evidence.push(...evidenceLines, `${REWORK_HELD_PREFIX} attempt=${attempt} fingerprint=${reviewTask.reviewFingerprint ?? "unbound"}`, `[LEASE RELEASED] runId=${reviewTask.runId ?? "none"} sessionId=${reviewTask.sessionId ?? "none"}`);
				archiveReviewAttempt(board, reviewTask, "blocked");
				delete reviewTask.sessionId;
				delete reviewTask.runId;
				delete reviewTask.dispatchedAt;
				break;
			}
			// Batch 2 §2.2: hard brake — consecutive REWORK rounds (receipt just pushed included) hit the
			// cap without an explicit parent requeue authorization for this round. Automatic relaunch
			// stops here even when findings/fingerprint changed; the parent must decide and requeue.
			// rework-M5: explicit reviewer choices (reviewerRole / reviewTier llm) are deliberate parent
			// decisions reaffirmed each round, so they get a higher brake threshold instead of inheriting
			// the automatic-review cap verbatim. They are NOT exempt — an unbounded rephrase loop is still
			// capped — but the parent that explicitly chose this lane keeps more control.
			const explicitlyRequested = Boolean(workerTask.reviewerRole) || workerTask.reviewTier === "llm";
			const limits = getReworkBrakeLimits(current);
			const brakeCap = explicitlyRequested ? limits.explicit : limits.default;
			const consecutive = consecutiveReworkCount(board, workerTask.id);
			if (consecutive >= brakeCap && !gate.authorization) {
				const explicitNote = explicitlyRequested ? ` (explicit reviewer lane, cap ${limits.explicit})` : "";
				if (!terminalWork(workerTask.status)) workerTask.status = "blocked";
				workerTask.reason = `Review REWORK hit the hard brake: ${consecutive} consecutive rework rounds on ${workerTask.id}${explicitNote}; automatic relaunch disabled. Parent decision required: inspect the rework receipts, change the approach or the acceptance, then explicitly requeue with team_tasks update {id: "${workerTask.id}", status: "ready", evidence: [...], reason: ...}.`;
				workerTask.evidence.push(...evidenceLines, `${REWORK_BRAKE_PREFIX} consecutive=${consecutive} cap=${brakeCap}${explicitNote}`);
				reviewTask.status = "blocked";
				reviewTask.reason = `Review REWORK at attempt ${attempt} hit the hard brake (${consecutive} consecutive rounds${explicitNote}); the reviewer hold is blocked for a parent decision and will not auto-relaunch. Explicitly requeue the worker or this review after changing the approach/acceptance.`;
				reviewTask.evidence.push(...evidenceLines, `${REWORK_BRAKE_PREFIX} consecutive=${consecutive} cap=${brakeCap}${explicitNote}`, `[LEASE RELEASED] runId=${reviewTask.runId ?? "none"} sessionId=${reviewTask.sessionId ?? "none"}`);
				archiveReviewAttempt(board, reviewTask, "blocked");
				delete reviewTask.sessionId;
				delete reviewTask.runId;
				delete reviewTask.dispatchedAt;
				break;
			}
			workerTask.status = "ready";
			workerTask.retryCount = (workerTask.retryCount || 0) + 1;
			workerTask.reason = `Review REWORK required by ${reviewTask.role}`;
			workerTask.evidence.push(`[REWORK REQUIRED] ${evidenceLines.join("; ")}`);
			if (incoming.nextActions.length) workerTask.evidence.push(...incoming.nextActions.map(action => `[NEXT] ${action}`));
			delete workerTask.archivedAt;
			reviewTask.status = "superseded";
			reviewTask.evidence.push(...evidenceLines);
			break;
		}
		case "ESCALATE": {
			workerTask.status = "blocked";
			workerTask.reason = `Review ESCALATE: ${incoming.defects[0] || incoming.reasons[0] || "needs parent arbitration"}`;
			workerTask.evidence.push(...evidenceLines);
			reviewTask.evidence.push(...evidenceLines);
			if (reviewTask.kind === "gate") {
				// An arbitrated review is closed history, NOT an accepted Gate. Only a current PASS
				// makes the Gate terminal; Williams may explicitly rearm this blocked epoch.
				reviewTask.status = "blocked"; reviewTask.reason = `${workerTask.reason}; Williams must arbitrate before explicitly rearming this Gate`;
				reviewTask._gateReviewSessionId = reviewTask.sessionId;
				archiveReviewAttempt(board, reviewTask, "blocked");
				delete reviewTask.sessionId; delete reviewTask.runId; delete reviewTask.dispatchedAt;
			} else {
				reviewTask.status = "done"; reviewTask.archivedAt = incoming.createdAt;
			}
			break;
		}
		case "INCOMPLETE": {
			// Worker stays reported: not accepted, not sent back for rework, and a live attempt is untouched.
			if (!workerExecuting) {
				if (!terminalWork(workerTask.status)) workerTask.status = "reported";
				workerTask.reason = `Review INCOMPLETE (${incoming.reasons.join(", ") || "evidence missing"}) at attempt ${attempt}; review ${reviewTask.id} is blocked for a parent decision — a re-review requires an explicit requeue`;
				workerTask.evidence.push(...evidenceLines);
			}
			// Anti-loop: an unchanged/no-progress INCOMPLETE receipt must never re-arm the reviewer. The hold is
			// semantic (blocked = parent decision) and is released only by an explicit updateTask(status="ready")
			// (which mints a new attemptId), once the review brief or the delivery actually changed.
			reviewTask.status = "blocked";
			reviewTask.reason = `Review INCOMPLETE at attempt ${attempt} (${incoming.reasons.join(", ") || "evidence missing"}); automatic relaunch disabled to prevent a no-progress review loop. Parent decision required: fix the review brief or the delivery, then explicitly requeue with team_tasks update {id: "${reviewTask.id}", status: "ready", evidence: [...], reason: ...}.`;
			reviewTask.evidence.push(...evidenceLines, `[LEASE RELEASED] runId=${reviewTask.runId ?? "none"} sessionId=${reviewTask.sessionId ?? "none"}`);
			// Close this epoch WITH its lease before clearing active ownership. A late receipt can then only
			// resolve to this archived attempt (retained, never applied) and an originless PASS cannot clear
			// the hold by looking like the current attempt.
			archiveReviewAttempt(board, reviewTask, "blocked");
			delete reviewTask.sessionId;
			delete reviewTask.runId;
			delete reviewTask.dispatchedAt;
			break;
		}
		case "STALE": {
			// The reviewed delivery is gone. Never let this verdict reach a newer delivery: status, runId,
			// sessionId, dispatchedAt, retryCount and the lease of a newer attempt are left exactly as they are.
			if (!workerExecuting) workerTask.evidence.push(`[STALE REVIEW DISCARDED] ${evidenceLines.join("; ")}`);
			reviewTask.status = "superseded";
			reviewTask.evidence.push(`[DISCARDED] ${evidenceLines.join("; ")}`);
			break;
		}
	}
	board.revision++;
	return { workerTask, reviewTask };
}

/**
 * Immutable originating identity of ONE review attempt, captured when that reviewer is dispatched.
 * Completion MUST use the captured envelope, never a fresh lookup: after a requeue/slot reuse the current
 * slot belongs to a different attempt, so stamping it would settle the wrong owner.
 */
export interface ReviewCompletionOrigin {
	attemptId: string;
	deliveryVersion: string;
	reviewerRunId?: string;
	reviewerSessionId?: string;
}

/**
 * Capture the originating envelope of a review attempt at dispatch time (structuredClone it and keep it with
 * the child/lease record). Returns undefined for a legacy slot that has no attempt identity or delivery pin —
 * such an attempt can never be attributed safely.
 */
export function reviewCompletionOrigin(task: WorkTask): ReviewCompletionOrigin | undefined {
	if (!task.reviewAttemptId || !task.reviewedDeliveryVersion) return undefined;
	return {
		attemptId: task.reviewAttemptId,
		deliveryVersion: task.reviewedDeliveryVersion,
		...(task.runId ? { reviewerRunId: task.runId } : {}),
		...(task.sessionId ? { reviewerSessionId: task.sessionId } : {}),
	};
}

/**
 * Capture the TRUE dispatch origin from the immutable child lease, never from a fresh board lookup.
 * Returns undefined unless the lease is the same task and run the reporter claims, so a foreign lease
 * cannot be injected into the completion path. The returned attempt/pin survive a later slot requeue.
 */
export function reviewOriginFromDispatchLease(task: WorkTask, lease?: WorkTask): ReviewCompletionOrigin | undefined {
	if (!lease || lease.id !== task.id) return undefined;
	if (!task.runId || lease.runId !== task.runId) return undefined;
	return reviewCompletionOrigin(lease);
}

export function completeReviewTask(
	board: WorkLedger,
	reviewTaskId: string,
	verdict: "PASS" | "REWORK" | "FAIL",
	evidence: string[] = [],
	origin?: ReviewCompletionOrigin
): { workerTask: WorkTask; reviewTask: WorkTask } {
	const revTask = board.tasks.find(t => t.id === reviewTaskId);
	if (!revTask) throw new Error(`Review task ${reviewTaskId} not found`);
	const targetId = revTask.parentTaskId || revTask.id.replace(/^W-rev-/, "W-");
	const workerTask = board.tasks.find(t => t.id === targetId);
	if (!workerTask) throw new Error(`Target worker task ${targetId} not found`);
	const liveVersion = deliveryVersionOf(workerTask);
	// The originating envelope is REQUIRED whenever more than one attempt epoch could exist, or whenever the
	// attempt is still executing. It is never manufactured from the current slot: the compile-compatible
	// four-argument shape is only allowed through the explicit single-epoch legacy boundary below.
	if (!origin) {
		const history = reviewAttemptHistoryOf(revTask);
		const slotLive = revTask.status === "running" || revTask.status === "uncertain" || revTask.status === "reviewing";
		const pinned = revTask.reviewedDeliveryVersion;
		const singleEpoch = history.length === 0 && (revTask.reviewEpoch ?? 1) === 1;
		if (!singleEpoch || slotLive || !pinned || pinned !== liveVersion) {
			throw new Error(`${revTask.id}: completeReviewTask has no captured originating identity and the legacy-safe boundary does not hold (epochs=${history.length + 1}, reviewEpoch=${revTask.reviewEpoch ?? 1}, status=${revTask.status}, live=${slotLive}, pinned=${pinned ?? "unset"}, liveDelivery=${liveVersion}). Nothing was settled. Capture reviewCompletionOrigin(reviewTask) at dispatch and pass it as the 5th argument; a requeued/reused attempt cannot be completed from the current slot.`);
		}
	}
	const mapped = verdict === "PASS" ? "PASS" : ("REWORK" as const);
	const raw = evidence.join("\n");
	return recordReview(board, {
		reviewTaskId: revTask.id,
		workerTaskId: workerTask.id,
		verdict: mapped,
		checks: [],
		defects: mapped === "PASS" ? [] : evidence,
		nextActions: [],
		raw,
		parsed: false,
		reasons: ["legacy_completeReviewTask"],
		// Only an origin captured at dispatch may name the attempt/lease. The legacy boundary pins the single
		// existing delivery and deliberately leaves identity unattributed (resolved by the ledger, not invented).
		deliveryVersion: origin?.deliveryVersion ?? (revTask.reviewedDeliveryVersion as string),
		...(origin?.attemptId ? { attemptId: origin.attemptId } : {}),
		...(origin?.reviewerRunId ? { reviewerRunId: origin.reviewerRunId } : {}),
		...(origin?.reviewerSessionId ? { reviewerSessionId: origin.reviewerSessionId } : {}),
		reviewerRole: revTask.role,
		createdAt: new Date().toISOString(),
	});
}

export function publishTasks(board: WorkLedger, taskIds?: string[]): WorkTask[] {
	const targets = taskIds ? board.tasks.filter(t => taskIds.includes(t.id)) : board.tasks.filter(t => t.status === "planned");
	const published: WorkTask[] = [];
	for (const task of targets) {
		if (task.status === "planned") {
			task.status = "ready";
			published.push(task);
		}
	}
	if (published.length > 0) board.revision++;
	return published;
}

export function nextDispatchableTasks(board: WorkLedger, maxSlots = 20, eligible: (task: WorkTask) => boolean = () => true): WorkTask[] {
	const batch = dispatchBatch(board, Infinity, eligible);
	return batch.slice(0, maxSlots);
}

export interface PruneReviewsOptions {
	dryRun?: boolean;
	/** Prune historical failed review tasks (default: true). */
	includeFailed?: boolean;
	/** Re-assign remaining open ready/queued non-cp review tasks (legacy ayton/cameron) to cp (default: true). */
	migrateLegacyRole?: boolean;
	/** Cancel legacy non-cp ready/queued review tasks on reported workers instead of migrating them to cp (default: false). */
	cancelLegacy?: boolean;
}

export interface PrunedReviewItem {
	id: string;
	status: WorkStatus;
	role: string;
	workerId: string;
	workerStatus: string;
	reason: string;
}

export interface PruneReviewsResult {
	pruned: PrunedReviewItem[];
	migratedToCp: Array<{ id: string; oldRole: string; workerId: string }>;
	keptActive: number;
	keptPendingCp: number;
	dryRun: boolean;
	/** D5: terminal legacy duplicates tombstoned into the surviving canonical slot (evidence retained verbatim).
	 * `id` is the original canonical id, `archivedAs` the unique archival id the tombstone was renamed to. */
	retiredDuplicates: Array<{ id: string; archivedAs: string; into: string; status: WorkStatus }>;
}

/**
 * Safely prune orphaned, terminal-worker, blocked-worker, duplicate, and historical failed W-rev-* tasks,
 * and optionally migrate legacy non-cp reviewers (ayton/cameron) to the sole default reviewer (cp).
 * Never mutates live/running review tasks or already-terminal tasks.
 */
export function pruneStaleReviews(board: WorkLedger, options: PruneReviewsOptions = {}): PruneReviewsResult {
	const dryRun = options.dryRun === true;
	const includeFailed = options.includeFailed !== false;
	const cancelLegacy = options.cancelLegacy === true;
	const migrateLegacyRole = options.migrateLegacyRole !== false && !cancelLegacy;

	const pruned: PrunedReviewItem[] = [];
	const migratedToCp: Array<{ id: string; oldRole: string; workerId: string }> = [];
	let keptActive = 0;
	let keptPendingCp = 0;

	const nowIso = new Date().toISOString();
	const isReview = (t: WorkTask) => t.id.startsWith("W-rev-") || Boolean(t.parentTaskId);
	const workerIdOf = (t: WorkTask) => t.parentTaskId || t.id.replace(/^W-rev-/, "W-");

	// D5: a fully closed legacy duplicate group has no other supported recovery (terminal tasks are skipped by
	// every prune rule and immutable via updateTask). Retire the surplus terminal slots as explicit tombstones,
	// keeping every task, evidence line, receipt and archived epoch — ambiguous open groups are left untouched.
	const duplicatePlans: RetainedDuplicatePlan[] = [];
	for (const id of new Set(board.tasks.map(t => t.id))) {
		const plan = retainedDuplicatePlan(board, id);
		if (plan) duplicatePlans.push(plan);
	}
	if (!dryRun) for (const plan of duplicatePlans) applyRetainedDuplicatePlan(board, plan);
	// A dry run predicts the archival ids from the current board without touching it (same derivation order).
	const previewIds = new Set(board.tasks.map(t => t.id));
	const retiredDuplicates: Array<{ id: string; archivedAs: string; into: string; status: WorkStatus }> = duplicatePlans.flatMap(plan =>
		plan.retired.map(duplicate => {
			const originalId = duplicate.retiredFrom ?? duplicate.id;
			if (!dryRun) return { id: originalId, archivedAs: duplicate.id, into: plan.survivor.id, status: duplicate.status };
			const archivedAs = nextRetiredArchivalId(previewIds, originalId);
			previewIds.add(archivedAs);
			return { id: originalId, archivedAs, into: plan.survivor.id, status: duplicate.status };
		}));

	// Identify the latest non-terminal review task per workerId so older duplicates can be pruned safely.
	const openReviewsByWorker = new Map<string, WorkTask[]>();
	for (const t of board.tasks) {
		if (!isReview(t) || terminalWork(t.status)) continue;
		const wid = workerIdOf(t);
		const list = openReviewsByWorker.get(wid) ?? [];
		list.push(t);
		openReviewsByWorker.set(wid, list);
	}
	const latestOpenRevIdByWorker = new Map<string, string>();
	for (const [wid, list] of openReviewsByWorker) {
		const live = list.filter(t => liveWork(t.status));
		const winner = live.length ? live[live.length - 1] : list[list.length - 1];
		latestOpenRevIdByWorker.set(wid, winner.id);
	}

	let mutated = false;
	for (const rev of board.tasks) {
		if (!isReview(rev) || terminalWork(rev.status)) continue;
		if (liveWork(rev.status)) {
			keptActive++;
			continue;
		}
		const wid = workerIdOf(rev);
		const worker = board.tasks.find(t => t.id === wid);
		const workerStatus = worker ? worker.status : "missing";

		let pruneReason: string | undefined;
		if (!worker) {
			pruneReason = `Pruned orphan review: target worker ${wid} is missing from ledger.`;
		} else if (terminalWork(worker.status)) {
			pruneReason = `Pruned stale review: target worker ${wid} is already ${worker.status}.`;
		} else if (worker.status === "blocked" || worker.status === "failed" || worker.status === "uncertain") {
			pruneReason = `Pruned stale review: target worker ${wid} is ${worker.status}.`;
		} else if (latestOpenRevIdByWorker.get(wid) && latestOpenRevIdByWorker.get(wid) !== rev.id) {
			pruneReason = `Pruned duplicate review: superseded by newer review ${latestOpenRevIdByWorker.get(wid)} for ${wid}.`;
		} else if (includeFailed && rev.status === "failed") {
			pruneReason = `Pruned historical failed review task for ${wid} (${workerStatus}).`;
		} else if (cancelLegacy && rev.role !== "cp" && (rev.status === "ready" || rev.status === "queued")) {
			pruneReason = `Pruned legacy ${rev.role} review task for ${wid} (${workerStatus}).`;
		}

		if (pruneReason) {
			pruned.push({ id: rev.id, status: rev.status, role: rev.role, workerId: wid, workerStatus, reason: pruneReason });
			if (!dryRun) {
				rev.status = "cancelled";
				rev.reason = pruneReason;
				rev.evidence = [...(rev.evidence ?? []), `prune-reviews:${workerStatus}`];
				rev.archivedAt = nowIso;
				mutated = true;
			}
			continue;
		}

		if (migrateLegacyRole && rev.role !== "cp" && (rev.status === "ready" || rev.status === "queued")) {
			const oldRole = rev.role;
			migratedToCp.push({ id: rev.id, oldRole, workerId: wid });
			if (!dryRun) {
				rev.role = "cp";
				rev.evidence = [...(rev.evidence ?? []), `migrated-reviewer-role:${oldRole}->cp`];
				mutated = true;
			}
		}
		keptPendingCp++;
	}

	if (mutated) board.revision++;
	return { pruned, migratedToCp, keptActive, keptPendingCp, dryRun, retiredDuplicates };
}

// ============================================================================
// BATCH 1 — pure control-policy helpers
// ============================================================================

/**
 * Batch 1 §1.1: true when a transition is ledger-metadata-only settlement —
 * moving a NON-live target into a terminal state (done/cancelled/superseded).
 * Such settlement must NOT be blocked by unrelated in-flight write-vs-read or
 * write-vs-write leases. A liveWork target (running/uncertain/reviewing) can
 * never be silently settled this way; updateTask's liveWork protections remain.
 */
export function isMetadataSettlementTransition(
	currentStatus: WorkStatus | null | undefined,
	nextStatus: WorkStatus | null | undefined,
): boolean {
	if (!nextStatus || !terminalWork(nextStatus)) return false;
	if (currentStatus && liveWork(currentStatus)) return false;
	if (!currentStatus) return true;
	return currentStatus !== nextStatus;
}

/** Cancellation safety decision for the first-class cancel action (Batch 1 §1.2). */
export type CancelDecision =
	| { action: "cancel"; reason: string }
	| { action: "stop_required"; sessionId: string }
	| { action: "blocked"; reason: string };

/**
 * Pure decision for cancelling a task. The caller executes any required child stop and only
 * applies `cancelled` when the child is confirmed stopped or was never actually live. When the
 * stop is unconfirmed the task must be left/marked blocked with retry/reconcile instructions —
 * never cancelled, and leases are never released.
 */
export function decideCancelAction(
	task: Pick<WorkTask, "status" | "sessionId" | "runId" | "dispatchedAt">,
	childActuallyLive: boolean,
): CancelDecision {
	if (terminalWork(task.status)) {
		return { action: "cancel", reason: `already terminal (${task.status}); recording cancellation only` };
	}
	const leased = Boolean(task.sessionId || task.runId || task.dispatchedAt);
	if (!leased) return { action: "cancel", reason: "no child lease/session/run recorded; never dispatched" };
	if (!childActuallyLive) {
		return { action: "cancel", reason: "child lease exists but the child is confirmed not live" };
	}
	if (!task.sessionId) {
		return { action: "blocked", reason: "task has a run lease but no sessionId; cannot target a stop. Reconcile (get_subagent_result / /team reconcile) to bind the session, then retry cancel." };
	}
	return { action: "stop_required", sessionId: task.sessionId };
}

/** Batch 1 §1.2: validate a steer target is a ledger-owned non-terminal task of this parent. */
export function validateSteerTarget(
	task: WorkTask | undefined,
	parentSessionId?: string,
): { ok: true } | { ok: false; reason: string } {
	if (!task) return { ok: false, reason: "task not found in ledger" };
	if (terminalWork(task.status)) {
		return { ok: false, reason: `task is terminal (${task.status}); cannot steer finished work` };
	}
	if (!task.sessionId) {
		return { ok: false, reason: "task has no child session bound; nothing to steer. Dispatch/resume it first." };
	}
	if (parentSessionId && task.parentSessionId && task.parentSessionId !== parentSessionId) {
		return { ok: false, reason: `task belongs to parent ${task.parentSessionId}, not ${parentSessionId}` };
	}
	return { ok: true };
}

// --------------------------------------------------------------------------
// Unified review policy (Batch 1 §1.4) — consolidates cpBriefExempt / isReviewExempt
// --------------------------------------------------------------------------

export interface ReviewPolicyInput {
	reviewTier?: "deterministic" | "llm" | "none" | "advisory";
	autoAccept?: boolean;
	reviewerRole?: string;
	declaredReadOnly?: boolean;
	id?: string; gateId?: string; kind?: TaskKind;
	riskTier?: "low" | "high";
	crossModule?: boolean;
}

export interface ReviewPolicyDecision {
	mode: "blocking" | "exempt" | "deterministic" | "advisory";
	/** Independent feedback may never move the worker into a blocking review lane. */
	advisory: boolean;
	/** Independent reviewer is mandatory for this registration. */
	requireIndependentReview: boolean;
	/** Scheduler should create a W-rev-* reviewer child on delivery. */
	spawnReviewerOnDelivery: boolean;
	/** Deterministic machine gates may settle automatically. */
	automaticSettlement: boolean;
	exemptByDefault: boolean;
	reason: string;
}

/**
 * Single unified review-policy decision path, replacing the parallel ad-hoc
 * cpBriefExempt / isReviewExempt rules:
 *  - explicit reviewerRole or reviewTier "llm"      => independent review forced
 *  - reviewTier "none"                              => NO reviewer spawn, even with autoAccept:false
 *    (the delivery just stays `reported` until the parent explicitly settles it done)
 *  - deterministic + autoAccept:true                => automatic settlement route
 *  - cp consult/read-only tasks                     => exempt
 *  - unset tier: cp/ayton/cameron default exempt; booker/bridges default require review
 */
export function decideReviewPolicy(
	role: string,
	input: ReviewPolicyInput,
	board?: WorkLedger,
): ReviewPolicyDecision {
	const decision = (mode: ReviewPolicyDecision["mode"], reason: string): ReviewPolicyDecision => ({
		mode, advisory: mode === "advisory",
		requireIndependentReview: mode === "blocking",
		spawnReviewerOnDelivery: mode === "blocking" || mode === "advisory",
		automaticSettlement: mode === "deterministic",
		exemptByDefault: mode === "exempt" || mode === "deterministic",
		reason,
	});
	// An explicitly selected reviewer changes WHO provides advisory feedback, never its non-gating nature.
	if (input.reviewerRole?.trim() || input.reviewTier === "llm") {
		return decision("blocking", input.reviewerRole?.trim()
			? `explicit reviewerRole ${input.reviewerRole} forces independent review`
			: 'reviewTier "llm" forces independent review');
	}
	const registered = input.id && board ? board.tasks.find(task => task.id === input.id) : undefined;
	const gated = Boolean(registered && ["booker", "bridges"].includes(role) && gateForSlice(board!, registered));
	if (gated) {
		if (input.autoAccept === true && hasMachineAssertions(registered!)) {
			return decision("deterministic", "validated Phase Gate owns semantics; machine-only autoAccept slice may self-settle");
		}
		return decision("exempt", "registered Phase Gate owns the slice's single integrated independent review");
	}
	// Advisory remains explicitly non-gating, regardless of the task's risk label.
	if (input.reviewTier === "advisory") {
		return decision("advisory", 'reviewTier "advisory" collects non-gating independent feedback');
	}
	if (input.riskTier === "high" || input.crossModule === true) {
		return decision("blocking", input.riskTier === "high" ? "high-risk delivery requires independent CP review" : "cross-module delivery requires independent CP review");
	}
	if (input.reviewTier === "none") {
		return decision("exempt", 'reviewTier "none" waives reviewer spawn (takes precedence over autoAccept:false)');
	}
	if (input.reviewTier === "deterministic" && input.autoAccept === true) {
		return decision("deterministic", "deterministic+autoAccept automatic settlement route");
	}
	if (role === "booker" || role === "bridges") {
		if (input.autoAccept === false) return decision("blocking", "autoAccept:false explicitly requests independent review");
		return decision("exempt", `${role} low-risk default review-exempt`);
	}
	if (input.autoAccept === false) {
		return decision("blocking", "autoAccept:false explicitly requests independent review");
	}
	if (input.declaredReadOnly) {
		return decision("exempt", "declared read-only task is review-exempt by default (explicit review opt-in still applies)");
	}
	if (role === "cp" || role === "ayton" || role === "cameron" || role === "parent") {
		return decision("exempt", `${role} default review-exempt`);
	}
	return decision("blocking", `${role} product-code default requires independent review`);
}

// --------------------------------------------------------------------------
// Retry-as-rework + amend validation (Batch 1 §1.3)
// --------------------------------------------------------------------------

const RETRYABLE_STATUSES: ReadonlySet<WorkStatus> = new Set(["reported", "reviewing", "failed", "blocked", "uncertain"]);

/**
 * In-place retry-as-rework keeps the SAME W-id (history is preserved in-place instead of
 * forcing replacement task IDs). Only non-terminal, non-live statuses may be retried, and a
 * leased uncertain/running child must be cancelled/reconciled first.
 */
export function canRetryAsRework(
	task: Pick<WorkTask, "status" | "sessionId" | "runId">,
): { ok: true } | { ok: false; reason: string } {
	if (terminalWork(task.status)) {
		return { ok: false, reason: `task is terminal (${task.status}); terminal work is never reopened — register follow-up work instead` };
	}
	if (!RETRYABLE_STATUSES.has(task.status)) {
		return {
			ok: false,
			reason: `retryAsRework requires status reported/reviewing/failed/blocked/uncertain, got "${task.status}"`,
		};
	}
	if ((task.status === "uncertain" || task.status === "running") && (task.sessionId || task.runId)) {
		return {
			ok: false,
			reason: "task still has a lease that may be live; use team_tasks cancel or verify childStopped first",
		};
	}
	return { ok: true };
}

/** Terminal work is immutable history: no silent acceptance weakening, no scope rewrite. */
export function canAmendTask(task: Pick<WorkTask, "status">): { ok: true } | { ok: false; reason: string } {
	if (terminalWork(task.status)) {
		return { ok: false, reason: `task is terminal (${task.status}); amendment would rewrite accepted history` };
	}
	return { ok: true };
}

/**
 * Batch 1 §1.3: in-place amendment of brief/acceptance/readPaths/writePaths/title/dependsOn,
 * plus retryAsRework. Pure ledger mutation — the caller (extension) must validate scope
 * conflicts against live leases BEFORE calling (see validateAmendScope).
 */
export interface AmendInput {
	id: string;
	workflowMode?: "quick" | "team";
	riskTier?: "low" | "high";
	crossModule?: boolean;
	routingReason?: string;
	requestIds?: string[];
	brief?: string;
	acceptance?: string[];
	readPaths?: string[];
	writePaths?: string[];
	title?: string;
	dependsOn?: TaskDep[];
	deliverables?: string[];
	gateTaskIds?: string[]; gateId?: string; gateCheckCommand?: string; gateFixFor?: string;
	retryAsRework?: boolean;
	/** Promote a planned/scouting intent task to ready once concrete writePaths are filled in. */
	publish?: boolean;
	reason: string;
	evidence: string[];
	by?: string;
}

/** Prospective scope validation shares registration's concrete-directory semantics and runs before mutation. */
function amendedShape(task: WorkTask, input: AmendInput, cwd: string): WorkTask {
	const candidate = { ...task,
		...(input.readPaths !== undefined ? { readPaths: paths(input.readPaths, "readPaths", cwd) } : {}),
		...(input.writePaths !== undefined ? { writePaths: paths(input.writePaths, "writePaths", cwd) } : {}),
		...(input.acceptance !== undefined ? { acceptance: strings(input.acceptance, "acceptance", true) } : {}),
		...(input.dependsOn !== undefined ? { dependsOn: parseDependencies(input.dependsOn) } : {}),
		...(input.deliverables !== undefined ? { deliverables: strings(input.deliverables, "deliverables") } : {}),
	};
	if (candidate.role === "cp" && candidate.writePaths.length) throw new Error(`${task.id}: cp tasks cannot own writes.`);
	if (candidate.readMode === "snapshot" && candidate.writePaths.length) throw new Error(`${task.id}: snapshot reads cannot own writes.`);
	for (const path of candidate.deliverables ?? []) {
		if (isAbsolute(path) || path.split(/[\\/]/).includes("..") || /[\\/]$/.test(path) || !path.trim()) throw new Error(`${task.id}: deliverables must be exact relative file paths without traversal.`);
		const full = resolve(cwd, path), covered = candidate.writePaths.some(scope => {
			const base = resolve(scopeBase(scope));
			return full === base || /\/(?:\*\*)?$/.test(scope) && full.startsWith(base.replace(/\/$/, "") + "/");
		});
		if (!covered) throw new Error(`${task.id}: deliverable not covered by writePaths: ${path}`);
	}
	const exempt = task.kind === "gate" || Boolean(task.parentTaskId) || task.role === "parent" || Boolean(task.splitWaiverReason)
		|| /\b(?:integrate|integration|merge|release|reconcile)\b/i.test(`${task.id} ${input.title ?? task.title}`);
	if (!exempt) {
		const directories = candidate.writePaths.filter(path => /\/(?:\*\*)?$/.test(path));
		const genericTest = directories.some(path => /(?:^|\/)(?:__)?tests?(?:\/|$)|specs?\//i.test(path));
		const source = candidate.writePaths.some(path => !/(?:^|\/)(?:__)?tests?(?:\/|$)|specs?\//i.test(path));
		if (directories.length >= 2 || genericTest && source && ["booker", "bridges"].includes(task.role)) throw new Error(`${task.id}: amendment introduces broad multi-directory/source-plus-generic-tests locks; use concrete files or a substantive split waiver.`);
		if (candidate.writePaths.length >= 6) throw new Error(`${task.id}: amendment exceeds five writePaths; group a bounded verification loop with a substantive split waiver.`);
	}
	const speculative = speculativeTaskProblem(candidate, cwd);
	if (speculative) throw new Error(speculative);
	return candidate;
}
export function amendTask(board: WorkLedger, input: AmendInput, cwd = process.cwd()): WorkTask {
	if (Object.keys(input).some(key => key.startsWith("_"))) throw new Error("Private engine/provenance fields cannot be amended.");
	const original = board.tasks.find(task => task.id === input.id);
	if (original?._gateAggregateFor) throw new Error(`${original.id}: engine-owned aggregate cannot be amended.`);
	if (original?.kind === "gate" && (original.runId || original.sessionId || original.dispatchedAt) && !terminalWork(original.status)) throw new Error(`${original.id}: reconcile the Gate attempt before changing its scope.`);
	const draft = structuredClone(board);
	const changed = amendTaskMutable(draft, input, cwd);
	normalizePhaseGraph(draft, cwd);
	reconcileSpeculativeInputs(draft);
	refreshPhaseGates(draft);
	commitLedgerDraft(board, draft);
	return board.tasks.find(task => task.id === changed.id)!;
}
function amendTaskMutable(board: WorkLedger, input: AmendInput, cwd: string): WorkTask {
	const task = board.tasks.find(t => t.id === input.id);
	if (!task) throw new Error(`Unknown task id: ${String(input.id)}.`);
	const guard = canAmendTask(task);
	if (!guard.ok) throw new Error(`${task.id}: ${guard.reason}`);
	if (!input.reason?.trim()) throw new Error(`${task.id}: amend requires a non-empty reason (audit trail).`);
	if (!Array.isArray(input.evidence) || !input.evidence.length) throw new Error(`${task.id}: amend requires evidence entries (authority reference).`);
	const requestIds = input.requestIds === undefined ? undefined : strings(input.requestIds, "requestIds", true);
	if (requestIds) {
		const invalid = requestIds.filter(id => !board.requests.some(request => request.id === id && request.status === "open"));
		if (invalid.length) throw new Error(`${task.id}: requestIds must reference open requests (${invalid.join(", ")}).`);
	}
	// Batch 3 §1c: amendments can introduce destructive operations post-registration — validate the
	// PROSPECTIVE merged state before any mutation, with the same evidence gate as addTasks.
	const destructiveProblem = destructiveOpEvidenceProblem({
		id: task.id,
		title: input.title !== undefined ? input.title : task.title,
		brief: input.brief !== undefined ? input.brief : task.brief,
		acceptance: input.acceptance !== undefined ? input.acceptance : task.acceptance,
	});
	if (destructiveProblem) throw new Error(destructiveProblem);
	// Batch 1 review M2 (validated BEFORE any mutation): the in-flight child enforces the scope baked into
	// its dispatch prompt, not the ledger — amending read/write paths on a live leased task cannot rebind
	// it, so the ledger would believe a scope the child never honors. Refuse unless retryAsRework
	// re-dispatches the task with the new scope in the same call.
	const prospective = amendedShape(task, input, cwd);
	const bindingChange = input.readPaths !== undefined || input.writePaths !== undefined || input.deliverables !== undefined || input.dependsOn !== undefined
		|| input.gateId !== undefined || input.gateTaskIds !== undefined || input.gateFixFor !== undefined || input.gateCheckCommand !== undefined;
	if (bindingChange && !input.retryAsRework
		&& (task.status === "running" || task.status === "uncertain") && (task.sessionId || task.runId)) {
		throw new Error(`${task.id}: readPaths/writePaths cannot be amended on a live (running/uncertain) leased task — the in-flight child still enforces the scope baked into its dispatch prompt, so the amendment would not be enforced. Fix: include retryAsRework:true so the task re-dispatches with the new scope, or wait for the child to finish and amend the non-live task.`);
	}

	const changed: string[] = [];
	const at = new Date().toISOString();
	// Batch 1 review L5: snapshot prior values of every mutable field BEFORE mutation so the
	// briefHistory entry supports forensic reconstruction of what the amendment replaced.
	const priorValues: Record<string, unknown> = {};
	if (requestIds) priorValues.requestIds = [...task.requestIds];
	if (input.brief !== undefined) priorValues.brief = task.brief;
	if (input.title !== undefined) priorValues.title = task.title;
	if (input.acceptance !== undefined) priorValues.acceptance = [...task.acceptance];
	if (input.readPaths !== undefined) priorValues.readPaths = [...task.readPaths];
	if (input.writePaths !== undefined) priorValues.writePaths = [...task.writePaths];
	if (input.dependsOn !== undefined) priorValues.dependsOn = [...task.dependsOn];
	if (input.retryAsRework) priorValues.status = task.status;

	if (input.retryAsRework) {
		const liveReview = currentBlockingReviews(board, task).find(review => liveWork(review.status) || !terminalWork(review.status) && Boolean(review.runId || review.sessionId || review.dispatchedAt));
		if (liveReview) throw new Error(`${task.id}: reconcile linked reviewer ${liveReview.id} before retry; a scope amendment cannot abandon its lease.`);
		const retry = canRetryAsRework(task);
		if (!retry.ok) throw new Error(`${task.id}: retryAsRework refused — ${retry.reason}`);
		// Preserve the prior attempt verbatim in evidence/history before reopening.
		const priorStatus = task.status;
		task.evidence = [...(task.evidence ?? []),
			`[RETRY-AS-REWORK] ${at} attempt closed at status=${priorStatus} delivery=${deliveryVersionOf(task)} reason=${input.reason}`,
			...input.evidence,
		];
		task.status = "ready";
		task.retryCount = (task.retryCount ?? 0) + 1;
		// Release finished-attempt identity so a fresh child may launch; review obligations and
		// deliveryVersion/artefactFingerprint STALE protection are pinned to the NEW deliveryVersion.
		delete task.runId; delete task.sessionId; delete task.dispatchedAt;
		delete task.structuredEvidence;
		delete task.acceptanceAudit;
		if (task._dependencyPins?.length) task._dependencyPinHistory = [...(task._dependencyPinHistory ?? []), { at, reason: input.reason, pins: structuredClone(task._dependencyPins) }];
		delete task._artifactPublication; delete task._dependencyPins; delete task._pendingSettlement; delete task._finishedDelivery; delete task._inputStale;
		// Batch 1 review H1: preserve the manual-dispatch hold on this return-to-ready so schedulerPump
		// cannot steal the re-dispatch (same guard as the updateTask requeue path). The durable origin
		// recorded in evidence at dispatch time is the source of truth.
		preserveManualDispatchOnReadyReturn(task, at);
		changed.push("retryAsRework");
	} else {
		task.evidence = [...(task.evidence ?? []), ...input.evidence];
	}

	if (input.brief !== undefined) {
		if (typeof input.brief !== "string") throw new Error(`${task.id}: brief must be a string.`);
		task.brief = input.brief;
		changed.push("brief");
	}
	if (requestIds) {
		task.requestIds = requestIds;
		changed.push("requestIds");
	}
	if (input.title !== undefined) {
		if (typeof input.title !== "string" || !input.title.trim()) throw new Error(`${task.id}: title must be a non-empty string.`);
		task.title = input.title.trim();
		changed.push("title");
	}
	if (input.workflowMode !== undefined) {
		if (!["quick", "team"].includes(input.workflowMode)) throw new Error(`${task.id}: workflowMode must be quick or team.`);
		priorValues.workflowMode = task.workflowMode; task.workflowMode = input.workflowMode; changed.push("workflowMode");
	}
	if (input.riskTier !== undefined) {
		if (!["low", "high"].includes(input.riskTier)) throw new Error(`${task.id}: riskTier must be low or high.`);
		priorValues.riskTier = task.riskTier; task.riskTier = input.riskTier; changed.push("riskTier");
	}
	if (input.crossModule !== undefined) {
		if (typeof input.crossModule !== "boolean") throw new Error(`${task.id}: crossModule must be a boolean.`);
		priorValues.crossModule = task.crossModule; task.crossModule = input.crossModule; changed.push("crossModule");
	}
	if (input.routingReason !== undefined) {
		if (typeof input.routingReason !== "string") throw new Error(`${task.id}: routingReason must be a string.`);
		priorValues.routingReason = task.routingReason; task.routingReason = input.routingReason.trim(); changed.push("routingReason");
	}
	if (input.acceptance !== undefined) {
		if (!Array.isArray(input.acceptance) || !input.acceptance.length || !input.acceptance.every(a => typeof a === "string" && a.trim())) {
			throw new Error(`${task.id}: acceptance must be a non-empty array of non-empty strings.`);
		}
		priorValues.acceptanceAudit = task.acceptanceAudit;
		task.acceptance = input.acceptance.map(a => a.trim());
		changed.push("acceptance");
	}
	if (input.readPaths !== undefined) {
		if (!Array.isArray(input.readPaths) || !input.readPaths.every(p => typeof p === "string")) throw new Error(`${task.id}: readPaths must be a string array.`);
		task.readPaths = prospective.readPaths;
		changed.push("readPaths");
	}
	if (input.writePaths !== undefined) {
		if (!Array.isArray(input.writePaths) || !input.writePaths.every(p => typeof p === "string")) throw new Error(`${task.id}: writePaths must be a string array.`);
		if (task.role === "cp" && input.writePaths.length) throw new Error(`${task.id}: cp tasks cannot own writes; amend refused.`);
		task.writePaths = prospective.writePaths;
		if (task.writePaths.length > 0 && task.declaredReadOnly) task.declaredReadOnly = false;
		changed.push("writePaths");
	}
	if (input.publish && task.status === "planned") {
		task.stage = "publish";
		task.status = "ready";
		changed.push("publish");
	}
	if (input.dependsOn !== undefined) {
		const nextDeps = prospective.dependsOn, nextIds = dependencyIds(nextDeps);
		const missing = nextIds.filter(d => !board.tasks.some(t => t.id === d));
		if (missing.length) throw new Error(`${task.id}: dependsOn references unknown tasks: ${missing.join(", ")}.`);
		if (nextIds.includes(task.id)) throw new Error(`${task.id}: cannot depend on itself.`);
		// Batch 1 review M1: cancelled dependencies never satisfy (silent deadlock), and transitive
		// cycles created by amendment are never detected by the registration-time check — validate both.
		const cancelledDeps = nextIds.filter(d => {
			const dep = board.tasks.find(t => t.id === d);
			return dep && (dep.status === "cancelled" || dep.status === "superseded");
		});
		if (cancelledDeps.length) {
			throw new Error(`${task.id}: dependsOn references cancelled/superseded tasks (${cancelledDeps.join(", ")}) which can never satisfy — the task would deadlock. Fix: remove them or register live replacements first.`);
		}
		const priorDependsOn = task.dependsOn;
		task.dependsOn = nextDeps;
		// Full-board transitive cycle check, same DFS semantics as registration. On failure the
		// dependsOn mutation is rolled back so the board is never left in an unschedulable state.
		const visiting = new Set<string>(), visited = new Set<string>();
		const visit = (id: string) => {
			if (visiting.has(id)) throw new Error(`${task.id}: amending dependsOn introduces a dependency cycle involving ${id}. dependsOn was rolled back; fix the chain and retry.`);
			if (visited.has(id)) return;
			visiting.add(id);
			for (const dep of dependencyIds(board.tasks.find(t => t.id === id)?.dependsOn ?? [])) visit(dep);
			visiting.delete(id); visited.add(id);
		};
		try { for (const t of board.tasks) visit(t.id); } catch (error) {
			task.dependsOn = priorDependsOn;
			throw error;
		}
		changed.push("dependsOn");
	}
	if (input.deliverables !== undefined) {
		priorValues.deliverables = task.deliverables;
		task.deliverables = prospective.deliverables; changed.push("deliverables");
	}
	for (const field of ["gateId", "gateTaskIds", "gateCheckCommand", "gateFixFor"] as const) {
		if (input[field] === undefined) continue;
		priorValues[field] = task[field];
		if (field === "gateTaskIds") task.gateTaskIds = strings(input.gateTaskIds, "gateTaskIds");
		else { if (typeof input[field] !== "string") throw new Error(`${task.id}: ${field} must be a string.`); task[field] = input[field] as string; }
		changed.push(field);
	}
	// Deliverable declarations remain machine-audited after every scope/AC amendment, including old ones.
	for (const path of task.deliverables ?? []) { const criterion = `artifact:${path}`; if (!task.acceptance.some(ac => ac.replace(/\s+/g, "").toLowerCase().includes(criterion.toLowerCase()))) task.acceptance.push(criterion); }
	if (!changed.length) throw new Error(`${task.id}: amend changed nothing; supply at least one mutable field.`);

	if ((input.acceptance !== undefined || input.deliverables !== undefined || input.writePaths !== undefined) && !input.retryAsRework && (task.status === "reported" || task.status === "reviewing")) {
		const verdicts = computeAcceptanceAudit(task.acceptance, {
			executions: task.structuredEvidence?.executions ?? [],
			cwd,
			dispatchedAt: task.dispatchedAt,
			worktreePath: task.worktreePath,
		});
		task.acceptanceAudit = verdicts.length ? acceptanceAuditLines(verdicts) : undefined;
	}

	task.briefHistory = [...(task.briefHistory ?? []), {
		at, reason: input.reason, by: input.by,
		...(input.brief !== undefined ? { brief: input.brief } : {}),
		fields: changed,
		// Batch 1 review L5: prior values of the changed fields for forensic reconstruction.
		prior: priorValues,
	}];
	board.revision++;
	return task;
}

// --------------------------------------------------------------------------
// Batch 3 §1c — destructive-operation verification-evidence gate
//
// A heuristic guard rail, NOT a sandbox. Detection is a pure regex scan over the
// task's own declared text (title/brief/acceptance); no git is ever executed here.
// When destructive operations are detected, the task's acceptance array must carry
// a READ-ONLY verification step (rev-list / branch --merged / status --porcelain /
// worktree list) that runs BEFORE the destructive step — never dispatch destructive
// ops on a scout's subjective say-so alone. Opt-out for benign regenerable overwrites:
// include the literal token [destructive-ok] in title/brief/acceptance.
// --------------------------------------------------------------------------

/** Patterns that mark an operation destructive for git/data state. */
const DESTRUCTIVE_OP_PATTERNS: Array<{ re: RegExp; label: string }> = [
	{ re: /git\s+branch\s+-[a-zA-Z]*D\b/, label: "git branch -D" },
	{ re: /git\s+worktree\s+remove\b[^\n]*--force/i, label: "git worktree remove --force" },
	{ re: /git\s+push\b[^\n]*(?:--force|-f\b)/i, label: "git push --force" },
	{ re: /git\s+reset\s+--hard/i, label: "git reset --hard" },
	{ re: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f|\brm\s+-[a-zA-Z]*f[a-zA-Z]*r/i, label: "rm -rf" },
	{ re: /force[- ]overwrite/i, label: "force-overwrite" },
	{ re: /git\s+clean\s+-[a-zA-Z]*f/i, label: "git clean -f" },
	{ re: /(?:restore|recover|recreate)[^\n]*\b(?:branch(?:es)?|worktrees?)\b|\b(?:branch(?:es)?|worktrees?)\b[^\n]*(?:restore|recover|recreate)/i, label: "branch/worktree recovery" },
];
/** Read-only verification commands that prove a destructive op is safe (merge state, clean tree). */
const READONLY_VERIFICATION_RE = /git\s+rev-list\b|git\s+branch\s+--merged|git\s+status\s+--porcelain|git\s+worktree\s+list\b|--left-right/i;
/** Explicit operator opt-out for benign regenerable-artifact overwrites. */
export const DESTRUCTIVE_OP_OPTOUT_TOKEN = "[destructive-ok]";

export interface DestructiveOpHit {
	label: string;
	/** Which surface carried the marker: title, brief, or acceptance (with index). */
	surface: string;
}

/**
 * Scan a task-shaped record (title/brief/acceptance) for destructive-operation markers.
 * Pure; never inspects the filesystem or runs git. Returns [] when the opt-out token is present.
 */
export function detectDestructiveOperation(task: { title?: string; brief?: string; acceptance?: string[] }): DestructiveOpHit[] {
	const surfaces: Array<[string, string]> = [];
	if (typeof task.title === "string") surfaces.push(["title", task.title]);
	if (typeof task.brief === "string") surfaces.push(["brief", task.brief]);
	if (Array.isArray(task.acceptance)) task.acceptance.forEach((a, i) => surfaces.push([`acceptance[${i}]`, String(a)]));
	if (surfaces.some(([, body]) => body.includes(DESTRUCTIVE_OP_OPTOUT_TOKEN))) return [];
	const hits: DestructiveOpHit[] = [];
	for (const [surface, body] of surfaces) {
		for (const { re, label } of DESTRUCTIVE_OP_PATTERNS) {
			if (re.test(body) && !hits.some(h => h.label === label && h.surface === surface)) hits.push({ label, surface });
		}
	}
	return hits;
}

/**
 * Validate that a task carrying destructive operations also carries read-only verification
 * evidence requirements in acceptance. Returns an error string when the gate fails, else null.
 * The verification is part of the TASK's own execution contract (re-checked by the child at
 * execution time), not a one-time add-time snapshot — evidence captured at registration goes
 * stale as branches gain commits.
 */
export function destructiveOpEvidenceProblem(task: { id?: string; title?: string; brief?: string; acceptance?: string[] }): string | null {
	const hits = detectDestructiveOperation(task);
	if (!hits.length) return null;
	const acceptance = Array.isArray(task.acceptance) ? task.acceptance : [];
	if (hits.some(hit => hit.label === "branch/worktree recovery")
		&& !acceptance.some(step => /git\s+rev-list\b[^\n]*--left-right[^\n]*--count/i.test(String(step)))) {
		return `${task.id ?? "(task)"}: branch/worktree recovery detected, but acceptance lacks a target-aware uniqueness check. `
			+ "Before recreating anything, capture `git rev-list --left-right --count <actual-target>...<branch>` and require the branch to contain commits that are genuinely absent from the target. "
			+ "An ancestor branch with zero unique commits is already integrated and must not trigger recovery.";
	}
	const verificationSteps = acceptance.filter(a => READONLY_VERIFICATION_RE.test(String(a)));
	if (verificationSteps.length === 0) {
		const labels = [...new Set(hits.map(h => h.label))].join(", ");
		return `${task.id ?? "(task)"}: destructive operation(s) detected (${labels}) but acceptance carries NO read-only verification step. Destructive ops must never execute on a scout's subjective say-so alone. Fix: add an acceptance entry requiring the child to FIRST capture read-only verification output — e.g. \`git rev-list --left-right --count target...branch\` (0 left-only commits), \`git branch --merged\`, \`git status --porcelain\` (clean), or \`git worktree list\` — and attach that output as evidence BEFORE running the destructive step. For benign regenerable-artifact overwrites only, opt out explicitly with the token ${DESTRUCTIVE_OP_OPTOUT_TOKEN} in title/brief/acceptance.`;
	}
	return null;
}

// --------------------------------------------------------------------------
// Batch 3 §1a — atomic add + dispatch: honest preflight/rollback design
//
// What is genuinely atomic (already, since Batch 1/2): the ledger mutation itself.
// team_tasks operates on a structuredClone and only commits when validation passes —
// validateTaskAddition is all-or-nothing, so a malformed batch never lands partially.
//
// What is NOT atomic and cannot be: dispatch. The scheduler pump launches children in a
// separate asynchronous pass AFTER the ledger write, and runtime failure modes
// (host tool unavailability, launch exceptions, concurrency saturation) cannot be known
// at add time. Worktree tasks cannot even be preflighted — they materialize inside the
// pump. manualDispatch tasks are intentionally undispatched, never failures. Reviewer
// fanout can split batches deliberately. We do NOT fake atomicity over any of this.
//
// What we add instead: rollback-to-draft for the ONLY true waste case — a batch whose
// own tasks were ACTUALLY attempted by the pump and ALL failed (nothing in the batch
// launched). Such rows would otherwise sit ready/failed with a retry hold or burned
// terminal state, and their IDs could never be reused. Rolling them back to
// planned/draft (the existing publishTasks machinery re-publishes them later) preserves
// the failure evidence on the task rows and returns the batch to a re-publishable state.
// Never rolled back: partial launches (some launched), manualDispatch tasks, draft
// tasks, dependency-blocked rows, and rows the pump never attempted (a daemon retry or
// host-tool wait may still launch them — they are recoverable, not waste).
// --------------------------------------------------------------------------

export interface DispatchRollbackAssessment {
	rollback: boolean;
	reason: string;
	/** Newly added task ids that were attempted-and-failed (rollback candidates). */
	candidates: string[];
}

/**
 * Pure assessment. `pumpErrors` entries are strings shaped "W-id: <error>"; launch
 * rollback inside the pump only pushes an error for tasks it actually attempted.
 */
export function assessFullDispatchFailure(opts: {
	newIds: string[];
	board: WorkLedger;
	launched: string[];
	pumpErrors: string[];
	autoDispatch: boolean;
	stage?: string;
}): DispatchRollbackAssessment {
	const none = { rollback: false, reason: "", candidates: [] as string[] };
	if (!opts.newIds.length) return none;
	if (opts.autoDispatch === false || opts.stage === "draft") {
		return { ...none, reason: "manualDispatch/draft additions are intentionally undispatched, not failures" };
	}
	if (opts.launched.length > 0) {
		return { ...none, reason: "partial launch — never roll back a batch that produced running children" };
	}
	if (!opts.pumpErrors.length) {
		return { ...none, reason: "no dispatch attempted (concurrency saturation, dependency gates, or host-tool wait) — queued rows are recoverable, not waste" };
	}
	if (opts.pumpErrors.some(e => /pump_in_progress|draining since/.test(e))) {
		return { ...none, reason: "pump re-entry/drain is transient — the next pump retries these rows" };
	}
	// Identify which NEW ids the pump actually attempted (an error entry carries their id prefix).
	const attempted = opts.newIds.filter(id => opts.pumpErrors.some(e => e.startsWith(`${id}:`) || e.startsWith(`${id} `)));
	const newTasks = opts.board.tasks.filter(t => opts.newIds.includes(t.id));
	const autoDispatchable = newTasks.filter(t => !t.manualDispatch && t.status !== "planned");
	if (!autoDispatchable.length) return { ...none, reason: "every new task is manual or draft — nothing was expected to dispatch" };
	if (attempted.length === 0) return { ...none, reason: "pump errors do not name any new task — the failure is not attributable to this batch" };
	return {
		rollback: true,
		reason: `auto-dispatch fully failed for ${attempted.length} attempted new task(s): ${opts.pumpErrors.filter(e => attempted.some(id => e.startsWith(id))).join("; ").slice(0, 300)}`,
		candidates: attempted,
	};
}

/**
 * Apply rollback-to-draft in place: attempted-and-failed new tasks return to
 * planned/draft with the failure recorded in evidence. Attempt lineage (sessionId/runId)
 * of any PRIOR child is preserved by the pump's own rollback; rollback-to-draft never
 * erases evidence — it only resets the lifecycle position so publishTasks can retry the
 * batch cleanly. Returns the ids actually rolled back.
 */
export function rollbackDispatchedBatchToDraft(board: WorkLedger, ids: string[]): string[] {
	const rolledBack: string[] = [];
	for (const id of ids) {
		const task = board.tasks.find(t => t.id === id);
		if (!task || !["ready", "queued", "failed", "blocked"].includes(task.status)) continue;
		if ((task as { dispatchAttempts?: number }).dispatchAttempts ?? 0) {
			// Attempted rows only; a row the pump never touched stays queued for retry.
		} else if (task.status !== "failed") continue;
		task.status = "planned";
		task.stage = "draft";
		delete (task as { nextRetryAt?: number }).nextRetryAt;
		delete (task as { dispatchAttempts?: number }).dispatchAttempts;
		if (task.manualDispatch) {
			delete task.manualDispatch;
			delete task.manualDispatchReason;
			delete task.manualDispatchAt;
		}
		task.evidence = [...(task.evidence ?? []), `[ROLLBACK-TO-DRAFT] ${new Date().toISOString()} auto-dispatch fully failed; task returned to draft — review the failure, fix the cause, then re-publish (team_tasks action "publish").`];
		rolledBack.push(id);
	}
	if (rolledBack.length) board.revision++;
	return rolledBack;
}

// --------------------------------------------------------------------------
// Batch 3 §2b — unified read-only child lifecycle view
//
// One call joins what used to be scattered across the ledger, the lease map and
// recovery helpers so the parent can judge whether a child is truly stopped-stable
// and safe to settle. PURE: all liveness is injected as a probe, so unit tests need
// no host, and the view itself never mutates state, never triggers the scheduler pump.
// HONESTY CONTRACT: writesCommitted is a heuristic — the ledger has never tracked
// byte-level write commits; it means "this attempt no longer writes" (non-live status
// with delivery evidence or terminal settlement). terminated is null when the probe
// cannot decide (hosted children without a terminal snapshot, children of another
// host process) — unknown confidence is surfaced, never guessed.
// --------------------------------------------------------------------------

export interface ChildLifecycleProbe {
	/** true = proven live; false = proven terminated; null/undefined = cannot tell. */
	(sessionId: string, task: WorkTask): boolean | null | undefined;
}

export interface ChildLifecycleEntry {
	id: string;
	role: string;
	status: WorkStatus;
	sessionId?: string;
	runId?: string;
	dispatchedAt?: string;
	executionTransport?: string;
	/** true = proven terminated; false = possibly still running; null = unknown confidence. */
	terminated: boolean | null;
	/** "yes" the attempt no longer writes; "no" it is live; "unknown" when evidence is absent. */
	writesCommitted: "yes" | "no" | "unknown";
	/** Lease ownership: live lease held by this task's current attempt. */
	leaseLive: boolean;
	/** Live tasks/leases whose scope conflicts with this task (or hold its own scope). */
	liveConflictHolders: string[];
	/** Conservative settle judgement with reasons; unknown-confidence never reads as safe. */
	safeToSettle: boolean;
	safeToSettleReasons: string[];
}

export function buildChildLifecycleView(
	board: WorkLedger,
	leaseList: Array<WorkTask>,
	probe?: ChildLifecycleProbe,
	filterIds?: string[],
	now = Date.now(),
): ChildLifecycleEntry[] {
	// Mirror of the extension's isLeaseSettledOnBoard: a lease is settled when the board copy of the
	// same task is no longer live at the lease's run/session identity.
	const leaseSettled = (lease: WorkTask): boolean => {
		const boardTask = board.tasks.find(t => t.id === lease.id);
		if (!boardTask || liveWork(boardTask.status)) return false;
		if (lease.runId && boardTask.runId === lease.runId) return true;
		if (terminalWork(boardTask.status) && lease.sessionId && boardTask.sessionId === lease.sessionId) return true;
		return false;
	};
	const liveLeases = leaseList.filter(l => liveWork(l.status) && !leaseSettled(l));
	const targets = board.tasks.filter(t => !filterIds || filterIds.includes(t.id));
	return targets.map(task => {
		// terminated: probe-injected, with explicit unknown confidence. Never infer termination
		// from a non-live ledger status alone — a branch rollback can leave status non-live while
		// the child still runs (the same fail-closed argument as the cancel path).
		let terminated: boolean | null = null;
		if (task.sessionId && probe) {
			const verdict = probe(task.sessionId, task);
			if (verdict === true) terminated = false;
			else if (verdict === false) terminated = true;
		}
		// Never-dispatched tasks have no child to terminate.
		if (!task.sessionId && !task.runId && !task.dispatchedAt) terminated = true;
		const ownLease = liveLeases.find(l => l.id === task.id);
		const conflictHolders = new Set<string>();
		for (const other of liveLeases) {
			if (other.id !== task.id && !taskConflict(task, other, board)) continue;
			if (other.id !== task.id && reviewingReadAllowed(task, other)) continue;
			conflictHolders.add(other.id);
		}
		for (const other of board.tasks) {
			if (other.id === task.id) continue;
			if (!scopeBlockingLive(board, other, now)) continue;
			if (!taskConflict(task, other, board) || reviewingReadAllowed(task, other)) continue;
			conflictHolders.add(other.id);
		}
		const leaseLive = Boolean(ownLease);
		const hasDeliveryEvidence = (task.evidence ?? []).length > 0;
		const writesCommitted: ChildLifecycleEntry["writesCommitted"] =
			liveWork(task.status) ? "no"
			: terminalWork(task.status) || task.status === "reported" || hasDeliveryEvidence ? "yes"
			: "unknown";
		const reasons: string[] = [];
		if (liveWork(task.status)) reasons.push(`ledger status ${task.status} is live`);
		if (leaseLive) reasons.push(`live lease held (${ownLease!.status}${ownLease!.sessionId ? `, session ${ownLease!.sessionId}` : ""})`);
		if (terminated === false) reasons.push("liveness probe says the child may still be running");
		if (terminated === null && (task.sessionId || task.runId || task.dispatchedAt)) reasons.push("termination UNKNOWN — probe cannot confirm the child stopped (hosted or cross-process child); verify before settling");
		if (writesCommitted !== "yes") reasons.push(writesCommitted === "no" ? "attempt may still write" : "writes committed unknown — no delivery evidence recorded");
		const safeToSettle = reasons.length === 0 && terminalWork(task.status);
		if (!terminalWork(task.status) && !liveWork(task.status)) {
			// Non-live, non-terminal (blocked/failed/reported...): settle only with all-clear signals.
			const settleable = !leaseLive && terminated === true && writesCommitted !== "no";
			return {
				id: task.id, role: task.role, status: task.status,
				sessionId: task.sessionId, runId: task.runId, dispatchedAt: task.dispatchedAt,
				executionTransport: task.executionTransport,
				terminated, writesCommitted, leaseLive,
				liveConflictHolders: [...conflictHolders],
				safeToSettle: settleable && reasons.filter(r => !r.includes("UNKNOWN")).length === 0,
				safeToSettleReasons: reasons.length ? reasons : ["stopped-stable: no live lease, termination confirmed, writes no longer in flight"],
			};
		}
		return {
			id: task.id, role: task.role, status: task.status,
			sessionId: task.sessionId, runId: task.runId, dispatchedAt: task.dispatchedAt,
			executionTransport: task.executionTransport,
			terminated, writesCommitted, leaseLive,
			liveConflictHolders: [...conflictHolders],
			safeToSettle,
			safeToSettleReasons: reasons.length ? reasons : ["terminal and stable"],
		};
	});
}

// --------------------------------------------------------------------------
// Error message helpers (Batch 1 §1.1) — actionable lock/scope rejections
// --------------------------------------------------------------------------

/** Build a lock/scope rejection that names holder task ids and concrete next actions. */
export function formatHolderRejection(opts: {
	kind: "write-read" | "write-write" | "strict-reader" | "same-task";
	path: string;
	holderIds: string[];
	extra?: string;
}): string {
	const holders = opts.holderIds.join(", ") || "unknown";
	const lines = [
		`Lease conflict (${opts.kind}) on "${opts.path}" held by task(s): ${holders}.`,
		`Next actions:`,
		`  1. Wait for ${holders} to finish, then retry, or`,
		`  2. Cancel the holder: team_tasks action "cancel" with updates [{ id: "<holder-id>", reason: "...", evidence: ["<user authority>"] }], or`,
		`  3. If the holder is stuck: verify the child actually stopped, then team_tasks update with childStopped:true + status "blocked".`,
	];
	// Batch 3 §1b: same-file contention is usually a decomposition artifact. When writers collide on the
	// same core file, the actionable plan is auto worktree fanout + a serial integration task — demand a
	// splitWaiverReason only when the contention is genuinely indivisible.
	if (opts.kind === "write-write" || opts.kind === "write-read") {
		lines.push(
			`Fanout alternative (preferred for same-core-file contention):`,
			`  4. Split the contending work into per-file/per-slice tasks each writing in its own git worktree (isolation:"worktree" per task, or enable autoWorktreeOnConflict so the scheduler provisions clones automatically), then register a SERIAL integration task — title containing "integrate"/"merge" is exempt from the granularity gate — with dependsOn covering every fanout task, which merges each task-owned branch into the shared workspace one at a time AFTER all fanout tasks terminate. The integration task must depend on completion, never widen its writePaths while fanout writers are live.`,
			`  Notes: fanout requires a git repository and native transport (hosted spawn_subsession cannot set cwd — hosted tasks stay serial); never fan out pure documentation/checklist/report files. Use splitWaiverReason only when the same-file contention is strictly indivisible.`,
		);
	}
	if (opts.extra) lines.push(opts.extra);
	return lines.join("\n");
}

// --------------------------------------------------------------------------
// Batch 2 §2.1 — first-class structured acceptance evidence
// --------------------------------------------------------------------------

/** One harness-observed execution of a bash command, in execution order (never deduplicated). */
export interface EvidenceExecution {
	command: string;
	/** 0 = the completed toolResult was not an error; nonzero = authoritative observed failure. */
	exitCode: number;
}

/** One executed command the worker cites in its report, normalized into a machine-usable record. */
export interface EvidenceCommand {
	command: string;
	/** 0 = clean exit when derivable from the report/probe; undefined = unknown/unobserved. */
	exitCode?: number;
	/** Test-count summary when the report states one (never auto-trusted without an exit code). */
	counts?: { pass?: number; fail?: number; total?: number };
	/** Commit sha explicitly tied to this command, when cited. */
	sha?: string;
	summary?: string;
}

/**
 * Structured evidence kept SEPARATELY from prose logs. Reports still carry their human-readable
 * text in task.evidence[0..2]; this field is the machine-preferred record for acceptance, recovery
 * and evidence verification (verifyEvidenceRefs prefers these command rows over re-parsed prose).
 */
export interface StructuredEvidence {
	commands: EvidenceCommand[];
	/**
	 * v1.3.1 acceptance binding: ordered harness-observed executions in the attempt window.
	 * This is the ONLY ground truth autoAcceptTask consults for exit-code assertions — report
	 * prose never satisfies an exit criterion. Rows are replaced wholesale whenever a fresh
	 * extraction carries any rows (the probe window is monotonic within one attempt), so a
	 * later re-execution of the same command supersedes its earlier failure (last-wins).
	 */
	executions?: EvidenceExecution[];
	/** Repo-relative or absolute artefact paths the report cites (files produced/verified). */
	artifacts: string[];
	gitSha?: string;
	/** Absolute path of the durable full report when it exceeded the inline clipping budget. */
	fullReportPath?: string;
	/** Extraction provenance: text length the extraction ran over (full report when available). */
	sourceLength: number;
	extractedAt: string;
}

/** Inline evidence clipping budget, kept in lockstep with the extensions/team.ts ingestion path. */
export const REPORT_INLINE_CLIP = 1800;

/**
 * A lease is an execution/scope index, never a second delivery ledger. Keep every field consumed by
 * conflict, publication, review-origin and lifecycle guards; reports, executions and history remain
 * complete on the authoritative WorkTask. Empty evidence preserves the existing WorkTask view used
 * by observeTask/taskConflict without copying requeue tokens or reports into this index.
 */
export const CHILD_LEASE_FIELDS = [
	"id", "title", "requestIds", "role", "dependsOn", "readPaths", "writePaths", "acceptance", "status", "reason",
	"workflowMode", "riskTier", "crossModule", "routingReason",
	"kind", "gateId", "gateTaskIds", "gateCheckCommand", "gateFixFor", "artifactReadyReversible",
	"readMode", "declaredReadOnly", "sharedResources", "isolation", "worktreePath", "worktreeOwned", "worktreeBranch", "autoWorktreeFailedAt",
	"runId", "sessionId", "dispatchedAt", "completedAt", "archivedAt", "executionTransport", "retryCount", "completedNotifiedRunId",
	"parentTaskId", "reviewTier", "reviewerRole", "reviewAdvisory", "retiredInto", "retiredFrom", "autoAccept", "reviewedDeliveryVersion", "reviewAttemptId", "reviewEpoch", "reviewFingerprint", "reviewAttempts",
	"manualDispatch", "manualDispatchReason", "manualDispatchAt", "stage", "queueNote",
	"_finishedDelivery", "_artifactPublication", "_inputStale", "_dependencyPins", "_pendingSettlement", "_worktreeCommitProof", "_contractPath", "_contractHash",
	"_gateAggregateFor", "_gateWorkspace", "_gateEpoch", "_gateManifestHash", "_gateManifestPath", "_gateManifestArtifactHash", "_gateBaseSha", "_gateReviewSessionId", "_gateAffectedTaskIds",
	"deliverables",
] as const satisfies readonly (keyof WorkTask)[];

export type ChildLeaseRecord = WorkTask & { leaseVersion: 1; parentSessionId?: string; parentSessionFile?: string };

export function projectChildLease(
	task: WorkTask,
	owner: { parentSessionId?: string; parentSessionFile?: string } = {},
): ChildLeaseRecord {
	const lease = { leaseVersion: 1, evidence: [] } as unknown as ChildLeaseRecord;
	for (const key of CHILD_LEASE_FIELDS) {
		if (task[key] !== undefined) (lease as unknown as Record<string, unknown>)[key] = structuredClone(task[key]);
	}
	const prior = task as WorkTask & { parentSessionId?: string; parentSessionFile?: string };
	if (owner.parentSessionId ?? prior.parentSessionId) lease.parentSessionId = owner.parentSessionId ?? prior.parentSessionId;
	if (owner.parentSessionFile ?? prior.parentSessionFile) lease.parentSessionFile = owner.parentSessionFile ?? prior.parentSessionFile;
	return lease;
}

const COUNTS_RE = /(\d+)\s+(?:passed|passing)(?:\s*[,;/+]\s*(\d+)\s+fail(?:ed|ing)?)?/i;
const FAIL_COUNTS_RE = /(\d+)\s+fail(?:ed|ing)?(?:\s*[,;/+]\s*(\d+)\s+pass(?:ed|ing)?)?/i;
const TOTAL_COUNTS_RE = /(\d+)\s+tests?\b/i;

/**
 * Extract a structured evidence record from free report text. Pure: no IO.
 * `observedCommands` are the commands the harness actually watched the child run (probe); a cited
 * command that was never observed keeps exitCode undefined — structured evidence is an extraction
 * record, not a trust bypass.
 */
export function extractStructuredEvidence(
	reportText: string,
	refs: Array<{ kind: string; raw: string; path?: string; command?: string }>,
	options?: {
		observedCommands?: string[];
		observedFailures?: string[];
		/** v1.3.1: ordered harness-observed executions; carried verbatim into the record. */
		observedExecutions?: EvidenceExecution[];
		fullReportPath?: string;
		now?: string;
	},
): StructuredEvidence {
	const text = typeof reportText === "string" ? reportText : "";
	const observed = options?.observedCommands ?? [];
	const failedObserved = options?.observedFailures ?? [];
	const executions = (options?.observedExecutions ?? []).map(row => ({ command: row.command, exitCode: row.exitCode }));
	const commands = new Map<string, EvidenceCommand>();
	const seenSha = (() => {
		const m = text.match(/\b(?:commit|sha|rev(?:ision)?)[:\s#@]*([0-9a-f]{7,40})\b/i);
		return m ? m[1] : undefined;
	})();

	// Augment the citation-extracted refs: worker prose very often writes "Ran `cmd`" without the
	// colon/`$` prefix the strict citation grammar requires. These rows are still not auto-trusted —
	// exit codes only ever come from harness-observed execution — but the record must exist.
	const augmented = [...refs];
	const alreadyCited = new Set(refs.filter(r => r.kind === "command").map(r => (r.command ?? r.raw).replace(/\s+/g, " ").trim()));
	for (const match of text.matchAll(/\b(?:ran|run|execute(?:d)?|invoked)\s+`([^`\n]{3,300})`/gi)) {
		const cmd = match[1].replace(/^\$\s*/, "").replace(/\s+/g, " ").trim();
		if (cmd && !alreadyCited.has(cmd)) {
			alreadyCited.add(cmd);
			augmented.push({ kind: "command", raw: cmd, command: cmd });
		}
	}

	for (const ref of augmented) {
		if (ref.kind !== "command") continue;
		const raw = (ref.command ?? ref.raw).trim();
		if (!raw) continue;
		const key = raw.replace(/\s+/g, " ");
		if (commands.has(key)) continue;
		const entry: EvidenceCommand = { command: key };
		// Exit code: only harness-observed execution is authoritative. A matched observed failure wins
		// (nonzero); a matched clean observation is 0; nothing observed leaves it unknown.
		// rework-H4 fix: attribution must be tight, not bidirectionally loose. A cited command only
		// inherits an observed exit when the normalized strings match exactly, or one is a strict
		// prefix of the other at a shell-composition boundary (the observed line is `cmd && more`
		// or the citation is the whole composite). Substring-in-the-middle matches are rejected:
		// `npm test --reporter=x` must NOT inherit the exit of `npm test`.
		const matchObserved = (observedCmd: string): boolean => {
			const norm = (v: string) => v.replace(/\s+/g, " ").trim();
			const a = norm(key), b = norm(observedCmd);
			if (!a || !b) return false;
			if (a === b) return true;
			// A cited command matches when it IS one shell-composition segment of the observed line
			// (`cd /repo && npm test` decomposes to ["cd /repo", "npm test"]) — the harness really ran
			// exactly that command. Segments are compared as whole strings, so neither direction may
			// be a substring: `npm test --reporter=x` never inherits the exit of `npm test`.
			const segments = (v: string): string[] => v.split(/\s*(?:&&|\|\||;|\||>)\s*/).map(s => norm(s)).filter(Boolean);
			return segments(b).includes(a);
		};
		const obsFail = failedObserved.find(matchObserved);
		// A command line observed in BOTH lists ran at least once failing and once clean — the failure
		// wins (obsFail above), so only treat it clean when it never failed.
		const obsOk = observed.find(o => !failedObserved.includes(o) && matchObserved(o));
		if (obsFail) entry.exitCode = 1;
		else if (obsOk) entry.exitCode = 0;
		if (seenSha) entry.sha = seenSha;
		if (/\bnpm test\b/.test(key) || /--test\b/.test(key)) {
			const tail = text.slice(-200).replace(/\s+/g, " ").trim();
			if (tail) entry.summary = tail;
		}
		commands.set(key, entry);
	}

	// rework-L2 fix: report-level pass/fail counts are GLOBAL prose, not per-command facts.
	// Attaching them to every command row silently invents counts for rows that never ran
	// (e.g. `git status` getting "43 passed"). Attach them only when exactly ONE command
	// row exists — the only unambiguous attribution.
	{
		const passMatch = text.match(COUNTS_RE);
		const failMatch = text.match(FAIL_COUNTS_RE);
		const totalMatch = text.match(TOTAL_COUNTS_RE);
		const counts: EvidenceCommand["counts"] = {};
		if (passMatch) counts.pass = Number(passMatch[1]);
		if (failMatch) counts.fail = Number(failMatch[1]);
		if (totalMatch) counts.total = Number(totalMatch[1]);
		if (commands.size === 1 && (counts.pass !== undefined || counts.fail !== undefined || counts.total !== undefined)) {
			const onlyRow = commands.values().next().value;
			if (onlyRow) onlyRow.counts = counts;
		}
	}

	const artifacts: string[] = [];
	const seen = new Set<string>();
	for (const ref of refs) {
		if ((ref.kind !== "path" && ref.kind !== "file_line") || !ref.path) continue;
		const p = ref.path.trim();
		if (!p || seen.has(p)) continue;
		seen.add(p);
		artifacts.push(p);
	}

	return {
		commands: [...commands.values()],
		...(executions.length ? { executions } : {}),
		artifacts,
		gitSha: seenSha,
		fullReportPath: options?.fullReportPath,
		sourceLength: text.length,
		extractedAt: options?.now ?? new Date().toISOString(),
	};
}

/** Merge a fresh extraction into an existing record (never drop older verified rows). */
export function mergeStructuredEvidence(
	prior: StructuredEvidence | undefined,
	incoming: StructuredEvidence,
): StructuredEvidence {
	if (!prior) return incoming;
	const commands = new Map<string, EvidenceCommand>();
	for (const c of prior.commands) commands.set(c.command, c);
	for (const c of incoming.commands) {
		const prev = commands.get(c.command);
		commands.set(c.command, prev
			? { ...prev, ...c, ...(prev.counts || c.counts ? { counts: { ...(prev.counts ?? {}), ...(c.counts ?? {}) } } : {}), exitCode: c.exitCode ?? prev.exitCode }
			: c);
	}
	const artifacts = [...new Set([...prior.artifacts, ...incoming.artifacts])];
	// v1.3.1: executions REPLACE wholesale whenever the fresh extraction carries any rows —
	// the probe re-reads the full attempt window every cycle, so the newest snapshot is the
	// most complete one and last-wins per command is preserved. Rows are only kept from the
	// prior record when the fresh probe window yielded nothing (partial/clipped read).
	const executions = incoming.executions?.length ? incoming.executions : prior.executions;
	const merged: StructuredEvidence = {
		commands: [...commands.values()],
		...(executions?.length ? { executions } : {}),
		artifacts,
		gitSha: incoming.gitSha ?? prior.gitSha,
		fullReportPath: incoming.fullReportPath ?? prior.fullReportPath,
		sourceLength: incoming.sourceLength,
		extractedAt: incoming.extractedAt,
	};
	// Re-reading an identical receipt is not a new fact. In particular, extractedAt must not turn
	// every completion probe into a whole-task lease + delta append. All semantic fields, including
	// ordered executions and artifact/source provenance, still participate in equality.
	const { extractedAt: _priorTime, ...priorFacts } = prior;
	const { extractedAt: _incomingTime, ...mergedFacts } = merged;
	// Key order and omitted undefined fields can change after JSON restore; neither is a new fact.
	const factsJson = (facts: unknown): string => JSON.stringify(facts, (_key, value) =>
		value && typeof value === "object" && !Array.isArray(value)
			? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
	return factsJson(priorFacts) === factsJson(mergedFacts) ? prior : merged;
}

/**
 * Command rows in the shape verifyEvidenceRefs consumes. Recovery and verification must prefer
 * these first-class records when present instead of re-parsing clipped prose.
 */
export function structuredCommandRefs(evidence: StructuredEvidence | undefined): Array<{ kind: "command"; raw: string; command: string }> {
	if (!evidence) return [];
	return evidence.commands.map(c => ({ kind: "command" as const, raw: c.command, command: c.command }));
}

// ── Evidence artifact pruning (Batch 2 spec §2.1 / review M2) ────────────────────────────────
/**
 * Collect every team-reports artifact path still referenced by NON-TERMINAL ledger state.
 * Terminal tasks (done/cancelled/superseded/failed) and historical receipts do not pin files:
 * once a delivery chain is settled, its report artifact is needed only for human audit, not
 * machine settlement. This is the ONLY guard the pruner consults — a referenced file is never
 * prunable, by construction.
 */
export function referencedReportArtifacts(board: WorkLedger): Set<string> {
	const pinned = new Set<string>();
	const harvest = (task: WorkTask) => {
		if (terminalWork(task.status)) return;
		const structured = task.structuredEvidence;
		if (structured?.fullReportPath) pinned.add(structured.fullReportPath);
		for (const line of task.evidence ?? []) {
			if (typeof line !== "string") continue;
			const match = line.match(/Full report stored at artifact: (\S+)/);
			if (match) pinned.add(match[1]);
		}
	};
	for (const task of board.tasks) harvest(task);
	return pinned;
}

/**
 * Decide which files inside a team-reports directory may be pruned. Pure function — the caller
 * supplies directory entries with their mtimes; the ledger is the sole authority on references.
 * Returns only paths that are (a) unreferenced by non-terminal tasks AND (b) older than
 * `minAgeMs` (a same-second write is never collected out from under an in-flight delivery).
 */
export function prunableReportArtifacts(
	board: WorkLedger,
	entries: Array<{ path: string; mtimeMs: number }>,
	opts: { minAgeMs?: number; nowMs?: number } = {},
): string[] {
	const now = opts.nowMs ?? Date.now();
	const minAge = opts.minAgeMs ?? 24 * 60 * 60_000;
	const pinned = referencedReportArtifacts(board);
	return entries
		.filter(e => !pinned.has(e.path))
		.filter(e => now - e.mtimeMs >= minAge)
		.map(e => e.path);
}

/**
 * Batch 2 §2.4 / rework-H2: under drain mode the scheduler must never stall settlement of work
 * already in flight. A review slot qualifies for drain-time launch ONLY when its parent worker is
 * itself mid-flight (running/reviewing/reported/uncertain) — a settled or never-started worker
 * owns no in-flight lifecycle, so its review is new backlog work and stays parked.
 */
export function drainSettlementAllowed(task: WorkTask, board: WorkLedger): boolean {
	const isReview = task.id.startsWith("W-rev-") || Boolean(task.parentTaskId);
	if (!isReview) return false;
	const workerId = task.parentTaskId ?? task.id.replace(/^W-rev-/, "W-");
	const worker = board.tasks.find(w => w.id === workerId);
	return worker ? ["running", "reviewing", "reported", "uncertain"].includes(worker.status) : false;
}

/** Terminal task retirement. Host mutations use a companion's PUBLIC lifecycle APIs only.
 * Receipts contain identity/phase, never transcripts. They survive reloads and ambiguous calls.
 */
import { terminalWork, type WorkTask } from "./team-ledger.ts";

export const RETIREMENT_ENTRY = "team-child-retirement";
export const RETIREMENT_BRIDGE = Symbol.for("pi-teams.child-retirement.bridge.v1");
export interface RetirementTarget { projectId: string; workspaceId: string; sessionId: string }
export interface RetirementSnapshot { id: string; archived: boolean; pinned: boolean; runtime: "busy" | "idle" | "not-hosted" }
export interface RetirementBridge {
	version: 1;
	resolve(cwd: string, sessionId: string, signal: AbortSignal): Promise<RetirementTarget | undefined>;
	inspect(target: RetirementTarget, signal: AbortSignal): Promise<RetirementSnapshot | undefined>;
	archive(target: RetirementTarget, signal: AbortSignal): Promise<void>;
	delete(target: RetirementTarget, signal: AbortSignal): Promise<void>;
	/** Optional v2 host support: unload an idle runtime, preserving saved transcript for rework. */
	close?(target: RetirementTarget, signal: AbortSignal): Promise<void>;
}
export interface RetirementReceipt {
	parentSessionId: string; sessionId: string; taskIds: string[]; target: RetirementTarget;
	phase: "prepared" | "archived" | "deleting" | "deleted"; at: string;
}
export interface RetirementResult { deleted: string[]; eligible: string[]; deferred: Array<{ sessionId: string; reason: string }> }
export function retirementBridge(): RetirementBridge | undefined {
	const value = (globalThis as any)[RETIREMENT_BRIDGE];
	return value?.version === 1 && ["resolve", "inspect", "archive", "delete"].every(k => typeof value[k] === "function") ? value : undefined;
}
/** Every reference must be terminal. A reviewer whose worker can still be reworked is reusable. */
export function retirementCandidates(tasks: readonly WorkTask[], protectedIds: ReadonlySet<string>): Map<string, WorkTask[]> {
	const bySession = new Map<string, WorkTask[]>();
	const byId = new Map(tasks.map(task => [task.id, task]));
	const unsettledReviewWorkers = new Set(tasks.filter(task => task.parentTaskId && !terminalWork(task.status)).map(task => task.parentTaskId));
	for (const task of tasks) {
		if (!task.sessionId) continue;
		const group = bySession.get(task.sessionId) ?? [];
		group.push(task); bySession.set(task.sessionId, group);
	}
	for (const [id, refs] of bySession) {
		if (protectedIds.has(id) || refs.some(t => !terminalWork(t.status) || t.executionTransport !== "hosted"
			|| (t.parentTaskId && !terminalWork(byId.get(t.parentTaskId)?.status ?? "blocked"))
			|| unsettledReviewWorkers.has(t.id))) bySession.delete(id);
	}
	return bySession;
}
export async function retireChildSessions(options: {
	parentSessionId: string; cwd: string; bridge?: RetirementBridge; dryRun?: boolean; signal: AbortSignal;
	candidates(): Map<string, WorkTask[]>;
	receipts: Map<string, RetirementReceipt>;
	/** Disk provenance is required before the FIRST mutation. Persisted target fences later retries. */
	verify(sessionId: string): boolean;
	record(receipt: RetirementReceipt): void;
	forget(sessionId: string): void;
	limit?: number;
}): Promise<RetirementResult> {
	const result: RetirementResult = { deleted: [], eligible: [], deferred: [] };
	const bridge = options.bridge;
	for (const [id, refs] of options.candidates()) {
		if (result.eligible.length >= (options.limit ?? 8)) break;
		if (id === options.parentSessionId) continue;
		let receipt = options.receipts.get(id);
		if (receipt?.parentSessionId !== options.parentSessionId) receipt = undefined;
		if (receipt?.phase === "deleted") continue;
		result.eligible.push(id);
		const stillEligible = () => !options.signal.aborted && options.candidates().has(id);
		const save = (phase: RetirementReceipt["phase"], target: RetirementTarget) => {
			const next: RetirementReceipt = { parentSessionId: options.parentSessionId, sessionId: id, taskIds: refs.map(t => t.id), target, phase, at: new Date().toISOString() };
			// Persist FIRST. A rejected write must prevent the next destructive step.
			options.record(next); options.receipts.set(id, next); receipt = next;
		};
		try {
			if (!stillEligible()) throw new Error("Task/lease became active or retirement was cancelled; retained");
			if (!bridge) throw new Error("PI WEB retirement companion is unavailable; no disk deletion or archive fallback was attempted");
			if (!receipt && !options.verify(id)) throw new Error("Child ownership is unproven; retained");
			const target = receipt?.target ?? await bridge.resolve(options.cwd, id, options.signal);
			if (!target || target.sessionId !== id) throw new Error("Host workspace/session identity is unavailable; retained");
			let snapshot = await bridge.inspect(target, options.signal);
			if (!stillEligible()) throw new Error("Task/lease became active or retirement was cancelled; retained");
			if (!snapshot) {
				if (receipt?.phase !== "deleting") throw new Error("Host session is missing without a prior delete receipt; not claimed deleted");
				if (!options.dryRun) { save("deleted", target); options.forget(id); result.deleted.push(id); }
				continue;
			}
			if (snapshot.id !== id || typeof snapshot.archived !== "boolean" || snapshot.pinned !== false || !["idle", "not-hosted"].includes(snapshot.runtime)) throw new Error("Host session is busy, pinned or state is unknown; retained");
			if (options.dryRun) continue;
			if (!snapshot.archived) {
				if (!options.verify(id)) throw new Error("Child provenance changed before archive; retained");
				save("prepared", target);
				await bridge.archive(target, options.signal); // Native host closes runtime; archive is transient.
				save("archived", target);
			}
			// Re-read pins/state after archive; explicit lifecycle methods do not protect pins for us.
			snapshot = await bridge.inspect(target, options.signal);
			if (!stillEligible() || !snapshot || snapshot.id !== id || snapshot.archived !== true || snapshot.pinned !== false
				|| !["idle", "not-hosted"].includes(snapshot.runtime)) throw new Error("Post-archive safety check failed; archive retained for recovery");
			save("deleting", target);
			await bridge.delete(target, options.signal);
			if (await bridge.inspect(target, options.signal)) throw new Error("Host still lists the child after deletion; completion unverified");
			save("deleted", target); options.forget(id); result.deleted.push(id);
		} catch (err) {
			result.deferred.push({ sessionId: id, reason: (err instanceof Error ? err.message : String(err)).slice(0, 500) });
		}
	}
	return result;
}

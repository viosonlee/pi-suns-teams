/** v1.4.1 Stage A: duplicate receipts must not append full evidence or weaken execution guards. */
import { strict as assert } from "node:assert";
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import teamExtension, { defaultConfig, initialState, ingestReportEvidence, stateFromEntries } from "../extensions/team.ts";
import {
	addRequest, addTasks, computeAcceptanceAudit, createReviewerTask, deliveryVersionOf, extractStructuredEvidence, liveWork,
	mergeStructuredEvidence, newLedger, projectChildLease, recordArtifactPublication, taskConflict,
	type StructuredEvidence, type WorkTask,
} from "../team-ledger.ts";
import { collectEvidenceRefs } from "../team-review-evidence.ts";

const root = mkdtempSync(join(tmpdir(), "pi-teams-v141-receipts-"));
const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
const oldDisableNative = process.env.PI_TEAMS_DISABLE_NATIVE_SPAWN;
process.env.PI_CODING_AGENT_DIR = root;
process.env.PI_TEAMS_DISABLE_NATIVE_SPAWN = "1";
writeFileSync(join(root, "team.json"), JSON.stringify({ autoWorktreeOnConflict: false, autoGcChildSessions: false, fallbacks: {} }));
const output = join(root, "fixture.txt");
writeFileSync(output, "verified fixture\n");
const parentId = "11111111-1111-7111-8111-111111111111";
let serial = 0, passed = 0;
const test = async (name: string, fn: () => void | Promise<void>) => { await fn(); passed++; console.log(`✓ ${name}`); };
function fixture(fields: Partial<WorkTask> = {}) {
	const board = newLedger(root), request = addRequest(board, "receipt persistence fixture", "v141-test");
	const [task] = addTasks(board, [{ id: "W-1", title: "Scoped receipt fixture", role: "bridges", requestIds: [request.id],
		dependsOn: [], readPaths: [output], writePaths: [output], acceptance: ["Scoped output is correct"], reviewTier: "none", ...fields }], root);
	task.status = fields.status ?? "reported"; task.runId = `run-${++serial}`; task.sessionId = `worker-${serial}`;
	task.dispatchedAt = new Date(Date.now() - 2000).toISOString(); task.manualDispatch = true;
	return { board, task };
}
const report = `Status: complete\nChanged: ${output}:1\n${"bounded report text ".repeat(900)}\n$ npm test\nRemaining issues: none.`;
const executions = Array.from({ length: 237 }, (_, i) => ({ command: i === 236 ? "npm test" : `echo fixture-${i} # ${"x".repeat(650)}`, exitCode: 0 }));
const observations = { cwd: root, agentDir: root, observedCommands: executions.map(row => row.command), observedExecutions: executions, cleanExit: true, terminalExitProof: true };
function extracted(now: string, rows = executions): StructuredEvidence {
	return extractStructuredEvidence(report, collectEvidenceRefs(report, root), { observedCommands: rows.map(row => row.command), observedExecutions: rows, now });
}
function deliveredChild(task: WorkTask) {
	const sessionId = `22222222-2222-7222-8222-${String(++serial).padStart(12, "0")}`;
	task.sessionId = sessionId; task.status = "running";
	const folder = join(root, "sessions", `--fixture-${serial}--`); mkdirSync(folder, { recursive: true });
	const stamp = new Date(Date.now() + 30).toISOString();
	const entries = [
		{ type: "session", id: sessionId, version: 3, cwd: root, timestamp: stamp },
		{ type: "custom", id: "meta", parentId: null, timestamp: stamp, customType: "pi-web:subagent", data: { version: 1, parentSessionId: parentId, profile: task.role } },
		{ type: "message", id: "call", parentId: "meta", timestamp: stamp, message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "npm-call", name: "bash", arguments: { command: "npm test" } }], timestamp: Date.parse(stamp) } },
		{ type: "message", id: "result", parentId: "call", timestamp: stamp, message: { role: "toolResult", toolName: "bash", toolCallId: "npm-call", isError: false, content: [{ type: "text", text: "Exit code: 0" }], timestamp: Date.parse(stamp) } },
		{ type: "message", id: "final", parentId: "result", timestamp: stamp, message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: report }], timestamp: Date.parse(stamp) } },
		{ type: "custom", id: "terminal", parentId: "final", timestamp: stamp, customType: "pi-web:subagent-result", data: { version: 1, status: "completed", completedAt: stamp } },
	];
	const file = join(folder, `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`);
	writeFileSync(file, entries.map(row => JSON.stringify(row)).join("\n") + "\n");
	return file;
}
function harness(board = newLedger(root), launchOverride?: (name: string, args: any) => Promise<any>) {
	const cfg = defaultConfig(), seed = initialState(cfg); seed.enabled = true; seed.ledger = board;
	const entries: any[] = [{ type: "custom", id: "seed", customType: "team-state", data: structuredClone(seed) }];
	for (const task of board.tasks) if (task.runId) entries.push({ type: "custom", id: `legacy-${task.id}`, customType: "team-child-lease", data: structuredClone(task) });
	const hooks = new Map<string, Function[]>(), tools = new Map<string, any>();
	const launches: any[] = [];
	let failType: string | undefined;
	let failAfterRunningLease = false;
	const pi: any = {
		on: (name: string, fn: Function) => hooks.set(name, [...(hooks.get(name) ?? []), fn]),
		registerFlag() {}, getFlag: () => false, registerCommand() {},
		registerTool: (tool: any) => tools.set(tool.name, tool),
		appendEntry: (customType: string, data: unknown) => {
			const lastLease = entries.filter(e => e.customType === "team-child-lease").at(-1);
			if (failAfterRunningLease && ["team-state", "team-state-delta"].includes(customType) && lastLease?.data.status === "running") {
				failAfterRunningLease = false; throw new Error(`fixture append failed: ${customType}`);
			}
			if (customType === failType) { failType = undefined; throw new Error(`fixture append failed: ${customType}`); }
			entries.push({ type: "custom", id: `entry-${++serial}`, timestamp: new Date().toISOString(), customType, data: structuredClone(data) });
		},
		sendMessage() {}, sendUserMessage() {}, getThinkingLevel: () => "high",
	};
	const ctx: any = { cwd: root, hasUI: false, isIdle: () => true, model: null,
		sessionManager: { getEntries: () => entries, getBranch: () => entries, getSessionId: () => parentId, getSessionFile: () => join(root, "parent.jsonl") },
		ui: { notify() {}, setStatus() {} }, modelRegistry: { find: () => undefined },
	};
	if (launchOverride) ctx.executeTool = async (name: string, args: any) => { launches.push({ name, args }); return launchOverride(name, args); };
	teamExtension(pi);
	return { ctx, entries, tools, launches,
		failNext: (type: string) => { failType = type; },
		failStateAfterLease: () => { failAfterRunningLease = true; },
		state: () => stateFromEntries(entries, cfg).state,
		async emit(name: string, event: any = {}) { let current = event; for (const fn of hooks.get(name) ?? []) { const patch = await fn(current, ctx); if (patch) current = { ...current, ...patch }; } return current; },
		async start() { await this.emit("session_start", { reason: "startup" }); },
		async shutdown() { await this.emit("session_shutdown", {}); },
	};
}

try {
	await test("timestamp-only extraction keeps the previous evidence object and timestamp", () => {
		const first = extracted("2026-01-01T00:00:00Z"), again = extracted("2026-01-02T00:00:00Z");
		assert.ok(JSON.stringify(first.executions).length > 150_000, "fixture must exercise a large machine record");
		assert.equal(mergeStructuredEvidence(first, again), first);
		assert.equal(first.extractedAt, "2026-01-01T00:00:00Z");
		assert.equal(first.commands[0].counts, undefined, "no empty counts object is invented by merge");
		const restored = JSON.parse(JSON.stringify(first));
		const reordered = Object.fromEntries(Object.entries(restored).reverse()) as unknown as StructuredEvidence;
		assert.equal(mergeStructuredEvidence(reordered, again), reordered, "restore/key order must not restart timestamp churn");
	});
	await test("new ordered executions are retained and a later failure cannot inherit an earlier PASS", () => {
		const first = extracted("2026-01-01T00:00:00Z");
		const rows = [...executions, { command: "npm test", exitCode: 7 }];
		const next = mergeStructuredEvidence(first, extracted("2026-01-02T00:00:00Z", rows));
		assert.notEqual(next, first); assert.deepEqual(next.executions, rows);
		assert.equal(next.extractedAt, "2026-01-02T00:00:00Z");
		const audit = computeAcceptanceAudit(["npm test (exit code 0)"], { executions: next.executions!, cwd: root });
		assert.equal(audit.length, 1); assert.equal(audit[0].verified, false); assert.match(audit[0].detail, /last observed execution exited 7/);
	});
	await test("idempotent receipt preserves full reports, commands and artifact mtime", () => {
		const { task } = fixture();
		const first = ingestReportEvidence(task, report, { ...observations, now: "2026-01-01T00:00:00Z" });
		assert.equal(first.changed, true); assert.ok(first.fullReportPath);
		const evidence = task.structuredEvidence!, before = lstatSync(first.fullReportPath!).mtimeMs;
		const again = ingestReportEvidence(task, report, { ...observations, now: "2026-01-02T00:00:00Z" });
		assert.equal(again.changed, false); assert.equal(task.structuredEvidence, evidence);
		assert.equal(readFileSync(first.fullReportPath!, "utf8"), report);
		assert.equal(lstatSync(first.fullReportPath!).mtimeMs, before);
		assert.equal(evidence.sourceLength, report.length); assert.deepEqual(evidence.executions, executions);
	});
	await test("new harness facts invalidate the receipt cache without trusting report counts", () => {
		const { task } = fixture(); ingestReportEvidence(task, report, observations);
		const nextRows = [...executions, { command: "npm test", exitCode: 3 }];
		assert.equal(ingestReportEvidence(task, report, { ...observations, observedExecutions: nextRows }).changed, true);
		assert.deepEqual(task.structuredEvidence!.executions, nextRows);
	});
	await test("exit-proof transition still runs publication checks and later file drift never re-freezes", () => {
		const { board, task } = fixture({ deliverables: ["fixture.txt"], writePaths: ["fixture.txt"] });
		const receipt = ingestReportEvidence(task, report, { ...observations, cleanExit: false, terminalExitProof: false });
		assert.ok(receipt.fullReportPath);
		assert.equal(recordArtifactPublication(board, task, root, false), false);
		ingestReportEvidence(task, report, observations);
		assert.equal(recordArtifactPublication(board, task, root, true), true);
		const frozen = JSON.stringify(task._finishedDelivery);
		writeFileSync(output, "later unrelated drift\n");
		assert.equal(ingestReportEvidence(task, report, observations).changed, false, "extraction cache does not replace the live guard");
		assert.equal(recordArtifactPublication(board, task, root, true), false);
		assert.equal(task._artifactPublication, undefined); assert.equal(JSON.stringify(task._finishedDelivery), frozen);
		writeFileSync(output, "verified fixture\n");
	});
	await test("missing report artifacts are repaired and failed durable writes are not cached", () => {
		const { task } = fixture(); const first = ingestReportEvidence(task, report, observations);
		unlinkSync(first.fullReportPath!); ingestReportEvidence(task, report, observations);
		assert.equal(readFileSync(task.structuredEvidence!.fullReportPath!, "utf8"), report);
		const failingRoot = join(root, "write-failure"); mkdirSync(failingRoot); writeFileSync(join(failingRoot, "team-reports"), "not a directory");
		const broken = fixture().task;
		const failed = ingestReportEvidence(broken, report, { ...observations, agentDir: failingRoot });
		assert.ok(failed.error); assert.equal(failed.fullReportPath, undefined);
		assert.deepEqual(broken.structuredEvidence!.executions, executions);
		unlinkSync(join(failingRoot, "team-reports"));
		const retried = ingestReportEvidence(broken, report, { ...observations, agentDir: failingRoot });
		assert.equal(retried.error, undefined); assert.ok(retried.fullReportPath); assert.equal(existsSync(retried.fullReportPath!), true);
	});
	await test("compact leases retain identity, scope, review binding and proof, not reports or history", () => {
		const { task } = fixture(); task.status = "uncertain";
		Object.assign(task, { parentTaskId: "W-worker", reviewAttemptId: "review-nonce", reviewEpoch: 3,
			reviewedDeliveryVersion: "worker-delivery", reviewFingerprint: "fp", reviewAdvisory: true,
			retiredInto: "W-rev-current", retiredFrom: "W-rev-old", sharedResources: ["device:test"], isolation: "none",
			_gateManifestPath: join(root, "manifest.json"), _gateManifestHash: "manifest-hash",
			_finishedDelivery: { deliveryVersion: deliveryVersionOf(task), at: "2026-01-01", reportSha256: "abc" },
			structuredEvidence: extracted("2026-01-01"), evidence: [report], brief: report,
			briefHistory: [{ at: "2026-01-01", reason: "fixture", brief: report }], reviewHistory: [{ raw: report }],
		});
		const before = JSON.stringify(task), lease = projectChildLease(task, { parentSessionId: parentId, parentSessionFile: join(root, "parent.jsonl") });
		assert.ok(JSON.stringify(lease).length < 4000, "a 150KB execution record must not be copied into a lease");
		assert.equal(JSON.stringify(task), before, "authoritative evidence is never stripped from the ledger");
		for (const key of ["runId", "sessionId", "dispatchedAt", "role", "readPaths", "writePaths", "acceptance", "sharedResources", "reviewAttemptId", "reviewEpoch", "reviewedDeliveryVersion", "reviewFingerprint", "reviewAdvisory", "retiredInto", "retiredFrom", "_finishedDelivery", "_gateManifestPath", "_gateManifestHash"] as const) assert.deepEqual(lease[key], task[key]);
		assert.equal(lease.parentSessionId, parentId); assert.equal(lease.leaseVersion, 1);
		assert.equal(lease.structuredEvidence, undefined); assert.equal(lease.brief, undefined); assert.equal(lease.reviewHistory, undefined); assert.deepEqual(lease.evidence, []);
		const reader: WorkTask = { ...fixture().task, role: "cp", readMode: "snapshot", writePaths: [], sharedResources: ["device:test"] };
		assert.equal(liveWork(lease.status), true); assert.equal(taskConflict(reader, task), true); assert.equal(taskConflict(reader, lease), true);
		const roundTrip = projectChildLease(JSON.parse(JSON.stringify(lease)));
		assert.deepEqual(roundTrip, lease, "new lease and legacy task views share the same reader shape");
	});
	await test("real context hooks do not append new leases or deltas for repeated completed probes", async () => {
		const f = fixture({ declaredReadOnly: true, writePaths: [] }); deliveredChild(f.task);
		const h = harness(f.board); await h.start();
		try {
			await h.emit("context", { messages: [] });
			const first = h.state().ledger!.tasks.find(task => task.id === "W-1")!;
			assert.equal(first.status, "reported"); assert.equal(first.structuredEvidence!.executions!.at(-1)!.command, "npm test");
			const entryCount = h.entries.length, timestamp = first.structuredEvidence!.extractedAt;
			for (let i = 0; i < 20; i++) await h.emit("context", { messages: [] });
			assert.equal(h.entries.length, entryCount, "no background log growth without a new fact");
			assert.equal(h.state().ledger!.tasks.find(task => task.id === "W-1")!.structuredEvidence!.extractedAt, timestamp);
			for (const row of h.entries.filter(row => row.customType === "team-child-lease" && row.data.leaseVersion === 1)) assert.equal(row.data.structuredEvidence, undefined);
		} finally { await h.shutdown(); }
	});
	await test("failed state append is retried by the next probe, not marked persisted in memory", async () => {
		const f = fixture({ declaredReadOnly: true, writePaths: [] }); deliveredChild(f.task);
		const h = harness(f.board); await h.start();
		try {
			h.failNext("team-state");
			await assert.rejects(() => h.emit("context", { messages: [] }), /fixture append failed/);
			await h.emit("context", { messages: [] });
			const worker = h.state().ledger!.tasks.find(task => task.id === "W-1")!;
			assert.equal(worker.status, "reported"); assert.ok(worker.structuredEvidence!.fullReportPath);
		} finally { await h.shutdown(); }
	});
	await test("failed lease append does not poison the lease cache or create a run before dispatch", async () => {
		const f = fixture({ status: "ready" }); delete f.task.runId; delete f.task.sessionId; delete f.task.dispatchedAt;
		const h = harness(f.board); await h.start();
		const event = { toolName: "Agent", toolCallId: "dispatch-fixture", input: { subagent_type: "bridges", prompt: "TEAM_TASK: W-1\nImplement the scoped fixture", run_in_background: true } };
		try {
			h.failNext("team-child-lease");
			await assert.rejects(() => h.emit("tool_call", structuredClone(event)), /fixture append failed/);
			assert.equal(h.entries.filter(row => row.customType === "team-child-lease").length, 0);
			assert.equal(h.entries.filter(row => row.customType === "team-run").length, 0);
			await h.start(); // no child launched; restore the last durable, still-ready board
			await h.emit("tool_call", { ...structuredClone(event), toolCallId: "dispatch-after-reload" });
			const lease = h.entries.filter(row => row.customType === "team-child-lease").at(-1)!.data;
			assert.equal(lease.status, "running"); assert.ok(lease.runId); assert.ok(lease.dispatchedAt);
			assert.equal(lease.structuredEvidence, undefined);
		} finally { await h.shutdown(); }
	});
	await test("a historical running lease notification does not demote an armed reviewing worker", async () => {
		const f = fixture({ reviewTier: "llm" }); deliveredChild(f.task); f.task.status = "reviewing";
		const reviewer = createReviewerTask(f.board, f.task, "cp");
		reviewer.status = "running"; reviewer.runId = "review-live"; reviewer.sessionId = "33333333-3333-7333-8333-333333333333";
		const h = harness(f.board);
		h.entries.push({ type: "custom", id: "historical-running", customType: "team-child-lease", data: { ...structuredClone(f.task), status: "running" } });
		h.entries.push({ type: "custom_message", id: "worker-notice", customType: "subsession.completion", timestamp: new Date(Date.now() + 50).toISOString(), details: { sessionId: f.task.sessionId } });
		await h.start();
		try {
			const before = h.state().ledger!.revision;
			await h.emit("context", { messages: [] });
			const after = h.state().ledger!;
			assert.equal(after.tasks.find(t => t.id === f.task.id)!.status, "reviewing");
			assert.equal(after.revision, before, "only the authenticated finished lease is released, not the review state");
			assert.equal(after.tasks.find(t => t.id === reviewer.id)!.reviewAttemptId, reviewer.reviewAttemptId);
		} finally { await h.shutdown(); }
	});
	for (const failure of ["state-append", "definite-rejection"] as const) {
		await test(`direct pump ${failure} settles the reserved lease before retry/reload`, async () => {
			const f = fixture({ status: "ready" }); delete f.task.runId; delete f.task.sessionId; delete f.task.dispatchedAt;
			let reject = failure === "definite-rejection";
			const h = harness(f.board, async () => reject
				? { isError: true, error: "preflight rejected", details: { launchAccepted: false } }
				: { isError: false, details: { sessionId: `retry-${++serial}`, status: "running" } });
			await h.start();
			try {
				if (failure === "state-append") h.failStateAfterLease();
				await h.tools.get("team_dispatch").execute("failed-direct", {}, undefined, undefined, h.ctx);
				assert.equal(h.launches.length, failure === "state-append" ? 0 : 1);
				const after = h.state().ledger!.tasks.find(t => t.id === f.task.id)!;
				assert.equal(after.status, "ready"); assert.equal(after.runId, undefined);
				const reserved = h.entries.filter(e => e.customType === "team-child-lease").at(-1)!.data;
				assert.equal(reserved.status, "failed"); assert.ok(reserved.runId, "the failed reserved run is durably settled");
				reject = false;
				const realNow = Date.now; Date.now = () => realNow() + 61_000;
				try {
					await h.start();
					await h.tools.get("team_dispatch").execute("retry-direct", {}, undefined, undefined, h.ctx);
					assert.equal(h.state().ledger!.tasks.find(t => t.id === f.task.id)!.status, "running", "no orphan scope lock blocks the new attempt");
					assert.equal(h.launches.length, failure === "state-append" ? 1 : 2);
				} finally { Date.now = realNow; }
			} finally { await h.shutdown(); }
		});
	}
	for (const failure of ["model-only-result", "tool-not-found-throw"] as const) {
		await test(`direct pump ${failure} persists rollback and can retry after reload`, async () => {
			const f = fixture({ status: "ready" }); delete f.task.runId; delete f.task.sessionId; delete f.task.dispatchedAt;
			let reject = true;
			const h = harness(f.board, async () => {
				if (!reject) return { isError: false, details: { sessionId: `available-${++serial}`, status: "running" } };
				if (failure === "tool-not-found-throw") throw new Error("Tool Agent not found");
				return { isError: true, content: [{ type: "text", text: "Agent is model-only" }], details: { mode: "model-only" } };
			});
			await h.start();
			try {
				const revision = h.state().ledger!.revision;
				await h.tools.get("team_dispatch").execute("unavailable-direct", {}, undefined, undefined, h.ctx);
				const after = h.state().ledger!;
				assert.equal(after.tasks.find(t => t.id === f.task.id)!.status, "ready");
				assert.ok(after.revision > revision, "rollback never rewinds the global ledger revision");
				assert.equal(h.entries.filter(e => e.customType === "team-child-lease").at(-1)!.data.status, "failed");
				reject = false; await h.start();
				await h.tools.get("team_dispatch").execute("available-direct", {}, undefined, undefined, h.ctx);
				assert.equal(h.state().ledger!.tasks.find(t => t.id === f.task.id)!.status, "running");
				assert.equal(h.launches.length, 2);
			} finally { await h.shutdown(); }
		});
	}
	for (const failure of ["opaque-error-result", "opaque-error-throw"] as const) {
		await test(`direct pump ${failure} retains uncertainty and the write lock`, async () => {
			const f = fixture({ status: "ready" }); delete f.task.runId; delete f.task.sessionId; delete f.task.dispatchedAt;
			const h = harness(f.board, async () => {
				if (failure === "opaque-error-throw") throw new Error("connection lost after spawn");
				return { isError: true, error: "connection lost after spawn" };
			});
			await h.start();
			try {
				await h.tools.get("team_dispatch").execute("uncertain-direct", {}, undefined, undefined, h.ctx);
				const after = h.state().ledger!.tasks.find(t => t.id === f.task.id)!;
				assert.equal(after.status, "uncertain"); assert.ok(after.runId); assert.ok(after.dispatchedAt);
				assert.equal(h.entries.filter(e => e.customType === "team-child-lease").at(-1)!.data.status, "uncertain");
				await h.tools.get("team_tasks").execute("overlap", { action: "add", autoDispatch: false, tasks: [{ id: "W-overlap", title: "overlapping fixture", role: "bridges", requestIds: after.requestIds, dependsOn: [], readPaths: [], writePaths: [output], acceptance: ["correct fixture"], reviewTier: "none" }] }, undefined, undefined, h.ctx);
				await h.start();
				await h.tools.get("team_dispatch").execute("blocked-direct", {}, undefined, undefined, h.ctx);
				assert.equal(h.launches.length, 1, "a possible accepted child is never retried and overlapping scope cannot launch");
			} finally { await h.shutdown(); }
		});
	}
	await test("failed no-child lease settlement retains the reserved identity as uncertain", async () => {
		const f = fixture({ status: "ready" }); delete f.task.runId; delete f.task.sessionId; delete f.task.dispatchedAt;
		let h: ReturnType<typeof harness>;
		h = harness(f.board, async () => { h.failNext("team-child-lease"); return { isError: true, error: "preflight rejected", details: { launchAccepted: false } }; });
		await h.start();
		try {
			await h.tools.get("team_dispatch").execute("settlement-io-error", {}, undefined, undefined, h.ctx);
			const after = h.state().ledger!.tasks.find(t => t.id === f.task.id)!;
			assert.equal(after.status, "uncertain"); assert.ok(after.runId);
			assert.match(after.reason!, /Could not durably settle/);
			assert.equal(h.entries.filter(e => e.customType === "team-child-lease").at(-1)!.data.status, "uncertain");
		} finally { await h.shutdown(); }
	});
	await test("250 attempts plus 10000 unchanged receipts add zero state/lease bytes after publication", () => {
		const log = join(root, "duplicate-receipt-stress.jsonl"), tasks: WorkTask[] = [], priorLeases = new Map<string, string>();
		let facts = 0, leaseWrites = 0;
		const poll = (task: WorkTask) => {
			const receipt = ingestReportEvidence(task, report, observations);
			if (receipt.changed) { facts++; appendFileSync(log, `${JSON.stringify({ type: "custom", customType: "team-state-delta", data: { v: 1, taskUpserts: [task] } })}\n`); }
			const lease = JSON.stringify(projectChildLease(task));
			if (priorLeases.get(task.runId!) !== lease) { leaseWrites++; appendFileSync(log, `${JSON.stringify({ type: "custom", customType: "team-child-lease", data: JSON.parse(lease) })}\n`); priorLeases.set(task.runId!, lease); }
		};
		for (let i = 0; i < 250; i++) { const task = fixture({ declaredReadOnly: true, writePaths: [] }).task; task.id = `W-stress-${i}`; tasks.push(task); poll(task); }
		const before = lstatSync(log).size;
		for (let i = 0; i < 10_000; i++) poll(tasks[i % tasks.length]);
		assert.equal(facts, 250); assert.equal(leaseWrites, 250); assert.equal(lstatSync(log).size, before);
		assert.deepEqual(tasks[249].structuredEvidence!.executions, executions);
		console.log(`STRESS: attempts=250 duplicateProbes=10000 executionBytes=${JSON.stringify(executions).length} newStateWrites=0 newLeaseWrites=0 appendedBytes=0`);
	});
	console.log(`\n${passed} Stage A receipt/lease contracts passed.`);
} finally {
	if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
	if (oldDisableNative === undefined) delete process.env.PI_TEAMS_DISABLE_NATIVE_SPAWN; else process.env.PI_TEAMS_DISABLE_NATIVE_SPAWN = oldDisableNative;
	rmSync(root, { recursive: true, force: true });
}

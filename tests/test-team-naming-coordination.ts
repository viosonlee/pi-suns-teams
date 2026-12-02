import { strict as assert } from "node:assert";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import team, { defaultConfig, initialState } from "../extensions/team.ts";
import {
	addRequest, addTasks, amendTask, classifyUserInput, newLedger, uncoveredRequests, updateTask,
} from "../team-ledger.ts";
import { launchHostedSubagent } from "../team-host.ts";
import { subagentSessionName } from "../team-runner.ts";

const root = mkdtempSync(join(tmpdir(), "team-naming-coordination-"));
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = root;
cpSync(new URL("../agents", import.meta.url), join(root, "agents"), { recursive: true });
writeFileSync(join(root, "team.json"), JSON.stringify({ autoWorktreeOnConflict: false, autoGcChildSessions: false }));
const shutdown: Array<() => Promise<void>> = [];
let passed = 0;

async function test(name: string, run: () => void | Promise<void>) {
	await run();
	passed++;
	console.log(`✓ ${name}`);
}

function harness(child = false, customName = "") {
	const state = initialState(defaultConfig());
	state.enabled = !child;
	state.startedAt = new Date().toISOString();
	state.ledger = newLedger();
	const sessionId = randomUUID();
	const entries: any[] = [{ type: "custom", customType: "team-state", data: state }];
	if (child) entries.push({
		type: "custom", customType: "pi-web.subsession.spawned",
		data: { spawnedBySessionId: "parent", spawnedSessionId: sessionId },
	});
	let sessionName = customName;
	let sequence = 0;
	const hooks = new Map<string, Function[]>();
	const tools = new Map<string, any>();
	const calls: Array<{ name: string; args: any }> = [];
	const ctx: any = {
		cwd: root, hasUI: false, isIdle: () => true,
		sessionManager: {
			getEntries: () => entries, getBranch: () => entries, getSessionId: () => sessionId,
			getSessionName: () => sessionName, getSessionFile: () => join(root, `${sessionId}.jsonl`),
		},
		ui: { notify() {}, setStatus() {} }, modelRegistry: { find() {} },
		executeTool: async (name: string, args: any) => {
			calls.push({ name, args });
			return { content: [{ type: "text", text: "started" }], details: { sessionId: randomUUID(), status: "running" } };
		},
	};
	team({
		on: (name: string, handler: Function) => hooks.set(name, [...(hooks.get(name) ?? []), handler]),
		registerFlag() {}, getFlag: () => false, registerCommand() {},
		registerTool: (tool: any) => tools.set(tool.name, tool), getThinkingLevel: () => "high",
		getSessionName: () => sessionName, setSessionName: (name: string) => { sessionName = name; },
		setActiveTools() {}, sendMessage() {}, sendUserMessage() {},
		appendEntry: (customType: string, data: any) => entries.push({
			type: "custom", id: `entry-${++sequence}`, customType, data: structuredClone(data),
		}),
	} as any);
	async function emit(name: string, event: any = {}) {
		let result = event;
		for (const handler of hooks.get(name) ?? []) {
			const patch = await handler(result, ctx);
			if (patch) result = { ...result, ...patch };
		}
		return result;
	}
	shutdown.push(() => emit("session_shutdown"));
	return {
		calls, emit, tools, name: () => sessionName,
		board: () => entries.findLast(entry => entry.customType === "team-state").data.ledger,
		ledger: (params: any) => tools.get("team_tasks").execute("fixture", params, undefined, undefined, ctx),
	};
}

function spec(requestId: string, id: string, stage = "publish") {
	return {
		id, title: "Verify focus ring after deployment", role: "ayton", stage,
		requestIds: [requestId], dependsOn: [], readPaths: [], writePaths: [],
		acceptance: ["Capture the deployed fix"], reviewTier: "none",
	};
}

try {
	await test("hosted child names identify the task before a long role profile", async () => {
		let prompt = "";
		const expected = "GMP recommendation · ayton · W-KIS1-D6A";
		assert.equal(subagentSessionName({
			subagent_type: "ayton", prompt: "TEAM_TASK: W-KIS1-D6A\nGoal: GMP recommendation", description: "Role setup",
		}), expected);
		const result = await launchHostedSubagent({
			subagent_type: "ayton", prompt: "TEAM_TASK: W-KIS1-D6A\nGoal: GMP recommendation", run_in_background: true,
		}, {
			agentDir: root, cwd: root, parentSessionId: "parent",
			executeTool: async (_name, args) => {
				prompt = String(args.prompt);
				return { content: [], details: { sessionId: randomUUID() } };
			},
		});
		assert.equal(result.isError, false);
		assert.ok(prompt.startsWith("PI_TEAMS_HOST_ROLE: ayton\n"));
		assert.ok(prompt.indexOf(expected) < 4000);
		const child = harness(true);
		await child.emit("session_start", { reason: "startup" });
		await child.emit("before_agent_start", { prompt, systemPrompt: "base" });
		assert.equal(child.name(), expected);
		await child.emit("before_agent_start", {
			prompt: prompt.replace("GMP recommendation", "Different work"), systemPrompt: "base",
		});
		assert.equal(child.name(), expected, "resume preserves the existing session name");
		const renamed = harness(true, "My custom device check");
		await renamed.emit("session_start", { reason: "startup" });
		await renamed.emit("before_agent_start", { prompt, systemPrompt: "base" });
		assert.equal(renamed.name(), "My custom device check");
		const parent = harness();
		await parent.emit("session_start", { reason: "startup" });
		await parent.emit("before_agent_start", { prompt, systemPrompt: "base" });
		assert.equal(parent.name(), "", "child metadata does not rename the parent");
	});

	await test("long task titles retain role and ID in safe session metadata", () => {
		const name = subagentSessionName({
			subagent_type: "bridges", description: "A long task title ".repeat(20) + "\u0000",
			prompt: "TEAM_TASK: W-42",
		})!;
		assert.ok(name.length <= 60);
		assert.ok(name.endsWith("bridges · W-42"));
		assert.ok(!/[\u0000-\u001f\u007f]/.test(name));
	});

	await test("Chinese status questions do not create work obligations", async () => {
		for (const text of ["进度汇报", "汇报一下进度", "实机进度还差好多吧", "全都是依赖实机对吗？不依赖实机的有没有？"]) {
			assert.equal(classifyUserInput(text), "feedback", text);
		}
		for (const text of ["进度汇报，然后修复登录", "部署取消，请释放214租约", "检查子代理是否卡住", "进度怎么样？删除日志", "what's the status? then deploy", "what's the status? 然后部署新版"]) {
			assert.equal(classifyUserInput(text), "work", text);
		}
		const parent = harness();
		await parent.emit("session_start", { reason: "startup" });
		await parent.emit("input", { text: "进度汇报", source: "rpc" });
		await parent.emit("before_agent_start", { prompt: "进度汇报", systemPrompt: "base" });
		assert.equal(parent.board().requests.length, 1);
		assert.equal(parent.board().requests[0].kind, "feedback");
		assert.equal(parent.board().requests[0].status, "done");
		const fallback = harness();
		await fallback.emit("session_start", { reason: "startup" });
		await fallback.emit("before_agent_start", { prompt: "汇报一下进度", systemPrompt: "base" });
		assert.equal(fallback.board().requests[0].kind, "feedback");
	});

	await test("request linkage can be corrected without changing a live execution", async () => {
		const parent = harness();
		await parent.emit("session_start", { reason: "startup" });
		await parent.emit("input", { text: "Verify device behavior", source: "rpc" });
		const first = parent.board().requests[0].id;
		assert.equal((await parent.ledger({ action: "add", autoDispatch: false, tasks: [spec(first, "W-link")] })).isError, undefined);
		await parent.emit("input", { text: "Also verify focus ring", source: "rpc" });
		const second = parent.board().requests[1].id;
		const result = await parent.ledger({ action: "amend", amendments: [{
			id: "W-link", requestIds: [first, second], reason: "Connect the existing verification", evidence: ["user correction"],
		}] });
		assert.equal(result.isError, undefined, result.content[0].text);
		assert.deepEqual(parent.board().tasks[0].requestIds, [first, second]);
		assert.equal(uncoveredRequests(parent.board()).length, 0);
		const task = parent.board().tasks[0];
		task.status = "running";
		task.sessionId = "existing-child";
		task.runId = "existing-run";
		const execution = [task.status, task.sessionId, task.runId, task.writePaths, task.acceptance];
		amendTask(parent.board(), { id: task.id, requestIds: [second], reason: "Correct linkage", evidence: ["user"] });
		assert.deepEqual([task.status, task.sessionId, task.runId, task.writePaths, task.acceptance], execution);
		const before = JSON.stringify(parent.board());
		assert.throws(() => amendTask(parent.board(), {
			id: task.id, requestIds: ["Q-missing"], brief: "must not change", reason: "invalid linkage", evidence: ["fixture"],
		}), /open requests/);
		assert.equal(JSON.stringify(parent.board()), before);
	});

	await test("duplicate done acknowledgments preserve immutable acceptance history", () => {
		const board = newLedger();
		const request = addRequest(board, "Verify device", "fixture");
		const [task] = addTasks(board, [spec(request.id, "W-done")], root);
		task.status = "reported";
		updateTask(board, { id: task.id, status: "done", reason: "verified", evidence: ["original proof"] });
		const accepted = JSON.stringify(board);
		updateTask(board, { id: task.id, status: "done", reason: "repeat acknowledgment", evidence: ["replacement proof"] });
		assert.equal(JSON.stringify(board), accepted);
		assert.throws(() => updateTask(board, { id: task.id, status: "done", reason: "", evidence: [] }));
		assert.throws(() => updateTask(board, { id: task.id, status: "ready", reason: "reopen", evidence: ["fixture"] }), /immutable/);
	});

	await test("draft registration waits for explicit publish before dispatch", async () => {
		const parent = harness();
		await parent.emit("session_start", { reason: "startup" });
		await parent.emit("input", { text: "Capture after deployment", source: "rpc" });
		const request = parent.board().requests[0].id;
		const added = await parent.ledger({ action: "add", tasks: [spec(request, "W-after", "draft")] });
		assert.equal(added.isError, undefined, added.content[0].text);
		assert.equal(parent.board().tasks[0].status, "planned");
		assert.equal(parent.calls.length, 0);
		const published = await parent.ledger({ action: "publish", taskIds: ["W-after"] });
		assert.equal(published.isError, undefined, published.content[0].text);
		assert.equal(parent.calls.filter(call => call.name === "Agent").length, 1);
		assert.equal(parent.board().tasks[0].status, "running");
	});
	console.log(`\n${passed} naming and coordination regressions passed`);
} finally {
	for (const stop of shutdown) await stop();
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	rmSync(root, { recursive: true, force: true });
}

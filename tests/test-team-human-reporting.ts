import { strict as assert } from "node:assert";
import {
	newLedger,
	addRequest,
	addTasks,
	humanTaskLabel,
	buildUserDecisionCard,
	ledgerPrompt,
	type WorkTask,
	type WorkLedger,
} from "../team-ledger.ts";
import { humanQuestionGuard, humanTaskWithStatus, humanizeNextTaskEntry } from "../extensions/team.ts";

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
	await fn();
	console.log(`✓ ${name}`);
	passed++;
}

/** Two-task fixture: one bridges writer with two files, one read-only scout. */
function fixture(): { board: WorkLedger; q: string; writer: WorkTask; scout: WorkTask } {
	const board = newLedger();
	const q = addRequest(board, "实现登录流程", "user").id;
	addTasks(board, [
		{
			id: "W-12",
			title: "Create JWT middleware",
			role: "bridges",
			requestIds: [q],
			dependsOn: [],
			readPaths: ["/repo/src/auth/token.ts"],
			writePaths: ["/repo/src/auth/jwt.ts", "/repo/src/auth/session.ts"],
			acceptance: ["token signing verified"],
		},
		{
			id: "W-13",
			title: "Scout login entry points",
			role: "cp",
			requestIds: [q],
			dependsOn: [],
			readPaths: ["/repo/src/routes/login.ts"],
			writePaths: [],
			acceptance: ["routes listed"],
		},
	], "/repo");
	return { board, q, writer: board.tasks[0], scout: board.tasks[1] };
}

// ---------------------------------------------------------------------------
// 交付 1: humanTaskLabel — pure formatting contract
// ---------------------------------------------------------------------------
await test("humanTaskLabel: writePaths first, last two path segments, id present", () => {
	const { writer } = fixture();
	const label = humanTaskLabel(writer);
	assert.equal(label, "「Create JWT middleware」(涉及: auth/jwt.ts, auth/session.ts, 角色: bridges, 内部号: W-12)");
});

await test("humanTaskLabel: falls back to readPaths when writePaths is empty", () => {
	const { scout } = fixture();
	const label = humanTaskLabel(scout);
	assert.ok(label.includes("涉及: routes/login.ts"), `read paths must be used, got: ${label}`);
	assert.ok(!label.includes("jwt.ts"));
});

await test("humanTaskLabel: no paths at all omits the 涉及 segment", () => {
	const { board, q } = fixture();
	addTasks(board, [{
		title: "Write the changelog", role: "cameron", requestIds: [q], dependsOn: [],
		readPaths: [], writePaths: [], acceptance: ["changelog updated"],
	}], "/repo");
	const bare = board.tasks.at(-1)!;
	const label = humanTaskLabel(bare);
	assert.ok(!label.includes("涉及"), `no-path task must omit 涉及, got: ${label}`);
	assert.match(label, /^「Write the changelog」\(角色: cameron, 内部号: W-\d+\)$/);
});

await test("humanTaskLabel: maxFiles truncates with +N", () => {
	const { board, q } = fixture();
	addTasks(board, [{
		title: "Refactor auth module", role: "booker", requestIds: [q], dependsOn: [],
		readPaths: [], writePaths: ["/repo/src/a/one.ts", "/repo/src/a/two.ts", "/repo/src/a/three.ts", "/repo/src/a/four.ts"],
		acceptance: ["refactor verified"],
	}], "/repo");
	const task = board.tasks.at(-1)!;
	assert.ok(humanTaskLabel(task).includes("a/one.ts, a/two.ts +2"), humanTaskLabel(task));
	assert.ok(humanTaskLabel(task, { maxFiles: 1 }).includes("a/one.ts +3"), humanTaskLabel(task, { maxFiles: 1 }));
	assert.ok(!humanTaskLabel(task, { maxFiles: 1 }).includes("two.ts"));
});

await test("humanTaskLabel: includeId:false drops the internal id", () => {
	const { writer } = fixture();
	const label = humanTaskLabel(writer, { includeId: false });
	assert.ok(!label.includes("内部号"), label);
	assert.ok(!label.includes("W-12"), label);
	assert.ok(label.includes("角色: bridges"));
});

await test("humanTaskLabel: long titles truncate at 40 chars with …", () => {
	const { board, q } = fixture();
	const long = "Implement the complete authentication subsystem with refresh tokens and audit logs";
	addTasks(board, [{
		title: long, role: "booker", requestIds: [q], dependsOn: [],
		readPaths: [], writePaths: ["/repo/src/auth/all.ts"], acceptance: ["verified"],
	}], "/repo");
	const label = humanTaskLabel(board.tasks.at(-1)!);
	const title = label.slice(1, label.indexOf("」"));
	assert.equal(title.length, 41, `40 chars + ellipsis, got ${title.length}: ${title}`);
	assert.ok(title.endsWith("…"));
	assert.ok(!label.includes(long));
});

await test("humanTaskLabel: pure — no IO, no mutation of the task", () => {
	const { writer } = fixture();
	const before = structuredClone(writer);
	humanTaskLabel(writer, { maxFiles: 1, includeId: false });
	assert.deepEqual(writer, before);
});

await test("humanTaskWithStatus: blocker label carries status + short reason inside the parenthetical", () => {
	const { writer } = fixture();
	writer.status = "blocked";
	writer.reason = "Upstream token service returns 503 and the fixture cannot be replayed offline; need a decision.";
	const label = humanTaskWithStatus(writer);
	assert.match(label, /^「Create JWT middleware」\(涉及: auth\/jwt\.ts, auth\/session\.ts, 角色: bridges, 内部号: W-12, 状态: blocked, 原因: /);
	assert.ok(label.endsWith(")"));
	assert.ok(label.includes("Upstream token service"));
});

// ---------------------------------------------------------------------------
// 交付 2 regression: fmtTask keeps every machine field the scheduler parses
// ---------------------------------------------------------------------------
await test("ledgerPrompt fmtTask: human label leads, machine fields preserved verbatim", () => {
	const { board } = fixture();
	const prompt = ledgerPrompt(board);
	const line = prompt.split("\n").find(l => l.includes("W-12 [ready]"));
	assert.ok(line, `fmtTask line must keep 'W-12 [ready]': ${prompt}`);
	assert.ok(line!.startsWith("「Create JWT middleware」"), `human label must lead: ${line}`);
	assert.ok(line!.includes(" | W-12 [ready] bridges: requests="), line);
	for (const field of ["deps=", "reads=", "writes=", "acceptance=", "reviewTier=", "autoAccept="]) {
		assert.ok(line!.includes(field), `missing machine field ${field}: ${line}`);
	}
	assert.ok(line!.includes('writes=["/repo/src/auth/jwt.ts","/repo/src/auth/session.ts"]'), line);
	assert.match(prompt, /Dispatchable independent batch: W-12/);
});

await test("ledgerPrompt fmtTask: manualDispatch hold still visible", () => {
	const board = newLedger();
	const q = addRequest(board, "hold check", "user").id;
	addTasks(board, [{
		id: "W-hold", title: "Held task", role: "bridges", requestIds: [q], dependsOn: [],
		readPaths: [], writePaths: ["/repo/src/h.ts"], acceptance: ["ok"],
	}], "/repo", { manualDispatch: true });
	assert.ok(ledgerPrompt(board).includes("hold=manualDispatch"));
});

await test("humanizeNextTaskEntry: bare ledger ids become human labels, prose and ghosts stay verbatim", () => {
	const { board } = fixture();
	const labelled = humanizeNextTaskEntry("W-12", board);
	assert.ok(labelled.startsWith("「Create JWT middleware」"), labelled);
	assert.equal(humanizeNextTaskEntry("W-9999", board), "W-9999");
	assert.equal(humanizeNextTaskEntry("Bridges: fix auth/jwt.ts and rerun", board), "Bridges: fix auth/jwt.ts and rerun");
});

// ---------------------------------------------------------------------------
// 交付 3: humanQuestionGuard — blocking rules and (critically) no false positives
// ---------------------------------------------------------------------------
const LONG_DETAIL = "This step rewrites the login token flow; the current build still ships the legacy signer and we need to know which rollout order you prefer for next week.";

await test("humanQuestionGuard: bare internal id without its title → block with ledger lookup", () => {
	const { board } = fixture();
	const guard = humanQuestionGuard("ask_user", {
		questions: [{ question: "W-12 大概什么时候能做完？", detail: LONG_DETAIL }],
	}, board);
	assert.ok(guard, "bare id must be blocked");
	assert.equal(guard!.block, true);
	assert.ok(guard!.reason.includes("Blocked ask_user"), guard!.reason);
	assert.ok(guard!.reason.includes("Create JWT middleware"), `reason must show the ledger title: ${guard!.reason}`);
	assert.ok(guard!.reason.includes("jwt.ts"), `reason must show the file: ${guard!.reason}`);
	assert.ok(guard!.reason.includes("Rewrite the question"), guard!.reason);
});

await test("humanQuestionGuard: id accompanied by its title nearby → allowed", () => {
	const { board } = fixture();
	const guard = humanQuestionGuard("ask_user", {
		questions: [{ question: "「Create JWT middleware」(W-12) 大概什么时候能交付？", detail: LONG_DETAIL }],
	}, board);
	assert.equal(guard, undefined);
});

await test("humanQuestionGuard: id accompanied by a known file basename → allowed", () => {
	const { board } = fixture();
	const guard = humanQuestionGuard("ask_user", {
		questions: [{ question: "src/auth/jwt.ts 那条 W-12 什么时候能合入？", detail: LONG_DETAIL }],
	}, board);
	assert.equal(guard, undefined);
});

await test("humanQuestionGuard: ghost internal id → block", () => {
	const { board } = fixture();
	const guard = humanQuestionGuard("ask_user", {
		questions: [{ question: "W-9999 卡在哪里了？", detail: LONG_DETAIL }],
	}, board);
	assert.ok(guard);
	assert.ok(guard!.reason.includes("W-9999"), guard!.reason);
	assert.ok(/ghost id/i.test(guard!.reason), guard!.reason);
});

await test("humanQuestionGuard: ask_user question without detail → block", () => {
	const { board } = fixture();
	const guard = humanQuestionGuard("ask_user", { questions: [{ question: "要继续吗？" }] }, board);
	assert.ok(guard);
	assert.ok(/detail/.test(guard!.reason), guard!.reason);
});

await test("humanQuestionGuard: ask_user detail too short → block", () => {
	const { board } = fixture();
	const guard = humanQuestionGuard("ask_user", { questions: [{ question: "要继续吗？", detail: "继续吧" }] }, board);
	assert.ok(guard);
	assert.ok(/>=30/.test(guard!.reason), guard!.reason);
});

await test("humanQuestionGuard: well-formed ask_user with full detail → ALLOWED (no false positive)", () => {
	const { board } = fixture();
	const guard = humanQuestionGuard("ask_user", {
		questions: [{
			question: "登录流程先上线哪一半？",
			detail: LONG_DETAIL,
			options: [
				{ label: "先上线单点登录", value: "sso", detail: "只放开 SSO 入口，老账号维持现状，回滚成本最低" },
				{ label: "先上线密码登录改版", value: "pwd", detail: "老账号全部走新表单，影响面更大但一次性收口" },
			],
		}],
	}, board);
	assert.equal(guard, undefined, guard?.reason);
});

await test("humanQuestionGuard: machine option.value holding an internal id → ALLOWED (only user-facing text is scanned)", () => {
	const { board } = fixture();
	const guard = humanQuestionGuard("ask_user", {
		questions: [{
			id: "W-12",
			question: "JWT 中间件这条线先收口还是先等会话改造？",
			detail: LONG_DETAIL,
			options: [
				{ label: "先收口 JWT", value: "W-12", detail: "JWT 中间件已经通过验证，先合入可立即释放一个并行槽位" },
				{ label: "先等会话改造", value: "W-13", detail: "等会话改造完成后再统一验证，但会多占用一个并行槽位" },
			],
		}],
	}, board);
	assert.equal(guard, undefined, `machine values must not be scanned: ${guard?.reason}`);
});

await test("humanQuestionGuard: bare internal id inside an option LABEL → block", () => {
	const { board } = fixture();
	const guard = humanQuestionGuard("ask_user", {
		questions: [{
			question: "下一步先做哪个？",
			detail: LONG_DETAIL,
			options: [
				{ label: "先做 W-99", value: "a", detail: "选它就会先推进这条线，其他线保持等待" },
				{ label: "先做 W-100", value: "b", detail: "选它会先推进另一条线，回滚成本较高" },
			],
		}],
	}, board);
	assert.ok(guard);
	assert.ok(/not found in the ledger/.test(guard!.reason), guard!.reason);
});

await test("humanQuestionGuard: options without any detail → block", () => {
	const { board } = fixture();
	const guard = humanQuestionGuard("ask_user", {
		questions: [{
			question: "登录流程先上线哪一半？",
			detail: LONG_DETAIL,
			options: [{ label: "先上线单点登录", value: "sso" }, { label: "先上线密码登录", value: "pwd" }],
		}],
	}, board);
	assert.ok(guard);
	assert.ok(/missing an impact explanation/.test(guard!.reason), guard!.reason);
});

await test("humanQuestionGuard: every option must have detail (first option has detail, second missing → block)", () => {
	const { board } = fixture();
	const guard = humanQuestionGuard("ask_user", {
		questions: [{
			question: "登录流程先上线哪一半？",
			detail: LONG_DETAIL,
			options: [
				{ label: "先上线单点登录", value: "sso", detail: "只放开 SSO 入口，老账号维持现状，回滚成本最低" },
				{ label: "先上线密码登录", value: "pwd" },
			],
		}],
	}, board);
	assert.ok(guard, "second option missing detail must be blocked");
	assert.ok(/option 2.*missing an impact explanation/.test(guard!.reason), guard!.reason);
});

await test("humanQuestionGuard: bare binary option labels (是/否/allow/reject) → block", () => {
	const { board } = fixture();
	const guard = humanQuestionGuard("ask_user", {
		questions: [{
			question: "是否继续执行迁移？",
			detail: LONG_DETAIL,
			options: [
				{ label: "允许", value: "allow", detail: "继续执行迁移脚本并覆盖现有会话配置表" },
				{ label: "拒绝", value: "reject", detail: "停止迁移并保留当前旧版会话表结构不变" },
			],
		}],
	}, board);
	assert.ok(guard, "bare binary label must be blocked");
	assert.ok(/bare binary label/.test(guard!.reason), guard!.reason);
});

await test("humanQuestionGuard: options WITH detail → allowed, browser-added custom option ignored", () => {
	const { board } = fixture();
	const guard = humanQuestionGuard("ask_user", {
		questions: [{
			question: "登录流程先上线哪一半？",
			detail: LONG_DETAIL,
			options: [
				{ label: "先上线单点登录", value: "sso", detail: "只放开 SSO 入口，老账号维持现状，回滚成本最低" },
				{ label: "custom", value: "custom" },
			],
		}],
	}, board);
	assert.equal(guard, undefined, guard?.reason);
});

await test("humanQuestionGuard: empty questions array → allowed (no content, no block)", () => {
	const { board } = fixture();
	assert.equal(humanQuestionGuard("ask_user", { questions: [] }, board), undefined);
});

await test("humanQuestionGuard: request_human_intervention with too-short reason → block", () => {
	const { board } = fixture();
	const guard = humanQuestionGuard("request_human_intervention", { reason: "卡住了" }, board);
	assert.ok(guard);
	assert.ok(/too short/.test(guard!.reason), guard!.reason);
});

await test("humanQuestionGuard: request_human_intervention with enough context → allowed", () => {
	const { board } = fixture();
	const guard = humanQuestionGuard("request_human_intervention", {
		reason: "登录token签发用的上游服务连续 503，本地无法复现；需要你确认是先只读降级还是暂停上线。",
	}, board);
	assert.equal(guard, undefined, guard?.reason);
});

await test("humanQuestionGuard: bare del_ runId reference → block", () => {
	const { board } = fixture();
	const guard = humanQuestionGuard("request_human_intervention", {
		reason: "del_ab12cd34 那个子会话跑完了吗？它已经很久没有输出了，我需要知道它是否还在跑。",
	}, board);
	assert.ok(guard);
	assert.ok(guard!.reason.includes("del_ab12cd34"), guard!.reason);
});

await test("humanQuestionGuard: other tools are never intercepted", () => {
	const { board } = fixture();
	assert.equal(humanQuestionGuard("bash", { command: "ls W-12" }, board), undefined);
	assert.equal(humanQuestionGuard("team_tasks", { action: "list", note: "W-12" }, board), undefined);
});

// ---------------------------------------------------------------------------
// 交付 4: buildUserDecisionCard — Chinese, forwardable decision card
// ---------------------------------------------------------------------------
await test("buildUserDecisionCard: undefined when nothing needs a user decision", () => {
	const { board } = fixture();
	assert.equal(buildUserDecisionCard(board), undefined);
});

await test("buildUserDecisionCard: blocked task → Chinese card with feature, files, reason, decision", () => {
	const { board, writer } = fixture();
	writer.status = "blocked";
	writer.reason = "上游 token 服务 503。选项 A) 只读降级先上线；选项 B) 暂停等上游修复。";
	const card = buildUserDecisionCard(board);
	assert.ok(card, "blocked task must produce a card");
	assert.ok(card!.includes("【需要你决定的事】"), card!);
	assert.ok(card!.includes("实现登录流程"), `feature/request text missing: ${card}`);
	assert.ok(card!.includes("auth/jwt.ts"), `files missing: ${card}`);
	assert.ok(card!.includes("上游 token 服务 503"), `reason missing: ${card}`);
	assert.ok(card!.includes("请选择"), `A/B options must be surfaced: ${card}`);
	assert.ok(card!.includes("A: 只读降级先上线"), card!);
	assert.ok(card!.includes("B: 暂停等上游修复"), card!);
	assert.ok(card!.includes("【进度概览】"), card!);
	assert.doesNotMatch(card!, /^\s*W-\d+/m, "internal ids must not start a line");
	assert.ok(card!.includes("（内部号：W-12）"), card!);
});

await test("buildUserDecisionCard: no A/B in reason → generic confirmation prompt", () => {
	const { board, writer } = fixture();
	writer.status = "blocked";
	writer.reason = "子会话报告测试夹具无法离线重放，需要人工确认。";
	const card = buildUserDecisionCard(board)!;
	assert.ok(card.includes("需要确认是否继续推进"), card);
});

await test("buildUserDecisionCard: open request with only terminal tasks is surfaced", () => {
	const { board, writer, scout } = fixture();
	writer.status = "done";
	scout.status = "done";
	const card = buildUserDecisionCard(board);
	assert.ok(card, "uncovered open request must produce a card");
	assert.ok(card!.includes("实现登录流程"), card!);
	assert.ok(card!.includes("没有任何在跑或待跑的任务承接"), card!);
	assert.ok(card!.includes("需要你决定：是否继续推进"), card!);
});

await test("buildUserDecisionCard: priority order is stable across calls", () => {
	const { board, q, writer, scout } = fixture();
	writer.status = "blocked";
	writer.reason = "先处理这个";
	scout.status = "blocked";
	scout.reason = "后处理这个";
	addTasks(board, [{
		id: "W-14", title: "Third blocked slice", role: "booker", requestIds: [q], dependsOn: [],
		readPaths: [], writePaths: ["/repo/src/z/last.ts"], acceptance: ["ok"],
	}], "/repo");
	board.tasks.at(-1)!.status = "blocked";
	board.tasks.at(-1)!.reason = "最后处理这个";
	const first = buildUserDecisionCard(board)!;
	const second = buildUserDecisionCard(board)!;
	assert.equal(first, second, "card must be deterministic");
	assert.ok(first.indexOf("先处理这个") < first.indexOf("后处理这个"), first);
	assert.ok(first.indexOf("后处理这个") < first.indexOf("最后处理这个"), first);
	assert.ok(first.includes("【正在并行推进】"), first);
	assert.ok(first.includes("【已完成的功能模块】"), first);
});

await test("buildUserDecisionCard: failed or ESCALATE tasks also trigger the decision card and show active/done modules", () => {
	const { board, writer, scout } = fixture();
	scout.status = "done";
	writer.status = "reported";
	writer.reviewVerdict = "ESCALATE";
	writer.reason = "架构边界存在两种不兼容方案，需确认采用哪种。";
	const card = buildUserDecisionCard(board);
	assert.ok(card, "ESCALATE task must produce a decision card");
	assert.ok(card!.includes("架构边界存在两种不兼容方案"), card!);
	assert.ok(card!.includes("【正在并行推进】"), card!);
	assert.ok(card!.includes("Create JWT middleware"), card!);
	assert.ok(card!.includes("【已完成的功能模块】"), card!);
	assert.ok(card!.includes("Scout login entry points"), card!);
});

console.log(`\n${passed} human-reporting tests passed!`);
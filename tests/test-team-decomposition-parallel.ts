/**
 * Phase B — decomposition quality + parallel-by-default.
 *
 * Root causes covered:
 *  1. A flat "the parent must never look at code" prompt rule made the orchestrator guess paths.
 *     Light locating probes are now allowed under a bounded per-turn quota, while builds/tests stay delegated.
 *  2. `splitWaiverReason` accepted any non-empty string ("x"), so coarse bundles bypassed every guard.
 *  3. Coarse-task errors only said "split it" — now they ship a copy-pasteable split proposal.
 *  4. The yield gate let the parent fall asleep with one task running while user requests had no owning task.
 */
import { strict as assert } from "node:assert";
import {
	newLedger,
	addRequest,
	addTasks,
	amendTask,
	readyTasks,
	uncoveredRequests,
	shouldWarnTrickle,
	trickleGateDigest,
	isSubstantiveWaiver,
	suggestTaskSplit,
	type WorkLedger,
} from "../team-ledger.ts";
import {
	buildPolicy,
	mergeConfig,
	defaultConfig,
	PARENT_SCOUT_TOOLS,
	PARENT_SCOUT_READ_LIMIT,
	parentScoutQuotaReason,
	isParentBuildCommand,
	scoutQuotaDecision,
	type TeamConfig,
} from "../extensions/team.ts";

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
	try {
		await fn();
	} catch (error) {
		console.error(`✗ ${name}`);
		throw error;
	}
	console.log(`✓ ${name}`);
	passed++;
}

const cwd = "/repo";

function cfgWith(overrides: Record<string, unknown> = {}): TeamConfig {
	return mergeConfig(defaultConfig(), overrides);
}

// ── 交付 1: light-scout quota ───────────────────────────────────────────────────────────────────────
// Phase 1 doubles the locating budget; explicit quota=3 algorithm tests below stay unchanged.
await test("scout quota: default is 6 and 0 disables the cap", () => {
	assert.equal(cfgWith().parentScoutQuota, 6, "shipped default must allow real locating");
	assert.equal(cfgWith({ parentScoutQuota: 0 }).parentScoutQuota, 0, "0 disables the cap");
	assert.equal(cfgWith({ parentScoutQuota: "lots" as unknown as number }).parentScoutQuota, 6, "non-numeric falls back to the default");
});

await test("scout quota: first N probes pass and the N+1-th blocks with actionable guidance", () => {
	let used = 0;
	for (let probe = 1; probe <= 3; probe++) {
		const decision = scoutQuotaDecision({ quota: 3, used });
		assert.equal(decision.block, false, `probe ${probe} must pass`);
		used = decision.used;
	}
	assert.equal(used, 3);
	const blocked = scoutQuotaDecision({ quota: 3, used });
	assert.equal(blocked.block, true, "4th probe in the same turn must block");
	assert.ok(blocked.reason && /quota reached \(3\/turn\)/.test(blocked.reason), blocked.reason);
	assert.ok(/register the tasks now with concrete writePaths/.test(blocked.reason!), blocked.reason);
	assert.ok(/read-only bridges scout/.test(blocked.reason!), "must offer the delegated deeper-investigation route");
});

await test("scout quota: quota=0 never blocks and never counts", () => {
	for (let i = 0; i < 50; i++) {
		const decision = scoutQuotaDecision({ quota: 0, used: 0 });
		assert.equal(decision.block, false);
		assert.equal(decision.used, 0);
	}
	assert.equal(parentScoutQuotaReason(5).includes("5/turn"), true);
});

await test("scout quota: scout tool set is locating-only (no edit/write/bash) and read window is clamped", () => {
	assert.deepEqual([...PARENT_SCOUT_TOOLS], ["read", "grep", "find", "ls", "glob"]);
	for (const forbidden of ["edit", "write", "apply_patch", "bash", "agent"]) {
		assert.equal(PARENT_SCOUT_TOOLS.includes(forbidden), false, `${forbidden} must not be a scout tool`);
	}
	assert.equal(PARENT_SCOUT_READ_LIMIT, 240, "light scouting is bounded but can locate a complete symbol");
});

await test("build/test commands are recognised as delegated work; locating probes are not", () => {
	const delegated = [
		"npm test",
		"cd /repo && npm run build",
		"pnpm -w test",
		"npx tsx tests/x.ts",
		"make all",
		"cargo test",
		"go test ./...",
		"pytest -q",
		"bwrap --ro-bind / / ls",
	];
	for (const command of delegated) assert.equal(isParentBuildCommand(command), true, `${command} must be delegated`);

	const locating = [
		"rg -n 'createSession' team-ledger.ts",
		"grep -rn foo src/",
		"find . -name '*.ts' | head",
		"ls extensions/",
		"git ls-files | grep team-",
		"git show --stat HEAD",
		"cat team-ledger.ts | head -40",
		"git status --short",
	];
	for (const command of locating) assert.equal(isParentBuildCommand(command), false, `${command} is a locating probe (read-only)`);
	assert.equal(isParentBuildCommand(""), false, "empty command is not a build");
});

await test("buildPolicy: three-tier rule names the quota, forbids builds, demands immediate fan-out", () => {
	const policy = buildPolicy("standard", cfgWith({ parentScoutQuota: 3 }));
	assert.ok(/up to 3 light locating probes per turn/.test(policy), "quota number must be dynamic");
	assert.ok(/read with a small line limit, grep, find, ls/.test(policy));
	assert.ok(/FORBIDDEN: deep line-by-line code reading, running builds\/tests\/suites/.test(policy));
	// Phase 1 routes by actual parallel value, not an arbitrary mandatory worker count.
	assert.ok(/FULL TEAMS — high-risk, cross-module, high-risk concurrency\/protocol, or multi-stage build\/deploy\/hardware QA work/.test(policy));
	assert.ok(/dispatch every genuinely independent ready slice/.test(policy));
	assert.ok(/never invent a minimum worker count/.test(policy));
	assert.ok(/group strongly related slices by shared feature, interfaces, and acceptance criteria/.test(policy));
	assert.ok(/one Phase Gate per coherent integration boundary/.test(policy));
	assert.ok(/retain an individual blocking review only for an explicit pre-integration safety or contract gate/i.test(policy));
	assert.equal(/never investigate codebases/.test(policy), false, "the old blanket ban must be gone");
	const disabled = buildPolicy("standard", cfgWith({ parentScoutQuota: 0 }));
	assert.ok(/up to unlimited light locating probes/.test(disabled), "quota 0 reads as unlimited");
});

// ── 交付 2a: substantive waiver ─────────────────────────────────────────────────────────────────────
await test("isSubstantiveWaiver: placeholder and vague reasons are rejected", () => {
	const vague = [
		"x",
		"n/a",
		"NONE",
		"indivisible",
		"same file",
		"needed",
		"tbd",
		"",
		"   ",
		"too small to bother splitting",
	];
	for (const reason of vague) assert.equal(isSubstantiveWaiver(reason), false, `"${reason}" must be rejected`);
	assert.equal(isSubstantiveWaiver(undefined), false);
	assert.equal(isSubstantiveWaiver(null), false);
});

await test("isSubstantiveWaiver: reasons naming a concrete symbol/file/path are accepted", () => {
	const substantive = [
		"both halves rewrite the single createSession() state machine in team-ledger.ts",
		"all three slices must edit the same config/team.default.json block atomically or the loader breaks",
		"the deliverable is one atomic rename of WorkLedger.projectRoot across the whole module",
	];
	for (const reason of substantive) assert.equal(isSubstantiveWaiver(reason), true, `"${reason}" must be accepted`);
});

await test("addTasks: a vague splitWaiverReason is rejected with the concrete requirement", () => {
	const board = newLedger();
	const q = addRequest(board, "实现登录流程", "user").id;
	assert.throws(
		() => addTasks(board, [{
			title: "Migrate the auth layer",
			role: "bridges",
			requestIds: [q],
			dependsOn: [],
			readPaths: [],
			writePaths: ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts", "src/f.ts"],
			acceptance: ["done"],
			splitWaiverReason: "x",
		}], cwd),
		/splitWaiverReason is too vague/,
	);
	assert.equal(board.tasks.length, 0, "no task may be persisted when the waiver is rejected");
});

// ── 交付 2b: auto-split proposal ───────────────────────────────────────────────────────────────────
await test("suggestTaskSplit: 6 writePaths → 3-file parts + one integration task", () => {
	const proposal = suggestTaskSplit({
		title: "Migrate auth layer",
		role: "bridges",
		writePaths: ["src/a/1.ts", "src/a/2.ts", "src/a/3.ts", "src/b/4.ts", "src/b/5.ts", "src/b/6.ts"],
		acceptance: ["login works", "tokens refresh"],
	});
	assert.ok(proposal, "proposal expected");
	assert.equal(proposal!.tasks.length, 3, "2 parts + integration");
	assert.deepEqual(proposal!.tasks[0].writePaths, ["src/a/1.ts", "src/a/2.ts", "src/a/3.ts"]);
	assert.deepEqual(proposal!.tasks[1].writePaths, ["src/b/4.ts", "src/b/5.ts", "src/b/6.ts"]);
	assert.equal(proposal!.tasks[0].title, "Migrate auth layer (part 1/2)");
	assert.equal(proposal!.tasks[2].title, "Migrate auth layer (integration)");
	assert.deepEqual(proposal!.tasks[2].writePaths, [], "the integration task owns no files");
	assert.equal(proposal!.tasks[2].role, "bridges");
	assert.ok(proposal!.reason.includes("3-file slice limit"), proposal!.reason);
});

await test("suggestTaskSplit: multi-directory write set → one task per directory", () => {
	const proposal = suggestTaskSplit({
		title: "Split config and loader",
		role: "bridges",
		writePaths: ["src/config/loader.ts", "src/config/schema.ts", "src/runtime/boot.ts"],
		acceptance: ["config loads"],
	});
	assert.ok(proposal);
	assert.equal(proposal!.tasks.length, 3, "2 dirs → 2 parts + integration");
	const perDir = proposal!.tasks.slice(0, 2).map(t => t.writePaths);
	assert.deepEqual(perDir[0], ["src/config/loader.ts", "src/config/schema.ts"]);
	assert.deepEqual(perDir[1], ["src/runtime/boot.ts"]);
	assert.ok(proposal!.tasks[0].title.includes("config"), proposal!.tasks[0].title);
	assert.ok(proposal!.reason.includes("span 2 directories"), proposal!.reason);
});

await test("suggestTaskSplit: >3 acceptance criteria → 2 ACs per part, same files, serial warning", () => {
	const proposal = suggestTaskSplit({
		title: "Harden the relay protocol",
		role: "booker",
		writePaths: ["src/relay/state.ts"],
		acceptance: ["a", "b", "c", "d", "e"],
	});
	assert.ok(proposal);
	assert.equal(proposal!.tasks.length, 4, "3 AC parts + integration");
	assert.deepEqual(proposal!.tasks[0].acceptance, ["a", "b"]);
	assert.deepEqual(proposal!.tasks[1].acceptance, ["c", "d"]);
	assert.deepEqual(proposal!.tasks[2].acceptance, ["e"]);
	for (const part of proposal!.tasks.slice(0, 3)) assert.deepEqual(part.writePaths, ["src/relay/state.ts"]);
	assert.ok(/run these parts serially|worktree/.test(proposal!.reason), proposal!.reason);
});

await test("suggestTaskSplit: a fine-grained task yields no proposal (never noise)", () => {
	assert.equal(suggestTaskSplit({ title: "t", role: "bridges", writePaths: ["src/a.ts"], acceptance: ["a", "b", "c"] }), undefined);
	assert.equal(suggestTaskSplit({ title: "t", role: "bridges", writePaths: [], acceptance: ["a"] }), undefined);
	assert.equal(suggestTaskSplit({ title: "", role: "bridges", writePaths: ["src/a/1.ts", "src/a/2.ts", "src/a/3.ts", "src/a/4.ts", "src/a/5.ts", "src/a/6.ts"], acceptance: [] })?.tasks.length, 3);
});

await test("addTasks: the coarse-task error carries a copy-pasteable split proposal", () => {
	const board = newLedger();
	const q = addRequest(board, "实现登录流程", "user").id;
	const error = (() => {
		try {
			addTasks(board, [{
				title: "Migrate auth layer",
				role: "bridges",
				requestIds: [q],
				dependsOn: [],
				readPaths: [],
				writePaths: ["src/a/1.ts", "src/a/2.ts", "src/a/3.ts", "src/b/4.ts", "src/b/5.ts", "src/b/6.ts"],
				acceptance: ["a"],
			}], cwd);
			return "";
		} catch (thrown) {
			return (thrown as Error).message;
		}
	})();
	assert.ok(error.includes("Auto-split proposal (copy-paste into team_tasks add):"), error);
	assert.ok(error.includes("\"title\": \"Migrate auth layer (part 1/2)\""), "proposal must be concrete JSON");
	assert.ok(error.includes("set the integration task's dependsOn"), "the DAG wiring must be explained");
	assert.ok(error.includes("6 writePaths exceed the 3-file slice limit"), error);
	assert.equal(board.tasks.length, 0);
});

// ── 交付 3: anti-trickle gate ──────────────────────────────────────────────────────────────────────
await test("shouldWarnTrickle: one running task + uncovered requests warns once, then allows the second call", () => {
	const first = shouldWarnTrickle({ draining: false, runningCount: 1, uncoveredIds: ["Q-9", "Q-10"], blockerCount: 0, readyCount: 0, lastDigest: "" });
	assert.equal(first.warn, true, "trickling one task must be called out");
	assert.equal(first.digest, trickleGateDigest(["Q-9", "Q-10"], 1));
	const second = shouldWarnTrickle({ draining: false, runningCount: 1, uncoveredIds: ["Q-9", "Q-10"], blockerCount: 0, readyCount: 0, lastDigest: first.digest });
	assert.equal(second.warn, false, "the identical second call MUST pass or a genuine dependency deadlocks");
});

await test("shouldWarnTrickle: unchanged observation with reversed id order still passes (order-insensitive digest)", () => {
	const first = shouldWarnTrickle({ draining: false, runningCount: 1, uncoveredIds: ["Q-9", "Q-10"], blockerCount: 0, readyCount: 0, lastDigest: "" });
	const reordered = shouldWarnTrickle({ draining: false, runningCount: 1, uncoveredIds: ["Q-10", "Q-9"], blockerCount: 0, readyCount: 0, lastDigest: first.digest });
	assert.equal(reordered.warn, false);
});

await test("shouldWarnTrickle: draining mode, blocked work, ready work and full parallelism are all exempt", () => {
	const base = { runningCount: 1, uncoveredIds: ["Q-9"], blockerCount: 0, readyCount: 0, lastDigest: "" };
	assert.equal(shouldWarnTrickle({ ...base, draining: true }).warn, false, "draining must never be nagged");
	assert.equal(shouldWarnTrickle({ ...base, blockerCount: 1 }).warn, false, "existing blockers are reported separately");
	assert.equal(shouldWarnTrickle({ ...base, readyCount: 2 }).warn, false, "ready work is already the dispatch banner's job");
	assert.equal(shouldWarnTrickle({ ...base, runningCount: 2 }).warn, false, "already parallel");
	assert.equal(shouldWarnTrickle({ ...base, uncoveredIds: [] }).warn, false, "nothing uncovered → nothing to warn about");
});

await test("uncoveredRequests: only user requests with no non-terminal owning task count", () => {
	const board: WorkLedger = newLedger();
	// addRequest dedupes by source, so each user message needs its own source key (as the input hook does).
	const covered = addRequest(board, "实现登录流程", "prompt:Q-1").id;
	const orphan = addRequest(board, "补一份发布说明", "prompt:Q-2").id;
	addRequest(board, "界面太慢了", "input:feedback", "feedback");
	addTasks(board, [{
		title: "Create JWT middleware",
		role: "bridges",
		requestIds: [covered],
		dependsOn: [],
		readPaths: [],
		writePaths: ["/repo/src/auth/jwt.ts"],
		acceptance: ["token signing verified"],
	}], cwd);
	const uncovered = uncoveredRequests(board).map(r => r.id);
	assert.deepEqual(uncovered, [orphan], `expected only the orphan request, got ${uncovered.join(",")}`);
});

await test("phase-B wiring ships in the default config file", async () => {
	const { readFileSync } = await import("node:fs");
	const shipped = JSON.parse(readFileSync(new URL("../config/team.default.json", import.meta.url), "utf8"));
	assert.equal(shipped.parentScoutQuota, 6, "config/team.default.json must ship parentScoutQuota");
});

await test("addTasks with autoSplit: true automatically splits a coarse task into parallel parts + integration task", () => {
	const board = newLedger();
	const q = addRequest(board, "并行重构六个模块文件", "user").id;
	const created = addTasks(board, [{
		title: "Migrate auth layer",
		role: "bridges",
		requestIds: [q],
		dependsOn: [],
		readPaths: [],
		writePaths: ["src/a/1.ts", "src/a/2.ts", "src/a/3.ts", "src/b/4.ts", "src/b/5.ts", "src/b/6.ts"],
		acceptance: ["all six files migrated cleanly"],
	}], cwd, { autoSplit: true });
	assert.equal(created.length, 3, "expected 2 parallel part tasks + 1 integration task");
	assert.equal(created[0].title, "Migrate auth layer (part 1/2)");
	assert.equal(created[1].title, "Migrate auth layer (part 2/2)");
	assert.equal(created[2].title, "Migrate auth layer (integration)");
	assert.deepEqual(created[2].dependsOn, [created[0].id, created[1].id]);
	assert.deepEqual(readyTasks(board).map(t => t.id), [created[0].id, created[1].id], "only part tasks are immediately dispatchable; integration waits on dependsOn");
});

await test("addTasks with scouting: true creates read-only W-scout-* + draft W-*, then amendTask publish promotes to ready", () => {
	const board = newLedger();
	const q = addRequest(board, "定位并修复未知路径下的登录问题", "user").id;
	const created = addTasks(board, [{
		id: "W-50",
		title: "Fix unknown login regression",
		role: "bridges",
		scouting: true,
		requestIds: [q],
		dependsOn: [],
		readPaths: ["src/auth"],
		writePaths: [],
		acceptance: ["login regression fixed and verified"],
	}], cwd);
	assert.equal(created.length, 2, "expected W-scout-50 + draft W-50");
	const [scout, intent] = created;
	assert.equal(scout.id, "W-scout-50");
	assert.equal(scout.declaredReadOnly, true);
	assert.equal(scout.status, "ready");
	assert.equal(intent.id, "W-50");
	assert.equal(intent.status, "planned", "scouting intent starts as planned draft");
	assert.deepEqual(intent.dependsOn, ["W-scout-50"]);

	// Once scouting finishes and concrete writePaths are known, amend + publish activates W-50.
	scout.status = "done";
	amendTask(board, {
		id: "W-50",
		writePaths: [`${cwd}/src/auth/login.ts`],
		publish: true,
		reason: "Scout W-scout-50 identified src/auth/login.ts",
		evidence: ["scout report: src/auth/login.ts:42"],
	});
	assert.equal(intent.status, "ready");
	assert.equal(intent.declaredReadOnly, false);
	assert.deepEqual(intent.writePaths, [`${cwd}/src/auth/login.ts`]);
});

console.log(`\n${passed} decomposition/parallel tests passed!`);

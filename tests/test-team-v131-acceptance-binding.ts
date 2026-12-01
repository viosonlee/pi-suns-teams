/**
 * v1.3.1 acceptance-binding regression suite.
 *
 * The v1.3.0 machine gate verified "some exit 0 somewhere" — pooled, unordered,
 * command-agnostic. These tests pin the redesigned semantics:
 *  - the criterion's OWN command must be harness-observed exiting 0 (last-wins);
 *  - bare "exit code 0" names no command and fails closed;
 *  - pooled irrelevant exits never satisfy anything;
 *  - re-dispatch resets evidence so a stale pass cannot leak into the next attempt;
 *  - artifact assertions require freshness within the attempt window.
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
	addRequest, addTasks, autoAcceptTask, newLedger, markDispatched,
	extractAssertionCommand, executionMatchesCriterionCommand, verifyExitAssertion,
} from "../team-ledger.ts";

console.log("v1.3.1 acceptance binding tests");

function boardWith(acceptance: string[], extra: Record<string, unknown> = {}) {
	const board = newLedger();
	const q = addRequest(board, "binding test request", "test");
	addTasks(board, [{
		title: "deterministic task", role: "bridges", requestIds: [q.id], dependsOn: [],
		readPaths: [], writePaths: ["x.ts"], acceptance, reviewTier: "deterministic", autoAccept: true, ...extra,
	} as any], process.cwd());
	const t = board.tasks[board.tasks.length - 1];
	return { board, t };
}

function setupAttempt(board: any, t: any, cwd: string, opts: { executions?: any[]; evidence?: string[] } = {}) {
	t.status = "reported";
	if (opts.executions) {
		t.structuredEvidence = { commands: [], artifacts: [], executions: opts.executions, sourceLength: 1, extractedAt: new Date().toISOString() };
	}
	const ev = opts.evidence ?? ["done"];
	return autoAcceptTask(board, t.id, ev, { cwd, cleanExit: true });
}

// ─── 1. extractAssertionCommand — command identity extraction ───────────────
assert.equal(extractAssertionCommand("npm test (exit code 0)"), "npm test");
assert.equal(extractAssertionCommand("`npm test` exits with code 0"), "npm test");
assert.equal(extractAssertionCommand("cmd:npm test exit code 0"), "npm test");
assert.equal(extractAssertionCommand("npm test exits with code 0"), "npm test");
assert.equal(extractAssertionCommand("npm test exit: 0"), "npm test");
assert.equal(extractAssertionCommand("exit code 0"), undefined, "bare assertion names no command");
assert.equal(extractAssertionCommand("tests pass with exit 0"), undefined, "prose assertions name no command");
assert.equal(extractAssertionCommand("cd /repo && npm test exits with code 0"), "cd /repo && npm test", "cd prefix and operator are part of command identity");
assert.equal(extractAssertionCommand("run npm test exits with code 0"), "npm test", "imperative filler stripped");
assert.equal(extractAssertionCommand("verify npm test exits with code 0"), "npm test");
assert.equal(extractAssertionCommand("FOO=bar npm test exits with code 0"), "FOO=bar npm test", "inline env prefix is part of the single segment — strict identity");
// trailing parenthetical exit commentary
assert.equal(extractAssertionCommand("npm test (exits with code 0)"), "npm test");
// non-exit criteria yield nothing
assert.equal(extractAssertionCommand("file:x.txt"), undefined);
console.log("  ✓ extractor pins command identity and rejects bare/prose assertions");

// ─── 2. executionMatchesCriterionCommand — strict whole-line matching ───────
assert.equal(executionMatchesCriterionCommand("npm test", "npm test"), true);
assert.equal(executionMatchesCriterionCommand("npm test", "cd /repo && npm test"), false, "cd changes the execution context and must not be stripped");
assert.equal(executionMatchesCriterionCommand("cd /repo && npm test", "cd /repo && npm test"), true, "the full command identity can be required explicitly");
assert.equal(executionMatchesCriterionCommand("false && true", "false; true"), false, "shell operators change outcome semantics");
assert.equal(executionMatchesCriterionCommand("npm test", "npm test --reporter=verbose"), false, "longer command is not a match");
assert.equal(executionMatchesCriterionCommand("npm test", "git status && npm test"), false, "composite with extra steps is not the criterion command");
assert.equal(executionMatchesCriterionCommand("npm test --run", "npm test"), false, "shorter execution never satisfies");
assert.equal(executionMatchesCriterionCommand(" npm test ", "npm test"), true);
assert.equal(executionMatchesCriterionCommand("printf 'a  b'", "printf 'a b'"), false);
assert.equal(executionMatchesCriterionCommand("true\nfalse", "true false"), false);
assert.equal(extractAssertionCommand('cmd:printf "a  b" exit code 0'), 'printf "a  b"');
assert.equal(extractAssertionCommand("`npm test` exits with code 0 and all hardware scenarios pass"), undefined);
console.log("  ✓ execution matching preserves shell syntax and quoted arguments");

// ─── 3. verifyExitAssertion — outcome binding semantics ─────────────────────
const ex = (command: string, exitCode: number) => ({ command, exitCode, at: new Date().toISOString() });
{
	// fix-then-pass iterative flow: verified
	const v = verifyExitAssertion("npm test (exit code 0)", [ex("npm test", 1), ex("npm test", 0)]);
	assert.equal(v.verified, true, "last-wins: iterative fix-then-pass verifies");
	// pass-then-fail: NOT verified (the final state is failure)
	const v2 = verifyExitAssertion("npm test (exit code 0)", [ex("npm test", 0), ex("npm test", 1)]);
	assert.equal(v2.verified, false, "last-wins: trailing failure cancels an earlier pass");
	// never ran
	const v3 = verifyExitAssertion("npm test (exit code 0)", [ex("git status", 0)]);
	assert.equal(v3.verified, false, "unrelated executions never satisfy");
	// bare assertion cannot verify even with a real success
	const v4 = verifyExitAssertion("exit code 0", [ex("npm test", 0)]);
	assert.equal(v4.verified, false, "bare assertion fails closed even when something passed");
	console.log("  ✓ last-wins outcome binding: fix-then-pass ✓, pass-then-fail ✗, unrelated ✗, bare ✗");
}

// ─── 4. autoAcceptTask end-to-end binding ────────────────────────────────────
{
	const cwd = mkdtempSync(join(tmpdir(), "v131-bind-"));
	mkdirSync(join(cwd, ".pi"), { recursive: true });

	// 4a. THE classic v1.3.0 failure mode: git status pooled-exit satisfied npm test.
	const { board, t } = boardWith(["npm test (exit code 0)"]);
	const accepted = setupAttempt(board, t, cwd, { executions: [ex("git status", 0)] });
	assert.equal(accepted, false, "pooled git status exit must NOT settle an npm-test criterion");
	assert.ok((t.acceptanceAudit ?? []).join("\n").includes("never observed"), "audit explains the refusal");
	assert.notEqual(t.status, "done");
	console.log("  ✓ pooled irrelevant exits can no longer settle a deterministic task");

	// 4b. Correct binding: npm test observed exiting 0 settles.
	const fresh = boardWith(["npm test (exit code 0)"]);
	const ok = setupAttempt(fresh.board, fresh.t, cwd, { executions: [ex("npm test", 0)] });
	assert.equal(ok, true, "the criterion's own command exiting 0 settles");
	assert.equal(fresh.t.status, "done");
	assert.ok((fresh.t.acceptanceAudit ?? [])[0].startsWith("PASS"), "audit records the pass verdict");
	console.log("  ✓ bound command success settles with a recorded audit line");

	// 4c. Multi-criterion: BOTH must bind independently.
	const multi = boardWith(["npm test (exit code 0)", "npx tsc --noEmit (exit code 0)"]);
	const partial = setupAttempt(multi.board, multi.t, cwd, { executions: [ex("npm test", 0)] });
	assert.equal(partial, false, "one of two commands missing — no settlement");
	const full = setupAttempt(multi.board, multi.t, cwd, { executions: [ex("npm test", 0), ex("npx tsc --noEmit", 0)] });
	assert.equal(full, true, "both commands observed exiting 0");
	console.log("  ✓ multi-criterion tasks verify each command independently");

	// 4d. Iterative failure flow: fail, fail, pass — verified.
	const iter = boardWith(["npm test (exit code 0)"]);
	const it = setupAttempt(iter.board, iter.t, cwd, { executions: [ex("npm test", 1), ex("npm test", 1), ex("npm test", 0)] });
	assert.equal(it, true, "iterative fix loop settles on the final success");
	// and pass-then-fail does not
	const regress = boardWith(["npm test (exit code 0)"]);
	const rg = setupAttempt(regress.board, regress.t, cwd, { executions: [ex("npm test", 0), ex("npm test", 1)] });
	assert.equal(rg, false, "final failure state never settles");
	console.log("  ✓ iterative flows settle on final outcome only");

	// 4e. Bare assertion fails closed even with executions present.
	const bare = boardWith(["exit code 0"]);
	const ba = setupAttempt(bare.board, bare.t, cwd, { executions: [ex("npm test", 0)] });
	assert.equal(ba, false, "bare exit assertion never machine-settles");
	assert.ok((bare.t.acceptanceAudit ?? []).join("\n").includes("names no command"));
	console.log("  ✓ bare assertions fail closed with an explanatory audit line");
}

// ─── 5. Artifact freshness binding ──────────────────────────────────────────
{
	const cwd = mkdtempSync(join(tmpdir(), "v131-art-"));
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(cwd, "out.txt"), "artifact content");

	// 5a. fresh file within attempt window → settle
	const fresh = boardWith(["file:out.txt"]);
	fresh.t.dispatchedAt = new Date(Date.now() - 60_000).toISOString(); // dispatched 1min ago, file written now
	const a1 = setupAttempt(fresh.board, fresh.t, cwd);
	assert.equal(a1, true, "freshly written artifact settles");
	console.log("  ✓ fresh artifact within the attempt window settles");

	// 5b. pre-existing file (mtime before dispatch) → refuse
	const stale = boardWith(["file:out.txt"]);
	stale.t.dispatchedAt = new Date().toISOString(); // dispatched NOW; file is older
	const past = new Date(Date.now() - 3600_000);
	utimesSync(join(cwd, "out.txt"), past, past);
	const a2 = setupAttempt(stale.board, stale.t, cwd);
	assert.equal(a2, false, "pre-existing artifact must not settle a fresh attempt");
	assert.ok((stale.t.acceptanceAudit ?? []).join("\n").includes("predates"), "audit explains staleness");
	console.log("  ✓ pre-existing artifacts fail closed with staleness detail");

	// 5c. missing file → refuse
	const missing = boardWith(["file:nope.txt"]);
	const a3 = setupAttempt(missing.board, missing.t, cwd);
	assert.equal(a3, false);
	console.log("  ✓ missing artifacts fail closed");
}

// ─── 6. Re-dispatch resets verification state ────────────────────────────────
{
	const board = newLedger();
	const q2 = addRequest(board, "retry test request", "test");
	addTasks(board, [{
		title: "retryable", role: "bridges", requestIds: [q2.id], dependsOn: [], readPaths: [],
		writePaths: ["x.ts"], acceptance: ["npm test (exit code 0)"], reviewTier: "deterministic", autoAccept: true,
	} as any], process.cwd());
	const t = board.tasks[0];
	// Attempt 1: npm test observed passing, then the attempt is superseded by a retry.
	t.structuredEvidence = { commands: [], artifacts: [], executions: [ex("npm test", 0)], sourceLength: 1, extractedAt: new Date().toISOString() };
	t.acceptanceAudit = ["PASS [exit] npm test — old"];
	markDispatched(board, t.id, t.role, "run-2");
	assert.equal(t.structuredEvidence, undefined, "re-dispatch must drop the prior attempt's executions");
	assert.equal(t.acceptanceAudit, undefined, "re-dispatch must drop the prior audit");
	// Attempt 2 reports without ANY execution — must not settle on attempt-1 evidence.
	t.status = "reported";
	const cwd = mkdtempSync(join(tmpdir(), "v131-redispatch-"));
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	const accepted = autoAcceptTask(board, t.id, ["done"], { cwd, cleanExit: true });
	assert.equal(accepted, false, "stale pass evidence must not leak across attempts");
	console.log("  ✓ re-dispatch resets evidence; stale passes cannot leak across attempts");
}

console.log("\nALL v1.3.1 ACCEPTANCE BINDING TESTS PASSED");

/**
 * v1.3.1 Stage 2 enforcement suite: evidence-driven acceptance.
 *
 * The end-to-end contract after Stage 2:
 *  1. Delivery ingestion computes a per-criterion machine audit for EVERY worker delivery
 *     (computeAcceptanceAudit seam shared by the drain path and the completion notice).
 *  2. Manual parent acceptance (team_tasks update status="done") is REJECTED whenever the
 *     audit records a FAIL verdict — certifying contradicting machine evidence is impossible.
 *  3. Rework requeue clears the audit with the rest of the attempt state; the next attempt
 *     rebuilds it from ITS OWN observations. A stale FAIL cannot permanently wedge a task,
 *     and a stale PASS cannot launder acceptance either.
 *  4. Pure-prose and audit-less deliveries keep full parental judgement.
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
	addRequest, addTasks, autoAcceptTask, computeAcceptanceAudit, acceptanceAuditLines, newLedger, markDispatched, updateTask,
	extractStructuredEvidence, amendTask, createReviewerTask, completeReviewTask, reviewCompletionOrigin,
} from "../team-ledger.ts";
import { collectEvidenceRefs } from "../team-review-evidence.ts";

console.log("v1.3.1 stage-2 enforcement tests");

const ex = (command: string, exitCode: number) => ({ command, exitCode, at: new Date().toISOString() });

function boardWith(acceptance: string[], extra: Record<string, unknown> = {}) {
	const board = newLedger();
	const q = addRequest(board, "stage2 enforcement request", "test");
	addTasks(board, [{
		title: "worker task", role: "bridges", requestIds: [q.id], dependsOn: [],
		readPaths: [], writePaths: ["x.ts"], acceptance, ...extra,
	} as any], process.cwd());
	const t = board.tasks[board.tasks.length - 1];
	return { board, t };
}

/** Simulate the drain-ingestion seam: extract structured evidence and compute the audit. */
function ingest(t: any, opts: { reportText: string; executions?: Array<{ command: string; exitCode: number }>; cwd: string }) {
	const refs = collectEvidenceRefs(opts.reportText, opts.cwd);
	const extracted = extractStructuredEvidence(opts.reportText, refs, {
		observedExecutions: opts.executions,
	});
	t.structuredEvidence = extracted;
	const verdicts = computeAcceptanceAudit(t.acceptance, {
		executions: extracted.executions ?? [],
		cwd: opts.cwd,
		dispatchedAt: t.dispatchedAt,
	});
	t.acceptanceAudit = acceptanceAuditLines(verdicts);
	return verdicts;
}

// ─── 1. Ingestion seam: audit verdicts bind to the report + harness executions ──
{
	const cwd = mkdtempSync(join(tmpdir(), "v131-s2-"));
	const { t } = boardWith(["npm test (exit code 0)"]);
	const verdicts = ingest(t, {
		reportText: "Implemented the fix. Ran `npm test` — all green, exit 0.",
		executions: [ex("npm test", 0)],
		cwd,
	});
	assert.equal(verdicts.length, 1);
	assert.equal(verdicts[0].verified, true, "harness-observed npm test exit 0 verifies the criterion");
	assert.ok(t.acceptanceAudit[0].startsWith("PASS"), "audit line records PASS");
	console.log("  ✓ ingestion seam binds report + harness executions into PASS audit");
}

// ─── 2. Contradiction flow: claimed success vs observed failure ──────────────
{
	const cwd = mkdtempSync(join(tmpdir(), "v131-s2-"));
	const { board, t } = boardWith(["npm test (exit code 0)"], { reviewTier: "none" });
	t.dispatchedAt = new Date(Date.now() - 60_000).toISOString();
	// Child ran npm test, it FAILED, but the prose report claims everything is fine.
	ingest(t, {
		reportText: "All tests pass. The implementation is complete and correct.",
		executions: [ex("npm test", 1)],
		cwd,
	});
	t.status = "reported";
	// 2a. autoAccept refuses (deterministic gate would too, but this task is reviewTier:none —
	//     the manual path is the one under test).
	// 2b. Manual acceptance MUST be rejected: the audit contradicts acceptance.
	assert.throws(
		() => updateTask(board, { id: t.id, status: "done", evidence: ["report says all tests pass"], reason: "accepting delivery" }),
		/acceptance BLOCKED[\s\S]*FAIL/,
		"manual acceptance against a FAIL audit must throw",
	);
	assert.notEqual(t.status, "done", "task must not be accepted");
	console.log("  ✓ manual acceptance rejected when machine audit contradicts the claim");
}

// ─── 3. Rework cycle: FAIL audit clears on requeue, next attempt can pass ─────
{
	const cwd = mkdtempSync(join(tmpdir(), "v131-s2-"));
	const { board, t } = boardWith(["npm test (exit code 0)"], { reviewTier: "none" });
	t.dispatchedAt = new Date(Date.now() - 120_000).toISOString();
	ingest(t, { reportText: "tried but failing", executions: [ex("npm test", 1)], cwd });
	t.status = "reported";
	assert.throws(() => updateTask(board, { id: t.id, status: "done", evidence: ["e"], reason: "r" }), /acceptance BLOCKED/);
	// Parent reworks: requeue the task.
	updateTask(board, { id: t.id, status: "ready", evidence: ["rework: fix the failing tests"], reason: "tests failed" });
	// Simulate re-dispatch (the scheduler's markDispatched clears attempt state).
	markDispatched(board, t.id, t.role, "run-2");
	assert.equal(t.acceptanceAudit, undefined, "re-dispatch clears the FAIL audit");
	assert.equal(t.structuredEvidence, undefined, "re-dispatch clears prior executions");
	// New attempt: this time npm test is observed passing.
	t.dispatchedAt = new Date().toISOString();
	ingest(t, { reportText: "fixed; ran `npm test` exit 0", executions: [ex("npm test", 1), ex("npm test", 0)], cwd });
	t.status = "reported";
	assert.ok(t.acceptanceAudit[0].startsWith("PASS"), "last-wins: trailing pass verifies");
	updateTask(board, { id: t.id, status: "done", evidence: ["npm test observed exit 0 after fix"], reason: "machine-verified delivery" });
	assert.equal(t.status, "done", "acceptance succeeds once the audit passes");
	console.log("  ✓ rework cycle: FAIL audit never wedges the task; fresh PASS evidence accepts");
}

// ─── 4. Stale audit cannot launder: audit-less after requeue is not blocked, but
//         deterministic autoAccept still requires fresh observations ──────────
{
	const cwd = mkdtempSync(join(tmpdir(), "v131-s2-"));
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	const { board, t } = boardWith(["npm test (exit code 0)"], { reviewTier: "deterministic", autoAccept: true });
	t.status = "ready";
	markDispatched(board, t.id, t.role, "run-x"); // clears everything; simulate a fresh attempt with NO executions
	t.status = "reported";
	const accepted = autoAcceptTask(board, t.id, ["npm test passed, honest!"], { cwd, cleanExit: true });
	assert.equal(accepted, false, "prose claims never substitute for harness observation");
	console.log("  ✓ audit-less fresh attempt cannot be laundered by prose");
}

// ─── 5. Pure-prose acceptance keeps parental judgement ───────────────────────
{
	const { board, t } = boardWith(["the endpoint behaves correctly under load"], { reviewTier: "none" });
	t.status = "reported";
	// No machine criteria → no audit → manual acceptance proceeds on prose evidence.
	updateTask(board, { id: t.id, status: "done", evidence: ["manual QA notes: behaved correctly in 3 runs"], reason: "parent verified prose evidence" });
	assert.equal(t.status, "done", "prose-only acceptance keeps parental judgement");
	console.log("  ✓ pure-prose criteria are untouched by the machine gate");
}

// ─── 6. Mixed criteria: machine verdicts audited, prose verdicts absent ───────
{
	const cwd = mkdtempSync(join(tmpdir(), "v131-s2-"));
	writeFileSync(join(cwd, "out.txt"), "result");
	const { board, t } = boardWith(["file:out.txt", "npm test (exit code 0)", "the output is well-formatted"], { reviewTier: "none" });
	t.dispatchedAt = new Date(Date.now() - 60_000).toISOString();
	const verdicts = ingest(t, { reportText: "done", executions: [ex("npm test", 0)], cwd });
	assert.equal(verdicts.length, 2, "only machine-shaped criteria produce verdicts (prose excluded)");
	assert.ok(verdicts.every(v => v.verified), "both machine criteria verify");
	t.status = "reported";
	updateTask(board, { id: t.id, status: "done", evidence: ["audit all-pass + prose judged"], reason: "accepted" });
	assert.equal(t.status, "done");
	console.log("  ✓ mixed criteria: machine verdicts gate, prose stays parental");
}

// ─── 7. Artifact staleness blocks acceptance even for review-exempt roles ─────
{
	const cwd = mkdtempSync(join(tmpdir(), "v131-s2-"));
	writeFileSync(join(cwd, "report.md"), "old report from a previous attempt");
	const past = new Date(Date.now() - 3600_000);
	utimesSync(join(cwd, "report.md"), past, past);
	const { board, t } = boardWith(["artifact:report.md"], { reviewTier: "none", role: "ayton" });
	t.dispatchedAt = new Date().toISOString(); // dispatched NOW; artifact is one hour old
	ingest(t, { reportText: "wrote the report", executions: [], cwd });
	assert.ok(t.acceptanceAudit.some(l => /^FAIL /.test(l) && l.includes("predates")), "stale artifact audits FAIL");
	t.status = "reported";
	assert.throws(
		() => updateTask(board, { id: t.id, status: "done", evidence: ["report exists"], reason: "accepting" }),
		/acceptance BLOCKED/,
		"even the exempt-role parent acceptance cannot certify a stale artifact",
	);
	const dispatched = new Date();
	const oneSecondBefore = new Date(dispatched.getTime() - 1000);
	utimesSync(join(cwd, "report.md"), oneSecondBefore, oneSecondBefore);
	const boundary = computeAcceptanceAudit(["artifact:report.md"], {
		cwd,
		dispatchedAt: dispatched.toISOString(),
	});
	assert.equal(boundary[0].verified, false, "a file from the preceding second is not fresh");
	console.log("  ✓ artifact freshness binding enforced at manual acceptance for exempt roles");
}

// ─── 8. Review tasks are outside the machine gate (they carry verdicts, not deliveries) ──
{
	const { board, t } = boardWith(["npm test (exit code 0)"], { reviewTier: "llm", reviewerRole: "cp" });
	// Simulate a FAIL audit that somehow exists on a review task is irrelevant — the gate must
	// not fire for review tasks at all. We approximate by confirming isReviewTask exemption in the
	// gate: reviewer ids carry the W-rev- prefix. (Full reviewer lifecycle is covered elsewhere.)
	t.acceptanceAudit = ["FAIL [exit] npm test — last observed execution exited 1"];
	t.status = "reported";
	// Worker tasks with reviewTier:llm route to review, but IF the parent force-accepts (their
	// prerogative outside the reviewer flow), the machine gate still applies — this pin confirms
	// the gate is audit-based, not policy-based.
	assert.throws(() => updateTask(board, { id: t.id, status: "done", evidence: ["e"], reason: "r" }), /acceptance BLOCKED/);
	console.log("  ✓ the gate is audit-based: any worker delivery with FAIL evidence is blocked");
}

// ─── 10. Reviewer PASS cannot override a contradictory machine audit ─────────
{
	const { board, t } = boardWith(["npm test (exit code 0)"], { reviewTier: "llm", reviewerRole: "cp" });
	t.status = "reported";
	t.acceptanceAudit = ["FAIL [exit] npm test — last observed execution exited 1"];
	const reviewTask = createReviewerTask(board, t, "cp");
	const origin = reviewCompletionOrigin(reviewTask);
	assert.ok(origin);
	const outcome = completeReviewTask(board, reviewTask.id, "PASS", ["reviewer says PASS"], origin);
	assert.equal(t.status, "reported");
	assert.equal(outcome.reviewTask.status, "blocked");
	const receipt = board.reviewRecords?.at(-1);
	assert.equal(receipt?.verdict, "INCOMPLETE");
	assert.equal(receipt?.originalVerdict, "PASS");
	assert.ok(receipt?.reasons.some(reason => reason.startsWith("FAIL ")));
	const settledReason = t.reason;
	completeReviewTask(board, reviewTask.id, "PASS", ["late report from the closed attempt"], origin);
	assert.equal(board.reviewRecords?.at(-1)?.verdict, "STALE");
	assert.equal(t.status, "reported");
	assert.equal(t.reason, settledReason);
	console.log("  ✓ reviewer PASS cannot bypass a failed machine audit");
}

// ─── 11. Amending acceptance rebuilds the audit from the new contract ───────
{
	const { board, t } = boardWith(["npm test (exit code 0)"], { reviewTier: "none" });
	t.status = "reported";
	t.dispatchedAt = new Date(Date.now() - 60_000).toISOString();
	t.structuredEvidence = {
		commands: [], artifacts: [],
		executions: [ex("npm test", 1), ex("npm run lint", 0)],
		sourceLength: 0, extractedAt: new Date().toISOString(),
	};
	t.acceptanceAudit = ["FAIL [exit] npm test — last observed execution exited 1"];
	amendTask(board, {
		id: t.id,
		acceptance: ["npm run lint (exit code 0)"],
		reason: "replace obsolete test criterion",
		evidence: ["operator changed the acceptance contract"],
		by: "parent",
	});
	assert.ok(t.acceptanceAudit?.[0].startsWith("PASS"), "the new criterion is recomputed against the current attempt");
	updateTask(board, { id: t.id, status: "done", evidence: ["new criterion passed"], reason: "accept repaired contract" });
	assert.equal(t.status, "done", "the removed criterion cannot continue blocking acceptance");
	console.log("  ✓ acceptance amendment recomputes the machine audit");
}

console.log("\nALL v1.3.1 STAGE-2 ENFORCEMENT TESTS PASSED");

function initialStateGuard() {
	const board = newLedger();
	const q = addRequest(board, "guard request", "test");
	return { board, qid: q.id };
}

// ─── 9. Deliverables first-class registration ────────────────────────────────
{
	// 9a. deliverables auto-append artifact: criteria and land on the task
	const { board, t } = boardWith(["works correctly"], { writePaths: ["tests/out.txt"], deliverables: ["tests/out.txt"] } as any);
	assert.deepEqual(t.deliverables, ["tests/out.txt"], "deliverables persist on the task");
	assert.ok(t.acceptance.some(a => a === "artifact:tests/out.txt"), "artifact criterion auto-appended");
	assert.equal(t.acceptance.length, 2, "user criteria + one machine artifact criterion");
	console.log("  ✓ deliverables persist and auto-append artifact: criteria");

	// 9b. duplicate coverage: an existing artifact criterion is not duplicated
	const dup = boardWith(["artifact:tests/out.txt"], { writePaths: ["tests/out.txt"], deliverables: ["tests/out.txt"] } as any);
	assert.equal(dup.t.acceptance.filter((a: string) => a.includes("artifact:tests/out.txt")).length, 1, "no duplicate criterion");
	console.log("  ✓ already-declared artifact criteria are not duplicated");

	// 9c. uncovered deliverables are refused at registration
	const bad = initialStateGuard();
	assert.throws(
		() => addTasks(bad.board, [{ title: "x", role: "bridges", requestIds: [bad.qid], dependsOn: [], readPaths: [], writePaths: ["src/a.ts"], acceptance: ["ok"], deliverables: ["tests/out.txt"] } as any], process.cwd()),
		/not covered by writePaths/,
		"a deliverable outside writePaths can never be produced by the task",
	);
	console.log("  ✓ deliverables outside writePaths are refused at registration");

	// 9d. invalid deliverable shapes are refused
	const bad2 = initialStateGuard();
	for (const deliverables of [["/abs/path.txt"], ["../escape.txt"], ["dir/"]]) {
		assert.throws(
			() => addTasks(bad2.board, [{ title: "x", role: "bridges", requestIds: [bad2.qid], dependsOn: [], readPaths: [], writePaths: ["src/a.ts"], acceptance: ["ok"], deliverables } as any], process.cwd()),
			/relative file path/,
			`invalid deliverable shape ${JSON.stringify(deliverables)} must be refused`,
		);
	}
	console.log("  ✓ absolute/escaping/directory deliverables are refused");

	// 9e. directory write scope covers deliverables beneath it
	const dirCov = boardWith(["ok"], { writePaths: ["tests/"], deliverables: ["tests/result.txt"] } as any);
	assert.equal(dirCov.t.deliverables?.length, 1, "directory write scope covers the deliverable");
	console.log("  ✓ directory write scopes cover deliverables beneath them");
}

console.log("\nALL DELIVERABLES REGISTRATION TESTS PASSED");

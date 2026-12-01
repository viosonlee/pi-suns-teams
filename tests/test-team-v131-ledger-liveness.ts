/**
 * v1.3.1 Stage 2 ledger-liveness regression pins.
 *
 * The reproduced v1.3.0 defect: a team_tasks mutation cloned the ledger, awaited host IO
 * (steer delivery / cancel stop) INSIDE the clone→mutate→commit window, and then committed
 * the stale candidate wholesale — silently discarding any concurrent mutation that had
 * committed against the live ledger during the await.
 *
 * The fix moves every host IO before the clone: the mutation pipeline is strictly synchronous
 * and the commit can never overwrite newer live state. These tests pin the structural contract
 * (no awaits in the window) plus the behavioural contract (steer/cancel outcomes still land
 * in evidence exactly as before).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

console.log("v1.3.1 ledger-liveness structural tests");

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = readFileSync(join(root, "extensions", "team.ts"), "utf8");

// ─── 1. The clone→commit window of team_tasks contains no awaits ─────────────
{
	const cloneIdx = src.indexOf("const candidate = structuredClone(board());");
	assert.ok(cloneIdx > 0, "team_tasks clone site must exist");
	const commitIdx = src.indexOf("reconcileBacklog(); persist();", cloneIdx);
	assert.ok(commitIdx > cloneIdx, "commit site must follow the clone");
	const window = src.slice(cloneIdx, commitIdx);
	const awaits = window.match(/\bawait\b/g) ?? [];
	assert.equal(awaits.length, 0,
		`the clone→commit mutation window must be strictly synchronous; found ${awaits.length} await(s) — ` +
		"an await here reopens the race where a stale candidate overwrites concurrent live-ledger mutations");
	console.log("  ✓ clone→commit window is strictly synchronous (no awaits)");
}

// ─── 2. Steer/cancel IO happens BEFORE the clone ─────────────────────────────
{
	const steerIoIdx = src.indexOf('steerIo.set(String(raw.id), delivery);');
	const stopIoIdx = src.indexOf("stopIo.set(String(raw.id), { stopped, detail: stopDetail });");
	const cloneIdx = src.indexOf("const candidate = structuredClone(board());");
	assert.ok(steerIoIdx > 0 && steerIoIdx < cloneIdx, "steer host delivery must run before the ledger clone");
	assert.ok(stopIoIdx > 0 && stopIoIdx < cloneIdx, "cancel child-stop IO must run before the ledger clone");
	console.log("  ✓ steer/cancel host IO runs before the clone, outside the mutation window");
}

// ─── 3. The in-window consumers use precomputed IO results, never re-await ────
{
	assert.ok(src.includes('const delivery = steerIo.get(String(raw.id)) ?? "not-delivered";'),
		"the steer mutation must consume the precomputed delivery outcome");
	assert.ok(src.includes("const ioResult = stopIo.get(String(task.id));"),
		"the cancel mutation must consume the precomputed stop outcome");
	// Fail-closed semantics preserved: a missing stop IO is treated as unconfirmed.
	assert.ok(src.includes("treated as unconfirmed"), "missing stop IO must fail closed as unconfirmed");
	console.log("  ✓ mutations consume precomputed IO results with fail-closed defaults");
}

// ─── 4. Validation still gates IO: targets are checked before any send/stop ──
{
	const steerValidateIdx = src.indexOf('if (!check.ok) throw new Error(`steer ${String(raw.id)}: ${check.reason}`);');
	const steerSendIdx = src.indexOf('await hostedOptions(ctx).executeTool("send_session_message"');
	assert.ok(steerValidateIdx > 0 && steerValidateIdx < steerSendIdx,
		"steer target validation must precede the host send");
	const cancelEvidenceIdx = src.indexOf("evidence referencing explicit user authority is required");
	const stopIdx = src.indexOf("stopIo.set(String(raw.id)");
	assert.ok(cancelEvidenceIdx > 0 && cancelEvidenceIdx < stopIdx,
		"all cancel entries must be validated before the first child stop");
	const provenanceIdx = src.indexOf("verifyHostedChildProvenance(sessionId, provParent).ok");
	assert.ok(provenanceIdx > 0 && provenanceIdx < stopIdx,
		"provenance verification must precede any stop attempt");
	console.log("  ✓ validation still gates host IO (no sends/stops before target checks)");
}

// ─── 5. Evidence semantics preserved ─────────────────────────────────────────
{
	// The steer evidence line format is consumed by the pending-steer extractor at dispatch time
	// (`[STEER] <iso> <delivery>: <msg>`), so its shape is contractual.
	assert.ok(/`\[STEER\] \$\{new Date\(\)\.toISOString\(\)\} \$\{delivery\}: /.test(src),
		"the [STEER] evidence line format must be preserved — dispatch-time pending-steer extraction parses it");
	// Cancellation outcomes keep their distinctive evidence tags for reconcile/audit readers.
	for (const tag of ["[CANCELLED]", "[CANCEL UNCONFIRMED]", "[CANCEL BLOCKED"]) {
		assert.ok(src.includes(tag), `evidence tag ${tag} must survive the restructure`);
	}
	console.log("  ✓ evidence formats consumed downstream are preserved");
}

console.log("\nALL v1.3.1 LEDGER-LIVENESS TESTS PASSED");

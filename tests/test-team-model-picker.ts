/**
 * v1.2.9 interactive model/fallback picker: pure-function coverage plus fake-UI driven interaction flows.
 */
import assert from "node:assert/strict";
import {
	FILTER_OPTION, ADD_MODEL_OPTION, SAVE_CHAIN_OPTION, DISCARD_CHAIN_OPTION,
	MENU_MODEL, MENU_THINKING, MENU_FALLBACK, MENU_DETAILS, MENU_EXIT,
	MODEL_PICKER_MAX_OPTIONS,
	buildModelPickerOptions, resolvePickerChoice, filterAvailableModels,
	buildFallbackMenu, parseFallbackMenuChoice, applyFallbackAction, validateFallbackChain,
	buildRoleConfigMenu, parseRoleMenuChoice,
	pickModelInteractive, editFallbackChainInteractive,
	type PickerUI, type AvailableModelLike,
} from "../team-model-picker.ts";

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
	await fn();
	console.log(`✓ ${name}`);
	passed++;
}

function mkModels(n: number, prefix = "magpie/codex/gpt"): AvailableModelLike[] {
	return Array.from({ length: n }, (_, i) => ({
		ref: `${prefix}-${i + 1}`,
		name: `GPT ${i + 1}`,
		reasoning: true,
		thinkingLevels: ["low", "medium", "high"],
	}));
}

/** Fake UI driven by scripted queues: selects/inputs pop in order, confirms pop in order. */
function fakeUI(script: {
	selects?: Array<string | undefined>;
	inputs?: Array<string | undefined>;
	confirms?: boolean[];
}) {
	const calls = { select: [] as Array<{ title: string; options: string[] }>, input: 0, confirm: 0, notify: [] as string[] };
	const selects = [...(script.selects ?? [])];
	const inputs = [...(script.inputs ?? [])];
	const confirms = [...(script.confirms ?? [])];
	const ui: PickerUI = {
		async select(title, options) {
			calls.select.push({ title, options });
			const next = selects.shift();
			if (next !== undefined && !options.includes(next)) {
				throw new Error(`fakeUI select scripted value not in options: ${next}\noptions: ${options.join(" | ")}`);
			}
			return next;
		},
		async confirm() { calls.confirm++; return confirms.shift() ?? false; },
		async input() { calls.input++; return inputs.shift(); },
		notify(msg) { calls.notify.push(msg); },
	};
	return { ui, calls };
}

// ── buildModelPickerOptions ──

await test("1. buildModelPickerOptions formats rows and annotates the current model", () => {
	const models = mkModels(3);
	const opts = buildModelPickerOptions(models, "magpie/codex/gpt-2");
	assert.equal(opts.length, 3);
	assert.equal(opts[0], "[1] magpie/codex/gpt-1 (GPT 1) [思考: low/medium/high]");
	assert.ok(opts[1].includes("(current)"), `expected (current) annotation: ${opts[1]}`);
	assert.ok(!opts[0].includes("(current)") && !opts[2].includes("(current)"));
	assert.ok(!opts.some((o) => o.includes(FILTER_OPTION)), "no filter row under the cap");
});

await test("2. buildModelPickerOptions caps at 25 and prepends the filter sentinel when exceeded", () => {
	const models = mkModels(30);
	const opts = buildModelPickerOptions(models);
	assert.equal(opts[0], FILTER_OPTION);
	assert.equal(opts.length, MODEL_PICKER_MAX_OPTIONS);
	assert.equal(opts[1], "[1] magpie/codex/gpt-1 (GPT 1) [思考: low/medium/high]");
	// exactly at the cap: no filter sentinel
	const exact = buildModelPickerOptions(mkModels(MODEL_PICKER_MAX_OPTIONS));
	assert.equal(exact.length, MODEL_PICKER_MAX_OPTIONS);
	assert.ok(!exact.includes(FILTER_OPTION));
});

await test("3. buildModelPickerOptions renders non-reasoning models as 常规/无思考", () => {
	const opts = buildModelPickerOptions([{ ref: "p/m1", name: "M1", reasoning: false, thinkingLevels: [] }]);
	assert.ok(opts[0].includes("[常规/无思考]"), opts[0]);
	const noLevels = buildModelPickerOptions([{ ref: "p/m2", name: "M2", reasoning: true, thinkingLevels: [] }]);
	assert.ok(noLevels[0].includes("[思考: 支持]"), noLevels[0]);
});

// ── resolvePickerChoice ──

await test("4. resolvePickerChoice resolves model / filter / cancel branches", () => {
	const models = mkModels(3);
	const opts = buildModelPickerOptions(models);
	assert.deepEqual(resolvePickerChoice(opts[0], opts, models), { kind: "model", ref: "magpie/codex/gpt-1" });
	assert.equal(resolvePickerChoice(undefined, opts, models).kind, "cancel");
	// filter sentinel only resolves when it is actually in the option list
	const big = mkModels(30);
	const bigOpts = buildModelPickerOptions(big);
	assert.equal(resolvePickerChoice(FILTER_OPTION, bigOpts, big).kind, "filter");
	// a filter string that is not an option cancels
	assert.equal(resolvePickerChoice(FILTER_OPTION, opts, models).kind, "cancel");
	// unknown / tampered input cancels
	assert.equal(resolvePickerChoice("[9] nowhere/none (X) []", opts, models).kind, "cancel");
});

// ── filterAvailableModels ──

await test("5. filterAvailableModels is case-insensitive over ref and name", () => {
	const models: AvailableModelLike[] = [
		{ ref: "magpie/codex/GPT-6.1-Sol", name: "Solar Pro", reasoning: true, thinkingLevels: [] },
		{ ref: "magpie/devin/deepseek-v4", name: "DeepSeek V4", reasoning: true, thinkingLevels: [] },
	];
	assert.equal(filterAvailableModels(models, "gpt").length, 1);
	assert.equal(filterAvailableModels(models, "GPT").length, 1);
	assert.equal(filterAvailableModels(models, "solar").length, 1, "name match");
	assert.equal(filterAvailableModels(models, "DEEPSEEK").length, 1);
	assert.equal(filterAvailableModels(models, "").length, 2, "empty query returns all");
	assert.equal(filterAvailableModels(models, "zzz").length, 0);
});

// ── buildFallbackMenu ──

await test("6. buildFallbackMenu completeness: first has no move-up, last has no move-down", () => {
	const avail = [
		{ ref: "p/a", name: "A", reasoning: true, thinkingLevels: [] },
		{ ref: "p/b", name: "B", reasoning: true, thinkingLevels: [] },
		{ ref: "p/c", name: "C", reasoning: true, thinkingLevels: [] },
	];
	const menu = buildFallbackMenu(["p/a", "p/b", "p/c"], avail);
	assert.ok(menu.includes("移除 #1: p/a ✓"));
	assert.ok(!menu.some((r) => r.startsWith("上移 #1")), "first entry must not offer move-up");
	assert.ok(menu.includes("下移 #1: p/a"));
	assert.ok(menu.includes("上移 #2: p/b") && menu.includes("下移 #2: p/b"));
	assert.ok(menu.includes("上移 #3: p/c"));
	assert.ok(!menu.some((r) => r.startsWith("下移 #3")), "last entry must not offer move-down");
	// tail rows always present
	assert.deepEqual(menu.slice(-3), [ADD_MODEL_OPTION, SAVE_CHAIN_OPTION, DISCARD_CHAIN_OPTION]);
});

await test("7. buildFallbackMenu single-entry chain offers neither move; unknown entries marked ✗", () => {
	const avail = [{ ref: "p/a", name: "A", reasoning: true, thinkingLevels: [] }];
	const single = buildFallbackMenu(["p/a"], avail);
	assert.ok(!single.some((r) => r.startsWith("上移") || r.startsWith("下移")));
	const unknown = buildFallbackMenu(["p/zzz"], avail);
	assert.ok(unknown[0].includes("✗ 不可用"), unknown[0]);
	// empty catalog suppresses validity annotation
	const noCatalog = buildFallbackMenu(["p/zzz"], []);
	assert.ok(!noCatalog[0].includes("✗") && !noCatalog[0].includes("✓"), noCatalog[0]);
	// empty chain still has the tail rows
	const empty = buildFallbackMenu([], avail);
	assert.deepEqual(empty, [ADD_MODEL_OPTION, SAVE_CHAIN_OPTION, DISCARD_CHAIN_OPTION]);
});

// ── parseFallbackMenuChoice ──

await test("8. parseFallbackMenuChoice parses rows, tail options and cancel", () => {
	const chain = ["p/a", "p/b"];
	assert.deepEqual(parseFallbackMenuChoice("移除 #1: p/a ✓", chain), { kind: "action", action: { type: "remove", ref: "p/a" } });
	assert.deepEqual(parseFallbackMenuChoice("上移 #2: p/b", chain), { kind: "action", action: { type: "moveup", index: 1 } });
	assert.deepEqual(parseFallbackMenuChoice("下移 #1: p/a", chain), { kind: "action", action: { type: "movedown", index: 0 } });
	assert.equal(parseFallbackMenuChoice(ADD_MODEL_OPTION, chain).kind, "add");
	assert.equal(parseFallbackMenuChoice(SAVE_CHAIN_OPTION, chain).kind, "save");
	assert.equal(parseFallbackMenuChoice(DISCARD_CHAIN_OPTION, chain).kind, "discard");
	assert.equal(parseFallbackMenuChoice(undefined, chain).kind, "cancel");
	assert.equal(parseFallbackMenuChoice("garbage", chain).kind, "cancel");
});

// ── applyFallbackAction ──

await test("9. applyFallbackAction covers add/remove/moveup/movedown/set/clear with dedup", () => {
	const base = ["p/a", "p/b", "p/c"];
	// add appends
	assert.deepEqual(applyFallbackAction(base, { type: "add", ref: "p/d" }), ["p/a", "p/b", "p/c", "p/d"]);
	// add dedups
	assert.deepEqual(applyFallbackAction(base, { type: "add", ref: "p/b" }), base);
	// remove drops all occurrences
	assert.deepEqual(applyFallbackAction(base, { type: "remove", ref: "p/b" }), ["p/a", "p/c"]);
	// moveup swaps with predecessor; no-op at index 0
	assert.deepEqual(applyFallbackAction(base, { type: "moveup", index: 1 }), ["p/b", "p/a", "p/c"]);
	assert.deepEqual(applyFallbackAction(base, { type: "moveup", index: 0 }), base);
	// movedown swaps with successor; no-op at last index
	assert.deepEqual(applyFallbackAction(base, { type: "movedown", index: 1 }), ["p/a", "p/c", "p/b"]);
	assert.deepEqual(applyFallbackAction(base, { type: "movedown", index: 2 }), base);
	// set replaces with order-preserving dedup
	assert.deepEqual(applyFallbackAction(base, { type: "set", refs: ["p/x", "p/a", "p/x", "p/y"] }), ["p/x", "p/a", "p/y"]);
	// clear empties
	assert.deepEqual(applyFallbackAction(base, { type: "clear" }), []);
	// purity: input never mutated
	const frozen = ["p/a", "p/b"];
	applyFallbackAction(frozen, { type: "moveup", index: 1 });
	applyFallbackAction(frozen, { type: "add", ref: "p/c" });
	assert.deepEqual(frozen, ["p/a", "p/b"]);
});

// ── validateFallbackChain ──

await test("10. validateFallbackChain splits valid and unknown preserving order", () => {
	const refs = new Set(["p/a", "p/c"]);
	const { valid, unknown } = validateFallbackChain(["p/a", "p/zzz", "p/c", "p/yyy"], refs);
	assert.deepEqual(valid, ["p/a", "p/c"]);
	assert.deepEqual(unknown, ["p/zzz", "p/yyy"]);
	assert.deepEqual(validateFallbackChain([], refs), { valid: [], unknown: [] });
});

// ── buildRoleConfigMenu / parseRoleMenuChoice ──

await test("11. buildRoleConfigMenu reflects live state overrides and chain validity summary", () => {
	const cfg = {
		roles: { booker: { model: "magpie/codex/gpt-6.1-sol", thinking: "high" } },
		fallbacks: { booker: ["p/a", "p/zzz"] },
	};
	const state = { roleModel: { booker: "magpie/devin/gemini-4-argon" }, roleThinking: { booker: "medium" } };
	const menu = buildRoleConfigMenu("booker", "Devin Booker", cfg, state, new Set(["p/a"]));
	assert.ok(menu.title.includes("booker (Devin Booker) 配置"), menu.title);
	assert.ok(menu.title.includes("magpie/devin/gemini-4-argon [medium]"), "state overrides win: " + menu.title);
	assert.ok(menu.title.includes("2 个（1 个不可用）"), menu.title);
	assert.deepEqual(menu.options, [MENU_MODEL, MENU_THINKING, MENU_FALLBACK, MENU_DETAILS, MENU_EXIT]);
	// fallback chain empty annotation
	const empty = buildRoleConfigMenu("cp", "Chris Paul", { roles: {}, fallbacks: {} }, {});
	assert.ok(empty.title.includes("备用链: 空"), empty.title);
	assert.ok(empty.title.includes("默认 [默认]"), empty.title);
});

await test("12. parseRoleMenuChoice maps the five entries plus cancel", () => {
	assert.equal(parseRoleMenuChoice(MENU_MODEL), "model");
	assert.equal(parseRoleMenuChoice(MENU_THINKING), "thinking");
	assert.equal(parseRoleMenuChoice(MENU_FALLBACK), "fallback");
	assert.equal(parseRoleMenuChoice(MENU_DETAILS), "details");
	assert.equal(parseRoleMenuChoice(MENU_EXIT), "exit");
	assert.equal(parseRoleMenuChoice(undefined), "cancel");
	assert.equal(parseRoleMenuChoice("something else"), "cancel");
});

// ── pickModelInteractive (fake-UI driven) ──

await test("13. pickModelInteractive returns the picked ref", async () => {
	const models = mkModels(3);
	const opts = buildModelPickerOptions(models);
	const { ui } = fakeUI({ selects: [opts[1]] });
	const result = await pickModelInteractive(ui, "Devin Booker", models);
	assert.deepEqual(result, { ref: "magpie/codex/gpt-2", cancelled: false });
});

await test("14. pickModelInteractive cancel (Esc/undefined) propagates cancelled", async () => {
	const { ui } = fakeUI({ selects: [undefined] });
	const result = await pickModelInteractive(ui, "Devin Booker", mkModels(3));
	assert.deepEqual(result, { cancelled: true });
	assert.equal(result.ref, undefined);
});

await test("15. pickModelInteractive filter loop: sentinel → keyword input → filtered menu → pick", async () => {
	const models = mkModels(30); // over the cap → filter sentinel present
	const filtered = filterAvailableModels(models, "gpt-7");
	assert.ok(filtered.length === 1, `expected exactly one match, got ${filtered.length}`);
	const filteredOpts = buildModelPickerOptions(filtered);
	const { ui, calls } = fakeUI({
		selects: [FILTER_OPTION, filteredOpts[0]],
		inputs: ["gpt-7"],
	});
	const result = await pickModelInteractive(ui, "Devin Booker", models);
	assert.deepEqual(result, { ref: "magpie/codex/gpt-7", cancelled: false });
	assert.equal(calls.select.length, 2, "one select before filter + one after");
	assert.equal(calls.input, 1);
	assert.equal(calls.select[1].options.length, 1, "second menu is the filtered list");
});

await test("16. pickModelInteractive empty-filter match warns and falls back to the full list", async () => {
	const models = mkModels(3);
	const bigEnough = mkModels(30);
	// first select uses the 30-model list (sentinel), keyword matches nothing, second menu is full list again
	const { ui, calls } = fakeUI({
		selects: [FILTER_OPTION, undefined],
		inputs: ["zzz-no-match"],
	});
	const result = await pickModelInteractive(ui, "Devin Booker", bigEnough);
	assert.equal(result.cancelled, true);
	assert.ok(calls.notify.some((m) => m.includes("zzz-no-match")), "warned about no matches");
	assert.equal(calls.select[1].options.length, MODEL_PICKER_MAX_OPTIONS, "full list restored");
	void models;
});

await test("16b. pickModelInteractive Esc on the filter input re-shows the menu unchanged", async () => {
	const models = mkModels(30);
	const opts = buildModelPickerOptions(models);
	const { ui, calls } = fakeUI({
		selects: [FILTER_OPTION, opts[2], undefined], // opts[0]=FILTER sentinel, opts[2]=row [2] gpt-2
		inputs: [undefined], // Esc on input
	});
	const result = await pickModelInteractive(ui, "Devin Booker", models);
	// second select returns a model pick, so the picker resolves instead of cancelling
	assert.deepEqual(result, { ref: "magpie/codex/gpt-2", cancelled: false });
	assert.equal(calls.select.length, 2, "menu re-shown exactly once after Esc");
	assert.equal(calls.input, 1);
});

// ── editFallbackChainInteractive (fake-UI driven) ──

await test("17. editFallbackChainInteractive full flow: add via sub-picker, reorder, save clean chain", async () => {
	const avail = mkModels(3);
	// flow: ＋添加 → pick model 3 → 上移 #3 → save (no unknown → no confirm)
	const { ui, calls } = fakeUI({
		selects: [ADD_MODEL_OPTION, "[3] magpie/codex/gpt-3 (GPT 3) [思考: low/medium/high]", "上移 #3: magpie/codex/gpt-3", SAVE_CHAIN_OPTION],
	});
	const result = await editFallbackChainInteractive(ui, "Devin Booker", ["magpie/codex/gpt-1", "magpie/codex/gpt-2"], avail);
	assert.equal(result.saved, true);
	assert.deepEqual(result.chain, ["magpie/codex/gpt-1", "magpie/codex/gpt-3", "magpie/codex/gpt-2"]);
	assert.equal(calls.confirm, 0, "clean chain needs no confirm");
});

await test("18. editFallbackChainInteractive save with unknown entries: confirm=false strips them", async () => {
	const avail = mkModels(2); // only gpt-1, gpt-2 valid
	const { ui, calls } = fakeUI({
		selects: [SAVE_CHAIN_OPTION],
		confirms: [false],
	});
	const result = await editFallbackChainInteractive(ui, "Devin Booker", ["magpie/codex/gpt-1", "magpie/codex/gpt-9"], avail);
	assert.equal(result.saved, true);
	assert.deepEqual(result.chain, ["magpie/codex/gpt-1"], "unknown entry stripped");
	assert.equal(calls.confirm, 1);
});

await test("19. editFallbackChainInteractive save with unknown entries: confirm=true keeps them", async () => {
	const avail = mkModels(2);
	const { ui } = fakeUI({
		selects: [SAVE_CHAIN_OPTION],
		confirms: [true],
	});
	const result = await editFallbackChainInteractive(ui, "Devin Booker", ["magpie/codex/gpt-1", "magpie/codex/gpt-9"], avail);
	assert.equal(result.saved, true);
	assert.deepEqual(result.chain, ["magpie/codex/gpt-1", "magpie/codex/gpt-9"], "unknown entries kept on confirm");
});

await test("20. editFallbackChainInteractive empty catalog skips validation entirely", async () => {
	const { ui, calls } = fakeUI({ selects: [SAVE_CHAIN_OPTION] });
	const result = await editFallbackChainInteractive(ui, "Devin Booker", ["anything/goes"], []);
	assert.equal(result.saved, true);
	assert.deepEqual(result.chain, ["anything/goes"]);
	assert.equal(calls.confirm, 0, "no confirm without a catalog");
});

await test("21. editFallbackChainInteractive discard and cancel both restore the initial chain unsaved", async () => {
	const avail = mkModels(3);
	for (const terminator of [DISCARD_CHAIN_OPTION, undefined]) {
		const { ui } = fakeUI({ selects: ["移除 #1: magpie/codex/gpt-1 ✓", terminator] });
		const result = await editFallbackChainInteractive(ui, "Devin Booker", ["magpie/codex/gpt-1", "magpie/codex/gpt-2"], avail);
		assert.equal(result.saved, false);
		assert.deepEqual(result.chain, ["magpie/codex/gpt-1", "magpie/codex/gpt-2"], "initial chain restored even after edits");
	}
});

await test("22. editFallbackChainInteractive dedups the initial chain and add-cancel leaves it unchanged", async () => {
	const avail = mkModels(3);
	const { ui } = fakeUI({
		selects: [ADD_MODEL_OPTION, undefined, SAVE_CHAIN_OPTION],
	});
	// initial chain has a duplicate; sub-picker cancelled → no add; save persists the deduped order
	const result = await editFallbackChainInteractive(ui, "Devin Booker", ["magpie/codex/gpt-1", "magpie/codex/gpt-1", "magpie/codex/gpt-2"], avail);
	assert.equal(result.saved, true);
	assert.deepEqual(result.chain, ["magpie/codex/gpt-1", "magpie/codex/gpt-2"]);
});

// ── non-interactive batch-path pure logic (set/add/remove/clear) ──

await test("23. batch paths: set/add/remove/clear compose via applyFallbackAction + validateFallbackChain", () => {
	const refs = new Set(["p/a", "p/b", "p/c"]);
	let chain: string[] = [];
	// set with csv-style input incl. duplicates and unknown
	chain = applyFallbackAction(chain, { type: "set", refs: ["p/a", "p/b", "p/a", "p/unknown"] });
	assert.deepEqual(chain, ["p/a", "p/b", "p/unknown"]);
	const v1 = validateFallbackChain(chain, refs);
	assert.deepEqual(v1.unknown, ["p/unknown"]);
	// reject-invalid semantics: strip unknowns keeps valid prefix
	chain = v1.valid;
	assert.deepEqual(chain, ["p/a", "p/b"]);
	// add
	chain = applyFallbackAction(chain, { type: "add", ref: "p/c" });
	assert.deepEqual(chain, ["p/a", "p/b", "p/c"]);
	// add duplicate is a no-op
	chain = applyFallbackAction(chain, { type: "add", ref: "p/c" });
	assert.deepEqual(chain, ["p/a", "p/b", "p/c"]);
	// remove
	chain = applyFallbackAction(chain, { type: "remove", ref: "p/b" });
	assert.deepEqual(chain, ["p/a", "p/c"]);
	// remove missing ref is a no-op
	chain = applyFallbackAction(chain, { type: "remove", ref: "p/zzz" });
	assert.deepEqual(chain, ["p/a", "p/c"]);
	// clear
	chain = applyFallbackAction(chain, { type: "clear" });
	assert.deepEqual(chain, []);
});

console.log(`\n${passed} tests passed`);

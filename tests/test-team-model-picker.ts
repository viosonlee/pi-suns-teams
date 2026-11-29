/**
 * v1.2.9 interactive model/fallback picker: pure-function coverage plus fake-UI driven interaction flows.
 */
import assert from "node:assert/strict";
import {
	FILTER_OPTION, ADD_MODEL_OPTION, SAVE_CHAIN_OPTION, DISCARD_CHAIN_OPTION,
	MENU_MODEL, MENU_THINKING, MENU_FALLBACK, MENU_DETAILS, MENU_EXIT,
	MODEL_PICKER_MAX_OPTIONS, MENU_HARD_CAP, BACK_OPTION, FILTER_OPTION_TRUNCATED,
	PROVIDER_MENU_MAX_ROWS, PROVIDER_MODELS_MAX_ROWS, FALLBACK_CHAIN_MAX_ENTRIES,
	menuWithinCap, providerFilterOption,
	ENTRY_REMOVE_OPTION, ENTRY_MOVEUP_OPTION, ENTRY_MOVEDOWN_OPTION, ENTRY_BACK_OPTION,
	buildEntryActionMenu, parseEntryActionChoice,
	buildModelPickerOptions, resolvePickerChoice, filterAvailableModels,
	providerGroupOf, groupModelsByProvider, buildProviderMenu, buildProviderModelsMenu,
	resolveProviderMenuChoice, resolveProviderModelChoice,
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

await test("2. buildModelPickerOptions caps at 24 (pi hard limit) and prepends the filter sentinel when exceeded", () => {
	const models = mkModels(30);
	const opts = buildModelPickerOptions(models);
	assert.equal(opts[0], FILTER_OPTION);
	// regression for the 25-option bug: filter sentinel + 23 rows = 24, never 25
	assert.equal(opts.length, MENU_HARD_CAP);
	assert.ok(opts.length <= 24, "pi hard limit respected");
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

await test("6. buildFallbackMenu one-row-per-entry structure with validity marks and fixed tail", () => {
	const avail = [
		{ ref: "p/a", name: "A", reasoning: true, thinkingLevels: [] },
		{ ref: "p/b", name: "B", reasoning: true, thinkingLevels: [] },
		{ ref: "p/c", name: "C", reasoning: true, thinkingLevels: [] },
	];
	const menu = buildFallbackMenu(["p/a", "p/b", "p/c"], avail);
	// one row per entry — no per-entry action rows in the main menu (C1 restructure)
	assert.equal(menu.length, 3 + 3, "entries + 3 tail rows");
	assert.equal(menu[0], "[1] p/a ✓");
	assert.equal(menu[1], "[2] p/b ✓");
	assert.equal(menu[2], "[3] p/c ✓");
	assert.deepEqual(menu.slice(-3), [ADD_MODEL_OPTION, SAVE_CHAIN_OPTION, DISCARD_CHAIN_OPTION]);
	assert.ok(menuWithinCap(menu));
});

await test("7. buildFallbackMenu unknown entries marked ✗; empty catalog suppresses validity; empty chain keeps tail", () => {
	const avail = [{ ref: "p/a", name: "A", reasoning: true, thinkingLevels: [] }];
	const single = buildFallbackMenu(["p/a"], avail);
	assert.equal(single[0], "[1] p/a ✓");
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

await test("8. parseFallbackMenuChoice parses entry rows, tail options and cancel", () => {
	const chain = ["p/a", "p/b"];
	assert.deepEqual(parseFallbackMenuChoice("[1] p/a ✓", chain), { kind: "entry", index: 0, ref: "p/a" });
	assert.deepEqual(parseFallbackMenuChoice("[2] p/b ✓", chain), { kind: "entry", index: 1, ref: "p/b" });
	assert.equal(parseFallbackMenuChoice(ADD_MODEL_OPTION, chain).kind, "add");
	assert.equal(parseFallbackMenuChoice(SAVE_CHAIN_OPTION, chain).kind, "save");
	assert.equal(parseFallbackMenuChoice(DISCARD_CHAIN_OPTION, chain).kind, "discard");
	assert.equal(parseFallbackMenuChoice(undefined, chain).kind, "cancel");
	assert.equal(parseFallbackMenuChoice("garbage", chain).kind, "cancel");
	assert.equal(parseFallbackMenuChoice("[9] p/zzz", chain).kind, "cancel", "out-of-range row cancels");
});

await test("8b. buildEntryActionMenu/parseEntryActionChoice: fixed-size sub-menu, move rows omitted at edges", () => {
	// middle entry: all four rows
	const mid = buildEntryActionMenu("p/b", 1, 3);
	assert.deepEqual(mid, [ENTRY_REMOVE_OPTION, ENTRY_MOVEUP_OPTION, ENTRY_MOVEDOWN_OPTION, ENTRY_BACK_OPTION]);
	assert.ok(mid.length <= 5, "fixed-size sub-menu");
	// first entry: no move-up; last entry: no move-down
	const first = buildEntryActionMenu("p/a", 0, 3);
	assert.ok(!first.includes(ENTRY_MOVEUP_OPTION) && first.includes(ENTRY_MOVEDOWN_OPTION));
	const last = buildEntryActionMenu("p/c", 2, 3);
	assert.ok(last.includes(ENTRY_MOVEUP_OPTION) && !last.includes(ENTRY_MOVEDOWN_OPTION));
	// single entry: neither move
	const single = buildEntryActionMenu("p/a", 0, 1);
	assert.deepEqual(single, [ENTRY_REMOVE_OPTION, ENTRY_BACK_OPTION]);
	// parsing
	assert.equal(parseEntryActionChoice(ENTRY_REMOVE_OPTION), "remove");
	assert.equal(parseEntryActionChoice(ENTRY_MOVEUP_OPTION), "moveup");
	assert.equal(parseEntryActionChoice(ENTRY_MOVEDOWN_OPTION), "movedown");
	assert.equal(parseEntryActionChoice(ENTRY_BACK_OPTION), "back");
	assert.equal(parseEntryActionChoice(undefined), "cancel");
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
	// chain-length cap (C1): add/set truncate at FALLBACK_CHAIN_MAX_ENTRIES
	const full = Array.from({ length: FALLBACK_CHAIN_MAX_ENTRIES }, (_, i) => `p/m${i}`);
	const added = applyFallbackAction(full, { type: "add", ref: "p/overflow" });
	assert.equal(added.length, FALLBACK_CHAIN_MAX_ENTRIES, "add beyond cap is truncated");
	assert.ok(!added.includes("p/overflow"));
	const bigSet = applyFallbackAction([], { type: "set", refs: Array.from({ length: 30 }, (_, i) => `p/s${i}`) });
	assert.equal(bigSet.length, FALLBACK_CHAIN_MAX_ENTRIES, "set beyond cap is truncated");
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

await test("13. pickModelInteractive returns the picked ref via the two-level provider flow", async () => {
	const models = mkModels(3); // single provider group "codex"
	const groups = groupModelsByProvider(models);
	const provMenu = buildProviderMenu(groups);
	const level2 = buildProviderModelsMenu(groups[0].models, "codex");
	const gpt2row = level2.find((r) => r.includes("magpie/codex/gpt-2"))!;
	const { ui, calls } = fakeUI({ selects: [provMenu[0], gpt2row] });
	const result = await pickModelInteractive(ui, "Devin Booker", models);
	assert.deepEqual(result, { ref: "magpie/codex/gpt-2", cancelled: false });
	assert.equal(calls.select.length, 2, "exactly two selects: provider then model");
});

await test("14. pickModelInteractive cancel (Esc/undefined) propagates cancelled", async () => {
	const { ui } = fakeUI({ selects: [undefined] });
	const result = await pickModelInteractive(ui, "Devin Booker", mkModels(3));
	assert.deepEqual(result, { cancelled: true });
	assert.equal(result.ref, undefined);
});

await test("15. pickModelInteractive filter loop: level-1 sentinel → keyword input → filtered flat menu → pick", async () => {
	// multi-provider catalog so the global level-1 sentinel is present (M1 omits it for single-provider)
	const models = multiProviderFixture();
	const filtered = filterAvailableModels(models, "devin/d-1");
	assert.equal(filtered.length, 1, `expected exactly one match, got ${filtered.length}`);
	const filteredOpts = buildModelPickerOptions(filtered);
	const { ui, calls } = fakeUI({
		selects: [FILTER_OPTION, filteredOpts[0]],
		inputs: ["devin/d-1"],
	});
	const result = await pickModelInteractive(ui, "Devin Booker", models);
	assert.deepEqual(result, { ref: "magpie/devin/d-1", cancelled: false });
	assert.equal(calls.select.length, 2, "provider menu + filtered flat menu");
	assert.equal(calls.input, 1);
	assert.equal(calls.select[1].options.length, 1, "second menu is the filtered flat list");
	assert.ok(calls.select[0].options.length <= 24, "provider menu within hard cap");
});

await test("16. pickModelInteractive empty-filter match warns and re-prompts for a keyword", async () => {
	// multi-provider catalog → level-1 sentinel exists
	const fixture = multiProviderFixture();
	// filter sentinel → keyword matches nothing → warning → re-prompt keyword → Esc abandons filter →
	// provider list re-shown → top-level Esc cancels the picker
	const { ui, calls } = fakeUI({
		selects: [FILTER_OPTION, undefined],
		inputs: ["zzz-no-match", undefined],
	});
	const result = await pickModelInteractive(ui, "Devin Booker", fixture);
	assert.equal(result.cancelled, true);
	assert.ok(calls.notify.some((m) => m.includes("zzz-no-match")), "warned about no matches");
	assert.equal(calls.input, 2, "keyword re-prompted after zero matches");
	assert.equal(calls.select.length, 2, "provider menu shown twice (before filter and after abandon)");
});

await test("16b. pickModelInteractive Esc on the filter input abandons the filter and re-shows the provider menu", async () => {
	const models = mkModels(30); // single provider "codex"
	const groups = groupModelsByProvider(models);
	const provMenu = buildProviderMenu(groups);
	const level2 = buildProviderModelsMenu(groups[0].models, "codex");
	const { ui, calls } = fakeUI({
		// single-provider catalog: no level-1 sentinel (M1) — enter level 2, use the scoped sentinel there,
		// Esc abandons the filter and stays on level 2, then pick the first model row
		selects: [provMenu[0], providerFilterOption("codex"), level2[1]],
		inputs: [undefined], // Esc on input
	});
	const result = await pickModelInteractive(ui, "Devin Booker", models);
	const expectedRef = groups[0].models[0].ref;
	assert.deepEqual(result, { ref: expectedRef, cancelled: false });
	assert.equal(calls.select.length, 3, "provider menu → level-2 menu → (abandon) level-2 menu again");
	assert.equal(calls.input, 1);
});

// ── editFallbackChainInteractive (fake-UI driven) ──

await test("17. editFallbackChainInteractive full flow: add via two-level sub-picker, reorder via entry sub-menu, save clean chain", async () => {
	const avail = mkModels(3);
	const groups = groupModelsByProvider(avail);
	const provRow = buildProviderMenu(groups)[0]; // single provider row
	const level2 = buildProviderModelsMenu(groups[0].models, groups[0].provider);
	// flow: ＋添加 → provider row → model row for gpt-3 → select entry [3] → 上移 in sub-menu → save
	const gpt3row = level2.find((r) => r.includes("magpie/codex/gpt-3"))!;
	const { ui, calls } = fakeUI({
		selects: [
			ADD_MODEL_OPTION, provRow, gpt3row, // add gpt-3 via sub-picker
			"[3] magpie/codex/gpt-3 ✓", ENTRY_MOVEUP_OPTION, // open entry sub-menu, move up
			SAVE_CHAIN_OPTION,
		],
	});
	const result = await editFallbackChainInteractive(ui, "Devin Booker", ["magpie/codex/gpt-1", "magpie/codex/gpt-2"], avail);
	assert.equal(result.saved, true);
	assert.deepEqual(result.chain, ["magpie/codex/gpt-1", "magpie/codex/gpt-3", "magpie/codex/gpt-2"]);
	assert.equal(calls.confirm, 0, "clean chain needs no confirm");
	assert.ok(calls.select.every((c) => c.options.length <= MENU_HARD_CAP), "no oversized menu anywhere");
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
		// remove entry #1 via the sub-menu, then bail out — initial chain must be restored
		const { ui } = fakeUI({ selects: ["[1] magpie/codex/gpt-1 ✓", ENTRY_REMOVE_OPTION, terminator] });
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

// ── providerGroupOf ──

await test("24. providerGroupOf extracts the provider across ref shapes", () => {
	assert.equal(providerGroupOf("magpie/devin/gpt-6.1-sol"), "devin", "magpie-prefixed ref");
	assert.equal(providerGroupOf("magpie/codex/gpt-1"), "codex");
	assert.equal(providerGroupOf("openai/gpt-5"), "openai", "no magpie/ prefix still uses first segment");
	assert.equal(providerGroupOf("anthropic/claude-x"), "anthropic");
	assert.equal(providerGroupOf("solo-model"), "other", "single-segment ref maps to other");
	assert.equal(providerGroupOf("magpie/solo"), "other", "two segments with magpie prefix leaves no provider");
	assert.equal(providerGroupOf(""), "other", "empty ref is safe");
});

// ── groupModelsByProvider ──

await test("25. groupModelsByProvider groups, sorts by count desc, and sorts refs alphabetically inside groups", () => {
	const avail: AvailableModelLike[] = [
		{ ref: "magpie/devin/zeta", name: "Z", reasoning: true, thinkingLevels: [] },
		{ ref: "magpie/devin/alpha", name: "A", reasoning: true, thinkingLevels: [] },
		{ ref: "magpie/devin/mid", name: "M", reasoning: true, thinkingLevels: [] },
		{ ref: "magpie/codex/gpt-2", name: "G2", reasoning: true, thinkingLevels: [] },
		{ ref: "magpie/codex/gpt-1", name: "G1", reasoning: true, thinkingLevels: [] },
		{ ref: "solo", name: "S", reasoning: false, thinkingLevels: [] },
	];
	const groups = groupModelsByProvider(avail);
	assert.deepEqual(groups.map((g) => g.provider), ["devin", "codex", "other"], "sorted by count desc");
	assert.deepEqual(groups[0].models.map((m) => m.ref), ["magpie/devin/alpha", "magpie/devin/mid", "magpie/devin/zeta"], "alphabetical inside group");
	assert.deepEqual(groups[1].models.map((m) => m.ref), ["magpie/codex/gpt-1", "magpie/codex/gpt-2"]);
	assert.equal(groups[2].models[0].ref, "solo");
	// stability: re-grouping the same input yields identical ordering
	assert.deepEqual(groupModelsByProvider(avail).map((g) => g.provider), ["devin", "codex", "other"]);
	// tie-break by provider name for equal counts
	const tie = groupModelsByProvider([
		{ ref: "magpie/bee/m1", name: "x", reasoning: true, thinkingLevels: [] },
		{ ref: "magpie/ant/m1", name: "x", reasoning: true, thinkingLevels: [] },
	]);
	assert.deepEqual(tie.map((g) => g.provider), ["ant", "bee"], "alphabetical tie-break");
});

// ── buildProviderMenu ──

await test("26. buildProviderMenu rows carry counts, annotate (current), and end with the filter sentinel", () => {
	const avail = [
		...mkModels(2, "magpie/devin/m"),
		...mkModels(3, "magpie/codex/g"),
	];
	const groups = groupModelsByProvider(avail);
	const menu = buildProviderMenu(groups, "magpie/devin/m-1");
	assert.equal(menu.length, groups.length + 1, "rows + filter sentinel");
	assert.equal(menu[menu.length - 1], FILTER_OPTION);
	assert.equal(menu[0], "[1] codex（3 个模型）", "larger group first: " + menu[0]);
	assert.equal(menu[1], "[2] devin（2 个模型） (current)", "current annotated: " + menu[1]);
	assert.ok(menu.length <= MENU_HARD_CAP);
});

await test("26b. M1: single-provider catalog omits the level-1 filter sentinel entirely", () => {
	const groups = groupModelsByProvider(mkModels(30)); // one provider only
	const menu = buildProviderMenu(groups);
	assert.equal(menu.length, 1, "just the single provider row");
	assert.ok(!menu.includes(FILTER_OPTION) && !menu.includes(FILTER_OPTION_TRUNCATED), "no sentinel noise for a single provider");
	// two or more providers → sentinel present
	const multi = buildProviderMenu(groupModelsByProvider(multiProviderFixture()));
	assert.equal(multi[multi.length - 1], FILTER_OPTION);
});

await test("26c. M4: menuWithinCap guard has direct unit coverage", () => {
	assert.equal(menuWithinCap([]), true);
	assert.equal(menuWithinCap(Array.from({ length: 24 }, (_, i) => `opt${i}`)), true, "exactly 24 is within cap");
	assert.equal(menuWithinCap(Array.from({ length: 25 }, (_, i) => `opt${i}`)), false, "25 violates pi's hard limit");
	assert.equal(menuWithinCap(Array.from({ length: 100 }, (_, i) => `opt${i}`)), false);
	// guard is actually consulted by every builder: synthetic oversized input can never occur,
	// but verify every shipped menu shape passes the guard
	assert.ok(menuWithinCap(buildProviderMenu(groupModelsByProvider(mkModels(30)))));
	assert.ok(menuWithinCap(buildProviderModelsMenu(mkModels(100), "codex")));
	assert.ok(menuWithinCap(buildFallbackMenu(Array.from({ length: FALLBACK_CHAIN_MAX_ENTRIES }, (_, i) => `p/m${i}`), [])));
	assert.ok(menuWithinCap(buildEntryActionMenu("p/x", 0, 20)));
});

await test("27. buildProviderMenu never exceeds 24 rows even with 30+ providers (truncation + filter fallback)", () => {
	// extreme fixture: 30 distinct providers, one model each
	const avail: AvailableModelLike[] = Array.from({ length: 30 }, (_, i) => ({
		ref: `magpie/prov${String(i).padStart(2, "0")}/model`,
		name: `M${i}`,
		reasoning: true,
		thinkingLevels: [],
	}));
	const groups = groupModelsByProvider(avail);
	assert.equal(groups.length, 30);
	const menu = buildProviderMenu(groups);
	assert.ok(menu.length <= MENU_HARD_CAP, `menu must stay within pi hard cap, got ${menu.length}`);
	assert.equal(menu.length, PROVIDER_MENU_MAX_ROWS + 1, "23 truncated provider rows + filter sentinel");
	// M3: truncated provider list must say so on the sentinel row
	assert.equal(menu[menu.length - 1], FILTER_OPTION_TRUNCATED, "truncation-hinting sentinel is the fallback path");
});

// ── buildProviderModelsMenu ──

await test("28. buildProviderModelsMenu lists group models and always ends with the BACK row", () => {
	const models = mkModels(3);
	const menu = buildProviderModelsMenu(models, "codex", "magpie/codex/gpt-2");
	assert.equal(menu.length, 4, "3 models + BACK");
	assert.equal(menu[menu.length - 1], BACK_OPTION);
	assert.ok(menu[1].includes("(current)"));
	assert.ok(!menu.some((r) => r.startsWith("🔎")), "no filter sentinel under the cap");
});

await test("29. buildProviderModelsMenu truncates groups over 23 to 22 rows + scoped filter sentinel + BACK = 24 max", () => {
	const models = mkModels(30);
	const menu = buildProviderModelsMenu(models, "codex");
	assert.equal(menu[0], providerFilterOption("codex"), "leading provider-scoped filter sentinel on truncation");
	assert.equal(menu[menu.length - 1], BACK_OPTION);
	assert.equal(menu.length, MENU_HARD_CAP, "filter + 22 rows + BACK = 24, never over pi's hard cap");
	// exactly at the cap boundary: 23 models → no sentinel, rows + BACK = 24
	const exact = buildProviderModelsMenu(mkModels(PROVIDER_MODELS_MAX_ROWS), "codex");
	assert.equal(exact.length, MENU_HARD_CAP);
	assert.ok(!exact.includes(FILTER_OPTION));
	assert.equal(exact[exact.length - 1], BACK_OPTION);
});

// ── resolveProviderMenuChoice / resolveProviderModelChoice ──

await test("30. resolveProviderMenuChoice resolves provider / filter / cancel", () => {
	const avail = [...mkModels(2, "magpie/devin/m"), ...mkModels(3, "magpie/codex/g")];
	const groups = groupModelsByProvider(avail);
	const menu = buildProviderMenu(groups);
	assert.deepEqual(resolveProviderMenuChoice(menu[0], menu, groups), { kind: "provider", provider: "codex" });
	assert.deepEqual(resolveProviderMenuChoice(menu[1], menu, groups), { kind: "provider", provider: "devin" });
	assert.equal(resolveProviderMenuChoice(FILTER_OPTION, menu, groups).kind, "filter");
	assert.equal(resolveProviderMenuChoice(undefined, menu, groups).kind, "cancel");
	assert.equal(resolveProviderMenuChoice("[9] nowhere（1 个模型）", menu, groups).kind, "cancel");
});

await test("31. resolveProviderModelChoice resolves model / back / filter / cancel", () => {
	const models = mkModels(2);
	const menu = buildProviderModelsMenu(models, "codex");
	assert.deepEqual(resolveProviderModelChoice(menu[0], menu, models), { kind: "model", ref: "magpie/codex/gpt-1" });
	assert.equal(resolveProviderModelChoice(BACK_OPTION, menu, models).kind, "back");
	assert.equal(resolveProviderModelChoice(undefined, menu, models).kind, "cancel", "undefined is cancel in the pure resolver");
	assert.equal(resolveProviderModelChoice("garbage", menu, models).kind, "cancel");
	// filter sentinel resolves only when present (truncated groups); level-2 sentinel is provider-scoped (M2)
	const big = buildProviderModelsMenu(mkModels(30), "codex");
	assert.equal(resolveProviderModelChoice(providerFilterOption("codex"), big, mkModels(30)).kind, "filter");
	assert.equal(resolveProviderModelChoice(providerFilterOption("codex"), menu, models).kind, "cancel", "sentinel absent from this menu");
});

// ── two-level driver flows (fake-UI) ──

function multiProviderFixture(): AvailableModelLike[] {
	return [
		...mkModels(2, "magpie/devin/d"),
		...mkModels(3, "magpie/codex/g"),
		{ ref: "solo", name: "Solo", reasoning: false, thinkingLevels: [] },
	];
}

await test("32. driver: two-level selection across multiple providers picks the right ref", async () => {
	const avail = multiProviderFixture();
	const groups = groupModelsByProvider(avail);
	const provMenu = buildProviderMenu(groups);
	const devinRow = provMenu.find((r) => r.includes("devin"))!;
	const devinModels = groups.find((g) => g.provider === "devin")!.models;
	const level2 = buildProviderModelsMenu(devinModels, "devin");
	const { ui, calls } = fakeUI({ selects: [devinRow, level2[1]] });
	const result = await pickModelInteractive(ui, "CP", avail);
	assert.deepEqual(result, { ref: devinModels[1].ref, cancelled: false });
	assert.equal(calls.select.length, 2);
	assert.ok(calls.select[0].options.length <= 24 && calls.select[1].options.length <= 24, "every menu within hard cap");
});

await test("33. driver: BACK row returns from level 2 to the provider list", async () => {
	const avail = multiProviderFixture();
	const groups = groupModelsByProvider(avail);
	const provMenu = buildProviderMenu(groups);
	const codexRow = provMenu.find((r) => r.includes("codex"))!;
	const devinRow = provMenu.find((r) => r.includes("devin"))!;
	const devinModels = groups.find((g) => g.provider === "devin")!.models;
	const level2 = buildProviderModelsMenu(devinModels, "devin");
	const { ui, calls } = fakeUI({ selects: [codexRow, BACK_OPTION, devinRow, level2[0]] });
	const result = await pickModelInteractive(ui, "CP", avail);
	assert.deepEqual(result, { ref: devinModels[0].ref, cancelled: false });
	assert.equal(calls.select.length, 4, "provider → level2 → provider again → level2");
});

await test("34. driver: Esc on level-2 means BACK to provider list, NOT overall cancel", async () => {
	const avail = multiProviderFixture();
	const groups = groupModelsByProvider(avail);
	const provMenu = buildProviderMenu(groups);
	const codexRow = provMenu.find((r) => r.includes("codex"))!;
	const level2codex = buildProviderModelsMenu(groups.find((g) => g.provider === "codex")!.models, "codex");
	// level1 pick codex → level2 Esc(undefined) → back at level1 pick codex again → pick first model
	const { ui, calls } = fakeUI({ selects: [codexRow, undefined, codexRow, level2codex[0]] });
	const result = await pickModelInteractive(ui, "CP", avail);
	assert.equal(result.cancelled, false, "level-2 Esc must not cancel the picker");
	assert.equal(result.ref, groups.find((g) => g.provider === "codex")!.models[0].ref);
	assert.equal(calls.select.length, 4);
	assert.ok(calls.select[1].title.includes("Esc 返回"), "level-2 title documents back semantics: " + calls.select[1].title);
});

await test("35. driver: top-level Esc cancels the whole picker", async () => {
	const { ui, calls } = fakeUI({ selects: [undefined] });
	const result = await pickModelInteractive(ui, "CP", multiProviderFixture());
	assert.deepEqual(result, { cancelled: true });
	assert.equal(calls.select.length, 1, "cancelled at the very first provider menu");
	assert.ok(calls.select[0].title.includes("Esc 取消"), "level-1 title documents cancel semantics");
});

await test("36. driver: filter path with >23 matches asks to narrow the keyword", async () => {
	// multi-provider catalog (level-1 sentinel present); keyword "gpt" matches all 30 codex models → narrow warning
	const models: AvailableModelLike[] = [...mkModels(30), { ref: "magpie/devin/x", name: "X", reasoning: true, thinkingLevels: [] }];
	const { ui, calls } = fakeUI({
		// filter → "gpt" matches all 30 → narrow warning → Esc on re-prompt abandons filter → top-level Esc cancels
		selects: [FILTER_OPTION, undefined],
		inputs: ["gpt", undefined],
	});
	const result = await pickModelInteractive(ui, "CP", models);
	assert.equal(result.cancelled, true, "top-level Esc after abandoning the filter");
	assert.ok(calls.notify.some((m) => m.includes("收窄")), "narrow-the-keyword warning issued");
	assert.equal(calls.input, 2, "keyword re-prompted after oversized match set");
	assert.ok(calls.select.every((c) => c.options.length <= 24), "no menu ever exceeded the hard cap");
});

await test("37. driver: filter path with ≤23 matches shows a flat menu directly", async () => {
	const avail = multiProviderFixture();
	const { ui, calls } = fakeUI({
		selects: [FILTER_OPTION, "[1] magpie/devin/d-1 (GPT 1) [思考: low/medium/high]"],
		inputs: ["devin"],
	});
	const result = await pickModelInteractive(ui, "CP", avail);
	assert.deepEqual(result, { ref: "magpie/devin/d-1", cancelled: false });
	assert.equal(calls.select.length, 2, "provider menu + flat filtered menu");
	assert.equal(calls.select[1].options.length, 2, "two devin matches in flat menu");
});

await test("38. driver defensive path: degraded filter fallback never constructs an oversized menu", async () => {
	// stress fixture: 30 providers × 1 model each — level-1 menu must be truncated and every
	// select() call the driver makes must stay within pi's 24-option hard cap
	const avail: AvailableModelLike[] = Array.from({ length: 30 }, (_, i) => ({
		ref: `magpie/prov${String(i).padStart(2, "0")}/model`,
		name: `M${i}`,
		reasoning: true,
		thinkingLevels: [],
	}));
	const groups = groupModelsByProvider(avail);
	const provMenu = buildProviderMenu(groups);
	const firstGroup = groups.find((g) => provMenu[0].includes(g.provider))!;
	const level2 = buildProviderModelsMenu(firstGroup.models, firstGroup.provider);
	const { ui, calls } = fakeUI({ selects: [provMenu[0], level2[0]] });
	const result = await pickModelInteractive(ui, "CP", avail);
	assert.equal(result.cancelled, false);
	assert.ok(calls.select.every((c) => c.options.length <= MENU_HARD_CAP), "every menu handed to pi within 24");
	assert.ok(
		calls.select[0].options.includes(FILTER_OPTION_TRUNCATED),
		"truncation-hinting filter fallback reachable in truncated menu (M3)",
	);
});

await test("39. driver: level-2 filter sentinel in a truncated group enters the filter flow", async () => {
	const models = mkModels(30); // one provider, truncated level-2 menu
	const groups = groupModelsByProvider(models);
	const provMenu = buildProviderMenu(groups);
	const filtered = filterAvailableModels(models, "gpt-15");
	assert.equal(filtered.length, 1);
	const flatOpts = buildModelPickerOptions(filtered);
	const { ui, calls } = fakeUI({
		selects: [provMenu[0], providerFilterOption("codex"), flatOpts[0]],
		inputs: ["gpt-15"],
	});
	const result = await pickModelInteractive(ui, "CP", models);
	assert.deepEqual(result, { ref: "magpie/codex/gpt-15", cancelled: false });
	assert.equal(calls.select.length, 3, "provider → truncated level-2 → flat filtered menu");
});

// ── M2: level-2 filter scoped to provider group ──

await test("40. driver: level-2 filter searches ONLY within the provider group (M2)", async () => {
	// devin has "d-1"/"d-2", codex has "g-1..g-3"; from devin's level-2 sentinel, keyword "gpt"
	// matches NOTHING inside devin even though codex models match globally
	const avail = multiProviderFixture();
	const groups = groupModelsByProvider(avail);
	const provMenu = buildProviderMenu(groups);
	const devinRow = provMenu.find((r) => r.includes("devin"))!;
	// devin only has 2 models — below truncation, so no sentinel in its level-2 menu.
	// Use a large single-provider group instead: 30 codex models, sentinel present.
	const big: AvailableModelLike[] = [
		...mkModels(30),
		{ ref: "magpie/devin/gpt-x", name: "DevinGpt", reasoning: true, thinkingLevels: [] },
	];
	const bigGroups = groupModelsByProvider(big);
	const bigProv = buildProviderMenu(bigGroups);
	const codexRow = bigProv.find((r) => r.includes("codex"))!;
	// inside codex (30 models): filter keyword "gpt-x" — matches devin's model globally but NOT inside codex
	const { ui, calls } = fakeUI({
		selects: [codexRow, providerFilterOption("codex"), BACK_OPTION, undefined],
		inputs: ["gpt-x", undefined],
	});
	const result = await pickModelInteractive(ui, "CP", big);
	assert.equal(result.cancelled, true, "ends with top-level Esc");
	assert.ok(
		calls.notify.some((m) => m.includes("gpt-x")),
		"zero matches inside codex even though magpie/devin/gpt-x matches globally — filter was group-scoped",
	);
	assert.ok(!result.ref || !result.ref.includes("devin"), "never escaped into the devin group");
	void groups; void devinRow;
	void bigProv;
	void avail;
});

await test("41. driver: level-2 scoped filter picks a match within the group", async () => {
	const big = mkModels(30); // single provider codex, truncated level-2
	const groups = groupModelsByProvider(big);
	const provRow = buildProviderMenu(groups)[0];
	const filtered = filterAvailableModels(big, "gpt-20");
	assert.equal(filtered.length, 1);
	const flatOpts = buildModelPickerOptions(filtered);
	const { ui, calls } = fakeUI({
		selects: [provRow, providerFilterOption("codex"), flatOpts[0]],
		inputs: ["gpt-20"],
	});
	const result = await pickModelInteractive(ui, "CP", big);
	assert.deepEqual(result, { ref: "magpie/codex/gpt-20", cancelled: false });
	assert.equal(calls.select.length, 3);
});

// ── C1 regression: fallback chain editor at 8+/20 entries ──

await test("42. C1 regression: chain of 8 entries — menu ≤24, every entry reachable, actions work", async () => {
	const avail = mkModels(10);
	const chain = Array.from({ length: 8 }, (_, i) => `magpie/codex/gpt-${i + 1}`);
	const menu = buildFallbackMenu(chain, avail);
	// old layout would have been 3*8+3 = 27 rows → hard crash; new layout: 8 + 3 = 11
	assert.equal(menu.length, 8 + 3);
	assert.ok(menuWithinCap(menu));
	// every entry is a selectable row
	for (let i = 0; i < 8; i++) {
		assert.ok(menu.some((r) => r.startsWith(`[${i + 1}] `)), `entry #${i + 1} present`);
	}
	// driver: remove entry #8 and move entry #2 up via sub-menus
	const { ui, calls } = fakeUI({
		selects: [
			"[8] magpie/codex/gpt-8 ✓", ENTRY_REMOVE_OPTION,
			"[2] magpie/codex/gpt-2 ✓", ENTRY_MOVEUP_OPTION,
			SAVE_CHAIN_OPTION,
		],
	});
	const result = await editFallbackChainInteractive(ui, "CP", chain, avail);
	assert.equal(result.saved, true);
	assert.deepEqual(result.chain, [
		"magpie/codex/gpt-2", "magpie/codex/gpt-1", "magpie/codex/gpt-3", "magpie/codex/gpt-4",
		"magpie/codex/gpt-5", "magpie/codex/gpt-6", "magpie/codex/gpt-7",
	]);
	assert.ok(calls.select.every((c) => c.options.length <= MENU_HARD_CAP), "every menu within cap incl. 8-entry chain");
});

await test("43. C1 regression: chain of 20 entries (the cap) — menu is exactly 23 rows and editable", async () => {
	const chain = Array.from({ length: FALLBACK_CHAIN_MAX_ENTRIES }, (_, i) => `magpie/codex/gpt-${String(i + 1).padStart(2, "0")}`);
	const menu = buildFallbackMenu(chain, []);
	assert.equal(menu.length, FALLBACK_CHAIN_MAX_ENTRIES + 3, "20 entries + 3 tail rows = 23");
	assert.ok(menuWithinCap(menu), "within pi's 24-option hard cap with one row of headroom");
	// driver: move entry #20 up, then save
	const { ui, calls } = fakeUI({
		selects: ["[20] magpie/codex/gpt-20", ENTRY_MOVEUP_OPTION, SAVE_CHAIN_OPTION],
	});
	const result = await editFallbackChainInteractive(ui, "CP", chain, []);
	assert.equal(result.saved, true);
	assert.equal(result.chain.length, 20);
	assert.equal(result.chain[18], "magpie/codex/gpt-20", "entry #20 moved up one position");
	assert.equal(result.chain[19], "magpie/codex/gpt-19");
	assert.ok(calls.select.every((c) => c.options.length <= MENU_HARD_CAP));
});

await test("44. C1 cap enforcement: editor refuses adds beyond 20 entries and truncates oversized initial chains", async () => {
	const chain = Array.from({ length: FALLBACK_CHAIN_MAX_ENTRIES }, (_, i) => `p/m${i}`);
	// attempt an add at the cap → warning, no sub-picker opened (select count stays low), then save
	const { ui, calls } = fakeUI({
		selects: [ADD_MODEL_OPTION, SAVE_CHAIN_OPTION],
	});
	const result = await editFallbackChainInteractive(ui, "CP", chain, []);
	assert.equal(result.saved, true);
	assert.equal(result.chain.length, FALLBACK_CHAIN_MAX_ENTRIES, "chain unchanged at the cap");
	assert.equal(calls.select.length, 2, "no sub-picker menus opened — add refused before entering picker");
	assert.ok(calls.notify.some((m) => m.includes("上限")), "cap warning notified");
	// oversized initial chain (e.g. hand-edited config) is truncated with a warning
	const oversized = Array.from({ length: 25 }, (_, i) => `p/x${i}`);
	const { ui: ui2, calls: calls2 } = fakeUI({ selects: [SAVE_CHAIN_OPTION] });
	const r2 = await editFallbackChainInteractive(ui2, "CP", oversized, []);
	assert.equal(r2.chain.length, FALLBACK_CHAIN_MAX_ENTRIES, "initial chain truncated to cap");
	assert.ok(calls2.notify.some((m) => m.includes("截断")), "truncation warning notified");
});

await test("45. driver: entry sub-menu back/cancel leaves chain unchanged", async () => {
	const avail = mkModels(3);
	const { ui } = fakeUI({
		selects: ["[1] magpie/codex/gpt-1 ✓", ENTRY_BACK_OPTION, "[2] magpie/codex/gpt-2 ✓", undefined, SAVE_CHAIN_OPTION],
	});
	const result = await editFallbackChainInteractive(ui, "CP", ["magpie/codex/gpt-1", "magpie/codex/gpt-2"], avail);
	assert.equal(result.saved, true);
	assert.deepEqual(result.chain, ["magpie/codex/gpt-1", "magpie/codex/gpt-2"], "back and Esc on sub-menu are no-ops");
});

console.log(`\n${passed} tests passed`);

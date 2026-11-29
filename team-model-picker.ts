/**
 * team-model-picker.ts — interactive model / fallback-chain picker for /team model & /team fallback.
 *
 * Pure functions (menu builders, choice resolvers, chain editors) plus interaction drivers that take
 * an injected PickerUI so they are fully unit-testable with a fake UI. No pi or filesystem imports.
 */

// ───────────────────────────── UI abstraction ─────────────────────────────

export interface PickerUI {
	select(title: string, options: string[]): Promise<string | undefined>;
	confirm(title: string, text: string): Promise<boolean>;
	input(title: string, placeholder?: string): Promise<string | undefined>;
	notify?(message: string, level?: string): void;
}

export interface AvailableModelLike {
	ref: string;
	name: string;
	reasoning?: boolean;
	thinkingLevels?: string[];
}

// ───────────────────────────── constants ─────────────────────────────

export const FILTER_OPTION = "🔎 输入关键词过滤…";
export const ADD_MODEL_OPTION = "＋ 添加模型…";
export const SAVE_CHAIN_OPTION = "✅ 完成并保存";
export const DISCARD_CHAIN_OPTION = "❌ 放弃修改";

export const MENU_MODEL = "① 更换主模型…";
export const MENU_THINKING = "② 调整思考级别…";
export const MENU_FALLBACK = "③ 编辑备用模型链…";
export const MENU_DETAILS = "④ 查看当前配置详情";
export const MENU_EXIT = "⑤ 完成/退出";

/**
 * Hard cap on any select menu handed to pi — pi throws `A select dialog must not offer more than
 * 24 options` past this, so every menu builder below must never exceed it.
 */
export const MENU_HARD_CAP = 24;

/** Legacy flat-menu cap: total rows including the filter sentinel never exceed MENU_HARD_CAP. */
export const MODEL_PICKER_MAX_OPTIONS = MENU_HARD_CAP;

/** Max provider rows on the level-1 menu (23 rows + filter sentinel = 24 total). */
export const PROVIDER_MENU_MAX_ROWS = MENU_HARD_CAP - 1;

/** Max model rows on the level-2 menu before truncation (23 rows + BACK row = 24 total). */
export const PROVIDER_MODELS_MAX_ROWS = MENU_HARD_CAP - 1;

/** Max matches shown as a flat menu after keyword filtering; larger results must be narrowed. */
export const FILTER_FLAT_MAX = MENU_HARD_CAP - 1;

export const BACK_OPTION = "↩ 返回 provider 列表";

/** Level-1 sentinel used when the provider list itself is truncated — warns that some providers are hidden. */
export const FILTER_OPTION_TRUNCATED = "🔎 输入关键词过滤全部模型…（部分 provider 未列出）";

/** Level-2 filter sentinel: scoped to the current provider group. */
export function providerFilterOption(provider: string): string {
	return `🔎 在 ${provider} 内过滤…`;
}

/**
 * Defensive menu-cap guard (exported for direct unit coverage — M4). Returns true when the menu
 * is safe to hand to pi's select (never more than MENU_HARD_CAP options). Drivers must check this
 * before every ui.select and degrade instead of ever passing an oversized menu.
 */
export function menuWithinCap(options: string[]): boolean {
	return options.length <= MENU_HARD_CAP;
}

/** Hard cap on fallback-chain length: 20 entries + 3 tail rows = 23 menu rows, always within pi's cap. */
export const FALLBACK_CHAIN_MAX_ENTRIES = 20;

// ── fallback per-entry action sub-menu rows (fixed size, always ≤4 options) ──
export const ENTRY_REMOVE_OPTION = "🗑 移除该条目";
export const ENTRY_MOVEUP_OPTION = "⬆ 上移";
export const ENTRY_MOVEDOWN_OPTION = "⬇ 下移";
export const ENTRY_BACK_OPTION = "↩ 返回链列表";

// ───────────────────────────── model picker pure functions ─────────────────────────────

/**
 * Build select-menu lines `[n] ref (name) [思考: levels]`, the current model annotated `(current)`.
 * When the available list exceeds the cap, the first line is the filter sentinel and the rest are capped.
 */
function formatModelRow(m: AvailableModelLike, idx: number, currentModel?: string): string {
	const thinkInfo = m.reasoning
		? `[思考: ${m.thinkingLevels && m.thinkingLevels.length > 0 ? m.thinkingLevels.join("/") : "支持"}]`
		: "[常规/无思考]";
	const currentMark = currentModel && m.ref === currentModel ? " (current)" : "";
	return `[${idx + 1}] ${m.ref} (${m.name}) ${thinkInfo}${currentMark}`;
}

export function buildModelPickerOptions(
	available: AvailableModelLike[],
	currentModel?: string,
): string[] {
	const needsFilter = available.length > MODEL_PICKER_MAX_OPTIONS;
	const shown = needsFilter ? available.slice(0, MODEL_PICKER_MAX_OPTIONS - 1) : available;
	const lines = shown.map((m, idx) => formatModelRow(m, idx, currentModel));
	if (needsFilter) return [FILTER_OPTION, ...lines];
	return lines;
}

// ───────────────────────────── provider-grouped two-level menu pure functions ─────────────────────────────

/**
 * Extract the provider group from a model ref: `magpie/devin/gpt-6.1-sol` → `devin`.
 * Refs without the `magpie/` prefix still yield their first segment; single-segment refs → `other`.
 */
export function providerGroupOf(ref: string): string {
	const stripped = ref.startsWith("magpie/") ? ref.slice("magpie/".length) : ref;
	const idx = stripped.indexOf("/");
	if (idx <= 0) return "other";
	return stripped.slice(0, idx);
}

/**
 * Group models by provider. Groups sort by model count descending (ties broken by provider name);
 * models inside each group sort alphabetically by ref for a stable, predictable menu order.
 */
export function groupModelsByProvider<T extends AvailableModelLike>(
	available: T[],
): Array<{ provider: string; models: T[] }> {
	const map = new Map<string, T[]>();
	for (const m of available) {
		const provider = providerGroupOf(m.ref);
		const arr = map.get(provider);
		if (arr) arr.push(m);
		else map.set(provider, [m]);
	}
	const groups = [...map.entries()].map(([provider, models]) => ({
		provider,
		models: models.slice().sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0)),
	}));
	groups.sort((a, b) =>
		b.models.length - a.models.length || (a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : 0),
	);
	return groups;
}

/**
 * Level-1 menu: `[n] provider（N 个模型）` rows, the group containing the current model annotated
 * `(current)`, then a fixed filter-sentinel tail. HARD CAP: never more than 24 rows — when provider
 * groups exceed 23 the list is truncated and the filter sentinel becomes the fallback path.
 */
export function buildProviderMenu(
	groups: Array<{ provider: string; models: AvailableModelLike[] }>,
	currentModel?: string,
): string[] {
	const currentProvider = currentModel ? providerGroupOf(currentModel) : undefined;
	const truncated = groups.length > PROVIDER_MENU_MAX_ROWS;
	const shown = truncated ? groups.slice(0, PROVIDER_MENU_MAX_ROWS) : groups;
	const rows = shown.map((g, idx) => {
		const currentMark = currentProvider && g.provider === currentProvider ? " (current)" : "";
		return `[${idx + 1}] ${g.provider}（${g.models.length} 个模型）${currentMark}`;
	});
	// M1: with a single provider group the global filter adds noise — the level-2 scoped filter covers it.
	if (groups.length <= 1) return rows;
	// M3: truncated provider lists must say so on the sentinel row.
	return [...rows, truncated ? FILTER_OPTION_TRUNCATED : FILTER_OPTION];
}

/**
 * Level-2 menu: model rows in the established `[n] ref (name) [思考: …] (current)` format, then a
 * fixed BACK row. HARD CAP: groups larger than 23 are truncated to 22 rows plus a leading filter
 * sentinel (22 + filter + back = 24), keeping one row of headroom under pi's 24-option limit.
 */
export function buildProviderModelsMenu(
	models: AvailableModelLike[],
	provider: string,
	currentModel?: string,
): string[] {
	const needsFilter = models.length > PROVIDER_MODELS_MAX_ROWS;
	const shown = needsFilter ? models.slice(0, PROVIDER_MODELS_MAX_ROWS - 1) : models;
	const rows = shown.map((m, idx) => formatModelRow(m, idx, currentModel));
	// M2: the level-2 sentinel filters within this provider group only, and its label says so.
	const out = needsFilter ? [providerFilterOption(provider), ...rows] : rows;
	out.push(BACK_OPTION);
	return out;
}

export type ProviderMenuChoice =
	| { kind: "provider"; provider: string }
	| { kind: "filter" }
	| { kind: "cancel" };

/** Resolve a raw select() result of the level-1 provider menu; cancel covers undefined/Esc/unparseable. */
export function resolveProviderMenuChoice(
	choice: string | undefined,
	options: string[],
	groups: Array<{ provider: string; models: AvailableModelLike[] }>,
): ProviderMenuChoice {
	if (choice === undefined) return { kind: "cancel" };
	if (!options.includes(choice)) return { kind: "cancel" };
	if (choice === FILTER_OPTION || choice === FILTER_OPTION_TRUNCATED) return { kind: "filter" };
	const m = choice.match(/^\[\d+\]\s+(.+?)（\d+ 个模型）/);
	if (!m) return { kind: "cancel" };
	const provider = m[1];
	if (!groups.some((g) => g.provider === provider)) return { kind: "cancel" };
	return { kind: "provider", provider };
}

export type ProviderModelChoice =
	| { kind: "model"; ref: string }
	| { kind: "back" }
	| { kind: "filter" }
	| { kind: "cancel" };

/** Resolve a raw select() result of the level-2 per-provider model menu. */
export function resolveProviderModelChoice(
	choice: string | undefined,
	options: string[],
	models: AvailableModelLike[],
): ProviderModelChoice {
	if (choice === undefined) return { kind: "cancel" };
	if (!options.includes(choice)) return { kind: "cancel" };
	if (choice === BACK_OPTION) return { kind: "back" };
	// M2: the level-2 sentinel is the provider-scoped variant; accept both for robustness.
	if (choice.startsWith("🔎")) return { kind: "filter" };
	const m = choice.match(/^\[\d+\]\s+(\S+)/);
	if (!m) return { kind: "cancel" };
	const ref = m[1];
	if (!models.some((a) => a.ref === ref)) return { kind: "cancel" };
	return { kind: "model", ref };
}

export type PickerChoice =
	| { kind: "model"; ref: string }
	| { kind: "filter" }
	| { kind: "cancel" };

/** Resolve a raw select() result against the option list; cancel covers undefined/Esc and unparseable input. */
export function resolvePickerChoice(
	choice: string | undefined,
	options: string[],
	available: AvailableModelLike[],
): PickerChoice {
	if (choice === undefined) return { kind: "cancel" };
	if (!options.includes(choice)) return { kind: "cancel" };
	if (choice === FILTER_OPTION) return { kind: "filter" };
	const m = choice.match(/^\[\d+\]\s+(\S+)/);
	if (!m) return { kind: "cancel" };
	const ref = m[1];
	if (!available.some((a) => a.ref === ref)) return { kind: "cancel" };
	return { kind: "model", ref };
}

/** Case-insensitive substring filter over ref and name. Empty query returns the input unchanged. */
export function filterAvailableModels<T extends AvailableModelLike>(available: T[], query: string): T[] {
	const q = query.trim().toLowerCase();
	if (!q) return available;
	return available.filter((m) => m.ref.toLowerCase().includes(q) || m.name.toLowerCase().includes(q));
}

// ───────────────────────────── fallback chain pure functions ─────────────────────────────

export type FallbackAction =
	| { type: "add"; ref: string }
	| { type: "remove"; ref: string }
	| { type: "moveup"; index: number }
	| { type: "movedown"; index: number }
	| { type: "set"; refs: string[] }
	| { type: "clear" };

function dedup(refs: string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const r of refs) {
		if (!seen.has(r)) {
			seen.add(r);
			out.push(r);
		}
	}
	return out;
}

/** Apply one chain edit; pure — input chain is never mutated. Order is always preserved, duplicates dropped. */
export function applyFallbackAction(chain: string[], action: FallbackAction): string[] {
	switch (action.type) {
		case "add": {
			if (!action.ref) return chain.slice();
			// hard cap: chains never exceed FALLBACK_CHAIN_MAX_ENTRIES so the editor menu stays within pi's 24-option limit
			return dedup([...chain, action.ref]).slice(0, FALLBACK_CHAIN_MAX_ENTRIES);
		}
		case "remove":
			return chain.filter((r) => r !== action.ref);
		case "moveup": {
			const next = chain.slice();
			const i = action.index;
			if (i <= 0 || i >= next.length) return next;
			[next[i - 1], next[i]] = [next[i], next[i - 1]];
			return next;
		}
		case "movedown": {
			const next = chain.slice();
			const i = action.index;
			if (i < 0 || i >= next.length - 1) return next;
			[next[i], next[i + 1]] = [next[i + 1], next[i]];
			return next;
		}
		case "set":
			return dedup(action.refs.filter(Boolean)).slice(0, FALLBACK_CHAIN_MAX_ENTRIES);
		case "clear":
			return [];
	}
}

/** Split chain entries into known/unknown against the available catalog. */
export function validateFallbackChain(
	chain: string[],
	availableRefs: Set<string>,
): { valid: string[]; unknown: string[] } {
	const valid: string[] = [];
	const unknown: string[] = [];
	for (const ref of chain) {
		if (availableRefs.has(ref)) valid.push(ref);
		else unknown.push(ref);
	}
	return { valid, unknown };
}

/**
 * Editor-loop menu for the fallback chain — ONE row per chain entry (`[n] ref` with validity mark);
 * selecting an entry opens the fixed-size per-entry action sub-menu (remove/move/back). This keeps
 * the menu at chain.length + 3 rows, so with the hard chain cap of 20 the menu never exceeds
 * 23 options — unlike the old 3-rows-per-entry layout that crashed pi at 8 entries (3n+1 = 25).
 * Unknown entries (catalog non-empty) are marked ✗.
 */
export function buildFallbackMenu(chain: string[], available: AvailableModelLike[]): string[] {
	const hasCatalog = available.length > 0;
	const refs = new Set(available.map((m) => m.ref));
	const rows: string[] = chain.map((ref, idx) => {
		const validity = hasCatalog ? (refs.has(ref) ? " ✓" : " ✗ 不可用") : "";
		return `[${idx + 1}] ${ref}${validity}`;
	});
	rows.push(ADD_MODEL_OPTION, SAVE_CHAIN_OPTION, DISCARD_CHAIN_OPTION);
	return rows;
}

export type FallbackMenuChoice =
	| { kind: "entry"; index: number; ref: string }
	| { kind: "action"; action: FallbackAction }
	| { kind: "add" }
	| { kind: "save" }
	| { kind: "discard" }
	| { kind: "cancel" };

/** Parse one raw select() result of the fallback editor menu. Entry rows open the action sub-menu. */
export function parseFallbackMenuChoice(choice: string | undefined, chain: string[]): FallbackMenuChoice {
	if (choice === undefined) return { kind: "cancel" };
	if (choice === ADD_MODEL_OPTION) return { kind: "add" };
	if (choice === SAVE_CHAIN_OPTION) return { kind: "save" };
	if (choice === DISCARD_CHAIN_OPTION) return { kind: "discard" };
	const m = choice.match(/^\[(\d+)\] (.+?)(?: ✓| ✗ 不可用)?$/);
	if (m) {
		const idx = Number(m[1]) - 1;
		const ref = chain[idx];
		if (ref !== undefined && m[2] === ref) return { kind: "entry", index: idx, ref };
		// ref in the row wins over positional lookup when dedup shifted entries
		if (m[2] && chain.includes(m[2])) return { kind: "entry", index: chain.indexOf(m[2]), ref: m[2] };
		return { kind: "cancel" };
	}
	return { kind: "cancel" };
}

/**
 * Fixed-size per-entry action sub-menu: remove/move-up/move-down/back. Move-up is omitted on the
 * first entry, move-down on the last, so the menu is always 3–4 options — far under pi's cap.
 */
export function buildEntryActionMenu(ref: string, index: number, chainLength: number): string[] {
	void ref;
	const rows: string[] = [ENTRY_REMOVE_OPTION];
	if (index > 0) rows.push(ENTRY_MOVEUP_OPTION);
	if (index < chainLength - 1) rows.push(ENTRY_MOVEDOWN_OPTION);
	rows.push(ENTRY_BACK_OPTION);
	return rows;
}

export type EntryActionChoice = "remove" | "moveup" | "movedown" | "back" | "cancel";

/** Parse one raw select() result of the per-entry action sub-menu. */
export function parseEntryActionChoice(choice: string | undefined): EntryActionChoice {
	if (choice === undefined) return "cancel";
	if (choice === ENTRY_REMOVE_OPTION) return "remove";
	if (choice === ENTRY_MOVEUP_OPTION) return "moveup";
	if (choice === ENTRY_MOVEDOWN_OPTION) return "movedown";
	if (choice === ENTRY_BACK_OPTION) return "back";
	return "cancel";
}

// ───────────────────────────── role config menu ─────────────────────────────

export interface RoleMenuConfig {
	roles: Record<string, { model?: string; thinking?: string } | undefined>;
	fallbacks?: Record<string, string[] | undefined>;
}

export interface RoleMenuState {
	roleModel?: Record<string, string | undefined>;
	roleThinking?: Record<string, string | undefined>;
}

/**
 * Build the unified per-role config menu for `/team model <role>`.
 * Title carries the live model+thinking so the loop can refresh after each persisted change.
 */
export function buildRoleConfigMenu(
	role: string,
	roleLabel: string,
	cfg: RoleMenuConfig,
	state: RoleMenuState,
	availableRefs?: Set<string>,
): { title: string; options: string[] } {
	const model = state.roleModel?.[role] || cfg.roles[role]?.model || "默认";
	const thinking = state.roleThinking?.[role] || cfg.roles[role]?.thinking || "默认";
	const chain = cfg.fallbacks?.[role] ?? [];
	const hasCatalog = availableRefs !== undefined && availableRefs.size > 0;
	const unknownCount = hasCatalog ? chain.filter((r) => !availableRefs.has(r)).length : 0;
	const chainDesc = chain.length === 0
		? "空"
		: `${chain.length} 个${unknownCount > 0 ? `（${unknownCount} 个不可用）` : ""}`;
	const title = `${role} (${roleLabel}) 配置——当前: ${model} [${thinking}] [备用链: ${chainDesc}]`;
	return {
		title,
		options: [MENU_MODEL, MENU_THINKING, MENU_FALLBACK, MENU_DETAILS, MENU_EXIT],
	};
}

/** Parse a role-config-menu choice; prefix-matched so `(current)` style suffixes never break it. */
export function parseRoleMenuChoice(
	choice: string | undefined,
): "model" | "thinking" | "fallback" | "details" | "exit" | "cancel" {
	if (choice === undefined) return "cancel";
	if (choice.startsWith("①")) return "model";
	if (choice.startsWith("②")) return "thinking";
	if (choice.startsWith("③")) return "fallback";
	if (choice.startsWith("④")) return "details";
	if (choice.startsWith("⑤")) return "exit";
	return "cancel";
}

// ───────────────────────────── interaction drivers ─────────────────────────────

/**
 * Select loop for picking one model. Selecting the filter sentinel prompts for a keyword via ui.input
 * and rebuilds the menu over the filtered list; Esc/undefined cancels the whole picker.
 */
/**
 * Two-level select loop for picking one model, provider-grouped.
 *
 * Level 1 lists provider groups (`[n] provider（N 个模型）`) with a filter sentinel tail; level 2
 * lists the chosen provider's models with a `↩ 返回 provider 列表` tail. Esc semantics: Esc on the
 * level-2 menu means BACK to the provider list — only Esc on the top-level menu cancels the picker.
 * The filter path prompts for a keyword, then shows the matches as a flat menu when ≤23 rows fit,
 * otherwise asks the user to narrow the keyword.
 *
 * Defensive invariant: no menu over 24 options is ever handed to pi (its hard error). If a menu
 * build ever violates the cap, the driver degrades to the keyword-filter input path and notifies
 * instead of crashing.
 */
export async function pickModelInteractive(
	ui: PickerUI,
	roleLabel: string,
	available: AvailableModelLike[],
	currentModel?: string,
): Promise<{ ref?: string; cancelled: boolean }> {
	if (available.length === 0) {
		ui.notify?.("没有可选择的模型。", "warning");
		return { cancelled: true };
	}
	const groups = groupModelsByProvider(available);

	/**
	 * Keyword-filter flow over `scope` (all models for the global level-1 filter, or the current
	 * provider group for the level-2 scoped filter — M2). Returns a picked ref, or undefined when
	 * the user abandons the filter.
	 */
	async function filterFlow(scope: AvailableModelLike[], scopeLabel?: string): Promise<{ ref?: string }> {
		const scopeDesc = scopeLabel ? `${scopeLabel} 内` : "";
		for (;;) {
			const keyword = await ui.input(`为 ${roleLabel} 在${scopeDesc || "全部模型中"}过滤模型`, "输入关键词（ref 或名称子串）");
			if (keyword === undefined) return {};
			const matches = filterAvailableModels(scope, keyword);
			if (matches.length === 0) {
				ui.notify?.(`未找到匹配 "${keyword}" 的模型，请更换关键词。`, "warning");
				continue;
			}
			if (matches.length > FILTER_FLAT_MAX) {
				ui.notify?.(`匹配到 ${matches.length} 个模型，超过单页上限，请收窄关键词。`, "warning");
				continue;
			}
			const options = buildModelPickerOptions(matches, currentModel);
			if (options.length === 0) continue;
			if (!menuWithinCap(options)) {
				// defensive: never hand pi an oversized menu — force keyword narrowing instead
				ui.notify?.("过滤结果超出单页上限，请收窄关键词。", "warning");
				continue;
			}
			const choice = await ui.select(
				`为 ${roleLabel} 选择模型（过滤: "${keyword}"，Esc 放弃过滤）`,
				options,
			);
			const resolved = resolvePickerChoice(choice, options, matches);
			if (resolved.kind === "model") return { ref: resolved.ref };
			// cancel / filter-sentinel / unparseable all abandon the filter flow
			return {};
		}
	}

	let provider: string | undefined;
	for (;;) {
		if (provider === undefined) {
			// ── level 1: provider groups ──
			const options = buildProviderMenu(groups, currentModel);
			if (!menuWithinCap(options)) {
				// defensive degradation — builder already caps, but never risk pi's hard error
				ui.notify?.("provider 菜单超出上限，降级为关键词过滤。", "warning");
				const filtered = await filterFlow(available);
				if (filtered.ref) return { ref: filtered.ref, cancelled: false };
				return { cancelled: true };
			}
			const choice = await ui.select(
				`为 ${roleLabel} 选择模型——先选 provider（当前: ${currentModel ?? "默认"}，Esc 取消）`,
				options,
			);
			const resolved = resolveProviderMenuChoice(choice, options, groups);
			if (resolved.kind === "cancel") return { cancelled: true };
			if (resolved.kind === "filter") {
				const filtered = await filterFlow(available);
				if (filtered.ref) return { ref: filtered.ref, cancelled: false };
				continue; // abandoned filter → back to the provider list
			}
			provider = resolved.provider;
			continue;
		}
		// ── level 2: models within the chosen provider ──
		const group = groups.find((g) => g.provider === provider);
		if (!group) {
			provider = undefined;
			continue;
		}
		const options = buildProviderModelsMenu(group.models, provider, currentModel);
		if (!menuWithinCap(options)) {
			ui.notify?.("模型菜单超出上限，降级为关键词过滤。", "warning");
			const filtered = await filterFlow(group.models, provider);
			if (filtered.ref) return { ref: filtered.ref, cancelled: false };
			provider = undefined;
			continue;
		}
		const choice = await ui.select(
			`为 ${roleLabel} 选择模型——${provider}（Esc 返回 provider 列表）`,
			options,
		);
		const resolved = resolveProviderModelChoice(choice, options, group.models);
		if (resolved.kind === "model") return { ref: resolved.ref, cancelled: false };
		if (resolved.kind === "filter") {
			// M2: level-2 filter is scoped to this provider group
			const filtered = await filterFlow(group.models, provider);
			if (filtered.ref) return { ref: filtered.ref, cancelled: false };
			continue; // abandoned filter → stay on the level-2 menu
		}
		// "back" AND "cancel" (Esc/undefined) both mean BACK to the provider list at level 2
		provider = undefined;
	}
}

/**
 * Fallback-chain editor loop. Renders buildFallbackMenu until save/discard/cancel.
 * `＋添加` drops into pickModelInteractive. On save, unknown entries (against the catalog) are either
 * kept (user confirms) or stripped; when the catalog is empty validation is skipped.
 */
export async function editFallbackChainInteractive(
	ui: PickerUI,
	roleLabel: string,
	initialChain: string[],
	available: AvailableModelLike[],
): Promise<{ chain: string[]; saved: boolean }> {
	let chain = dedup(initialChain.slice()).slice(0, FALLBACK_CHAIN_MAX_ENTRIES);
	if (dedup(initialChain).length > FALLBACK_CHAIN_MAX_ENTRIES) {
		ui.notify?.(`备用链最多支持 ${FALLBACK_CHAIN_MAX_ENTRIES} 个条目，超出部分已被截断。`, "warning");
	}
	for (;;) {
		const options = buildFallbackMenu(chain, available);
		if (!menuWithinCap(options)) {
			// defensive degradation — chain cap keeps this unreachable, but never risk pi's hard error
			ui.notify?.("备用链菜单超出上限，已放弃本次编辑。", "warning");
			return { chain: initialChain.slice(), saved: false };
		}
		const chainDesc = chain.length === 0 ? "（空）" : chain.map((r, i) => `#${i + 1} ${r}`).join(" → ");
		const choice = await ui.select(`编辑 ${roleLabel} 备用模型链：${chainDesc}——选择条目进行编辑`, options);
		const parsed = parseFallbackMenuChoice(choice, chain);
		switch (parsed.kind) {
			case "cancel":
			case "discard":
				return { chain: initialChain.slice(), saved: false };
			case "save": {
				if (available.length > 0) {
					const refs = new Set(available.map((m) => m.ref));
					const { unknown } = validateFallbackChain(chain, refs);
					if (unknown.length > 0) {
						const keep = await ui.confirm(
							`备用链包含 ${unknown.length} 个当前不可用条目`,
							`以下条目不在当前可用模型列表中：\n${unknown.map((r) => `• ${r}`).join("\n")}\n\n选择「确定」保留它们，选择「取消」剔除后保存。`,
						);
						if (!keep) chain = chain.filter((r) => refs.has(r));
					}
				}
				return { chain, saved: true };
			}
			case "add": {
				if (chain.length >= FALLBACK_CHAIN_MAX_ENTRIES) {
					ui.notify?.(`备用链已达上限 ${FALLBACK_CHAIN_MAX_ENTRIES} 个条目，请先移除后再添加。`, "warning");
					break;
				}
				const picked = await pickModelInteractive(ui, roleLabel, available);
				if (!picked.cancelled && picked.ref) {
					chain = applyFallbackAction(chain, { type: "add", ref: picked.ref });
				}
				break;
			}
			case "entry": {
				// per-entry action sub-menu — fixed size (≤4 options), never near pi's cap
				const subOptions = buildEntryActionMenu(parsed.ref, parsed.index, chain.length);
				if (!menuWithinCap(subOptions)) break; // defensive, unreachable by construction
				const subChoice = await ui.select(`条目 #${parsed.index + 1}: ${parsed.ref}——选择操作`, subOptions);
				const action = parseEntryActionChoice(subChoice);
				if (action === "remove") {
					chain = applyFallbackAction(chain, { type: "remove", ref: parsed.ref });
				} else if (action === "moveup") {
					chain = applyFallbackAction(chain, { type: "moveup", index: parsed.index });
				} else if (action === "movedown") {
					chain = applyFallbackAction(chain, { type: "movedown", index: parsed.index });
				}
				// back / cancel: no-op, main menu re-renders
				break;
			}
			case "action":
				chain = applyFallbackAction(chain, parsed.action);
				break;
		}
	}
}

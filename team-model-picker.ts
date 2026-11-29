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

export const MODEL_PICKER_MAX_OPTIONS = 25;

// ───────────────────────────── model picker pure functions ─────────────────────────────

/**
 * Build select-menu lines `[n] ref (name) [思考: levels]`, the current model annotated `(current)`.
 * When the available list exceeds the cap, the first line is the filter sentinel and the rest are capped.
 */
export function buildModelPickerOptions(
	available: AvailableModelLike[],
	currentModel?: string,
): string[] {
	const needsFilter = available.length > MODEL_PICKER_MAX_OPTIONS;
	const shown = needsFilter ? available.slice(0, MODEL_PICKER_MAX_OPTIONS - 1) : available;
	const lines = shown.map((m, idx) => {
		const thinkInfo = m.reasoning
			? `[思考: ${m.thinkingLevels && m.thinkingLevels.length > 0 ? m.thinkingLevels.join("/") : "支持"}]`
			: "[常规/无思考]";
		const currentMark = currentModel && m.ref === currentModel ? " (current)" : "";
		return `[${idx + 1}] ${m.ref} (${m.name}) ${thinkInfo}${currentMark}`;
	});
	if (needsFilter) return [FILTER_OPTION, ...lines];
	return lines;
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
			return dedup([...chain, action.ref]);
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
			return dedup(action.refs.filter(Boolean));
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
 * Editor-loop menu for the fallback chain: per-entry remove/move rows (move-up omitted on the first
 * entry, move-down on the last), then add/save/discard rows. Unknown entries (catalog non-empty) are marked ✗.
 */
export function buildFallbackMenu(chain: string[], available: AvailableModelLike[]): string[] {
	const hasCatalog = available.length > 0;
	const refs = new Set(available.map((m) => m.ref));
	const rows: string[] = [];
	chain.forEach((ref, idx) => {
		const n = idx + 1;
		const validity = hasCatalog ? (refs.has(ref) ? " ✓" : " ✗ 不可用") : "";
		rows.push(`移除 #${n}: ${ref}${validity}`);
		if (idx > 0) rows.push(`上移 #${n}: ${ref}`);
		if (idx < chain.length - 1) rows.push(`下移 #${n}: ${ref}`);
	});
	rows.push(ADD_MODEL_OPTION, SAVE_CHAIN_OPTION, DISCARD_CHAIN_OPTION);
	return rows;
}

export type FallbackMenuChoice =
	| { kind: "action"; action: FallbackAction }
	| { kind: "add" }
	| { kind: "save" }
	| { kind: "discard" }
	| { kind: "cancel" };

/** Parse one raw select() result of the fallback editor menu. */
export function parseFallbackMenuChoice(choice: string | undefined, chain: string[]): FallbackMenuChoice {
	if (choice === undefined) return { kind: "cancel" };
	if (choice === ADD_MODEL_OPTION) return { kind: "add" };
	if (choice === SAVE_CHAIN_OPTION) return { kind: "save" };
	if (choice === DISCARD_CHAIN_OPTION) return { kind: "discard" };
	let m = choice.match(/^移除 #(\d+): (.+?)(?: ✓| ✗ 不可用)?$/);
	if (m) {
		const idx = Number(m[1]) - 1;
		const ref = chain[idx];
		if (ref !== undefined && m[2] === ref) return { kind: "action", action: { type: "remove", ref } };
		// ref in the row wins over positional lookup when dedup shifted entries
		if (m[2]) return { kind: "action", action: { type: "remove", ref: m[2] } };
		return { kind: "cancel" };
	}
	m = choice.match(/^上移 #(\d+): /);
	if (m) return { kind: "action", action: { type: "moveup", index: Number(m[1]) - 1 } };
	m = choice.match(/^下移 #(\d+): /);
	if (m) return { kind: "action", action: { type: "movedown", index: Number(m[1]) - 1 } };
	return { kind: "cancel" };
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
export async function pickModelInteractive(
	ui: PickerUI,
	roleLabel: string,
	available: AvailableModelLike[],
	currentModel?: string,
): Promise<{ ref?: string; cancelled: boolean }> {
	let filtered: AvailableModelLike[] = available;
	for (;;) {
		const options = buildModelPickerOptions(filtered, currentModel);
		if (options.length === 0) {
			ui.notify?.("没有可选择的模型。", "warning");
			return { cancelled: true };
		}
		const choice = await ui.select(`为 ${roleLabel} 选择模型（当前: ${currentModel ?? "默认"}）`, options);
		const resolved = resolvePickerChoice(choice, options, filtered);
		if (resolved.kind === "model") return { ref: resolved.ref, cancelled: false };
		if (resolved.kind === "cancel") return { cancelled: true };
		// filter branch
		const keyword = await ui.input(`为 ${roleLabel} 过滤模型`, "输入关键词（ref 或名称子串）");
		if (keyword === undefined) {
			// Esc on the input only abandons the filter attempt — the menu is shown again unchanged.
			continue;
		}
		const next = filterAvailableModels(available, keyword);
		if (next.length === 0) {
			ui.notify?.(`未找到匹配 "${keyword}" 的模型，显示完整列表。`, "warning");
			filtered = available;
		} else {
			filtered = next;
		}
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
	let chain = dedup(initialChain.slice());
	for (;;) {
		const options = buildFallbackMenu(chain, available);
		const chainDesc = chain.length === 0 ? "（空）" : chain.map((r, i) => `#${i + 1} ${r}`).join(" → ");
		const choice = await ui.select(`编辑 ${roleLabel} 备用模型链：${chainDesc}`, options);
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
				const picked = await pickModelInteractive(ui, roleLabel, available);
				if (!picked.cancelled && picked.ref) {
					chain = applyFallbackAction(chain, { type: "add", ref: picked.ref });
				}
				break;
			}
			case "action":
				chain = applyFallbackAction(chain, parsed.action);
				break;
		}
	}
}

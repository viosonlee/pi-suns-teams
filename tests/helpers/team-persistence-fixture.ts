/** Owned offline SDK-shaped fixture; real SDK qualification is a separate, explicit test. */
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import teamExtension, { defaultConfig, initialState, stateFromEntries } from "../../extensions/team.ts";
import { newLedger, type WorkLedger } from "../../team-ledger.ts";
import { TeamSidecarStore, type PersistenceContext } from "../../team-persistence.ts";

export class FixtureSessionManager {
 readonly header: Record<string, unknown>;
 readonly file: string;
 entries: any[] = [];
 leaf: string | null = null;
 private serial = 0;
 constructor(root: string, parentSession?: string) {
  const id = randomUUID(); mkdirSync(join(root, "sessions"), { recursive: true });
  this.file = join(root, "sessions", `2026-01-01T00-00-00-000Z_${id}.jsonl`);
  this.header = { type: "session", version: 3, id, cwd: root, timestamp: new Date().toISOString(), parentSession };
 }
 getSessionId() { return this.header.id as string; }
 getSessionFile() { return this.file; }
 getHeader() { return this.header; }
 getEntries() { return this.entries.slice(); }
 getLeafId() { return this.leaf; }
 getEntry(id: string) { return this.entries.find(entry => entry.id === id); }
 getBranch() {
  const branch: any[] = []; let id = this.leaf;
  while (id) { const entry = this.getEntry(id); if (!entry) break; branch.unshift(entry); id = entry.parentId; }
  return branch;
 }
 append(row: any) {
  const entry = { ...row, id: `fixture-${++this.serial}`, parentId: this.leaf, timestamp: new Date().toISOString() };
  this.entries.push(entry); this.leaf = entry.id;
  if (existsSync(this.file)) appendFileSync(this.file, JSON.stringify(entry) + "\n");
  else if (this.entries.some(item => item.type === "message" && ["user", "assistant"].includes(item.message?.role))) {
   writeFileSync(this.file, [this.header, ...this.entries].map(item => JSON.stringify(item)).join("\n") + "\n", { mode: 0o600 });
  }
  return entry.id;
 }
 appendCustomEntry(customType: string, data: unknown) { return this.append({ type: "custom", customType, data }); }
 appendMessage(message: unknown) { return this.append({ type: "message", message }); }
 branch(id: string | null) { this.leaf = id; }
}
export function fixtureContext(manager: any): PersistenceContext {
 return { sessionId: manager.getSessionId(), sessionFile: manager.getSessionFile(), header: manager.getHeader() };
}
export function persistenceHarness(root: string, board: WorkLedger = newLedger(root), manager: any = new FixtureSessionManager(root), options: { seed?: boolean; conversation?: boolean; launch?: (name: string, args: any) => Promise<any> } = {}) {
 const cfg = defaultConfig();
 writeFileSync(join(root, "team.json"), JSON.stringify({ autoGcChildSessions: false, maxConcurrent: 1, defaultEnabled: false }), { mode: 0o600 });
 if (options.conversation !== false && !manager.getEntries().some((entry: any) => entry.type === "message")) manager.appendMessage({ role: "user", content: "Owned offline persistence fixture", timestamp: Date.now() });
 if (options.seed !== false) { const seed = initialState(cfg); seed.enabled = true; seed.ledger = board; manager.appendCustomEntry("team-state", structuredClone(seed)); }
 const hooks = new Map<string, Function[]>(), tools = new Map<string, any>(), commands = new Map<string, any>(), launches: any[] = [], notices: string[] = [];
 let failType: string | undefined, omitDisk = false;
 const pi: any = {
  on(name: string, fn: Function) { hooks.set(name, [...(hooks.get(name) ?? []), fn]); },
  registerTool(tool: any) { tools.set(tool.name, tool); }, registerCommand(name: string, command: any) { commands.set(name, command); },
  registerFlag() {}, getFlag: () => false, getThinkingLevel: () => "high", sendMessage() {}, sendUserMessage() {},
  appendEntry(customType: string, data: unknown) {
   if (failType === customType) { failType = undefined; throw new Error(`owned append failure: ${customType}`); }
   if (omitDisk) { const entry = { type: "custom", customType, data, id: `not-on-disk-${manager.getEntries().length}`, parentId: manager.getLeafId(), timestamp: new Date().toISOString() }; manager.entries.push(entry); manager.leaf = entry.id; return; }
   manager.appendCustomEntry(customType, data);
  },
 };
 const ctx: any = { cwd: root, hasUI: false, isIdle: () => true, model: null, sessionManager: manager,
  ui: { notify(text: string) { notices.push(text); }, setStatus() {} }, modelRegistry: { find: () => undefined },
  executeTool: async (name: string, args: any) => { launches.push({ name, args }); return options.launch ? options.launch(name, args) : { isError: true, details: { launchAccepted: false }, content: [{ type: "text", text: "fixture has no real launcher" }] }; },
 };
 teamExtension(pi);
 const store = new TeamSidecarStore(root);
 return { ctx, manager, tools, commands, launches, notices, store,
  failNext(type: string) { failType = type; }, omitDisk(value: boolean) { omitDisk = value; },
  state() { return stateFromEntries(manager.getBranch(), cfg, Date.now(), { resolvePersistence: entry => store.read(entry, fixtureContext(manager)) }).state; },
  async emit(name: string, event: any = {}) { let current = event; for (const fn of hooks.get(name) ?? []) { const patch = await fn(current, ctx); if (patch) current = { ...current, ...patch }; } return current; },
  async start() { await this.emit("session_start", { reason: "startup" }); },
  async shutdown() { await this.emit("session_shutdown", {}); },
 };
}

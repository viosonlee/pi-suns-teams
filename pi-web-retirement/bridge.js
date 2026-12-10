/** Stateless bridge: no SDK sessions, transcripts, timers, or per-child maps retained. */
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
export const BRIDGE_KEY = Symbol.for("pi-teams.child-retirement.bridge.v1");
const canonical = cwd => { try { return realpathSync(cwd); } catch { return resolve(cwd); } };
export function createRetirementBridge(catalog, sessions, lifetimeSignal) {
 const options = signal => ({ signal: AbortSignal.any([signal, lifetimeSignal]) });
 return {
  version: 1,
  async resolve(cwd, sessionId, signal) {
   const opts = options(signal); opts.signal.throwIfAborted();
   const projects = await catalog.projects.list(opts);
   if (projects.length > 128) throw new Error("Project discovery budget exceeded");
   const matches = []; let count = 0;
   for (const project of projects) {
    const workspaces = await catalog.workspaces.list(project.id, opts);
    count += workspaces.length;
    if (count > 512) throw new Error("Workspace discovery budget exceeded");
    for (const workspace of workspaces) {
     if (canonical(workspace.path) === canonical(cwd)) matches.push({ projectId: project.id, workspaceId: workspace.id, sessionId });
    }
   }
   if (matches.length !== 1) throw new Error("Child workspace identity is missing or ambiguous");
   return matches[0];
  },
  async inspect(target, signal) {
   const opts = options(signal); opts.signal.throwIfAborted();
   // list() proves absence without interpreting arbitrary exception strings as not-found.
   const rows = await catalog.sessions.list({ projectId: target.projectId, workspaceId: target.workspaceId }, opts);
   const matches = rows.filter(row => row.id === target.sessionId);
   if (matches.length > 1) throw new Error("Duplicate host session identity");
   if (!matches.length) return undefined;
   const state = await sessions.get(target, opts);
   if (state.sessionId !== target.sessionId || state.archived !== matches[0].archived) throw new Error("Host lifecycle state changed during inspection");
   return { id: state.sessionId, archived: state.archived, pinned: state.pinned === false && matches[0].pinned === false ? false : true, runtime: matches[0].runtime };
  },
  async archive(target, signal) { const opts = options(signal); opts.signal.throwIfAborted(); await sessions.archive(target, opts); },
  async delete(target, signal) { const opts = options(signal); opts.signal.throwIfAborted(); await sessions.delete(target, opts); },
  ...(typeof sessions.close === "function" ? {
   async close(target, signal) {
    const opts = options(signal); opts.signal.throwIfAborted();
    const rows = await catalog.sessions.list({ projectId: target.projectId, workspaceId: target.workspaceId }, opts);
    const row = rows.find(row => row.id === target.sessionId);
    if (!row || row.pinned !== false || row.runtime !== "idle") throw new Error("Runtime is busy, pinned or no longer hosted; close deferred");
    await sessions.close(target, opts);
   },
  } : {}),
 };
}

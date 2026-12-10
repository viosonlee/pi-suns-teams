/** Optional telemetry. Every hook is failure-isolated; no returns can block an agent operation. */
import { MonitorCollector, writeMonitorSnapshot, type MonitorIdentity } from "./team-monitor.ts";
export function installMonitorCollector(pi: any, agentDir: string): void {
 let collector: MonitorCollector | undefined, timer: ReturnType<typeof setInterval> | undefined, lastWrite = 0, knownChild = false;
 const startHeartbeat = () => { if (!timer && collector) { timer = setInterval(() => publish(), 5000); timer.unref?.(); } };
 const stop = () => { if (timer) clearInterval(timer); timer = undefined; };
 const publish = (force = false) => {
  if (!collector || (!force && Date.now() - lastWrite < 1000)) return;
  try { writeMonitorSnapshot(agentDir, collector.sample()); lastWrite = Date.now(); } catch { /* Observation failure never changes execution. */ }
 };
 function initialize(ctx: any, prompt?: string) {
  const manager = ctx?.sessionManager, sessionId = manager?.getSessionId?.();
  let parentId: string | undefined, runId: string | undefined;
  const entries = manager?.getEntries?.() ?? [];
  // Native marker is parent-owned and contains the exact run; hosted scope is initial prompt metadata.
  for (const entry of entries) {
   if (entry?.customType === "pi-web:subagent" && entry.data?.parentSessionId) { parentId = entry.data.parentSessionId; runId = entry.data.scope?.runId ?? runId; }
   if (entry?.customType === "pi-web:subagent-status" && entry.data?.runId) runId = entry.data.runId;
   if (entry?.customType === "pi-web.subsession.spawned" && entry.data?.spawnedSessionId === sessionId) parentId = entry.data.spawnedBySessionId;
  }
  if (prompt) {
   const scope = /^PI_TEAMS_HOST_SCOPE: (.+)$/m.exec(prompt)?.[1];
   if (scope) try { runId = JSON.parse(scope).runId ?? runId; } catch {}
  }
  knownChild = !!parentId && parentId !== sessionId;
  if (!parentId || !runId || parentId === sessionId) return;
  if (collector?.snapshot.runId === runId && collector.snapshot.sessionId === sessionId) return;
  stop();
  const identity: MonitorIdentity = { parentId, sessionId, runId };
  collector = new MonitorCollector(identity); collector.model(ctx?.model, pi.getThinkingLevel?.());
  collector.event("startup", "Child runtime observed"); publish(true);
  startHeartbeat();
 }
 const on = (name: string, handler: (event: any, ctx: any) => void) => pi.on(name, (event: any, ctx: any) => { try { handler(event, ctx); } catch { /* fail open for observation only */ } });
 on("session_start", (_event, ctx) => { stop(); collector = undefined; knownChild = false; initialize(ctx); });
 on("before_agent_start", (event, ctx) => { if (knownChild) initialize(ctx, event.prompt); if (collector) { startHeartbeat(); collector.model(ctx.model, pi.getThinkingLevel?.()); collector.snapshot.phase = "waiting-model"; collector.event("request", "Waiting for model response"); publish(); } });
 on("model_select", (event) => { if (collector) { collector.model(event.model); collector.event("model", "Selected model changed"); publish(); } });
 on("thinking_level_select", (event) => { if (collector && (event.thinkingLevel ?? event.level)) { collector.snapshot.thinking = String(event.thinkingLevel ?? event.level).slice(0, 40); publish(); } });
 on("message_start", (event) => { if (collector && event.message?.role === "assistant" && !collector.snapshot.pendingTools) { collector.snapshot.phase = "streaming"; collector.snapshot.activityAt = Date.now(); publish(); } });
 on("message_update", () => { if (collector) { collector.snapshot.activityAt = Date.now(); publish(); } });
 on("message_end", (event) => {
  if (!collector || event.message?.role !== "assistant") return;
  const message = event.message;
  if (typeof message.provider === "string" && typeof message.model === "string") collector.snapshot.responseModel = `${message.provider}/${message.model}`.slice(0, 240);
  collector.event("response", `Assistant response finalized (${message.stopReason ?? "unknown"})`); publish();
 });
 on("tool_execution_start", (event, ctx) => { collector?.startTool(event.toolCallId, event.toolName, event.args, ctx.cwd); publish(); });
 on("tool_execution_end", (event) => { collector?.finishTool(event.toolCallId, event.result, event.isError === true); publish(); });
 on("agent_settled", () => { stop(); if (collector) { collector.snapshot.phase = "idle"; collector.event("settled", "Agent run settled; task acceptance is separate"); publish(true); } });
 on("session_shutdown", () => { stop(); if (collector) { collector.snapshot.phase = "shutdown"; collector.event("shutdown", "Runtime shutdown observed"); publish(true); } collector = undefined; });
}

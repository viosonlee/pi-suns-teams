/** Read-only UI. One shared subscription timer; no tool execution, journal mutation or model calls. */
import { monitorText, type MonitorRow } from "./team-monitor.ts";
export interface MonitorUI { clip(text: string, width: number): string; key(data: string, key: string): boolean }
const attention = (row: MonitorRow) => !["normal", "unknown"].includes(row.health);
export class AgentMonitorPanel {
 private rows: MonitorRow[] = []; private selected = ""; private detail = false; private tab = 0; private offset = 0;
 private query = ""; private searching = false;
 private read: () => MonitorRow[]; private ui: MonitorUI; private done: () => void; private redraw: () => void;
 constructor(read: () => MonitorRow[], ui: MonitorUI, done: () => void, redraw: () => void, selected?: string) {
  this.read = read; this.ui = ui; this.done = done; this.redraw = redraw;
  this.refresh(); const match = this.rows.find(row => row.taskId === selected || row.id.split(":")[0] === selected); if (match) this.selected = match.id;
 }
 invalidate(): void {}
 refresh(): void {
  try { this.rows = this.read(); } catch { this.rows = []; }
  if (!this.rows.some(row => row.id === this.selected)) this.selected = this.rows[0]?.id ?? "";
 }
 private filtered(): MonitorRow[] { const query = this.query.toLowerCase(); return this.rows.filter(row => `${row.title} ${row.role} ${row.taskId} ${row.selectedModel} ${row.responseModel} ${row.health}`.toLowerCase().includes(query)); }
 handleInput(data: string): void {
  if (this.searching) {
   if (this.ui.key(data, "escape") || this.ui.key(data, "enter")) this.searching = false;
   else if (this.ui.key(data, "backspace")) this.query = [...this.query].slice(0, -1).join("");
   else if (!/[\x00-\x1f\x7f-\x9f]/.test(data)) this.query = (this.query + data).slice(0, 80);
   this.redraw(); return;
  }
  if (this.ui.key(data, "escape")) { if (this.detail) { this.detail = false; this.offset = 0; } else { this.done(); return; } }
  else if (this.ui.key(data, "enter")) { this.detail = true; this.offset = 0; }
  else if (this.ui.key(data, "tab")) { this.tab = (this.tab + 1) % 3; this.offset = 0; }
  else if (data === "/") this.searching = true;
  else if (data === "r") this.refresh();
  else if (this.ui.key(data, "up") || this.ui.key(data, "down")) {
   const change = this.ui.key(data, "up") ? -1 : 1;
   if (this.detail) this.offset = Math.max(0, Math.min(100, this.offset + change));
   else { const rows = this.filtered(), index = rows.findIndex(row => row.id === this.selected); this.selected = rows[Math.max(0, Math.min(rows.length - 1, index + change))]?.id ?? ""; }
  }
  this.redraw();
 }
 render(width: number): string[] {
  const rows = this.filtered(), row = rows.find(row => row.id === this.selected) ?? rows[0];
  const lines = [`子代理监控 · 只读 · ${this.rows.length} 条（最多100） · 需关注 ${this.rows.filter(attention).length}`];
  if (this.query || this.searching) lines.push(`搜索${this.searching ? "中" : ""}: ${monitorText(this.query)}`);
  if (!this.detail) {
   const index = rows.findIndex(item => item.id === row?.id), start = Math.max(0, index - 5);
   for (const item of rows.slice(start, start + 8)) {
    lines.push(`${item.id === row?.id ? ">" : " "} ${item.role} · ${item.title}`);
    lines.push(`  ${item.taskStatus}/${item.phase} · ${item.health} · ${item.responseModel ?? item.selectedModel ?? "实际模型未知"}`);
   }
   if (!rows.length) lines.push("没有匹配的代理；旧会话可能没有监控采样。");
   if (row) lines.push(`当前: ${row.taskId} · ${age(row.startedAt)} · 最近活动 ${age(row.activityAt)}`, ...(row.reasons.slice(0, 1)));
   lines.push("↑↓ 选择  Enter 详情  / 搜索  r 本地刷新  Esc 关闭");
  } else if (row) {
   lines.push(`${row.role} · ${row.title} · ${["概览", "活动", "诊断"][this.tab]}`);
   let body: string[];
   if (this.tab === 0) body = [
    `任务: ${row.taskId} [${row.taskStatus}]`, `执行: ${row.phase} · 健康: ${row.health}`, `传输: ${row.transport} · PID: ${row.pid ?? "未知/已退出"}`,
    `请求/配置模型: ${row.requestedModel ?? "未知"}`, `来源: ${row.requestedSource}`, `实际选中: ${row.selectedModel ?? "尚未观测"}`,
    `最近响应模型: ${row.responseModel ?? "尚未观测"}`, `思考等级: ${row.thinking ?? "尚未观测"}`, `运行: ${age(row.startedAt)} · 活动: ${age(row.activityAt)}`, `采样: ${row.sampledAt ? new Date(row.sampledAt).toISOString() : "无"}`,
   ];
   else if (this.tab === 1) body = row.events.length ? row.events.map(event => `${new Date(event.at).toISOString().slice(11, 19)} ${event.kind}: ${event.summary}`) : ["无当前执行的活动采样；不会读取整个历史会话。"];
   else body = [...(row.reasons.length ? row.reasons : ["当前未观察到异常。"]), "诊断仅供观察，不会停止、重试、切换模型或接受任务。", "无日志不代表卡死；进程存在不代表有实际进展。", "循环仅检测有界 read/grep/find/ls 输入与结果；超长结果不参与判定。"];
   this.offset = Math.min(this.offset, Math.max(0, body.length - 8));
   lines.push(...body.slice(this.offset, this.offset + 8), "Tab 切页  ↑↓ 滚动  r 本地刷新  Esc 返回");
  }
  return lines.map(line => this.ui.clip(monitorText(line, 600), Math.max(1, width)));
 }
}
function age(at?: number): string { if (!at) return "未知"; const seconds = Math.max(0, Math.floor((Date.now() - at) / 1000)); return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${seconds % 60}s`; }
export function createAgentMonitorUI(read: () => MonitorRow[]) {
 let watchTimer: ReturnType<typeof setInterval> | undefined, stopPanel: (() => void) | undefined, stopped = false;
 const stopWatch = (ctx: any) => { if (watchTimer) clearInterval(watchTimer); watchTimer = undefined; try { ctx?.ui?.setWidget?.("team-agents", undefined); } catch {} };
 return {
  stop(ctx?: any) { stopped = true; stopWatch(ctx); stopPanel?.(); },
  async command(args: string[], ctx: any): Promise<void> {
   if (stopped) return;
   if (args[0] === "--json") {
    const rows = read(), items: MonitorRow[] = []; let bytes = 0;
    for (const row of rows) { const size = Buffer.byteLength(JSON.stringify(row), "utf8"); if (bytes + size > 45000) break; items.push(row); bytes += size; }
    ctx.ui.notify(JSON.stringify({ rows: items, omitted: rows.length - items.length }), "info"); return;
   }
   if (ctx.mode !== "tui") { ctx.ui.notify("子代理交互面板仅支持 Pi TUI；使用 /team agents --json 查看只读摘要。", "info"); return; }
   if (args[0] === "--watch") {
    stopWatch(ctx); if (args[1] === "off") return;
    const update = () => { try { const rows = read(); ctx.ui.setWidget("team-agents", [`子代理 · ${rows.length} 条 · 需关注 ${rows.filter(attention).length}`, ...rows.slice(0, 4).map(row => monitorText(`${row.role} · ${row.title} · ${row.phase}/${row.health} · ${row.responseModel ?? row.selectedModel ?? "模型未知"}`, 160))]); } catch {} };
    update(); watchTimer = setInterval(update, 2000); watchTimer.unref?.(); return;
   }
   if (stopPanel) { ctx.ui.notify("子代理监控面板已打开。", "info"); return; }
   const tuiLib = await import("@earendil-works/pi-tui");
   let refresh: ReturnType<typeof setInterval> | undefined;
   try {
    await ctx.ui.custom((tui: any, _theme: any, keys: any, done: any) => {
     const close = () => { if (refresh) clearInterval(refresh); refresh = undefined; done(undefined); };
     stopPanel = close;
     const key = (data: string, name: string) => {
      const action = ({ up: "tui.select.up", down: "tui.select.down", enter: "tui.select.confirm", escape: "tui.select.cancel" } as any)[name];
      return (action ? keys?.matches?.(data, action) : false) || tuiLib.matchesKey(data, name === "enter" ? "return" : name);
     };
     const panel = new AgentMonitorPanel(read, { clip: tuiLib.truncateToWidth, key }, close, () => tui.requestRender(), args[0]);
     refresh = setInterval(() => { if (stopped) return; panel.refresh(); tui.requestRender(); }, 1000); refresh.unref?.();
     return panel;
    });
   } finally { if (refresh) clearInterval(refresh); stopPanel = undefined; }
  },
 };
}

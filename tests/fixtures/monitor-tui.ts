import team, { defaultConfig, initialState } from "../../extensions/team.ts";
import { MonitorCollector, writeMonitorSnapshot } from "../../team-monitor.ts";
import { join } from "node:path";
export default function(pi: any) {
 pi.on("session_start", (_event: any, ctx: any) => {
  const parentId = ctx.sessionManager.getSessionId(), state = initialState(defaultConfig());
  const now = Date.now();
  const tasks = Array.from({length: 3}, (_, i) => ({id:`W-monitor-${i}`,title:["检查连接生命周期", "运行回归测试", "审查最近改动"][i],role:["bridges","ayton","cp"][i],requestIds:[],dependsOn:[],readPaths:[],writePaths:[],acceptance:[],evidence:[],status:"running",sessionId:`fixture-child-${i}`,runId:`fixture-run-${i}`,executionTransport:"native",dispatchedAt:new Date(now-1000).toISOString()}));
  state.ledger = {version:1,revision:1,nextRequest:1,nextTask:4,requests:[],tasks} as any;
  pi.appendEntry("team-state",state);
  for (const [i,t] of tasks.entries()) {const c=new MonitorCollector({parentId,sessionId:t.sessionId,runId:t.runId});c.model({provider:"fixture",id:`selected-${i}`},"high");c.snapshot.responseModel=`fixture/response-${i}`;c.event("tool-start","read · session.ts");if(i===0){c.snapshot.repeatCount=3;c.snapshot.repeatedTool="read";}writeMonitorSnapshot(process.env.PI_CODING_AGENT_DIR!,c.sample());}
 });
 team(pi);
}

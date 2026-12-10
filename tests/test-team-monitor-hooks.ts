import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { persistenceHarness } from "./helpers/team-persistence-fixture.ts";
import { newLedger } from "../team-ledger.ts";
import { MonitorCollector, writeMonitorSnapshot } from "../team-monitor.ts";
const root = mkdtempSync(join(tmpdir(), "monitor-readonly-")); process.env.PI_CODING_AGENT_DIR = root;
const board = newLedger(root); board.tasks.push({ id: "W-observe", title: "Observe without actions", role: "bridges", status: "running", requestIds: [], dependsOn: [], readPaths: [], writePaths: [], acceptance: [], evidence: [], runId: "observe-run", sessionId: "observe-child", executionTransport: "native", dispatchedAt: new Date(Date.now() - 1000).toISOString() });
try {
 const h = persistenceHarness(root, board); await h.start();
 const identity = { parentId: h.manager.getSessionId(), sessionId: "observe-child", runId: "observe-run" };
 const c = new MonitorCollector(identity); c.model({ provider: "fixture", id: "actual-model" }, "high"); writeMonitorSnapshot(root, c.sample());
 const before = JSON.stringify(h.manager.getEntries()), ledger = JSON.stringify(h.state().ledger), size = statSync(h.manager.getSessionFile()).size;
 for (let i = 0; i < 10; i++) await h.commands.get("team").handler("agents --json", h.ctx);
 assert.equal(JSON.stringify(h.manager.getEntries()), before); assert.equal(JSON.stringify(h.state().ledger), ledger); assert.equal(statSync(h.manager.getSessionFile()).size, size); assert.equal(h.launches.length, 0);
 const output = JSON.parse(h.notices.at(-1)!); assert.equal(output.rows[0].selectedModel, "fixture/actual-model"); assert.equal(output.rows[0].taskStatus, "running");
 // Observation remains readable when a persistence error blocks real controls.
 h.failNext("team-state-ref");
 try { await h.commands.get("team").handler("mode strict", h.ctx); } catch {}
 await h.commands.get("team").handler("agents --json", h.ctx); assert.equal(JSON.parse(h.notices.at(-1)!).rows[0].selectedModel, "fixture/actual-model");
 await h.shutdown(); console.log("Monitor command hooks: zero journal growth, unchanged task state, zero dispatch/tool calls, readable observations verified");
} finally { rmSync(root, { recursive: true, force: true }); }

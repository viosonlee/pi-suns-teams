/** Explicit real-SDK qualification, separate from dependency-free npm test. All data is owned tmpdir data. */
import { strict as assert } from 'node:assert';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { getHeapStatistics } from 'node:v8';
import { TeamSidecarStore, STATE_REF_TYPE, LEASE_REF_TYPE, persistenceAnchor, persistenceKey, persistenceType, syncPersistenceJournal } from '../team-persistence.ts';
import { defaultConfig, initialState, stateFromEntries } from '../extensions/team.ts';
import { newLedger, addRequest, addTasks, projectChildLease } from '../team-ledger.ts';
import { fixtureContext, persistenceHarness } from './helpers/team-persistence-fixture.ts';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function sdkEntry() {
 if (process.env.PI_TEAMS_SDK_ENTRY) return realpathSync(process.env.PI_TEAMS_SDK_ENTRY);
 const cli = realpathSync(execFileSync('which', ['pi'], { encoding: 'utf8' }).trim());
 const paths = [join(dirname(dirname(cli)), 'index.js'), join(dirname(cli), 'index.js')];
 const found = paths.find(existsSync); if (!found) throw new Error('Current public SDK index.js not found; set PI_TEAMS_SDK_ENTRY explicitly.'); return found;
}
const cold = process.argv[2] === '--cold';
if (cold) {
 const [, , , root, entry, file, expected, expectedRecords] = process.argv;
 process.env.PI_CODING_AGENT_DIR = root; process.env.PI_TEAMS_DISABLE_NATIVE_SPAWN = '1';
 const { SessionManager } = await import(pathToFileURL(entry).href);
 const manager = SessionManager.open(file), store = new TeamSidecarStore(root);
 const replay = stateFromEntries(manager.getBranch(), defaultConfig(), Date.now(), { resolvePersistence: row => store.read(row, fixtureContext(manager)) });
 assert.equal(digest(replay.state.ledger), expected);
 assert.equal(replay.state.ledger.tasks.length, Number(expectedRecords));
 assert.equal(replay.state.ledger.tasks[0].structuredEvidence.executions.length, 237);
 assert.equal(replay.state.ledger.tasks.at(-1).structuredEvidence.executions.at(-1).exitCode, 7);
 console.log(JSON.stringify({ coldSdk: true, tasks: replay.state.ledger.tasks.length, ledgerSha256: expected, oldSpaceLimitMiB: 128, heapSizeLimit: getHeapStatistics().heap_size_limit, heapUsed: process.memoryUsage().heapUsed, rss: process.memoryUsage().rss, journalBytes: statSync(file).size, sdkEntry: entry }));
} else {
 const root = mkdtempSync(join(tmpdir(), 'team-real-sdk-qualification-')), entry = sdkEntry();
 process.env.PI_CODING_AGENT_DIR = root; process.env.PI_TEAMS_DISABLE_NATIVE_SPAWN = '1';
 try {
  const { SessionManager } = await import(pathToFileURL(entry).href);
  const manager = SessionManager.create(root, join(root, 'sessions'));
  const userId = manager.appendMessage({ role: 'user', content: 'Owned real-SDK pressure qualification; no model or real command execution.', timestamp: Date.now() });
  const store = new TeamSidecarStore(root), board = newLedger(root); addRequest(board, '250 snapshots with complete observed-command fixtures', 'pressure');
  const observations = Array.from({ length: 237 }, (_, i) => ({ command: `echo ${i} # ${'observed-fixture-'.repeat(42)}`, exitCode: i === 236 ? 7 : 0 }));
  addTasks(board, Array.from({ length: 250 }, (_, i) => ({ id: `W-${i + 1}`, title: 'one bounded readonly snapshot', role: 'bridges', requestIds: [board.requests[0].id], dependsOn: [], readPaths: [], writePaths: [], acceptance: ['retain exact fixture observations'], reviewTier: 'none', declaredReadOnly: true })), root);
  for (const [i, task] of board.tasks.entries()) {
   task.status = 'reported'; task.runId = `qualification-${i}`; task.manualDispatch = true;
   task.dispatchedAt = new Date(Date.now() - 5000).toISOString();
   task.structuredEvidence = { commands: [], logs: [], screenshots: [], limitations: [], defects: [], nextActions: [], sourceLength: 15000, extractedAt: new Date().toISOString(), executions: observations };
  }
  const state = initialState(defaultConfig()); state.enabled = true; state.ledger = board;
  const checkpoint = { v: 2, state, runs: [], replay: { roleModelAt: {}, roleThinkingAt: {}, lastUnavailableEntryAt: {} } };
  const publish = (kind, value, identity = {}) => {
   const reference = store.prepare(kind, value, fixtureContext(manager), persistenceAnchor(manager), identity);
   const id = manager.appendCustomEntry(persistenceType(kind), reference), row = manager.getEntry(id);
   syncPersistenceJournal(manager.getSessionFile(), row); return row;
  };
  console.error('SDK qualification: publishing 250 compact leases and a full evidence checkpoint');
  for (const task of board.tasks) publish('lease', projectChildLease(task, { parentSessionId: manager.getSessionId(), parentSessionFile: manager.getSessionFile() }), { entityKey: persistenceKey(task.runId), taskKey: persistenceKey(task.id) });
  publish('state', checkpoint); console.error('SDK qualification: checkpoint durable; starting actual extension');
  const h = persistenceHarness(root, board, manager, { seed: false }); await h.start();
  const journal = manager.getSessionFile(), before = statSync(journal).size, beforeObjects = store.stats.writtenObjects, start = Date.now();
  // 10,000 duplicate receipt probes are covered by the separate Stage A contract.
  // This heavier real-SDK check covers 25 whole-model refreshes over all 250 full snapshots.
  const contextProbes = 25;
  for (let i = 0; i < contextProbes; i++) await h.emit('context', { messages: [] });
  console.error('SDK qualification: unchanged model refreshes complete; starting fixed-heap cold worker');
  const after = statSync(journal).size; assert.equal(after, before, 'unchanged context probes must not grow the real SDK journal');
  const restored = h.state(), expected = digest(restored.ledger);
  const child = spawnSync(process.execPath, ['--max-old-space-size=128', '--experimental-strip-types', '--no-warnings', import.meta.filename, '--cold', root, entry, journal, expected, '250'], { encoding: 'utf8', timeout: 180000 });
  if (child.status !== 0) throw new Error(`fixed-heap cold worker failed (${child.status}): ${child.stdout}\n${child.stderr}`);
  const last = manager.getLeafId(); manager.appendLabelChange(userId, 'owned-sdk-label');
  publish('state', { ...checkpoint, state: restored }); const checkpointId = manager.getLeafId();
  manager.createBranchedSession(checkpointId);
  const fork = stateFromEntries(manager.getBranch(), defaultConfig(), Date.now(), { resolvePersistence: row => store.read(row, fixtureContext(manager)) });
  assert.equal(digest(fork.state.ledger), expected, 'SDK fork cannot discard ledger state or inherited reference ownership');
  assert.notEqual(manager.getLeafId(), last);
  await h.shutdown();
  assert.ok(readFileSync(journal, 'utf8').length < 2 * 1024 * 1024, 'all fixture journaling remains small');
  console.log(JSON.stringify({ realSdkQualification: true, sdkEntry: entry, attempts: 250, unchangedContextProbes: contextProbes, observationBytes: Buffer.byteLength(JSON.stringify(observations)), journalBytes: after, appendedBytes: after - before, probeMs: Date.now() - start, objectWrites: beforeObjects, encodedObjectBytes: store.stats.writtenBytes, forkEquivalent: true, coldWorker: JSON.parse(child.stdout.trim().split('\n').at(-1)) }, null, 2));
 } finally { rmSync(root, { recursive: true, force: true }); }
}

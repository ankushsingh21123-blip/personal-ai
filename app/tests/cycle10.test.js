// Cycle 10 tests: DB indexes & prepared-statement cache, hybrid FTS5 + 3-gram
// RRF memory recall, atomic sync merges, corrupt-routine lock safety, Windows
// UIA grounding (groundFromUia + priority order), bounded parallel sub-agents
// with shared SQLite blackboard, MCP subagent tools, and live sub-agent HTTP API.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { db, all, get, run, stmtCache } = require('../db');
const memory = require('../memory');
const sync = require('../sync');
const routines = require('../routines');
const grounding = require('../grounding');
const desktop = require('../desktop');
const subagents = require('../subagents');
const { createMcpHandler } = require('../mcp-server');

const PORT = Number(process.env.PORT || 3100);
const BASE = `http://127.0.0.1:${PORT}`;
let TOKEN = process.env.ANKU_TOKEN || '';
if (!TOKEN) {
  try {
    const envPath = path.join(__dirname, '..', '.env.local');
    const m = fs.readFileSync(envPath, 'utf8').match(/ANKU_TOKEN=(\S+)/);
    TOKEN = m ? m[1] : '';
  } catch {}
}

async function api(p, opts = {}) {
  const r = await fetch(BASE + p, {
    ...opts,
    headers: { 'Content-Type': 'application/json', 'X-Anku-Token': TOKEN, ...(opts.headers || {}) },
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

test('cycle10: DB creates secondary indexes and reuses prepared statements via stmtCache', () => {
  const idxNames = all(`SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'`).map(r => r.name);
  for (const expected of ['idx_outbox_status_retry', 'idx_memory_facts_scope', 'idx_subagent_tasks_run', 'idx_audit_log_run_id']) {
    assert.ok(idxNames.includes(expected), `missing index ${expected}`);
  }
  const sql = 'SELECT COUNT(*) AS c FROM settings';
  get(sql);
  const sizeAfterFirst = stmtCache.size;
  get(sql);
  assert.equal(stmtCache.size, sizeAfterFirst, 'stmtCache must reuse compiled statement');
});

test('cycle10: hybrid memory recall fuses FTS5 + 3-gram similarity and respects scope isolation', () => {
  const scopeA = `c10a_${Date.now()}`;
  const scopeB = `c10b_${Date.now()}`;
  memory.remember({ scope: scopeA, topic: 'laptop-grounding', content: 'Windows UIAutomation captures desktop accessibility trees cleanly.', source: 'test' });
  memory.remember({ scope: scopeB, topic: 'laptop-grounding', content: 'Windows UIAutomation secret scope B item.', source: 'test' });

  // Minor typo query ("UIAutomaton windws accessiblity") that pure exact FTS5 misses
  const hit = memory.recall({ scope: scopeA, query: 'UIAutomaton windws accessiblity', limit: 3 });
  assert.equal(hit.facts.length, 1);
  assert.ok(hit.facts[0].content.includes('Windows UIAutomation'));
  assert.ok(!hit.facts.some(f => f.scope === scopeB));
});

test('cycle10: sync mergeIncoming is atomic and skips malformed records without mid-batch failure', () => {
  const badAndGood = {
    notes: [
      { id: 999901, title: 'Missing created_at note', body: 'Valid body even without created_at' },
      { id: 999902, title: '', body: 'Empty title should be skipped cleanly' },
      { id: 'bad', title: 'x', body: 'y' },
    ],
  };
  const out = sync.mergeIncoming(badAndGood, 'peer-test');
  assert.equal(out.applied, 1);
  assert.equal(out.skipped, 2);
  const row = get('SELECT id, title, created_at FROM notes WHERE id = ?', 999901);
  assert.equal(row.title, 'Missing created_at note');
  assert.ok(row.created_at);
  run('DELETE FROM notes WHERE id = ?', 999901);
});

test('cycle10: corrupt routine JSON never crashes listRoutines/tick and releases running lock', async () => {
  const r = run(
    `INSERT INTO routines (name, schedule, task, enabled, running, next_run_at) VALUES (?, ?, ?, 1, 0, datetime('now', '-1 minute'))`,
    'corrupt-test', '{not valid json', 'noop',
  );
  const id = Number(r.lastInsertRowid);
  try {
    const list = routines.listRoutines();
    const found = list.find(x => x.id === id);
    assert.ok(found);
    assert.equal(found.schedule.invalid, true);

    const tickOut = await routines.tick(async () => ({ ok: true }));
    const rowAfter = tickOut.results.find(x => x.routine_id === id);
    assert.equal(rowAfter.status, 'failed');
    const dbRow = get('SELECT running FROM routines WHERE id = ?', id);
    assert.equal(dbRow.running, 0, 'corrupt routine must not stick running=1');
  } finally {
    run('DELETE FROM routine_runs WHERE routine_id = ?', id);
    run('DELETE FROM routines WHERE id = ?', id);
  }
});

test('cycle10: Windows UIA grounding labels windows-uia, enforces F-1 floor, and orders structured before vision', async () => {
  const uiaEntries = [
    { role: 'button', name: 'Save Draft', selector: '#saveBtn', rect: { x: 100, y: 200, width: 120, height: 32 }, centerNorm: { x: 160 / 1920, y: 216 / 1080 } },
    { role: 'button', name: 'Close', selector: '#closeBtn', rect: { x: 240, y: 200, width: 80, height: 32 }, centerNorm: { x: 280 / 1920, y: 216 / 1080 } },
  ];
  const g = grounding.groundFromUia("click 'Save Draft'", uiaEntries, { width: 1920, height: 1080 });
  assert.equal(g.grounder, 'windows-uia');
  assert.equal(g.matched.selector, '#saveBtn');

  assert.throws(() => grounding.groundFromUia('click the button', uiaEntries), /cannot_see/);

  const viaFallback = await grounding.groundWithFallback("click 'Save Draft'", '', { uiaEntries, screenBounds: { width: 1920, height: 1080 } });
  assert.equal(viaFallback.grounder, 'windows-uia');
  assert.equal(desktop.validateAction({ action: 'uia_snapshot' }).action, 'uia_snapshot');
});

test('cycle10: subagents run in parallel with shared blackboard, enforce READ_ONLY_TOOLS, and wire into MCP', async () => {
  const res = await subagents.runSubagentWorkflow('Audit local tools and memory', {
    scope: 'default',
    tasks: [
      { role: 'researcher', instruction: 'List root files', toolCalls: [{ tool: 'list_files', args: { path: '.' } }] },
      { role: 'security', instruction: 'Try disallowed mutating tool', toolCalls: [{ tool: 'edit_file', args: { path: 'x', find: 'a', replace: 'b' } }] },
    ],
    askFn: async (prompt, role) => ({ text: `Summary for ${role}`, provider: 'test-stub', model: 'm1' }),
  });
  assert.equal(res.status, 'done');
  assert.equal(res.tasks.length, 2);
  assert.equal(res.blackboard.findings.length, 2);
  const secEvidence = res.tasks[1].toolEvidence[0];
  assert.equal(secEvidence.ok, false);
  assert.match(secEvidence.error, /not in subagent read-only allowlist/);

  const persisted = subagents.getSubagentRun(res.runId);
  assert.equal(persisted.id, res.runId);
  assert.equal(persisted.tasks.length, 2);

  // MCP tool wiring check
  const handle = createMcpHandler({ subagents });
  const mcpRes = await handle({
    jsonrpc: '2.0', id: 10, method: 'tools/call',
    params: { name: 'subagent_status', arguments: { runId: res.runId } },
  });
  assert.equal(mcpRes.result.isError, false);
  assert.match(mcpRes.result.content[0].text, new RegExp(res.runId));

  run('DELETE FROM subagent_tasks WHERE run_id = ?', res.runId);
  run('DELETE FROM subagent_runs WHERE id = ?', res.runId);
});

test('cycle10: live server /api/subagents/* and UI wiring enforce auth and render cleanly', async () => {
  const health = await fetch(BASE + '/api/health');
  assert.equal(health.status, 200);

  const unauth = await fetch(BASE + '/api/subagents');
  assert.equal(unauth.status, 401);

  const created = await api('/api/subagents/run', {
    method: 'POST',
    body: JSON.stringify({ goal: 'Verify workspace files for cycle10 test', useBrain: false }),
  });
  assert.equal(created.status, 200);
  assert.equal(created.body.ok, true);
  assert.ok(created.body.runId);

  const fetched = await api(`/api/subagents/${created.body.runId}`);
  assert.equal(fetched.status, 200);
  assert.equal(fetched.body.run.id, created.body.runId);

  run('DELETE FROM subagent_tasks WHERE run_id = ?', created.body.runId);
  run('DELETE FROM subagent_runs WHERE id = ?', created.body.runId);

  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.ok(html.includes('id="subagent-form"'));
  assert.ok(appJs.includes('/api/subagents/run'));
  assert.ok(!appJs.includes('style="'));
});

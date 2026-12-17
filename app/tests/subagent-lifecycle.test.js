'use strict';
const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
process.env.PIPLET_DB_PATH = ':memory:';
const { db, get } = require('../db');
const { setFrozen } = require('../freeze');
const { runSubagentWorkflow, getSubagentRun } = require('../subagents');

const task = { role: 'reader', toolCalls: [{ tool: 'list_files' }] };
function saved(goal) {
  return getSubagentRun(get('SELECT id FROM subagent_runs WHERE goal = ?', goal).id);
}
afterEach(() => setFrozen(false));

test('a failed task insert leaves no partial workflow', async () => {
  db.exec("CREATE TEMP TRIGGER stop_insert BEFORE INSERT ON subagent_tasks WHEN NEW.role='stop' BEGIN SELECT RAISE(ABORT, 'fixture insert'); END");
  try {
    await assert.rejects(runSubagentWorkflow('insert', { tasks: [task, { role: 'stop' }] }), /fixture insert/);
    assert.equal(get("SELECT count(*) AS n FROM subagent_runs WHERE goal='insert'").n, 0);
  } finally { db.exec('DROP TRIGGER stop_insert'); }
});

test('a freeze while awaiting a tool closes the run and every worker', async () => {
  let calls = 0;
  await assert.rejects(runSubagentWorkflow('freeze', {
    tasks: [task, task],
    toolFn: async () => { await Promise.resolve(); setFrozen(true); return {}; },
    askFn: async () => { calls++; return { text: 'unexpected' }; },
  }), /frozen/i);
  const row = saved('freeze');
  assert.equal(row.status, 'failed');
  assert.ok(row.finished_at);
  assert.equal(row.tasks.length, 2);
  assert.ok(row.tasks.every(t => t.status === 'failed' && t.finished_at));
  assert.equal(calls, 0);
});

test('deadline closes rows, blocks subsequent tool calls and ignores late results', async () => {
  const pending = Promise.withResolvers();
  let calls = 0;
  try {
    await assert.rejects(runSubagentWorkflow('deadline', {
      budgetMs: 1000, tasks: [{ ...task, toolCalls: [...task.toolCalls, ...task.toolCalls] }],
      toolFn: () => { calls++; return pending.promise; },
    }), /budget/);
    const row = saved('deadline');
    assert.equal(row.status, 'failed');
    assert.equal(row.tasks[0].status, 'failed');
    assert.ok(row.tasks[0].finished_at);
    pending.resolve({ ok: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 1);
    assert.deepEqual(saved('deadline'), row);
  } finally { pending.resolve({}); }
});

test('completed tasks persist parseable evidence even with a large payload', async () => {
  const out = await runSubagentWorkflow('large', { tasks: [task], toolFn: () => ({ text: 'x'.repeat(12000) }) });
  const row = saved('large');
  assert.equal(out.status, 'done');
  assert.equal(row.tasks[0].status, 'done');
  const evidence = row.tasks[0].output.toolEvidence[0];
  assert.equal(evidence.ok, true);
  assert.equal(evidence.result.truncated, true);
});

test('one rejected worker does not discard a successful sibling', async () => {
  const invalid = { get tool() { throw Error('fixture failure'); } };
  const out = await runSubagentWorkflow('mixed', { tasks: [task, { role: 'bad', toolCalls: [invalid] }], toolFn: () => ({}) });
  assert.equal(out.status, 'done');
  assert.deepEqual(saved('mixed').tasks.map(t => t.status), ['done', 'failed']);
});

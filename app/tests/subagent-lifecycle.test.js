'use strict';
const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
process.env.PIPLET_DB_PATH = ':memory:';
const { db, get } = require('../db');
const { setFrozen } = require('../freeze');
const { runSubagentWorkflow, getSubagentRun, recoverStaleSubagentRuns } = require('../subagents');

const task = { role: 'reader', toolCalls: [{ tool: 'list_files' }] };
function saved(goal) {
  return getSubagentRun(get('SELECT id FROM subagent_runs WHERE goal = ?', goal).id);
}
afterEach(() => setFrozen(false));

test('real startup recovers an interrupted process and preserves another live process', () => {
  const { spawnSync } = require('node:child_process');
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'piplet-restart-'));
  const file = path.join(dir, 'runs.db');
  const start = code => {
    const result = spawnSync(process.execPath, ['-e', code], {
      cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 15000,
      env: { ...process.env, PORT: '0', HOST: '127.0.0.1', WORKSPACE: dir,
        PIPLET_DB_PATH: file, TELEGRAM_ENABLED: 'no', DISABLE_SCHEDULER: '1',
        ANKU_TOKEN: require('node:crypto').randomUUID() },
    });
    assert.equal(result.status, 0, result.stderr || String(result.error));
  };
  try {
    start(`
      const { run } = require('./db');
      require('./subagents').runSubagentWorkflow('interrupted', {
        tasks: [{role:'reader',toolCalls:[{tool:'list_files'}]}],
        toolFn() {
          run("UPDATE subagent_runs SET created_at=datetime('now','-20 minutes')");
          run("INSERT INTO subagent_runs(id,goal,created_at) VALUES ('other','live',datetime('now','-20 minutes'))");
          run("INSERT INTO settings(key,value) VALUES ('subagent-owner:other',?)", String(process.ppid));
          process.exit(0);
        }
      });
    `);
    start(`
      const { server } = require('./server');
      const { get } = require('./db');
      const assert = require('node:assert/strict');
      server.once('listening', () => {
        server.close();
        assert.equal(get("SELECT status FROM subagent_runs WHERE goal='interrupted'").status, 'failed');
        assert.equal(get('SELECT status FROM subagent_tasks').status, 'failed');
        assert.equal(get("SELECT status FROM subagent_runs WHERE id='other'").status, 'running');
      });
    `);
  } finally {
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(file + suffix, { force: true });
    if (!fs.readdirSync(dir).length) fs.rmdirSync(dir);
  }
});

test('recovery is atomic, age-gated and leaves completed tasks and live owners alone', async () => {
  const pending = Promise.withResolvers();
  const live = runSubagentWorkflow('active', { tasks: [task], toolFn: () => pending.promise });
  try {
    db.exec(`
      UPDATE subagent_runs SET created_at=datetime('now','-30 minutes') WHERE goal='active';
      INSERT INTO subagent_runs(id,goal,created_at) VALUES
        ('old','old',datetime('now','-11 minutes')), ('young','young',datetime('now','-9 minutes'));
      INSERT INTO subagent_tasks(run_id,role,instruction,status) VALUES
        ('old','first','a','done'),('old','second','b','running'),('young','third','c','running');
      CREATE TEMP TRIGGER fail_recovery BEFORE UPDATE ON subagent_runs
        WHEN OLD.id='old' BEGIN SELECT RAISE(ABORT, 'fixture recovery'); END;
    `);
    try {
      assert.throws(() => recoverStaleSubagentRuns(), /fixture recovery/);
      assert.equal(saved('old').tasks[1].status, 'running');
    } finally { db.exec('DROP TRIGGER fail_recovery'); }
    assert.equal(recoverStaleSubagentRuns(), 1);
    assert.equal(recoverStaleSubagentRuns(), 0);
    assert.deepEqual(saved('old').tasks.map(t => t.status), ['done', 'failed']);
    assert.ok(saved('old').finished_at && saved('old').tasks[1].finished_at);
    assert.equal(saved('young').status, 'running');
    assert.equal(saved('active').status, 'running');
  } finally { pending.resolve({}); await live; }
  assert.equal(saved('active').status, 'done');
});

test('if finalization and cleanup both fail, recovery can close the abandoned run', async () => {
  db.exec("CREATE TEMP TRIGGER fail_writes BEFORE UPDATE ON subagent_runs WHEN OLD.goal='retry-save' BEGIN SELECT RAISE(ABORT, 'blocked update'); END");
  try {
    await assert.rejects(runSubagentWorkflow('retry-save', { tasks: [task], toolFn: () => ({}) }), /blocked update/);
  } finally { db.exec('DROP TRIGGER fail_writes'); }
  assert.equal(saved('retry-save').status, 'running');
  db.exec("UPDATE subagent_runs SET created_at=datetime('now','-11 minutes') WHERE goal='retry-save'");
  assert.equal(recoverStaleSubagentRuns(), 1);
  assert.equal(saved('retry-save').status, 'failed');
  assert.equal(saved('retry-save').tasks[0].status, 'failed');
});

test('the real audit writer reports a failed insert without rejecting a completed run', t => {
  const { auditFailures } = require('../audit');
  const count = auditFailures();
  const log = t.mock.method(console, 'error', () => {});
  db.exec("CREATE TEMP TRIGGER fail_log BEFORE INSERT ON audit_log WHEN NEW.tool='subagents.run' BEGIN SELECT RAISE(ABORT, 'audit fixture'); END");
  return runSubagentWorkflow('logged', { tasks: [task], toolFn: () => ({}) }).then(out => {
    assert.equal(out.status, 'done');
    assert.equal(saved('logged').status, 'done');
    assert.equal(auditFailures(), count + 1);
    assert.match(log.mock.calls.at(-1).arguments[0], /audit fixture/);
  }).finally(() => db.exec('DROP TRIGGER fail_log'));
});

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

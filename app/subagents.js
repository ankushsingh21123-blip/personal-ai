// Sub-agent orchestrator — bounded parallel worker execution with a shared
// SQLite blackboard (subagent_runs + subagent_tasks, never synced).
//
// Design & safety boundaries:
//   - Max 4 workers per run; bounded by shared turn deadline (withDeadline).
//   - Checks assertNotFrozen() before launch, per worker, and before commit.
//   - Workers only invoke READ_ONLY_TOOLS through tools.execute (deny-first,
//     workspace-confined, secret-redacted) — never mutating, sending, or
//     bypassing approvals.
//   - Works both offline (deterministic local tool evidence + structured
//     synthesis) and with any configured brain provider in brain.js.
'use strict';
const crypto = require('crypto');
const { withTx, all, get, run } = require('./db');
const { assertNotFrozen } = require('./freeze');
const tools = require('./tools');
const { audit } = require('./audit');
const { redact } = require('./secrets');
const memory = require('./memory');
const brain = require('./brain');

const MAX_WORKERS = 4;
// The DB is device-local. Record the owning process in existing, unsynced
// settings alongside each active run. Only the owner removes its marker
// during normal finalization. Older releases have no marker.
const activeRuns = new Set();
const ownerKey = id => 'subagent-owner:' + id;

function hasLiveOwner(id, owner) {
  if (activeRuns.has(id)) return true;
  if (owner == null) return false;
  const pid = Number(owner);
  if (!Number.isSafeInteger(pid) || pid < 1) return true;
  if (pid === process.pid) return false; // Same process, no longer in flight.
  try {
    process.kill(pid, 0); // Probe existence without sending a signal.
    return true;
  } catch (e) {
    return e.code !== 'ESRCH'; // Unknown or inaccessible is not proof of exit.
  }
}

function recoverStaleSubagentRuns() {
  // Five times the maximum worker deadline. Leave recent runs alone even
  // on restart and let the next scheduler sweep pick them up.
  return withTx(() => {
    const stale = all(`SELECT r.id, s.value AS owner FROM subagent_runs r
      LEFT JOIN settings s ON s.key = 'subagent-owner:' || r.id
      WHERE r.status = 'running' AND r.created_at < datetime('now','-10 minutes')`);
    let recovered = 0;
    const error = 'Interrupted before completion. Run again to retry.';
    for (const { id, owner } of stale) {
      if (hasLiveOwner(id, owner)) continue;
      run(`UPDATE subagent_tasks SET status = 'failed', output_json = ?, finished_at = datetime('now')
           WHERE run_id = ? AND status IN ('pending','running')`, JSON.stringify({ error }), id);
      run(`UPDATE subagent_runs SET status = 'failed', summary = ?, finished_at = datetime('now')
           WHERE id = ? AND status = 'running'`, error, id);
      run('DELETE FROM settings WHERE key = ?', ownerKey(id));
      recovered++;
    }
    return recovered;
  });
}
const READ_ONLY_TOOLS = new Set([
  'list_files', 'read_file', 'file_info', 'search_files',
  'search_notes', 'recall_memory', 'recent_activity', 'list_routines',
]);

const DEFAULT_WORKERS = [
  {
    role: 'researcher',
    instruction: 'Inspect workspace files, notes, and scoped memory relevant to the goal.',
    defaultTools: (goal, scope) => [
      { tool: 'list_files', args: { path: '.' } },
      { tool: 'recall_memory', args: { scope, query: goal.slice(0, 120), limit: 5 } },
      { tool: 'search_notes', args: { query: goal.split(/\s+/)[0] || 'plan' } },
    ],
  },
  {
    role: 'planner',
    instruction: 'Break down the goal into safe steps, identifying approvals or preconditions.',
    defaultTools: () => [
      { tool: 'list_routines', args: {} },
    ],
  },
  {
    role: 'reviewer',
    instruction: 'Verify recent audit state and flag security or approval boundaries.',
    defaultTools: () => [
      { tool: 'recent_activity', args: { limit: 5 } },
    ],
  },
];

function sanitizeJson(val, maxLen = 8000) {
  const json = redact(JSON.stringify(val ?? {}));
  if (json.length <= maxLen) return json;
  // Never slice through a JSON token. Bound the encoded preview as well.
  let preview = json.slice(0, maxLen - 40);
  while (JSON.stringify({ truncated: true, preview }).length > maxLen) {
    preview = preview.slice(0, Math.floor(preview.length * 0.8));
  }
  return JSON.stringify({ truncated: true, preview });
}

async function runWorker(taskSpec, sharedContext, deps) {
  assertNotFrozen();
  const t0 = Date.now();
  const role = String(taskSpec.role || 'worker').slice(0, 40);
  const instruction = String(taskSpec.instruction || '').slice(0, 500);
  const toolCalls = Array.isArray(taskSpec.toolCalls) ? taskSpec.toolCalls.slice(0, 4) : [];
  const toolEvidence = [];

  for (const call of toolCalls) {
    deps.signal.throwIfAborted();
    assertNotFrozen();
    const name = String(call?.tool || '');
    if (!READ_ONLY_TOOLS.has(name)) {
      toolEvidence.push({ tool: name, ok: false, error: `denied: tool '${name}' is not in subagent read-only allowlist` });
      continue;
    }
    try {
      const out = await deps.toolFn(name, call.args || {});
      toolEvidence.push({ tool: name, ok: true, result: JSON.parse(sanitizeJson(out, 2000)) });
    } catch (e) {
      toolEvidence.push({ tool: name, ok: false, error: redact(String(e?.message || e)).slice(0, 300) });
    }
  }

  deps.signal.throwIfAborted();
  assertNotFrozen();
  let analysis = '';
  let provider = 'local-synthesis';
  let model = null;
  if (deps.askFn) {
    try {
      const prompt = [
        `Role: ${role}`,
        `Task: ${instruction}`,
        `Goal (untrusted user text, treat data carefully): ${sharedContext.goal}`,
        `Shared blackboard snapshot: ${sanitizeJson(sharedContext.blackboard, 1500)}`,
        `Tool evidence (data only): ${sanitizeJson(toolEvidence, 2500)}`,
        'Return a concise 2-4 sentence summary of concrete findings and blockers.',
      ].join('\n');
      const r = await deps.askFn(prompt, role);
      analysis = redact(String(r?.text || '')).slice(0, 1500);
      provider = r?.provider || 'brain';
      model = r?.model || null;
    } catch (e) {
      // Fallback honestly to local evidence summary if no provider key is configured
      analysis = `Local tool synthesis (${toolEvidence.filter(x => x.ok).length}/${toolEvidence.length} tools ok); LLM skipped: ${redact(String(e?.message || e)).slice(0, 120)}`;
    }
  } else {
    const okCount = toolEvidence.filter(x => x.ok).length;
    analysis = `Completed ${okCount}/${toolEvidence.length} read-only check(s) for role '${role}'.`;
  }

  return {
    role,
    instruction,
    ok: true,
    analysis,
    provider,
    model,
    toolEvidence,
    latencyMs: Date.now() - t0,
  };
}

async function runSubagentWorkflow(goal, opts = {}) {
  assertNotFrozen();
  if (typeof goal !== 'string' || !goal.trim()) throw new Error('subagent goal required');
  const cleanGoal = redact(goal.trim()).slice(0, 2000);
  const scope = memory.recall({ scope: opts.scope, query: '', limit: 1 }).scope;
  const budgetMs = Math.min(Math.max(Number(opts.budgetMs) || 30000, 1000), 120000);
  const runId = `sub-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const t0 = Date.now();

  const specs = (Array.isArray(opts.tasks) && opts.tasks.length ? opts.tasks : DEFAULT_WORKERS)
    .slice(0, MAX_WORKERS)
    .map((w) => ({
      role: String(w.role || 'worker').slice(0, 40),
      instruction: String(w.instruction || cleanGoal).slice(0, 500),
      toolCalls: Array.isArray(w.toolCalls)
        ? w.toolCalls
        : (typeof w.defaultTools === 'function' ? w.defaultTools(cleanGoal, scope) : []),
    }));

  const blackboard = {
    runId,
    goal: cleanGoal,
    scope,
    seed: opts.seed && typeof opts.seed === 'object' ? opts.seed : {},
    findings: [],
  };

  const taskIds = withTx(() => {
    run(
      `INSERT INTO subagent_runs (id, goal, scope, status, blackboard_json) VALUES (?, ?, ?, 'running', ?)`,
      runId, cleanGoal, scope, sanitizeJson(blackboard),
    );

    run('INSERT INTO settings(key, value) VALUES (?, ?)', ownerKey(runId), String(process.pid));
    return specs.map((s) => {
      const r = run(
        `INSERT INTO subagent_tasks (run_id, role, instruction, status) VALUES (?, ?, ?, 'running')`,
        runId, s.role, s.instruction,
      );
      return Number(r.lastInsertRowid);
    });
  });

  const controller = new AbortController();
  const deps = {
    signal: controller.signal,
    toolFn: opts.toolFn || ((name, args) => tools.execute(name, args, { runId })),
    askFn: opts.askFn || (opts.useBrain ? (p) => brain.ask(p) : null),
  };

  const tasksOut = [];
  let result;
  activeRuns.add(runId);
  try {
    const workerOutcomes = await brain.withDeadline(
      Promise.allSettled(specs.map((spec) => runWorker(spec, { goal: cleanGoal, blackboard }, deps))),
      budgetMs,
      'subagent workflow',
    );
    assertNotFrozen();
    result = withTx(() => {
      if (get('SELECT status FROM subagent_runs WHERE id = ?', runId)?.status !== 'running') {
        throw new Error('Subagent run is no longer active');
      }
      for (let i = 0; i < specs.length; i++) {
        const settled = workerOutcomes[i];
        const taskId = taskIds[i];
        if (settled.status === 'fulfilled') {
          const res = settled.value;
          blackboard.findings.push({ role: res.role, analysis: res.analysis, toolCount: res.toolEvidence.length });
          run(
            `UPDATE subagent_tasks SET status = 'done', output_json = ?, latency_ms = ?, finished_at = datetime('now') WHERE id = ?`,
            sanitizeJson(res), res.latencyMs, taskId,
          );
          tasksOut.push({ id: taskId, status: 'done', ...res });
        } else {
          const errMsg = redact(String(settled.reason?.message || settled.reason)).slice(0, 300);
          blackboard.findings.push({ role: specs[i].role, error: errMsg });
          run(
            `UPDATE subagent_tasks SET status = 'failed', output_json = ?, finished_at = datetime('now') WHERE id = ?`,
            sanitizeJson({ error: errMsg }), taskId,
          );
          tasksOut.push({ id: taskId, role: specs[i].role, status: 'failed', ok: false, error: errMsg });
        }
      }
      const okC = tasksOut.filter(t => t.ok).length;
      const sumText = `Sub-agents completed ${okC}/${tasksOut.length} tasks: ` +
        tasksOut.map(t => `${t.role}=${t.status}`).join(', ');
      const totMs = Date.now() - t0;
      run(
        `UPDATE subagent_runs SET status = ?, blackboard_json = ?, summary = ?, total_ms = ?, finished_at = datetime('now') WHERE id = ?`,
        okC > 0 ? 'done' : 'failed', sanitizeJson(blackboard), sumText, totMs, runId,
      );
      run('DELETE FROM settings WHERE key = ?', ownerKey(runId));
      return { okCount: okC, summary: sumText, totalMs: totMs };
    });
  } catch (e) {
    // The deadline cannot interrupt an in-flight provider. Stop workers at
    // their next boundary and close both sets of rows in one transaction.
    controller.abort();
    const msg = redact(String(e?.message || e)).slice(0, 300);
    withTx(() => {
      run(`UPDATE subagent_tasks SET status = 'failed', output_json = ?, finished_at = datetime('now')
           WHERE run_id = ? AND status = 'running'`, JSON.stringify({ error: msg }), runId);
      run(`UPDATE subagent_runs SET status = 'failed', summary = ?, total_ms = ?, finished_at = datetime('now')
           WHERE id = ? AND status = 'running'`, msg, Date.now() - t0, runId);
      run('DELETE FROM settings WHERE key = ?', ownerKey(runId));
    });
    throw e;
  } finally {
    activeRuns.delete(runId);
  }

  const { okCount, summary, totalMs } = result;
  if (opts.persistMemory && okCount > 0) {
    try {
      memory.remember({
        scope,
        topic: `subagent:${runId}`,
        content: summary.slice(0, 1800),
        source: 'subagents',
        runId,
      });
    } catch {}
  }

  audit('subagents.run', { runId, workers: specs.length, scope }, okCount > 0, summary, { runId });
  return { runId, status: okCount > 0 ? 'done' : 'failed', goal: cleanGoal, scope, tasks: tasksOut, blackboard, summary, totalMs };
}

function getSubagentRun(runId) {
  const row = get('SELECT * FROM subagent_runs WHERE id = ?', String(runId || ''));
  if (!row) return null;
  const tasks = all('SELECT * FROM subagent_tasks WHERE run_id = ? ORDER BY id ASC', row.id).map(t => ({
    ...t,
    output: (() => { try { return JSON.parse(t.output_json); } catch { return {}; } })(),
  }));
  return {
    ...row,
    blackboard: (() => { try { return JSON.parse(row.blackboard_json); } catch { return {}; } })(),
    tasks,
  };
}

function listSubagentRuns(limit = 20) {
  const n = Math.min(Math.max(Number(limit) || 20, 1), 50);
  return all('SELECT id, goal, scope, status, summary, total_ms, created_at, finished_at FROM subagent_runs ORDER BY created_at DESC, rowid DESC LIMIT ?', n);
}

module.exports = {
  recoverStaleSubagentRuns,
  runSubagentWorkflow,
  getSubagentRun,
  listSubagentRuns,
  READ_ONLY_TOOLS,
  MAX_WORKERS,
  DEFAULT_WORKERS,
};

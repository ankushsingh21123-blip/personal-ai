// Reproducible local benchmark suite — runs against a throwaway SQLite DB
// and local loopback fixtures so every number is real and measured on this
// machine (never estimated, never extrapolated).
// Usage (from app/): npm run bench
'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'piplet-bench-'));
process.env.PIPLET_DB_PATH = path.join(tmpDir, 'bench.db');
process.env.WORKSPACE = path.resolve(__dirname, '..', '..');

const { db, all, run, stmtCache } = require('../db');
const memory = require('../memory');
const grounding = require('../grounding');
const { ComputerUse } = require('../computer-use');
const { BrowserSessionManager } = require('../browser-session');
const subagents = require('../subagents');
const desktop = require('../desktop');

function stats(samplesMs) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1)))];
  return {
    n: sorted.length,
    totalMs: Number(sum.toFixed(2)),
    meanMs: Number((sum / (sorted.length || 1)).toFixed(3)),
    p50Ms: Number(pct(0.5).toFixed(3)),
    p95Ms: Number(pct(0.95).toFixed(3)),
    maxMs: Number((sorted[sorted.length - 1] || 0).toFixed(3)),
  };
}

function hrMs(startNs) {
  return Number(process.hrtime.bigint() - startNs) / 1e6;
}

async function benchSqlite() {
  const writeSamples = [];
  db.exec('BEGIN IMMEDIATE');
  try {
    for (let i = 0; i < 200; i++) {
      const t0 = process.hrtime.bigint();
      run(`INSERT INTO outbox (kind, payload, status) VALUES (?, ?, ?)`, 'notify', JSON.stringify({ i }), i % 3 === 0 ? 'done' : 'pending');
      writeSamples.push(hrMs(t0));
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    throw e;
  }
  const readSamples = [];
  for (let i = 0; i < 1000; i++) {
    const t0 = process.hrtime.bigint();
    all(`SELECT id, kind, status FROM outbox WHERE status = 'pending' ORDER BY next_retry_at ASC LIMIT 20`);
    readSamples.push(hrMs(t0));
  }
  return { writes: stats(writeSamples), indexedReads: stats(readSamples), stmtCacheSize: stmtCache.size };
}

function benchMemory() {
  const insertSamples = [];
  for (let i = 0; i < 120; i++) {
    const t0 = process.hrtime.bigint();
    memory.remember({
      scope: 'bench',
      topic: `topic-${i}`,
      content: `Piplet local workspace milestone #${i}: Playwright browser grounding and Windows UIA automation notes.`,
      source: 'benchmark',
    });
    insertSamples.push(hrMs(t0));
  }
  const exactSamples = [];
  const fuzzySamples = [];
  for (let i = 0; i < 50; i++) {
    const t1 = process.hrtime.bigint();
    memory.recall({ scope: 'bench', query: 'Playwright browser grounding', limit: 5 });
    exactSamples.push(hrMs(t1));

    const t2 = process.hrtime.bigint();
    memory.recall({ scope: 'bench', query: 'automaton windws groundng', limit: 5 });
    fuzzySamples.push(hrMs(t2));
  }
  return { writes: stats(insertSamples), exactRecall: stats(exactSamples), fuzzyHybridRecall: stats(fuzzySamples) };
}

function benchGrounding() {
  const entries = Array.from({ length: 40 }, (_, i) => ({
    role: 'button',
    name: i === 27 ? 'Submit Application' : `Action Button ${i}`,
    selector: `#btn-${i}`,
    rect: { x: 20, y: 20 + i * 18, width: 140, height: 24 },
    centerNorm: { x: 90 / 1280, y: (32 + i * 18) / 800 },
  }));
  const matchSamples = [];
  const f1RejectSamples = [];
  for (let i = 0; i < 1000; i++) {
    const t1 = process.hrtime.bigint();
    grounding.groundFromSnapshot("click 'Submit Application'", entries, { width: 1280, height: 800 });
    matchSamples.push(hrMs(t1));

    const t2 = process.hrtime.bigint();
    try { grounding.groundFromSnapshot('click the button', entries, { width: 1280, height: 800 }); } catch {}
    f1RejectSamples.push(hrMs(t2));
  }
  return { domMatch: stats(matchSamples), f1RoleOnlyReject: stats(f1RejectSamples) };
}

async function benchBrowserE2E() {
  const PAGE = `<!doctype html><html><body><h1>Bench</h1><p id="s">ready</p><button id="go" onclick="document.getElementById('s').textContent='clicked'">Run Step</button></body></html>`;
  const srv = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(PAGE); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}/`;
  const profileDir = path.join(tmpDir, 'pw-profile');
  const mgr = new BrowserSessionManager({ approvalLookup: () => null });
  const cu = new ComputerUse({ manager: mgr, approvalLookup: () => null, auditFn: () => {} });
  try {
    const tNav = process.hrtime.bigint();
    await cu.act({ action: 'navigate', url, session: 'bench', allowLoopback: true, userDataDir: profileDir });
    const navMs = hrMs(tNav);

    const tDry = process.hrtime.bigint();
    await cu.act({ action: 'grounded_click', task: "click 'Run Step'", session: 'bench', preferDom: true, dryRun: true });
    const dryRunMs = hrMs(tDry);

    const tClick = process.hrtime.bigint();
    const res = await cu.act({
      action: 'grounded_click', task: "click 'Run Step'", session: 'bench', preferDom: true,
      expect: [{ type: 'text_present', text: 'clicked' }],
    });
    const groundedClickMs = hrMs(tClick);
    return { ok: !!res.ok, grounder: res.grounder, navMs: Number(navMs.toFixed(2)), dryRunMs: Number(dryRunMs.toFixed(2)), groundedClickMs: Number(groundedClickMs.toFixed(2)) };
  } catch (e) {
    return { ok: false, error: String(e.message).slice(0, 200) };
  } finally {
    await cu.closeAll().catch(() => {});
    await new Promise(r => srv.close(r));
  }
}

async function benchMcpStdio() {
  const t0 = process.hrtime.bigint();
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'mcp-server.js')], {
    cwd: path.join(__dirname, '..'),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const replies = [];
  let buf = '';
  proc.stdout.on('data', (c) => {
    buf += c.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) replies.push(JSON.parse(line));
    }
  });
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'computer_use_dry_run', arguments: { action: { action: 'click', selector: '#go' } } } }) + '\n');
  proc.stdin.end();
  await new Promise(r => proc.on('close', r));
  return { roundTripMs: Number(hrMs(t0).toFixed(2)), responses: replies.length, toolsExposed: replies[1]?.result?.tools?.length || 0 };
}

async function benchSubagents() {
  const t0 = process.hrtime.bigint();
  const out = await subagents.runSubagentWorkflow('Inspect workspace layout and recall recent grounding facts', {
    scope: 'bench',
    useBrain: false,
  });
  return { status: out.status, workers: out.tasks.length, totalMs: Number(hrMs(t0).toFixed(2)) };
}

async function benchLiveDesktopUia() {
  let token = process.env.ANKU_TOKEN || '';
  if (!token) {
    try {
      const envPath = path.join(__dirname, '..', '.env.local');
      const m = fs.readFileSync(envPath, 'utf8').match(/ANKU_TOKEN=(\S+)/);
      token = m ? m[1] : '';
    } catch {}
  }
  const client = new desktop.DesktopAgentClient({ token });
  const up = await client.status();
  if (!up) return { available: false, reason: 'desktop-agent.js not listening on 127.0.0.1:3101' };
  const t0 = process.hrtime.bigint();
  try {
    const uia = await client.uiaSnapshot();
    return { available: true, window: uia.window || '', elements: (uia.entries || []).length, uiaMs: Number(hrMs(t0).toFixed(2)) };
  } catch (e) {
    return { available: true, ok: false, error: String(e.message).slice(0, 200) };
  }
}

async function main() {
  const report = {
    measuredAt: new Date().toISOString(),
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    cpus: os.cpus().length,
    sqlite: await benchSqlite(),
    memoryHybrid: benchMemory(),
    grounding: benchGrounding(),
    browserE2E: await benchBrowserE2E(),
    mcpStdio: await benchMcpStdio(),
    subagents: await benchSubagents(),
    windowsUiaLive: await benchLiveDesktopUia(),
  };
  console.log(JSON.stringify(report, null, 2));
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => {
    try { db.close(); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

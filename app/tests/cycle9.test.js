// Cycle 9 tests: safe freefall-inspired computer-use dry-run preview,
// stdio MCP server wrapper, benign parallel multi-model comparison, and
// browser push-to-talk voice input + compare UI wiring.
'use strict';
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { ComputerUse } = require('../computer-use');
const { createMcpHandler, MCP_TOOLS } = require('../mcp-server');
const brain = require('../brain');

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

const ENTRIES = [
  { role: 'button', name: 'Press me', selector: '#go', rect: { x: 10, y: 20, width: 100, height: 30 }, centerNorm: { x: 60 / 1280, y: 35 / 800 } },
  { role: 'button', name: 'Cancel', selector: '#cancel', rect: { x: 120, y: 20, width: 80, height: 30 }, centerNorm: { x: 160 / 1280, y: 35 / 800 } },
];

// --- dryRun preview & gate enforcement --------------------------------------
test('cycle9: ComputerUse.dryRun previews grounded_click and still enforces F-1 floor', async () => {
  let acted = false;
  const fakeMgr = { get: () => { acted = true; throw new Error('must not launch browser'); }, list: () => [] };
  const c = new ComputerUse({ manager: fakeMgr, approvalLookup: () => null, auditFn: () => {} });

  const preview = await c.dryRun({ action: 'grounded_click', task: "click 'Press me'", snapshotEntries: ENTRIES, viewport: { width: 1280, height: 800 } });
  assert.equal(preview.ok, true);
  assert.equal(preview.dryRun, true);
  assert.equal(preview.wouldAct.grounder, 'dom-geometry');
  assert.equal(preview.wouldAct.matched.selector, '#go');
  assert.equal(acted, false);

  await assert.rejects(
    () => c.dryRun({ action: 'grounded_click', task: 'click the button', snapshotEntries: ENTRIES }),
    /cannot_see/
  );
});

test('cycle9: ComputerUse.act({ dryRun: true }) and runFlow({ dryRun: true }) enforce URL and approval gates without executing', async () => {
  let launched = false;
  const fakeMgr = { get: () => { launched = true; throw new Error('must not launch'); }, list: () => [] };
  const c = new ComputerUse({
    manager: fakeMgr,
    approvalLookup: (id) => (Number(id) === 9 ? { status: 'approved' } : null),
    auditFn: () => {},
  });

  const okAct = await c.act({ action: 'click', selector: '#go', dryRun: true });
  assert.equal(okAct.ok, true);
  assert.equal(okAct.dryRun, true);
  assert.equal(okAct.wouldAct.selector, '#go');

  await assert.rejects(() => c.act({ action: 'navigate', url: 'http://127.0.0.1:3100/', dryRun: true }), /denied|https/i);
  await assert.rejects(() => c.act({ action: 'submit', selector: '#send', approvalId: 999, dryRun: true }), /denied/);

  const flow = await c.runFlow([
    { action: 'navigate', url: 'https://example.com' },
    { action: 'click', selector: '#go' },
    { action: 'submit', selector: '#send', approvalId: 9 },
  ], { dryRun: true });
  assert.equal(flow.done, true);
  assert.equal(flow.dryRun, true);
  assert.equal(flow.steps.length, 3);
  assert.equal(launched, false);
});

// --- stdio MCP server wrapper -----------------------------------------------
test('cycle9: MCP handler handles initialize, tools/list, dryRun, and refuses allowLoopback / unapproved destructive acts', async () => {
  const seenCalls = [];
  let frozen = false;
  const fakeCu = {
    status: () => ({ browser: { available: true }, desktop: { platform: 'win32' }, sessions: [] }),
    dryRun: async (a) => { seenCalls.push({ kind: 'dryRun', a }); return { ok: true, dryRun: true, wouldAct: a }; },
    act: async (a) => { seenCalls.push({ kind: 'act', a }); return { ok: true, ...a }; },
  };
  const fakeDesktop = {
    status: async () => true,
    act: async (a) => ({ ok: true, acted: a }),
    screenshot: async () => ({ imageBase64: 'abc' }),
  };
  const handle = createMcpHandler({
    computerUse: fakeCu,
    desktopClient: fakeDesktop,
    assertNotFrozen: () => { if (frozen) throw new Error('frozen: agent stopped'); },
    validateDesktopAction: (a, opts) => {
      if (a.destructive && Number(opts?.approvalId) !== 5) throw new Error('denied: destructive action needs approval');
      return a;
    },
    auditFn: () => {},
  });

  const init = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  assert.equal(init.result.serverInfo.name, 'personal-ai-mcp');

  const list = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(list.result.tools.map(t => t.name), MCP_TOOLS.map(t => t.name));

  // allowLoopback: true supplied by a caller MUST be forced off
  const dry = await handle({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'computer_use_dry_run', arguments: { action: { action: 'click', selector: '#go', allowLoopback: true } } },
  });
  assert.equal(dry.result.isError, false);
  assert.equal(seenCalls[0].a.allowLoopback, false);

  // destructive desktop action without approval fails closed
  const deniedDesktop = await handle({
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'desktop_agent_act', arguments: { action: { action: 'click', x: 0.5, y: 0.5, destructive: true }, dryRun: true } },
  });
  assert.equal(deniedDesktop.result.isError, true);
  assert.match(deniedDesktop.result.content[0].text, /denied/);

  // freeze blocks tool execution
  frozen = true;
  const blocked = await handle({
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'computer_use_act', arguments: { action: { action: 'click', selector: '#go' } } },
  });
  assert.equal(blocked.result.isError, true);
  assert.match(blocked.result.content[0].text, /frozen/);
});

test('cycle9: mcp-server.js responds cleanly over real stdio JSON-RPC', async () => {
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'mcp-server.js')], {
    cwd: path.join(__dirname, '..'),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const lines = [];
  let buf = '';
  proc.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) lines.push(JSON.parse(line));
    }
  });
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
  proc.stdin.end();
  await new Promise((resolve) => proc.on('close', resolve));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].result.serverInfo.name, 'personal-ai-mcp');
  assert.equal(lines[1].result.tools.length, MCP_TOOLS.length);
});

// --- benign multi-model parallel comparison ---------------------------------
test('cycle9: brain.compareProviders runs configured providers in parallel, isolates failures, and redacts secrets', async () => {
  const fakeKey = 'AIzaSy' + 'DummySecretKeyValue1234567890';
  const out = await brain.compareProviders('Summarise the plan', ['gemini', 'ollama', 'groq', 'unknown-xyz'], {
    chatFn: async (name) => {
      if (name === 'ollama') throw new Error(`failed with key ${fakeKey}`);
      return { provider: name, model: `${name}-m1`, text: `Reply from ${name}`, usage: { prompt: 5, completion: 4, total: 9, estimated: false } };
    },
  });
  assert.equal(out.results.length, 3);
  assert.equal(out.results[0].provider, 'gemini-direct');
  assert.equal(out.results[0].ok, true);
  assert.equal(out.results[0].text, 'Reply from gemini-direct');
  assert.equal(out.results[1].provider, 'ollama');
  assert.equal(out.results[1].ok, false);
  assert.ok(!out.results[1].error.includes(fakeKey), 'secret-shaped error must be redacted');
  assert.equal(out.results[2].provider, 'groq');
  assert.equal(out.results[2].ok, true);

  await assert.rejects(() => brain.compareProviders('', ['ollama']), /prompt required/);
  await assert.rejects(() => brain.compareProviders('hello', ['not-a-provider']), /no valid/);
});

// --- live server routes (when test server is running) -----------------------
test('cycle9: live server /api/computer-use/dry-run and /api/brain/compare enforce auth, loopback, and validation', async (t) => {
  let healthy = false;
  try {
    const h = await fetch(BASE + '/api/health', { signal: AbortSignal.timeout(1500) });
    healthy = h.ok;
  } catch {}
  if (!healthy || !TOKEN) return t.skip('live server on 3100 not running in standalone unit run');

  const dryOk = await api('/api/computer-use/dry-run', {
    method: 'POST',
    body: JSON.stringify({ action: 'click', selector: '#go', allowLoopback: true }),
  });
  assert.equal(dryOk.status, 200);
  assert.equal(dryOk.body.dryRun, true);
  assert.equal(dryOk.body.wouldAct.selector, '#go');

  const dryDenied = await api('/api/computer-use/dry-run', {
    method: 'POST',
    body: JSON.stringify({ action: 'navigate', url: 'http://127.0.0.1:3100/', allowLoopback: true }),
  });
  assert.equal(dryDenied.status, 403);

  const flowDry = await api('/api/computer-use/flow', {
    method: 'POST',
    body: JSON.stringify({ dryRun: true, steps: [{ action: 'navigate', url: 'https://example.com' }, { action: 'click', selector: '#go' }] }),
  });
  assert.equal(flowDry.status, 200);
  assert.equal(flowDry.body.dryRun, true);
  assert.equal(flowDry.body.steps.length, 2);

  const unauthCompare = await fetch(BASE + '/api/brain/compare', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: 'hi' }),
  });
  assert.equal(unauthCompare.status, 401);

  const badCompare = await api('/api/brain/compare', { method: 'POST', body: JSON.stringify({ prompt: '' }) });
  assert.equal(badCompare.status, 400);
});

// --- frontend voice + compare UI & i18n parity ------------------------------
test('cycle9: frontend has voice push-to-talk, compare section, no inline styles, and i18n parity', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const { STRINGS } = require('../public/i18n');

  assert.ok(html.includes('id="voice-btn"'));
  assert.ok(html.includes('id="compare-form"'));
  assert.ok(appJs.includes('SpeechRecognition'));
  assert.ok(appJs.includes('/api/brain/compare'));
  assert.ok(!appJs.includes('style="'), 'no inline style attributes allowed (CSP)');

  const newKeys = ['voice_btn', 'voice_stop', 'voice_listening', 'voice_unsupported', 'compare_title', 'compare_hint', 'compare_ph', 'compare_submit', 'compare_running'];
  for (const lang of ['en', 'hi', 'te']) {
    for (const k of newKeys) {
      assert.ok(typeof STRINGS[lang][k] === 'string' && STRINGS[lang][k].length > 0, `${lang}.${k} missing`);
    }
  }
});

// Cycle 11 tests: dynamic Ollama env reload (M-20), deny-first stdio MCP
// client (personal-ai + rea CLI when installed), approval gates on mutating
// external MCP tools, and live /api/mcp/* routes.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const brain = require('../brain');
const mcpClient = require('../mcp-client');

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

test('cycle11: M-20 brain reads OLLAMA_MODEL, OLLAMA_NUM_CTX, OLLAMA_HOST dynamically at call time', () => {
  const saved = { model: process.env.OLLAMA_MODEL, ctx: process.env.OLLAMA_NUM_CTX, host: process.env.OLLAMA_HOST };
  try {
    process.env.OLLAMA_MODEL = 'qwen3.5:4b';
    process.env.OLLAMA_NUM_CTX = '32768';
    process.env.OLLAMA_HOST = 'http://127.0.0.1:11434/';
    assert.equal(brain.ollamaModel(), 'qwen3.5:4b');
    assert.equal(brain.ollamaNumCtx(), 32768);
    assert.equal(brain.ollamaHost(), 'http://127.0.0.1:11434');
  } finally {
    if (saved.model === undefined) delete process.env.OLLAMA_MODEL; else process.env.OLLAMA_MODEL = saved.model;
    if (saved.ctx === undefined) delete process.env.OLLAMA_NUM_CTX; else process.env.OLLAMA_NUM_CTX = saved.ctx;
    if (saved.host === undefined) delete process.env.OLLAMA_HOST; else process.env.OLLAMA_HOST = saved.host;
  }
});

test('cycle11: mcpClient lists allowlisted servers, speaks real stdio JSON-RPC to personal-ai, and gates mutating tools', async () => {
  const servers = mcpClient.listMcpServers();
  assert.ok(servers.some(s => s.name === 'personal-ai' && s.available));
  assert.ok(servers.some(s => s.name === 'rea'));

  const listed = await mcpClient.listRemoteTools('personal-ai');
  assert.ok(listed.count >= 7);
  assert.ok(listed.tools.some(t => t.name === 'computer_use_dry_run' && t.mutating === false));
  assert.ok(listed.tools.some(t => t.name === 'computer_use_act' && t.mutating === true));

  const dry = await mcpClient.callRemoteTool('personal-ai', 'computer_use_dry_run', {
    action: { action: 'click', selector: '#go' },
  });
  assert.equal(dry.ok, true);
  assert.match(dry.text, /"dryRun":true/);

  await assert.rejects(
    () => mcpClient.callRemoteTool('personal-ai', 'computer_use_act', { action: { action: 'click', selector: '#go' } }),
    /denied: mutating MCP tool/
  );
  await assert.rejects(
    () => mcpClient.callRemoteTool('unknown-server', 'x', {}),
    /unknown MCP server/
  );
});

test('cycle11: mcpClient connects to installed rea MCP server if available', async () => {
  const reaInfo = mcpClient.listMcpServers().find(s => s.name === 'rea');
  assert.ok(reaInfo, 'rea entry must exist in allowlisted MCP servers');
  if (!reaInfo.available) {
    assert.match(reaInfo.reason || '', /not found/);
    return;
  }
  const listed = await mcpClient.listRemoteTools('rea', { timeoutMs: 25000 });
  assert.ok(listed.count > 20, `expected rea to expose tools, got ${listed.count}`);
  assert.ok(listed.tools.some(t => t.name === 'open_binary' && t.mutating === true));
  assert.ok(listed.tools.some(t => t.name === 'search_guidance' && t.mutating === false));

  const guidance = await mcpClient.callRemoteTool('rea', 'search_guidance', { query: 'javascript' }, { timeoutMs: 25000 });
  assert.equal(guidance.ok, true);
  assert.ok(guidance.text.length > 0);
});

test('cycle11: live /api/mcp/* routes enforce auth, server allowlist, and approval gates', async () => {
  const unauth = await fetch(BASE + '/api/mcp/servers');
  assert.equal(unauth.status, 401);

  const srv = await api('/api/mcp/servers');
  assert.equal(srv.status, 200);
  assert.ok(srv.body.servers.some(s => s.name === 'personal-ai'));

  const toolsRes = await api('/api/mcp/tools?server=personal-ai');
  assert.equal(toolsRes.status, 200);
  assert.ok(toolsRes.body.count >= 7);

  const deniedCall = await api('/api/mcp/call', {
    method: 'POST',
    body: JSON.stringify({ server: 'personal-ai', tool: 'computer_use_act', args: { action: { action: 'click', selector: '#go' } } }),
  });
  assert.equal(deniedCall.status, 403);

  const unlisted = await api('/api/mcp/call', {
    method: 'POST',
    body: JSON.stringify({ server: 'rea', tool: 'unlisted_fixture', approvalId: 1 }),
  });
  assert.equal(unlisted.status, 403);

  const okCall = await api('/api/mcp/call', {
    method: 'POST',
    body: JSON.stringify({ server: 'personal-ai', tool: 'computer_use_dry_run', args: { action: { action: 'click', selector: '#go' } } }),
  });
  assert.equal(okCall.status, 200);
  assert.equal(okCall.body.ok, true);
});

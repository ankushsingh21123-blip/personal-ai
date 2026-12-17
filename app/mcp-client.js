// MCP stdio client — connects personal-ai to allowlisted local stdio MCP
// servers (such as personal-ai's own mcp-server.js and the installed `rea`
// package via rea.mjs --mcp) under strict deny-first gates.
//
// Security (Audit Gap #8 closure):
//   - Allowlisted servers only (MCP_SERVERS), spawned with shell: false.
//   - Enforces assertNotFrozen() on every listing/call.
//   - Mutating/actuating/execution MCP tools require an approved approvalId
//     in SQLite (`approvals`), never executing silently.
//   - Outputs are secret-redacted (secrets.redact) and length-capped, and
//     every invocation is audit-logged.
'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { assertNotFrozen } = require('./freeze');
const { redact } = require('./secrets');
const { audit, WORKSPACE } = require('./tools');

function resolveReaEntry() {
  const candidates = [
    process.env.REA_MJS_PATH,
    path.join(path.dirname(process.execPath), 'node_modules', 'rea-agents', 'scripts', 'rea.mjs'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'nodejs-26', 'node_modules', 'rea-agents', 'scripts', 'rea.mjs'),
  ].filter(Boolean);
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch {}
  }
  return null;
}

function defaultServers() {
  const reaEntry = resolveReaEntry();
  return {
    'personal-ai': {
      description: 'Piplet built-in computer-use, desktop-agent, and sub-agent MCP server',
      available: true,
      command: process.execPath,
      args: [path.join(__dirname, 'mcp-server.js')],
    },
    rea: {
      description: 'Reverse Engineer Anything (rea-agents) binary/package analysis MCP server',
      available: !!reaEntry,
      command: reaEntry ? process.execPath : null,
      args: reaEntry ? [reaEntry, '--mcp'] : [],
      reason: reaEntry ? null : 'rea-agents CLI not found on this machine',
    },
  };
}

const MUTATING_TOOL_RE = /^(push|install|uninstall|start|stop|delete|write|edit|create|run|act|exec|instrument|capture|deploy|upload|set_|submit|close_|reset_|open_binary|desktop_agent_act|computer_use_act)/i;

function isMutatingTool(name) {
  return MUTATING_TOOL_RE.test(String(name || '').trim());
}

function defaultApprovalLookup(id) {
  try {
    const { get } = require('./db');
    return get('SELECT status FROM approvals WHERE id = ?', Number(id)) || null;
  } catch {
    return null;
  }
}

async function runStdioSession(serverSpec, requests, timeoutMs = 20000) {
  if (!serverSpec || !serverSpec.available || !serverSpec.command) {
    throw new Error(serverSpec?.reason || 'MCP server unavailable');
  }
  const ms = Math.min(Math.max(Number(timeoutMs) || 20000, 1000), 60000);
  return await new Promise((resolve, reject) => {
    const proc = spawn(serverSpec.command, serverSpec.args || [], {
      cwd: WORKSPACE,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    });
    const responses = new Map();
    let buf = '';
    let stderrBuf = '';
    let settled = false;
    const expectedIds = requests.filter(r => r.id !== undefined).map(r => r.id);
    let sentFollowups = false;
    const initReq = requests[0];
    const followups = requests.slice(1);

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { proc.stdin.end(); } catch {}
      try { proc.kill(); } catch {}
      if (err) reject(err);
      else resolve(value);
    };

    const timer = setTimeout(() => {
      finish(new Error(`MCP server timed out after ${ms}ms${stderrBuf ? ': ' + redact(stderrBuf).slice(0, 200) : ''}`));
    }, ms);

    proc.on('error', (e) => finish(new Error(`MCP spawn failed: ${e.message}`)));
    proc.stderr.on('data', (d) => {
      if (stderrBuf.length < 1000) stderrBuf += d.toString('utf8');
    });
    proc.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined && msg.id !== null) responses.set(msg.id, msg);
          if (!sentFollowups && initReq && initReq.id !== undefined && responses.has(initReq.id)) {
            sentFollowups = true;
            for (const req of followups) proc.stdin.write(JSON.stringify(req) + '\n');
          }
          if (expectedIds.every(id => responses.has(id))) {
            finish(null, expectedIds.map(id => responses.get(id)));
          }
        } catch {
          // ignore non-JSON diagnostic lines on stdout
        }
      }
    });
    proc.on('close', (code) => {
      if (!settled) {
        if (expectedIds.every(id => responses.has(id))) {
          finish(null, expectedIds.map(id => responses.get(id)));
        } else {
          finish(new Error(`MCP server exited (${code}) before answering${stderrBuf ? ': ' + redact(stderrBuf).slice(0, 200) : ''}`));
        }
      }
    });

    if (initReq) proc.stdin.write(JSON.stringify(initReq) + '\n');
    else proc.stdin.end();
  });
}

function listMcpServers(opts = {}) {
  const servers = opts.servers || defaultServers();
  return Object.entries(servers).map(([name, s]) => ({
    name,
    description: s.description || '',
    available: !!s.available,
    reason: s.reason || null,
  }));
}

async function listRemoteTools(serverName, opts = {}) {
  assertNotFrozen();
  const servers = opts.servers || defaultServers();
  const spec = servers[String(serverName || '')];
  if (!spec) throw new Error(`unknown MCP server: ${String(serverName)}`);
  const runner = opts.runner || runStdioSession;
  const replies = await runner(spec, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'personal-ai', version: '1.0.0' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
  ], opts.timeoutMs);
  const toolsMsg = replies.find(m => m && m.id === 2) || replies[1];
  if (toolsMsg?.error) throw new Error(redact(toolsMsg.error.message || 'tools/list failed'));
  const toolsList = Array.isArray(toolsMsg?.result?.tools) ? toolsMsg.result.tools : [];
  return {
    server: serverName,
    count: toolsList.length,
    tools: toolsList.map(t => ({
      name: String(t.name || ''),
      description: redact(String(t.description || '')).slice(0, 300),
      mutating: isMutatingTool(t.name),
    })),
  };
}

async function callRemoteTool(serverName, toolName, args = {}, opts = {}) {
  assertNotFrozen();
  const checkFreeze = opts.assertNotFrozen || assertNotFrozen;
  checkFreeze();
  if (typeof toolName !== 'string' || !/^[A-Za-z0-9_.:-]{1,100}$/.test(toolName)) {
    throw new Error('valid MCP tool name required');
  }
  const servers = opts.servers || defaultServers();
  const spec = servers[String(serverName || '')];
  if (!spec) throw new Error(`unknown MCP server: ${String(serverName)}`);

  const approvalLookup = opts.approvalLookup || defaultApprovalLookup;
  if (isMutatingTool(toolName)) {
    const id = Number(opts.approvalId);
    if (!Number.isInteger(id) || id < 1) {
      throw new Error(`denied: mutating MCP tool '${toolName}' needs an approved approvalId`);
    }
    const row = approvalLookup(id);
    if (!row || row.status !== 'approved') {
      throw new Error(`denied: approval ${id} not found or not approved for MCP tool '${toolName}'`);
    }
  }

  const logAudit = opts.auditFn || audit;
  const runner = opts.runner || runStdioSession;
  const t0 = Date.now();
  const replies = await runner(spec, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'personal-ai', version: '1.0.0' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: toolName, arguments: args && typeof args === 'object' ? args : {} } },
  ], opts.timeoutMs);

  const callMsg = replies.find(m => m && m.id === 2) || replies[1];
  if (callMsg?.error) {
    const errText = redact(String(callMsg.error.message || 'MCP call failed')).slice(0, 300);
    logAudit('mcp.client_call', { server: serverName, tool: toolName }, false, errText);
    throw new Error(errText);
  }
  const result = callMsg?.result || {};
  const isError = !!result.isError;
  const textParts = Array.isArray(result.content)
    ? result.content.map(c => (typeof c?.text === 'string' ? c.text : JSON.stringify(c))).join('\n')
    : JSON.stringify(result);
  const safeText = redact(textParts).slice(0, 16000);
  logAudit('mcp.client_call', { server: serverName, tool: toolName }, !isError, `mcp ${serverName}.${toolName} ok=${!isError}`);
  return {
    ok: !isError,
    server: serverName,
    tool: toolName,
    text: safeText,
    latencyMs: Date.now() - t0,
  };
}

module.exports = {
  listMcpServers,
  listRemoteTools,
  callRemoteTool,
  isMutatingTool,
  resolveReaEntry,
  defaultServers,
  runStdioSession,
};

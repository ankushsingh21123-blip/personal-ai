// MCP stdio server — exposes personal-ai's deny-first computer-use and
// Windows desktop-agent capabilities to MCP clients (Codex, Antigravity,
// Claude Code, Cursor) over JSON-RPC 2.0 stdin/stdout.
//
// Security (matches server.js / tools.js):
//   - Never widens permissions or skips approvals: every call enforces
//     assertNotFrozen(), allowLoopback: false, validateAction(), and
//     approvalLookup against SQLite.
//   - No dynamic code evaluation, no shell execution, no secret reads, no network listener.
// Usage (from app/): node mcp-server.js
'use strict';
const fs = require('fs');
const path = require('path');
const readline = require('readline');

// Load .env.local quietly so ANKU_TOKEN is available to DesktopAgentClient
// without ever logging or exposing token values.
function loadLocalEnv() {
  const envPath = path.join(__dirname, '.env.local');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)=(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
  }
}

const { assertNotFrozen } = require('./freeze');
const { getComputerUse } = require('./computer-use');
const desktop = require('./desktop');
const { audit } = require('./tools');
const subagents = require('./subagents');

const MCP_TOOLS = [
  {
    name: 'computer_use_status',
    description: 'Report browser and desktop computer-use capabilities plus active session summaries.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'computer_use_dry_run',
    description: 'Validate and preview a computer_use action (including grounded_click coordinates) without executing or mutating.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'object', description: 'computer_use action object (action, session, selector/task, etc.)' },
      },
      required: ['action'],
    },
  },
  {
    name: 'computer_use_act',
    description: 'Execute a single deny-first computer_use action (loopback disabled, password fields refused, submit/upload/download approval-gated).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'object', description: 'computer_use action object' },
      },
      required: ['action'],
    },
  },
  {
    name: 'desktop_agent_status',
    description: 'Check whether the local Windows desktop agent (127.0.0.1:3101) is running and reachable.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'desktop_agent_act',
    description: 'Validate and optionally dry-run or send one desktop action (click/type/key/scroll/screenshot/zoom) to desktop-agent.js.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'object', description: 'Desktop action ({ action, x, y, text, key, destructive, ... })' },
        approvalId: { type: 'integer', description: 'Required approved approval ID if destructive=true' },
        dryRun: { type: 'boolean', description: 'When true, validates the action and approval gate without actuating' },
      },
      required: ['action'],
    },
  },
  {
    name: 'subagent_orchestrate',
    description: 'Run bounded parallel read-only sub-agents (researcher, planner, reviewer) sharing a SQLite blackboard.',
    inputSchema: {
      type: 'object',
      properties: {
        goal: { type: 'string', description: 'Goal for the sub-agent workflow' },
        scope: { type: 'string', description: 'Optional memory scope' },
        useBrain: { type: 'boolean', description: 'Whether workers should ask the configured LLM chain' },
      },
      required: ['goal'],
    },
  },
  {
    name: 'subagent_status',
    description: 'List recent sub-agent workflow runs or fetch one run with its shared blackboard.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Optional specific runId to inspect' },
      },
    },
  },
];

function jsonRpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message: String(message || 'error') } };
}

function createMcpHandler(deps = {}) {
  const cu = deps.computerUse || getComputerUse();
  const desktopClient = deps.desktopClient || new desktop.DesktopAgentClient({});
  const checkFreeze = deps.assertNotFrozen || assertNotFrozen;
  const validateDesktop = deps.validateDesktopAction || desktop.validateAction;
  const logAudit = deps.auditFn || audit;

  async function callTool(name, rawArgs = {}) {
    const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
    if (name === 'computer_use_status') {
      return {
        computer_use: cu.status(),
        desktop_agent: { ...desktop.capability(), reachable: await desktopClient.status() },
      };
    }
    if (name === 'computer_use_dry_run') {
      checkFreeze();
      const action = args.action && typeof args.action === 'object' ? args.action : args;
      return await cu.dryRun({ ...action, allowLoopback: false });
    }
    if (name === 'computer_use_act') {
      checkFreeze();
      const action = args.action && typeof args.action === 'object' ? args.action : args;
      return await cu.act({ ...action, allowLoopback: false });
    }
    if (name === 'desktop_agent_status') {
      return { ...desktop.capability(), reachable: await desktopClient.status() };
    }
    if (name === 'desktop_agent_act') {
      checkFreeze();
      const action = args.action;
      const validated = validateDesktop(action, { approvalId: args.approvalId });
      if (args.dryRun) {
        logAudit('mcp.desktop_dry_run', { action: validated.action }, true, `mcp dry_run ${validated.action}`);
        return { ok: true, dryRun: true, wouldAct: validated };
      }
      if (validated.action === 'screenshot') {
        const shot = await desktopClient.screenshot();
        logAudit('mcp.desktop_screenshot', {}, true, 'mcp desktop screenshot ok');
        return { ok: true, ...shot };
      }
      const res = await desktopClient.act(action, { approvalId: args.approvalId });
      logAudit('mcp.desktop_act', { action: validated.action }, true, `mcp desktop ${validated.action} ok`);
      return { ok: true, ...res };
    }
    if (name === 'subagent_orchestrate') {
      checkFreeze();
      const orch = deps.subagents || subagents;
      return await orch.runSubagentWorkflow(args.goal, { scope: args.scope, useBrain: !!args.useBrain });
    }
    if (name === 'subagent_status') {
      const orch = deps.subagents || subagents;
      if (args.runId) {
        const runRow = orch.getSubagentRun(args.runId);
        if (!runRow) throw new Error('subagent run not found');
        return { ok: true, run: runRow };
      }
      return { ok: true, runs: orch.listSubagentRuns(20) };
    }
    throw new Error(`unknown MCP tool: ${name}`);
  }

  return async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return jsonRpcError(msg?.id, -32600, 'Invalid JSON-RPC 2.0 request');
    }
    const { id, method, params } = msg;
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return null; // notification — no response
    }
    if (method === 'initialize') {
      const protocolVersion = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05';
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'personal-ai-mcp', version: '1.0.0' },
        },
      };
    }
    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
    }
    if (method === 'tools/call') {
      const toolName = params?.name;
      if (typeof toolName !== 'string' || !toolName) {
        return jsonRpcError(id, -32602, 'tools/call requires params.name');
      }
      try {
        const out = await callTool(toolName, params?.arguments || {});
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(out) }], isError: false },
        };
      } catch (e) {
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: String(e?.message || e) }) }], isError: true },
        };
      }
    }
    if (id === undefined) return null;
    return jsonRpcError(id, -32601, `Method not found: ${method}`);
  };
}

function startStdioServer() {
  loadLocalEnv();
  const handle = createMcpHandler();
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try { parsed = JSON.parse(trimmed); }
    catch { process.stdout.write(JSON.stringify(jsonRpcError(null, -32700, 'Parse error')) + '\n'); return; }
    const reply = await handle(parsed);
    if (reply) process.stdout.write(JSON.stringify(reply) + '\n');
  });
}

if (require.main === module) startStdioServer();

module.exports = { createMcpHandler, MCP_TOOLS, startStdioServer, loadLocalEnv };

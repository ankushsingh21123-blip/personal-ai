// Launch a loopback-only API instance, then run the worker and UI checks.
'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const os = require('node:os');

async function main() {
  process.chdir(path.join(__dirname, '..'));
  if (fs.existsSync('.env.local')) throw Error('Run this check in a clean checkout without .env.local');
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'piplet-check-'));
  Object.assign(process.env, { HOST: '127.0.0.1', PORT: '0', DISABLE_SCHEDULER: '1', TELEGRAM_ENABLED: 'no',
    // Several page reloads and API suites share one loopback IP.
    RATE_LIMIT_PER_MIN: '300',
    WORKSPACE: workspace, PIPLET_DB_PATH: ':memory:', ANKU_TOKEN: randomUUID() });
  const { server } = require('../server');
  try {
    await once(server, 'listening');
    process.env.PORT = String(server.address().port);
    process.env.PIPLET_WORKER_FIXTURE = '1';
    const tests = ['cycle9.test.js', 'cycle10.test.js', 'cycle11.test.js',
      'subagent-lifecycle.test.js', 'subagent-ui.spec.cjs'];
    const runner = spawn(process.execPath, ['--test', '--test-concurrency=1',
      ...tests.map(name => path.join('tests', name))], { stdio: 'inherit' });
    const [code] = await once(runner, 'exit');
    process.exitCode = code ?? 1;
  } finally {
    server.close();
    if (!fs.readdirSync(workspace).length) fs.rmdirSync(workspace);
  }
}
main().catch(err => { console.error(err); process.exitCode = 1; });

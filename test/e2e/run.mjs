// End-to-end test runner.
//
// Starts a mock of Cloudflare's Realtime API and three local Worker
// runtimes (wrangler dev) with different settings, then runs the server
// protocol tests and the browser tests (Playwright + Chrome).
//
//   node test/e2e/run.mjs            all tests
//   node test/e2e/run.mjs server     protocol tests only
//   node test/e2e/run.mjs browser    browser tests only

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockCf } from './mock-cf.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MOCK_PORT = 8799;
const only = process.argv[2] || 'all';

const servers = {
  main: { port: 8787, vars: {} },
  cf: {
    port: 8788,
    vars: {
      TURN_KEY_ID: 'turnkey',
      TURN_KEY_API_TOKEN: 'turntoken',
      SFU_APP_ID: 'app',
      SFU_APP_TOKEN: 'apptoken',
      CF_RTC_BASE: `http://127.0.0.1:${MOCK_PORT}/v1`,
      ACCESS_CODE: 'letmein',
      MAX_STUDENTS: '2',
    },
  },
  short: { port: 8789, vars: { PAIRING_TTL_SECONDS: '3', ROOMS_PER_10_MIN_PER_IP: '5' } },
};

const children = [];
const stateDir = mkdtempSync(path.join(tmpdir(), 'mirror-e2e-'));

function startWrangler(name, { port, vars }, inspectorPort) {
  const args = [
    'wrangler', 'dev',
    '--port', String(port),
    '--ip', '127.0.0.1',
    '--inspector-port', String(inspectorPort),
    '--persist-to', path.join(stateDir, name),
    '--show-interactive-dev-session=false',
    '--log-level', 'warn',
  ];
  for (const [k, v] of Object.entries(vars)) args.push('--var', `${k}:${v}`);
  // Its own process group, so cleanup can stop npx, wrangler and workerd
  // together (killing npx alone leaves the others holding the ports).
  const child = spawn('npx', args, {
    cwd: ROOT,
    detached: true,
    env: {
      ...process.env,
      WRANGLER_SEND_METRICS: 'false',
      CI: '1',
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  children.push(child);
  return { child, output: () => output };
}

async function portFree(port) {
  try {
    await fetch(`http://127.0.0.1:${port}/api/config`);
    return false;
  } catch {
    return true;
  }
}

async function waitReady(url, getOutput, timeoutMs = 60_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${url}/api/config`);
      if (res.ok) return;
    } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`server at ${url} did not start:\n${getOutput()}`);
}

function cleanup() {
  for (const c of children) {
    try { process.kill(-c.pid, 'SIGTERM'); } catch {
      try { c.kill('SIGTERM'); } catch { /* ignore */ }
    }
  }
  try { rmSync(stateDir, { recursive: true, force: true }); } catch { /* ignore */ }
}
process.on('exit', cleanup);
process.on('SIGINT', () => process.exit(130));

const results = [];
async function check(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ok    ${name}  (${Date.now() - t0} ms)`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.log(`  FAIL  ${name}\n        ${String(err?.stack || err).split('\n').slice(0, 6).join('\n        ')}`);
  }
}

async function main() {
  for (const cfg of Object.values(servers)) {
    if (!(await portFree(cfg.port))) {
      throw new Error(`Port ${cfg.port} is already serving something (a leftover test server?). Stop it and run again.`);
    }
  }
  const mock = await startMockCf(MOCK_PORT);
  let inspector = 9240;
  const started = [];
  for (const [name, cfg] of Object.entries(servers)) {
    cfg.url = `http://127.0.0.1:${cfg.port}`;
    started.push([cfg, startWrangler(name, cfg, inspector++)]);
  }
  for (const [cfg, w] of started) await waitReady(cfg.url, w.output);
  console.log('Servers ready.');

  if (only === 'all' || only === 'server') {
    console.log('\nServer protocol');
    await (await import('./server-cases.mjs')).default({ check, servers });
  }
  if (only === 'all' || only === 'browser') {
    console.log('\nBrowsers');
    await (await import('./browser-cases.mjs')).default({ check, servers, root: ROOT });
  }

  mock.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
  process.exitCode = failed.length ? 1 : 0;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
}).finally(() => {
  cleanup();
  setTimeout(() => process.exit(process.exitCode ?? 0), 500);
});

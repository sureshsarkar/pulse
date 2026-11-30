// Shared test helpers: an isolated MongoDB (in memory) + a real server process per suite.
// Run everything with `npm test` (Node >= 22). Tests never touch your real database.
const path = require('path');
const { spawn } = require('child_process');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { io } = require('socket.io-client');
const { mongo: mongodb } = require('mongoose');

const SERVER_DIR = path.resolve(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Collects named checks; prints failures + a summary; sets a non-zero exit code on failure. */
function createReporter(title) {
  const results = [];
  const cleanups = [];
  return {
    results,
    cleanups,
    check(name, cond, extra = '') { results.push([cond ? 'PASS' : 'FAIL', name, cond ? '' : String(extra)]); },
    onCleanup(fn) { cleanups.push(fn); },
    finish() {
      const failed = results.filter((r) => r[0] === 'FAIL');
      for (const [, name, extra] of failed) console.log(`FAIL  ${name}${extra ? `  -> ${extra}` : ''}`);
      console.log(`${title}: ${results.length - failed.length}/${results.length} checks passed`);
      process.exitCode = failed.length ? 1 : 0;
    },
  };
}

/** Runs an async suite, always cleans up, and exits the process (servers/sockets keep the loop alive otherwise). */
function runSuite(title, fn) {
  const t = createReporter(title);
  (async () => {
    try { await fn(t); } catch (e) { t.check('suite did not crash', false, e.stack || e.message); }
    for (const c of t.cleanups.reverse()) { try { await c(); } catch { /* best effort */ } }
    t.finish();
    process.exit(process.exitCode || 0);
  })();
}

/** Starts the real server (server.js) on `port` against an in-memory MongoDB. Pass `mongo` to share an instance. */
async function startStack({ port, db = 'test', env = {}, mongoArgs = [], mongo = null } = {}) {
  const ownMongo = !mongo;
  const m = mongo || (await MongoMemoryServer.create(mongoArgs.length ? { instance: { args: mongoArgs } } : {}));
  const proc = spawn(process.execPath, ['server.js'], {
    cwd: SERVER_DIR,
    env: { ...process.env, NODE_ENV: 'test', PORT: String(port), UPLOAD_DIR: path.join(require('os').tmpdir(), `pulse-test-uploads-${port}`), MONGODB_URI: m.getUri() + db, CLIENT_URL: 'http://localhost:5173', ...env },
    stdio: 'ignore',
  });
  const base = `http://localhost:${port}`;
  let up = false;
  for (let i = 0; i < 60 && !up; i++) { try { await fetch(`${base}/health`); up = true; } catch { await sleep(500); } }
  if (!up) { proc.kill(); if (ownMongo) await m.stop(); throw new Error(`server did not start on :${port}`); }
  const client = await mongodb.MongoClient.connect(m.getUri());
  return {
    base, port, mongo: m, proc, j: api(base), db: client.db(db),
    async stop() { proc.kill(); await client.close().catch(() => {}); if (ownMongo) await m.stop(); },
  };
}

/** Tiny JSON REST client: returns { status, data, headers }. */
function api(base) {
  return async (p, { method = 'GET', body, token, headers = {}, raw } = {}) => {
    const res = await fetch(base + p, {
      method,
      headers: { ...(raw ? {} : { 'content-type': 'application/json' }), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: raw || (body ? JSON.stringify(body) : undefined),
    });
    return { status: res.status, data: await res.json().catch(() => ({})), headers: res.headers };
  };
}

const once = (s, ev, ms = 3000) => new Promise((resolve) => { const t = setTimeout(() => resolve(null), ms); s.once(ev, (d) => { clearTimeout(t); resolve(d ?? true); }); });
const ack = (s, ev, payload) => new Promise((resolve) => { const t = setTimeout(() => resolve({ timeout: true }), 5000); s.emit(ev, payload, (x) => { clearTimeout(t); resolve(x); }); });

/** Registers a user (username = u_<name>, password 123456) and returns { token, user }. */
async function register(j, name, extra = {}) {
  const lower = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  const r = await j('/api/auth/register', { method: 'POST', body: { name, email: `${lower}@test.dev`, username: `u_${lower}`, password: '123456', ...extra } });
  if (r.status !== 201) throw new Error(`register ${name} failed: ${r.status} ${JSON.stringify(r.data)}`);
  return r.data;
}

/** Opens an authenticated socket and waits until it is connected. */
async function connect(base, token) {
  const s = io(base, { auth: { token }, transports: ['websocket'] });
  const ok = await once(s, 'connect', 8000);
  if (!ok) throw new Error('socket did not connect');
  return s;
}

module.exports = { SERVER_DIR, sleep, createReporter, runSuite, startStack, api, once, ack, register, connect, mongodb };

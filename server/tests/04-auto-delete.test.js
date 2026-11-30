// Auto-delete (TTL)
// Expired data is hidden at once and physically deleted by MongoDB; lifetime can be changed or disabled.
// Auto-delete (24h TTL) tests. A tiny TTL (7s) stands in for 24h. Two MongoDB instances:
//   M1: default TTL monitor (60s)  -> proves queries hide expired data immediately
//   M2: ttlMonitorSleepSecs=1      -> proves MongoDB physically deletes expired documents
const { MongoMemoryServer } = require('mongodb-memory-server');
const { MongoClient } = require('mongoose').mongo;
const { spawn } = require('child_process');
const { io } = require('socket.io-client');

const results = [];
const check = (name, cond, extra = '') => results.push([cond ? 'PASS' : 'FAIL', name, cond ? '' : extra]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const once = (s, ev, ms = 3000) => new Promise((res) => { const t = setTimeout(() => res(null), ms); s.once(ev, (d) => { clearTimeout(t); res(d ?? true); }); });
const ack = (s, ev, p) => new Promise((r) => { const t = setTimeout(() => r({ timeout: true }), 5000); s.emit(ev, p, (x) => { clearTimeout(t); r(x); }); });

function startServer(port, uri, ttlHours) {
  const proc = spawn('node', ['server.js'], { cwd: require('path').resolve(__dirname, '..'), env: { ...process.env, UPLOAD_DIR: require('os').tmpdir() + '/pulse-test-uploads-' + port, PORT: String(port), MONGODB_URI: uri, CLIENT_URL: 'http://localhost:5173', MESSAGE_TTL_HOURS: String(ttlHours) }, stdio: 'ignore' });
  return proc;
}
async function waitUp(base) { for (let i = 0; i < 40; i++) { try { await fetch(base + '/health'); return true; } catch { await sleep(500); } } return false; }
const api = (base) => async (path, { method = 'GET', body, token } = {}) => {
  const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})) };
};
const mkUser = (j, n) => j('/api/auth/register', { method: 'POST', body: { name: n, email: `${n.toLowerCase()}@x.com`, username: `u_${n.toLowerCase()}`, password: '123456' } }).then((r) => r.data);

async function scenario(base, uri, dbName, label) {
  const j = api(base);
  const A = await mkUser(j, 'Ann'); const B = await mkUser(j, 'Ben');
  const sA = io(base, { auth: { token: A.token } }); const sB = io(base, { auth: { token: B.token } });
  await Promise.all([once(sA, 'connect'), once(sB, 'connect')]);
  const m1 = (await ack(sA, 'send_message', { to: B.user._id, text: 'hello ben' })).message;
  await ack(sB, 'send_message', { to: A.user._id, text: 'hi ann', replyToMessageId: m1._id });
  await ack(sA, 'send_message', { to: B.user._id, text: 'second' });
  return { j, A, B, sA, sB, m1 };
}

(async () => {
  const m1 = await MongoMemoryServer.create();
  const m2 = await MongoMemoryServer.create({ instance: { args: ['--setParameter', 'ttlMonitorSleepSecs=1'] } });
  let p1; let p2; let p3;
  try {
    // ================= Phase A: queries hide expired data at once =================
    p1 = startServer(5071, m1.getUri() + 'A', 0.002);
    const baseA = 'http://localhost:5071';
    check('server A started', await waitUp(baseA));
    const client = await MongoClient.connect(m1.getUri()); const dbA = client.db('A');
    const idx = await dbA.collection('messages').indexes();
    const ttlIdx = idx.find((i) => i.name === 'createdAt_ttl');
    check('TTL index created on messages.createdAt', ttlIdx && ttlIdx.expireAfterSeconds === 7, JSON.stringify(ttlIdx));
    check('TTL index created on conversations.updatedAt', (await dbA.collection('conversations').indexes()).some((i) => i.name === 'updatedAt_ttl'));
    check('TTL index created on notifications.updatedAt', (await dbA.collection('notifications').indexes()).some((i) => i.name === 'updatedAt_ttl'));

    const s = await scenario(baseA, m1.getUri(), 'A', 'A');
    let r = await s.j(`/api/messages/with/${s.A.user._id}?limit=50`, { token: s.B.token });
    check('fresh messages are visible', r.data.messages.length === 3, r.data.messages?.length);
    r = await s.j('/api/conversations', { token: s.B.token });
    check('conversation listed and ttlHours is exposed to the client', r.data.conversations.length === 1 && r.data.ttlHours === 0.002, JSON.stringify(r.data).slice(0, 120));
    r = await s.j('/api/messages/search?q=hello', { token: s.B.token });
    check('search finds fresh messages', r.data.results.length === 1);
    r = await s.j('/api/notifications', { token: s.A.token });
    check('notification exists before expiry', r.data.notifications.length >= 1);
    const stillInDb = await dbA.collection('messages').countDocuments();
    check('messages are stored in the database', stillInDb === 3, stillInDb);

    await sleep(9500); // > 7s TTL, but the (60s) TTL monitor has not necessarily run yet
    r = await s.j(`/api/messages/with/${s.A.user._id}?limit=50`, { token: s.B.token });
    check('expired messages vanish from history immediately', r.data.messages.length === 0, r.data.messages?.length);
    r = await s.j('/api/conversations', { token: s.B.token });
    check('expired conversation vanishes from the chat list', r.data.conversations.length === 0, JSON.stringify(r.data.conversations).slice(0, 100));
    r = await s.j('/api/messages/search?q=hello', { token: s.B.token });
    check('expired messages are not searchable', r.data.results.length === 0);
    r = await s.j('/api/notifications', { token: s.A.token });
    check('expired notifications vanish', r.data.notifications.length === 0, r.data.notifications?.length);
    r = await s.j(`/api/messages/${s.m1._id}`, { token: s.A.token });
    check('expired message cannot be fetched by id', r.status === 404, r.status);
    const rr = await ack(s.sB, 'send_message', { to: s.A.user._id, text: 'reply to expired', replyToMessageId: s.m1._id });
    check('cannot reply to an expired message', rr.ok === false, JSON.stringify(rr).slice(0, 100));
    await ack(s.sA, 'send_message', { to: s.B.user._id, text: 'new after expiry' });
    r = await s.j(`/api/messages/with/${s.A.user._id}?limit=50`, { token: s.B.token });
    check('new messages work normally afterwards (only the new one)', r.data.messages.length === 1 && r.data.messages[0].text === 'new after expiry', JSON.stringify(r.data.messages?.map((m) => m.text)));
    r = await s.j('/api/conversations', { token: s.B.token });
    check('chat reappears in the list with the new message', r.data.conversations.length === 1 && r.data.conversations[0].lastMessage?.text === 'new after expiry');
    s.sA.close(); s.sB.close();

    // ================= Phase B: MongoDB really deletes =================
    p2 = startServer(5072, m2.getUri() + 'B', 0.002);
    const baseB = 'http://localhost:5072';
    check('server B started', await waitUp(baseB));
    const client2 = await MongoClient.connect(m2.getUri()); const dbB = client2.db('B');
    const t = await scenario(baseB, m2.getUri(), 'B', 'B');
    await sleep(500);
    const early = { m: await dbB.collection('messages').countDocuments(), c: await dbB.collection('conversations').countDocuments(), n: await dbB.collection('notifications').countDocuments() };
    check('data exists right after sending', early.m === 3 && early.c === 1 && early.n >= 1, JSON.stringify(early));
    await sleep(14000); // 7s TTL + monitor (1s) + margin
    const late = { m: await dbB.collection('messages').countDocuments(), c: await dbB.collection('conversations').countDocuments(), n: await dbB.collection('notifications').countDocuments() };
    check('MongoDB TTL physically deleted the messages', late.m === 0, JSON.stringify(late));
    check('...and the conversation document', late.c === 0, JSON.stringify(late));
    check('...and the notification previews', late.n === 0, JSON.stringify(late));
    check('users are NOT deleted', (await dbB.collection('users').countDocuments()) === 2);
    t.sA.close(); t.sB.close();
    p2.kill(); await sleep(500);

    // ================= Phase C: changing / disabling the lifetime =================
    p3 = startServer(5073, m1.getUri() + 'C', 24);
    check('server C (24h) started', await waitUp('http://localhost:5073'));
    const dbC = client.db('C');
    let ci = (await dbC.collection('messages').indexes()).find((i) => i.name === 'createdAt_ttl');
    check('default-style 24h lifetime = 86400s', ci?.expireAfterSeconds === 86400, JSON.stringify(ci));
    p3.kill(); await sleep(800);
    p3 = startServer(5073, m1.getUri() + 'C', 12);
    await waitUp('http://localhost:5073');
    ci = (await dbC.collection('messages').indexes()).find((i) => i.name === 'createdAt_ttl');
    check('changing MESSAGE_TTL_HOURS updates the existing index (collMod)', ci?.expireAfterSeconds === 43200, JSON.stringify(ci));
    p3.kill(); await sleep(800);
    p3 = startServer(5073, m1.getUri() + 'C', 0);
    await waitUp('http://localhost:5073');
    const names = (await dbC.collection('messages').indexes()).map((i) => i.name);
    check('MESSAGE_TTL_HOURS=0 removes auto-delete', !names.includes('createdAt_ttl'), names.join(','));
    const j3 = api('http://localhost:5073');
    const U = await mkUser(j3, 'Zed'); const V = await mkUser(j3, 'Yan');
    const sU = io('http://localhost:5073', { auth: { token: U.token } }); const sV = io('http://localhost:5073', { auth: { token: V.token } });
    await Promise.all([once(sU, 'connect'), once(sV, 'connect')]);
    await ack(sU, 'send_message', { to: V.user._id, text: 'kept forever' });
    const hv = await j3(`/api/messages/with/${U.user._id}?limit=10`, { token: V.token });
    const cv = await j3('/api/conversations', { token: V.token });
    check('with auto-delete off, messages are kept and ttlHours is 0', hv.data.messages.length === 1 && cv.data.ttlHours === 0, JSON.stringify(cv.data.ttlHours));
    sU.close(); sV.close();
    await client.close(); await client2.close();
  } catch (e) {
    results.push(['FAIL', 'harness exception', e.stack]);
  } finally {
    [p1, p2, p3].forEach((p) => p && p.kill());
    await m1.stop(); await m2.stop();
    results.forEach(([st, n, e]) => console.log(`${st}  ${n}${e ? '  → ' + e : ''}`));
    console.log(`\n${results.filter((x) => x[0] === 'PASS').length}/${results.length} passed`);
    process.exit(results.some((x) => x[0] === 'FAIL') ? 1 : 0);
  }
})();

// Clear chat
// Clear chat for me only, realtime sync, previews, permissions.
const { MongoMemoryServer } = require('mongodb-memory-server');
const { spawn } = require('child_process');
const { io } = require('socket.io-client');

const BASE = 'http://localhost:5062';
const results = [];
const check = (name, cond, extra = '') => results.push([cond ? 'PASS' : 'FAIL', name, cond ? '' : extra]);
const j = async (path, { method = 'GET', body, token } = {}) => {
  const r = await fetch(BASE + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})) };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const once = (s, ev, ms = 2500) => new Promise((res) => { const t = setTimeout(() => res(null), ms); s.once(ev, (d) => { clearTimeout(t); res(d ?? true); }); });
const ack = (s, ev, p) => new Promise((r) => { const t = setTimeout(() => r({ timeout: true }), 5000); s.emit(ev, p, (x) => { clearTimeout(t); r(x); }); });
const reg = async (n) => (await j('/api/auth/register', { method: 'POST', body: { name: n, email: `${n.toLowerCase()}@x.com`, username: `u_${n.toLowerCase()}`, password: '123456' } })).data;

(async () => {
  const mongo = await MongoMemoryServer.create();
  const server = spawn('node', ['server.js'], { cwd: require('path').resolve(__dirname, '..'), env: { ...process.env, UPLOAD_DIR: require('os').tmpdir() + '/pulse-test-uploads-5062', PORT: '5062', MONGODB_URI: mongo.getUri() + 'qa3', CLIENT_URL: 'http://localhost:5173' }, stdio: 'ignore' });
  for (let i = 0; i < 60; i++) { try { await fetch(BASE + '/health'); break; } catch { await sleep(500); } }
  try {
    const A = await reg('Ann'); const B = await reg('Ben'); const C = await reg('Cat');
    const sA = io(BASE, { auth: { token: A.token } });
    const sB = io(BASE, { auth: { token: B.token } }); const sB2 = io(BASE, { auth: { token: B.token } });
    const sC = io(BASE, { auth: { token: C.token } });
    await Promise.all([once(sA, 'connect'), once(sB, 'connect'), once(sB2, 'connect'), once(sC, 'connect')]);

    // conversation A <-> B
    const sent = [];
    for (const t of ['a1', 'a2', 'a3']) sent.push((await ack(sA, 'send_message', { to: B.user._id, text: t })).message);
    for (const t of ['b1', 'b2']) await ack(sB, 'send_message', { to: A.user._id, text: t });
    // unrelated conversation C <-> B must stay untouched
    await ack(sC, 'send_message', { to: B.user._id, text: 'c-to-b' });

    let r = await j(`/api/messages/with/${A.user._id}?limit=50`, { token: B.token });
    check('setup: B sees the 5 messages', r.data.messages.length === 5, r.data.messages?.length);
    r = await j('/api/conversations', { token: B.token });
    const beforeUnread = r.data.conversations.find((c) => c.participant._id === A.user._id)?.unreadCount;
    check('setup: B has unread from A', beforeUnread === 3, beforeUnread);

    // ---- auth / validation
    check('clear requires login → 401', (await j(`/api/messages/with/${A.user._id}`, { method: 'DELETE' })).status === 401);
    check('clear with invalid id → 422', (await j('/api/messages/with/not-an-id', { method: 'DELETE', token: B.token })).status === 422);
    r = await j(`/api/messages/with/${C.user._id}`, { method: 'DELETE', token: A.token });
    check('clearing a chat that does not exist is a harmless no-op', r.status === 200 && r.data.cleared === 0, JSON.stringify(r.data));

    // ---- B clears the chat with A
    const clearedEvt = once(sB2, 'chat_cleared');
    const seenEvt = once(sA, 'message_seen');
    const aGot = once(sA, 'chat_cleared', 1200); const cGot = once(sC, 'chat_cleared', 1200);
    r = await j(`/api/messages/with/${A.user._id}`, { method: 'DELETE', token: B.token });
    check('clear chat succeeds and counts messages', r.status === 200 && r.data.cleared === 5, JSON.stringify(r.data));
    const evt = await clearedEvt;
    check("B's other tab/device is told the chat was cleared", evt?.userId === A.user._id, JSON.stringify(evt));
    check('the other person is NOT told the chat was cleared', (await aGot) === null);
    check('a third user is NOT told', (await cGot) === null);
    check('sender gets "seen" for messages that were unread when cleared', (await seenEvt)?.by === B.user._id);

    r = await j(`/api/messages/with/${A.user._id}?limit=50`, { token: B.token });
    check("B's history is empty after clearing", r.data.messages.length === 0, r.data.messages?.length);
    r = await j(`/api/messages/with/${B.user._id}?limit=50`, { token: A.token });
    check("A's history is untouched (clear is for me only)", r.data.messages.length === 5, r.data.messages?.length);
    check("A's sent messages now show as seen", r.data.messages.filter((m) => m.text.startsWith('a')).every((m) => m.status === 'seen'));
    r = await j('/api/conversations', { token: B.token });
    const cv = r.data.conversations.find((c) => c.participant._id === A.user._id);
    check('conversation stays in the list with no preview and no unread', cv && cv.lastMessage === null && cv.unreadCount === 0, JSON.stringify(cv));
    r = await j('/api/conversations', { token: A.token });
    const cvA = r.data.conversations.find((c) => c.participant._id === B.user._id);
    check("A's conversation preview is intact", cvA?.lastMessage?.text === 'b2', JSON.stringify(cvA?.lastMessage));
    r = await j('/api/messages/search?q=a1', { token: B.token });
    check('cleared messages are not searchable by B', r.data.results.length === 0);
    r = await j('/api/notifications', { token: B.token });
    check('message notifications from that chat are marked read', r.data.notifications.filter((n) => n.type === 'message' && n.from._id === A.user._id).every((n) => n.read));

    // ---- other conversations unaffected
    r = await j(`/api/messages/with/${C.user._id}?limit=50`, { token: B.token });
    check("B's chat with C is untouched", r.data.messages.length === 1 && r.data.messages[0].text === 'c-to-b');

    // ---- idempotent + new messages
    r = await j(`/api/messages/with/${A.user._id}`, { method: 'DELETE', token: B.token });
    check('clearing again is a no-op', r.data.cleared === 0);
    await ack(sA, 'send_message', { to: B.user._id, text: 'fresh start' });
    r = await j(`/api/messages/with/${A.user._id}?limit=50`, { token: B.token });
    check('new messages after clearing appear normally (only the new one)', r.data.messages.length === 1 && r.data.messages[0].text === 'fresh start');
    const rr = await ack(sB, 'send_message', { to: A.user._id, text: 'reply to old', replyToMessageId: sent[0]._id });
    check('cannot reply to a message that was cleared', rr.ok === false, JSON.stringify(rr).slice(0, 120));

    // ---- a third party clearing "their" chat with A cannot touch A<->B
    await j(`/api/messages/with/${A.user._id}`, { method: 'DELETE', token: C.token });
    r = await j(`/api/messages/with/${B.user._id}?limit=50`, { token: A.token });
    check("someone else's clear never affects A's history", r.data.messages.length === 6, r.data.messages?.length);
    [sA, sB, sB2, sC].forEach((s) => s.close());
  } catch (e) {
    results.push(['FAIL', 'harness exception', e.stack]);
  } finally {
    server.kill(); await mongo.stop();
    results.forEach(([s, n, e]) => console.log(`${s}  ${n}${e ? '  → ' + e : ''}`));
    console.log(`\n${results.filter((x) => x[0] === 'PASS').length}/${results.length} passed`);
    process.exit(results.some((x) => x[0] === 'FAIL') ? 1 : 0);
  }
})();

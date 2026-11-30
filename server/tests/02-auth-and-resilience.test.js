// Auth identifiers, replies, call resilience
// Login by username/email/phone, uniqueness, reply-to-message, socket keep-alive, queued signaling, call grace period.
const { MongoMemoryServer } = require('mongodb-memory-server');
const { spawn } = require('child_process');
const { io } = require('socket.io-client');

const BASE = 'http://localhost:5059';
const results = [];
const check = (name, cond, extra = '') => results.push([cond ? 'PASS' : 'FAIL', name, cond ? '' : extra]);
const j = async (path, { method = 'GET', body, token } = {}) => {
  const r = await fetch(BASE + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})) };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const once = (s, ev, ms = 4000) => new Promise((res) => { const t = setTimeout(() => res(null), ms); s.once(ev, (d) => { clearTimeout(t); res(d ?? true); }); });
const ack = (s, ev, p) => new Promise((r) => { const t = setTimeout(() => r({ timeout: true }), 5000); s.emit(ev, p, (x) => { clearTimeout(t); r(x); }); });
const reg = (name, email, username, extra = {}) => j('/api/auth/register', { method: 'POST', body: { name, email, username, password: '123456', ...extra } });

(async () => {
  const mongo = await MongoMemoryServer.create();
  const server = spawn('node', ['server.js'], { cwd: require('path').resolve(__dirname, '..'), env: { ...process.env, UPLOAD_DIR: require('os').tmpdir() + '/pulse-test-uploads-5059', PORT: '5059', MONGODB_URI: mongo.getUri() + 'qa2', CLIENT_URL: 'http://localhost:5173' }, stdio: 'ignore' });
  for (let i = 0; i < 60; i++) { try { await fetch(BASE + '/health'); break; } catch { await sleep(500); } }
  try {
    // ---------- login identifiers
    let r = await reg('Plus Guy', 'plus+tag@gmail.com', 'PlusGuy', { phone: '9876543210' });
    check('register with username + phone', r.status === 201, JSON.stringify(r.data));
    check('username stored lowercase', r.data.user?.username === 'plusguy', r.data.user?.username);
    check('indian phone normalised to +91', r.data.user?.phone === '+919876543210', r.data.user?.phone);
    const login = (identifier, password = '123456') => j('/api/auth/login', { method: 'POST', body: { identifier, password } });
    check('login by exact email (with +tag)', (await login('plus+tag@gmail.com')).status === 200, 'plus-address email cannot log in');
    check('login by normalised email', (await login('plus@gmail.com')).status === 200);
    check('login by username (case-insensitive)', (await login('PLUSGUY')).status === 200);
    check('login by 10-digit phone', (await login('9876543210')).status === 200);
    check('login by phone with spaces/+91', (await login('+91 98765 43210')).status === 200);
    check('legacy {email,password} login still works', (await j('/api/auth/login', { method: 'POST', body: { email: 'plus@gmail.com', password: '123456' } })).status === 200);
    check('wrong password → 401', (await login('plusguy', 'nope12')).status === 401);
    check('unknown identifier → 401 (generic)', (await login('nobody')).status === 401);
    check('empty identifier → 422', (await login('')).status === 422);
    check('NoSQL object as identifier rejected', [401, 422].includes((await j('/api/auth/login', { method: 'POST', body: { identifier: { $gt: '' }, password: 'x' } })).status));

    // ---------- uniqueness + validation
    check('duplicate username → 409', (await reg('Other', 'o1@x.com', 'plusguy')).status === 409);
    check('duplicate username different case → 409', (await reg('Other', 'o2@x.com', 'PLUSGUY')).status === 409);
    check('duplicate phone → 409', (await reg('Other', 'o3@x.com', 'other3', { phone: '+91 98765 43210' })).status === 409);
    check('username too short → 422', (await reg('Other', 'o4@x.com', 'ab')).status === 422);
    check('username with spaces/symbols → 422', (await reg('Other', 'o5@x.com', 'bad name!')).status === 422);
    check('username missing → 422', (await reg('Other', 'o6@x.com', undefined)).status === 422);
    check('invalid phone → 422', (await reg('Other', 'o7@x.com', 'other7', { phone: '12345' })).status === 422);
    check('international E.164 phone accepted', (await reg('Intl', 'o8@x.com', 'intl8', { phone: '+14155552671' })).status === 201);
    check('blank phone is optional', (await reg('NoPhone', 'o9@x.com', 'nophone9', { phone: '' })).status === 201);
    check('two users without phone do not collide (sparse index)', (await reg('NoPhone2', 'o10@x.com', 'nophone10')).status === 201);

    // ---------- profile + search
    const A = (await login('plusguy')).data;
    const B = (await login('intl8')).data;
    r = await j('/api/users/me', { method: 'PUT', token: A.token, body: { username: 'intl8' } });
    check('profile: username taken → 409', r.status === 409, r.status);
    r = await j('/api/users/me', { method: 'PUT', token: A.token, body: { username: 'plus_new' } });
    check('profile: change username', r.status === 200 && r.data.user.username === 'plus_new', JSON.stringify(r.data));
    check('old username no longer logs in', (await login('plusguy')).status === 401);
    r = await j('/api/users/search?q=%40plus_new', { token: B.token });
    check('search by exact @username', r.data.users?.length === 1, JSON.stringify(r.data));
    check('search result exposes no email/phone', r.data.users.every((u) => !('email' in u) && !('phone' in u)));
    r = await j('/api/users/search?q=plus_n', { token: B.token });
    check('partial username alone does not match (privacy)', r.data.users.length === 0 || r.data.users.every((u) => /plus/i.test(u.name)));

    // ---------- reply to message
    const sA = io(BASE, { auth: { token: A.token } }); const sB = io(BASE, { auth: { token: B.token } });
    const C = await reg('Cee', 'cee@x.com', 'ceecee');
    const sC = io(BASE, { auth: { token: C.data.token } });
    await Promise.all([once(sA, 'connect'), once(sB, 'connect'), once(sC, 'connect')]);
    const m1 = (await ack(sA, 'send_message', { to: B.user._id, text: 'original question' })).message;
    let rr = await ack(sB, 'send_message', { to: A.user._id, text: 'my answer', replyToMessageId: m1._id });
    check('reply to a message works', rr.ok && rr.message.reply_to_message_id, JSON.stringify(rr).slice(0, 200));
    check('reply carries a preview of the original', rr.message?.replyTo?.text === 'original question', JSON.stringify(rr.message?.replyTo));
    rr = await ack(sB, 'send_message', { to: A.user._id, text: 'x', replyToMessageId: '64b000000000000000000000' });
    check('reply to a non-existent message is rejected', rr.ok === false);
    rr = await ack(sB, 'send_message', { to: A.user._id, text: 'x', replyToMessageId: 'not-an-id' });
    check('reply with an invalid id is rejected', rr.ok === false);
    const mc = (await ack(sC, 'send_message', { to: B.user._id, text: 'private between C and B' })).message;
    rr = await ack(sA, 'send_message', { to: B.user._id, text: 'sneaky', replyToMessageId: mc._id });
    check("cannot reply to a message from someone else's conversation", rr.ok === false, JSON.stringify(rr).slice(0, 160));
    let hist = (await j(`/api/messages/with/${B.user._id}?limit=50`, { token: A.token })).data.messages;
    check('history includes reply previews', hist.some((m) => m.replyTo?.text === 'original question'));
    await j(`/api/messages/${m1._id}?scope=everyone`, { method: 'DELETE', token: A.token });
    hist = (await j(`/api/messages/with/${B.user._id}?limit=50`, { token: A.token })).data.messages;
    const replied = hist.find((m) => m.text === 'my answer');
    check('reply to a deleted message shows it as deleted (no text leak)', replied?.replyTo && !replied.replyTo.text, JSON.stringify(replied?.replyTo));
    [sA, sB, sC].forEach((x) => x.close());

    // ---------- slow-network resilience (server side)
    const info = await (await fetch(BASE + '/socket.io/?EIO=4&transport=polling')).text();
    const hs = JSON.parse(info.slice(info.indexOf('{')));
    check('socket pingInterval tolerant of slow links (>=20s)', hs.pingInterval >= 20000, `pingInterval=${hs.pingInterval}`);
    check('socket pingTimeout tolerant of slow links (>=25s)', hs.pingTimeout >= 25000, `pingTimeout=${hs.pingTimeout}`);

    const Z = await reg('Zed', 'zed@x.com', 'zedzed'); const Y = await reg('Yan', 'yan@x.com', 'yanyan');
    const za = io(BASE, { auth: { token: Z.data.token } }); let yb = io(BASE, { auth: { token: Y.data.token } });
    await Promise.all([once(za, 'connect'), once(yb, 'connect')]);
    const inc = once(yb, 'incoming_call');
    const cr = await ack(za, 'incoming_call', { to: Y.data.user._id, type: 'video' }); const ic = await inc;
    await ack(yb, 'accept_call', { callId: ic.callId });
    // R1: signaling sent while the peer's socket is down must be delivered when it comes back
    yb.close(); await sleep(400);
    za.emit('webrtc_offer', { callId: cr.callId, description: { type: 'offer', sdp: 'queued-offer' } });
    za.emit('ice_candidate', { callId: cr.callId, candidate: { candidate: 'queued-ice' } });
    await sleep(400);
    yb = io(BASE, { auth: { token: Y.data.token } });
    const gotOffer = once(yb, 'webrtc_offer', 5000);
    await once(yb, 'connect');
    const off = await gotOffer;
    check('offer sent while peer was offline is delivered after it reconnects', off?.description?.sdp === 'queued-offer', JSON.stringify(off));
    // R2: a call survives a peer being offline for longer than the old 15s grace
    yb.close();
    await sleep(22000);
    const yb2 = io(BASE, { auth: { token: Y.data.token } }); await once(yb2, 'connect');
    const rj = await ack(yb2, 'rejoin_call', { callId: cr.callId });
    check('call survives a 22s network outage', rj.ok === true, JSON.stringify(rj));
    za.emit('end_call', { callId: cr.callId }); await sleep(300);
    [za, yb2].forEach((x) => x.close());
  } catch (e) {
    results.push(['FAIL', 'harness exception', e.stack]);
  } finally {
    server.kill(); await mongo.stop();
    results.forEach(([s, n, e]) => console.log(`${s}  ${n}${e ? '  → ' + e : ''}`));
    console.log(`\n${results.filter((x) => x[0] === 'PASS').length}/${results.length} passed`);
    process.exit(results.some((x) => x[0] === 'FAIL') ? 1 : 0);
  }
})();

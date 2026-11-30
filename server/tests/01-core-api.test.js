// Core API & security
// Validation, injection, CORS, uploads, chat rules, rate limits, call signaling edge cases.
const { MongoMemoryServer } = require('mongodb-memory-server');
const { spawn } = require('child_process');
const { io } = require('socket.io-client');
const fs = require('fs');

const BASE = 'http://localhost:5056';
const results = [];
const check = (name, cond, extra = '') => { results.push([cond ? 'PASS' : 'FAIL', name, cond ? '' : extra]); };
const j = async (path, { method = 'GET', body, token, headers = {} } = {}) => {
  if (path === '/api/auth/register' && body && body.username === undefined && typeof body.email === 'string') body = { ...body, username: 'u_' + body.email.split('@')[0].replace(/[^a-z0-9]/gi, '').slice(0, 20) };
  const r = await fetch(BASE + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})), headers: r.headers };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const once = (s, ev, ms = 3000) => new Promise((res) => { const t = setTimeout(() => res(null), ms); s.once(ev, (d) => { clearTimeout(t); res(d ?? true); }); });
const ack = (s, ev, p) => new Promise((r) => { const t = setTimeout(() => r({ timeout: true }), 4000); s.emit(ev, p, (x) => { clearTimeout(t); r(x); }); });
const reg = async (n) => (await j('/api/auth/register', { method: 'POST', body: { name: n, email: `${n.toLowerCase()}@qa.com`, password: 'secret123' } })).data;

(async () => {
  const mongo = await MongoMemoryServer.create();
  const server = spawn('node', ['server.js'], { cwd: require('path').resolve(__dirname, '..'), env: { ...process.env, UPLOAD_DIR: require('os').tmpdir() + '/pulse-test-uploads-5056', PORT: '5056', MONGODB_URI: mongo.getUri() + 'qa', CLIENT_URL: 'http://localhost:5173' }, stdio: 'ignore' });
  for (let i = 0; i < 60; i++) { try { await fetch(BASE + '/health'); break; } catch { await sleep(500); } }
  try {
    const A = await reg('Alice'); const B = await reg('Bob'); const C = await reg('Carol');
    // ---- validation
    let r = await j('/api/auth/register', { method: 'POST', body: { name: 'X', email: 'x@qa.com', password: 'secret123' } });
    check('reject 1-char name', r.status === 422);
    r = await j('/api/auth/register', { method: 'POST', body: { name: 'Xavier', email: 'x@qa.com', password: 'onlyletters' } });
    check('letters-only 6+ char password is accepted', r.status === 201, r.status);
    r = await j('/api/auth/register', { method: 'POST', body: { name: 'Numeric', email: 'num@qa.com', password: '123456' } });
    check('password 123456 is accepted', r.status === 201, r.status);
    r = await j('/api/auth/login', { method: 'POST', body: { email: 'num@qa.com', password: '123456' } });
    check('can log in with 123456', r.status === 200, r.status);
    r = await j('/api/auth/register', { method: 'POST', body: { name: 'Short', email: 'short@qa.com', password: '12345' } });
    check('5-char password is rejected', r.status === 422, r.status);
    r = await j('/api/auth/register', { method: 'POST', body: { name: 'Empty', email: 'empty@qa.com', password: '' } });
    check('empty password is rejected', r.status === 422, r.status);
    r = await j('/api/auth/register', { method: 'POST', body: { name: '<script>alert(1)</script>', email: 'xss@qa.com', password: 'secret123' } });
    check('script tag in name stripped of <>', r.status === 201 && !/[<>]/.test(r.data.user.name), JSON.stringify(r.data.user?.name));
    r = await j('/api/auth/register', { method: 'POST', body: { name: 'Alice2', email: 'ALICE@qa.com', password: 'secret123' } });
    check('email case-insensitive duplicate', r.status === 409, r.status);
    r = await j('/api/auth/login', { method: 'POST', body: { email: 'ALICE@qa.com', password: 'secret123' } });
    check('login with uppercase email', r.status === 200);
    r = await j('/api/auth/me', { token: 'garbage' });
    check('invalid token → 401', r.status === 401);
    r = await j('/api/auth/me', { token: A.token + 'x' });
    check('tampered token → 401', r.status === 401);
    r = await j('/api/nope');
    check('unknown route → 404 json', r.status === 404 && r.data.message);
    r = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad json' });
    check('malformed JSON → 400 not 500', r.status === 400, r.status);
    r = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'a@b.com', password: 'x'.repeat(200000) }) });
    check('oversized body rejected (413)', r.status === 413, r.status);
    r = await j('/api/auth/login', { headers: { origin: 'http://evil.com' }, method: 'POST', body: { email: 'a@qa.com', password: 'x' } });
    check('CORS: evil origin gets no ACAO header', !r.headers.get('access-control-allow-origin'), r.headers.get('access-control-allow-origin'));
    r = await j('/health', { headers: { origin: 'http://localhost:5173' } });
    check('helmet headers present', r.headers.get('x-content-type-options') === 'nosniff');
    r = await j('/api/users/not-an-id', { token: A.token });
    check('invalid ObjectId → 422', r.status === 422, r.status);
    r = await j('/api/users/search?q=' + encodeURIComponent('.*'), { token: A.token });
    check('regex injection in search is escaped', r.status === 200 && r.data.users.length === 0, JSON.stringify(r.data));
    r = await j('/api/users/search?q=carol%40qa.com', { token: A.token });
    check('search by exact email works', r.data.users?.length === 1);
    r = await j('/api/users/search?q=qa.com', { token: A.token });
    check('partial email does not leak users', r.data.users?.length === 0);
    r = await j('/api/users/search?q=ali', { token: A.token });
    check('search excludes self', !r.data.users.some((u) => u._id === A.user._id));
    check('search never exposes email/password', r.data.users.every((u) => !('email' in u) && !('password' in u)));

    // ---- profile
    r = await j('/api/users/me', { method: 'PUT', token: A.token, body: { name: 'Alice Cooper', about: 'Busy' } });
    check('update profile', r.data.user?.name === 'Alice Cooper');
    r = await j('/api/users/me', { method: 'PUT', token: A.token, body: { about: 'x'.repeat(200) } });
    check('about > 140 rejected', r.status === 422);
    r = await j('/api/users/me', { method: 'PUT', token: A.token, body: { email: 'hacker@qa.com', password: 'hacked123' } });
    const me = await j('/api/auth/me', { token: A.token });
    check('mass-assignment of email ignored', me.data.user.email === 'alice@qa.com');
    r = await j('/api/users/me/password', { method: 'PUT', token: A.token, body: { currentPassword: 'wrong', newPassword: 'newpass123' } });
    check('change password with wrong current → 400', r.status === 400);
    // avatar upload
    const form = (buf, name, type) => { const fd = new FormData(); fd.append('avatar', new Blob([buf], { type }), name); return fd; };
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001', 'hex');
    r = await fetch(BASE + '/api/users/me/avatar', { method: 'POST', headers: { authorization: `Bearer ${A.token}` }, body: form(png, 'a.png', 'image/png') });
    let d = await r.json();
    check('valid PNG avatar accepted', r.status === 200 && d.user.avatar.startsWith('/uploads/avatars/'), JSON.stringify(d));
    const url = d.user?.avatar;
    r = await fetch(BASE + url);
    check('uploaded avatar is served', r.status === 200 && r.headers.get('content-type').includes('image/png'));
    r = await fetch(BASE + '/api/users/me/avatar', { method: 'POST', headers: { authorization: `Bearer ${A.token}` }, body: form(Buffer.from('<?php echo 1; ?>'), 'shell.php', 'image/png') });
    check('fake image (PHP with png mime) rejected by magic bytes', r.status === 415, r.status);
    r = await fetch(BASE + '/api/users/me/avatar', { method: 'POST', headers: { authorization: `Bearer ${A.token}` }, body: form(Buffer.from('<svg onload=alert(1)>'), 'x.svg', 'image/svg+xml') });
    check('SVG rejected', r.status === 415, r.status);
    r = await fetch(BASE + '/api/users/me/avatar', { method: 'POST', headers: { authorization: `Bearer ${A.token}` }, body: form(Buffer.alloc(3 * 1024 * 1024, 1), 'big.png', 'image/png') });
    check('3MB upload rejected (413)', r.status === 413, r.status);
    r = await fetch(BASE + '/api/users/me/avatar', { method: 'POST', body: form(png, 'a.png', 'image/png') });
    check('avatar upload requires auth', r.status === 401);
    r = await fetch(BASE + '/uploads/..%2f..%2f.env');
    check('path traversal on /uploads blocked', r.status === 404 || r.status === 403 || r.status === 400, r.status);

    // ---- sockets / chat
    const sa = io(BASE, { auth: { token: A.token } }); const sb = io(BASE, { auth: { token: B.token } }); const sc = io(BASE, { auth: { token: C.token } });
    await Promise.all([once(sa, 'connect'), once(sb, 'connect'), once(sc, 'connect')]);
    let res = await ack(sa, 'send_message', { to: B.user._id, text: '' });
    check('empty message rejected', res.ok === false);
    res = await ack(sa, 'send_message', { to: B.user._id, text: '   \n  ' });
    check('whitespace message rejected', res.ok === false);
    res = await ack(sa, 'send_message', { to: A.user._id, text: 'self' });
    check('message to self rejected', res.ok === false);
    res = await ack(sa, 'send_message', { to: 'zzz', text: 'x' });
    check('invalid recipient rejected', res.ok === false);
    res = await ack(sa, 'send_message', { to: '64b000000000000000000000', text: 'x' });
    check('nonexistent recipient rejected', res.ok === false);
    res = await ack(sa, 'send_message', { to: B.user._id, text: 'x'.repeat(5000) });
    check('message >4000 chars truncated (not stored whole)', res.ok && res.message.text.length === 4000, res.message?.text.length);
    res = await ack(sa, 'send_message', { to: B.user._id, text: '<img src=x onerror=alert(1)> hi' });
    check('HTML stored as plain text (escaped on render)', res.ok && res.message.text.includes('<img'));
    res = await ack(sa, 'send_message', { to: B.user._id, text: 'see javascript:alert(1) and www.example.com' });
    check('only http(s) URLs extracted', res.ok && res.message.links.length === 1 && res.message.links[0].url.startsWith('https://www.example.com'), JSON.stringify(res.message?.links));
    // eavesdropping: carol must not receive A->B
    let leaked = false; sc.on('receive_message', () => { leaked = true; });
    await ack(sa, 'send_message', { to: B.user._id, text: 'secret' });
    await sleep(300);
    check('third user does not receive private messages', !leaked);
    // rate limit
    let ok = 0, blocked = 0;
    for (let i = 0; i < 40; i++) { const x = await ack(sa, 'send_message', { to: B.user._id, text: 'spam ' + i }); x.ok ? ok++ : blocked++; }
    check('socket message rate limit kicks in', blocked > 0, `ok=${ok} blocked=${blocked}`);
    // pagination
    await sleep(11000);
    r = await j(`/api/messages/with/${A.user._id}?limit=5`, { token: B.token });
    check('history pagination limit', r.data.messages.length === 5 && r.data.hasMore === true);
    const before = r.data.messages[0].createdAt;
    r = await j(`/api/messages/with/${A.user._id}?limit=5&before=${before}`, { token: B.token });
    check('history older page via cursor', r.data.messages.length === 5 && new Date(r.data.messages.at(-1).createdAt) <= new Date(before));
    r = await j(`/api/messages/with/${A.user._id}?limit=500`, { token: B.token });
    check('limit>100 rejected (422)', r.status === 422, r.status);
    r = await j(`/api/messages/with/${A.user._id}?before=notadate`, { token: B.token });
    check('bad cursor → 422', r.status === 422);
    // delete for me
    const msgs = (await j(`/api/messages/with/${A.user._id}?limit=3`, { token: B.token })).data.messages;
    const target = msgs.at(-1);
    r = await j(`/api/messages/${target._id}?scope=me`, { method: 'DELETE', token: B.token });
    let hist = (await j(`/api/messages/with/${A.user._id}?limit=100`, { token: B.token })).data.messages;
    let histA = (await j(`/api/messages/with/${B.user._id}?limit=100`, { token: A.token })).data.messages;
    check('delete-for-me hides only for me', !hist.some((m) => m._id === target._id) && histA.some((m) => m._id === target._id));
    r = await j(`/api/messages/${target._id}?scope=everyone`, { method: 'DELETE', token: B.token });
    check('receiver cannot delete-for-everyone', r.status === 403, r.status);
    const target2 = msgs[0];
    r = await j(`/api/messages/${target2._id}?scope=everyone`, { method: 'DELETE', token: A.token });
    histA = (await j(`/api/messages/with/${B.user._id}?limit=100`, { token: A.token })).data.messages;
    const del = histA.find((m) => m._id === target2._id);
    check('delete-for-everyone blanks text', del && del.deletedForEveryone && del.text === '' && del.links.length === 0);
    // conversation list
    r = await j('/api/conversations', { token: B.token });
    check('conversation list has unread count', r.data.conversations[0].unreadCount > 0);
    r = await j('/api/messages/search?q=x', { token: B.token });
    check('message search min length enforced', r.status === 422);
    r = await j('/api/messages/search?q=spam', { token: C.token });
    check('message search scoped to own conversations', r.data.results.length === 0);
    // seen clears unread & notification
    sb.emit('message_seen', { from: A.user._id }); await sleep(500);
    r = await j('/api/conversations', { token: B.token });
    check('seen resets unread', r.data.conversations[0].unreadCount === 0);
    r = await j('/api/notifications', { token: B.token });
    check('seen marks message notifications read', r.data.notifications.filter((n) => n.type === 'message').every((n) => n.read));
    // typing to other user only
    let typed = false; sc.on('typing', () => { typed = true; });
    sa.emit('typing', { to: B.user._id }); await sleep(300);
    check('typing only reaches target', !typed);

    // ---- calls edge cases
    sa.emit('webrtc_offer', { callId: 'bogus', description: {} });
    r = await ack(sa, 'incoming_call', { to: B.user._id, type: 'screen' });
    check('invalid call type rejected', r.ok === false);
    r = await ack(sa, 'incoming_call', { to: A.user._id, type: 'audio' });
    check('cannot call yourself', r.ok === false);
    const inc = once(sb, 'incoming_call');
    r = await ack(sa, 'incoming_call', { to: B.user._id, type: 'audio' });
    const ic = await inc;
    check('call rings callee', r.ok && ic?.from?.name === 'Alice Cooper');
    r = await ack(sa, 'incoming_call', { to: C.user._id, type: 'audio' });
    check('caller already in call cannot start another', r.ok === false);
    r = await ack(sc, 'incoming_call', { to: B.user._id, type: 'audio' });
    check('callee busy → busy flag', r.busy === true);
    r = await ack(sc, 'accept_call', { callId: ic.callId });
    check('non-callee cannot accept', r.ok === false);
    sc.emit('end_call', { callId: ic.callId }); await sleep(200);
    r = await ack(sb, 'accept_call', { callId: ic.callId });
    check('outsider end_call does not kill call', r.ok === true);
    // double accept
    r = await ack(sb, 'accept_call', { callId: ic.callId });
    check('double accept rejected', r.ok === false);
    // multi-tab: second tab for B receives call_handled? (skipped), peer reconnect grace
    const peerGone = once(sa, 'call_peer_status');
    sb.close();
    const st = await peerGone;
    check('peer drop → call_peer_status disconnected', st?.status === 'disconnected');
    const sb2 = io(BASE, { auth: { token: B.token } });
    const back = once(sa, 'call_peer_status', 4000);
    await once(sb2, 'connect');
    const st2 = await back;
    check('peer reconnect within grace → reconnected', st2?.status === 'reconnected', JSON.stringify(st2));
    const rj = await ack(sb2, 'rejoin_call', { callId: ic.callId });
    check('rejoin_call ok while call alive', rj.ok === true);
    const ended = once(sa, 'end_call'); sb2.emit('end_call', { callId: ic.callId }); await ended;
    const rj2 = await ack(sb2, 'rejoin_call', { callId: ic.callId });
    check('rejoin_call false after end', rj2.ok === false);
    // caller disconnect while ringing → cancelled & callee notified
    const inc2 = once(sb2, 'incoming_call');
    await ack(sa, 'incoming_call', { to: B.user._id, type: 'video' }); await inc2;
    const endRing = once(sb2, 'end_call'); sa.close();
    const er = await endRing;
    check('caller vanishes while ringing → callee gets end_call', er?.reason === 'cancelled', JSON.stringify(er));
    // ring timeout (45s) verified separately by code path; history check
    r = await j('/api/calls/history', { token: B.token });
    check('call history records statuses', r.data.calls.length >= 3 && r.data.calls.every((c) => c.peer && c.direction));
    // ghost call: page reload (new socket, no call state) must not leave the server thinking the user is still in a call
    const g1 = io(BASE, { auth: { token: A.token } }); const g2 = io(BASE, { auth: { token: B.token } });
    await Promise.all([once(g1, 'connect'), once(g2, 'connect')]);
    const gi = once(g2, 'incoming_call');
    const gr = await ack(g1, 'incoming_call', { to: B.user._id, type: 'audio' }); const gic = await gi;
    await ack(g2, 'accept_call', { callId: gic.callId });
    g1.close(); await sleep(300);
    const g1b = io(BASE, { auth: { token: A.token } }); await once(g1b, 'connect');
    const gsync = await ack(g1b, 'rejoin_call', { callId: null });
    check('reconnect with no call state ends the ghost call', gsync.ok === false);
    await sleep(300);
    const gnew = once(g2, 'incoming_call');
    const gr2 = await ack(g1b, 'incoming_call', { to: B.user._id, type: 'audio' });
    check('new call works after ghost-call cleanup', gr2.ok === true, JSON.stringify(gr2));
    await gnew; g1b.emit('end_call', { callId: gr2.callId }); await sleep(200);
    // second tab opening mid-call must NOT kill the live call
    const t1 = io(BASE, { auth: { token: A.token } }); const t2 = io(BASE, { auth: { token: B.token } });
    await Promise.all([once(t1, 'connect'), once(t2, 'connect')]);
    const ti = once(t2, 'incoming_call'); const tr = await ack(t1, 'incoming_call', { to: B.user._id, type: 'audio' }); const tic = await ti;
    await ack(t2, 'accept_call', { callId: tic.callId });
    const t1b = io(BASE, { auth: { token: A.token } }); await once(t1b, 'connect');
    await ack(t1b, 'rejoin_call', { callId: null });
    const still = await ack(t1, 'rejoin_call', { callId: tr.callId });
    check('opening a 2nd tab does not end the live call', still.ok === true, JSON.stringify(still));
    t1.emit('end_call', { callId: tr.callId }); await sleep(200);
    [g1b, g2, t1, t2, t1b].forEach((x) => x.close());
    // ---- logout / token revocation
    r = await j('/api/auth/logout', { method: 'POST', token: B.token });
    check('logout ok', r.status === 200);
    // rate limiting on login
    let limited = false;
    for (let i = 0; i < 40; i++) { const x = await j('/api/auth/login', { method: 'POST', body: { email: 'nobody@qa.com', password: 'x' } }); if (x.status === 429) { limited = true; break; } }
    check('auth rate limiter returns 429', limited);
  } catch (e) {
    results.push(['FAIL', 'harness exception', e.stack]);
  } finally {
    server.kill(); await mongo.stop();
    const fail = results.filter((x) => x[0] === 'FAIL');
    results.forEach(([s, n, e]) => console.log(`${s}  ${n}${e ? '  → ' + e : ''}`));
    console.log(`\n${results.length - fail.length}/${results.length} passed`);
    process.exit(fail.length ? 1 : 0);
  }
})();

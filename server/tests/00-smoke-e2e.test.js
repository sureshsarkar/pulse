// Smoke test
// Register, login, reset password, chat, delivery/seen, calls, link-preview SSRF guard.
const { MongoMemoryServer } = require('mongodb-memory-server');
const { spawn } = require('child_process');
const { io } = require('socket.io-client');
const assert = require('assert');

const BASE = 'http://localhost:5055';
const j = async (path, { method = 'GET', body, token } = {}) => {
  if (path === '/api/auth/register' && body && body.username === undefined) body = { ...body, username: 'u_' + body.email.split('@')[0].replace(/[^a-z0-9]/gi, '') };
  const r = await fetch(BASE + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})) };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const once = (s, ev, ms = 4000) => new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('timeout ' + ev)), ms); s.once(ev, (d) => { clearTimeout(t); res(d); }); });
const ack = (s, ev, p) => new Promise((r) => s.emit(ev, p, r));

(async () => {
  const mongo = await MongoMemoryServer.create();
  const server = spawn('node', ['server.js'], { cwd: require('path').resolve(__dirname, '..'), env: { ...process.env, UPLOAD_DIR: require('os').tmpdir() + '/pulse-test-uploads-5055', PORT: '5055', MONGODB_URI: mongo.getUri() + 'pulse', CLIENT_URL: 'http://localhost:5173' }, stdio: 'ignore' });
  for (let i = 0; i < 60; i++) { try { await fetch(BASE + '/health'); break; } catch { await sleep(500); } }
  try {
    // auth
    let r = await j('/api/auth/register', { method: 'POST', body: { name: 'Alice', email: 'a@x.com', password: 'secret123' } });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const A = r.data;
    r = await j('/api/auth/register', { method: 'POST', body: { name: 'Bob', email: 'b@x.com', password: 'secret123' } });
    const B = r.data;
    r = await j('/api/auth/register', { method: 'POST', body: { name: 'Bob', email: 'b@x.com', password: 'secret123' } });
    assert.equal(r.status, 409);
    r = await j('/api/auth/register', { method: 'POST', body: { name: 'C', email: 'bad', password: '123' } });
    assert.equal(r.status, 422);
    r = await j('/api/auth/login', { method: 'POST', body: { email: 'a@x.com', password: 'wrong' } });
    assert.equal(r.status, 401);
    r = await j('/api/auth/login', { method: 'POST', body: { email: { $gt: '' }, password: 'x' } });
    assert.ok([401, 422].includes(r.status), 'nosql injection: ' + r.status);
    r = await j('/api/auth/me');
    assert.equal(r.status, 401);
    console.log('✓ auth');

    // search + contacts
    r = await j('/api/users/search?q=bo', { token: A.token });
    assert.equal(r.data.users.length, 1);
    r = await j(`/api/users/contacts/${B.user._id}`, { method: 'POST', token: A.token });
    assert.equal(r.status, 201);
    r = await j('/api/users/contacts', { token: A.token });
    assert.equal(r.data.contacts.length, 1);
    console.log('✓ search/contacts');

    // forgot/reset
    r = await j('/api/auth/forgot-password', { method: 'POST', body: { email: 'a@x.com' } });
    assert.ok(r.data.devResetUrl);
    const token = r.data.devResetUrl.split('/').pop();
    r = await j(`/api/auth/reset-password/${token}`, { method: 'POST', body: { password: 'newpass123' } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const oldMe = await j('/api/auth/me', { token: A.token });
    assert.equal(oldMe.status, 401, 'old token invalidated');
    A.token = r.data.token;
    console.log('✓ forgot/reset');

    // sockets
    const bad = io(BASE, { auth: { token: 'nope' }, reconnection: false });
    await once(bad, 'connect_error');
    bad.close();
    const sa = io(BASE, { auth: { token: A.token } });
    await once(sa, 'connect');
    // Bob offline: message → "sent"
    let res = await ack(sa, 'send_message', { to: B.user._id, text: 'hello 😀 https://example.com', tempId: 't1' });
    assert.ok(res.ok, JSON.stringify(res));
    assert.equal(res.message.status, 'sent');
    const sb = io(BASE, { auth: { token: B.token } });
    await once(sb, 'connect');
    await sleep(600);
    // Delivery is confirmed by the RECIPIENT'S DEVICE (messages_received), not by the server on connect.
    r = await j(`/api/messages/with/${A.user._id}`, { token: B.token });
    assert.equal(r.data.messages[0].status, 'sent', 'must stay "sent" until the device confirms');
    const delivered = once(sa, 'messages_delivered');
    sb.emit('messages_received', { messageIds: [res.message._id] });
    const ev = await delivered;
    assert.deepEqual(ev.messageIds, [res.message._id]);
    sb.emit('messages_received', { messageIds: [res.message._id] }); // idempotent: no second event
    let dup = false; sa.once('messages_delivered', () => { dup = true; });
    await sleep(400);
    assert.ok(!dup, 'a repeated confirmation must not notify again');
    let sneaky = false; sa.once('messages_delivered', () => { sneaky = true; });
    sa.emit('messages_received', { messageIds: [res.message._id] }); // the sender cannot confirm for the receiver
    await sleep(600);
    assert.ok(!sneaky, 'only the receiving device may confirm delivery');
    console.log('✓ delivery confirmed by the recipient device (idempotent, receiver-only)');

    const recv = once(sb, 'receive_message');
    res = await ack(sa, 'send_message', { to: B.user._id, text: 'second' });
    const m = await recv;
    assert.equal(m.text, 'second');
    assert.equal(res.message.status, 'sent');
    const delivered2 = once(sa, 'messages_delivered');
    sb.emit('messages_received', { messageIds: [m._id] });
    await delivered2;
    const seen = once(sa, 'message_seen');
    sb.emit('message_seen', { from: A.user._id });
    await seen;
    r = await j(`/api/messages/with/${A.user._id}`, { token: B.token });
    assert.equal(r.data.messages.length, 2);
    assert.ok(r.data.messages.every((x) => x.status === 'seen'));
    r = await j('/api/conversations', { token: B.token });
    assert.equal(r.data.conversations[0].unreadCount, 0);
    r = await j('/api/messages/search?q=second', { token: B.token });
    assert.equal(r.data.results.length, 1);
    const typing = once(sb, 'typing');
    sa.emit('typing', { to: B.user._id });
    await typing;
    console.log('✓ chat, seen, typing, search');

    // authorization: third user cannot see/delete
    r = await j('/api/auth/register', { method: 'POST', body: { name: 'Eve', email: 'e@x.com', password: 'secret123' } });
    const E = r.data;
    r = await j(`/api/messages/with/${A.user._id}`, { token: E.token });
    assert.equal(r.data.messages.length, 0);
    r = await j(`/api/messages/${m._id}`, { method: 'DELETE', token: E.token });
    assert.equal(r.status, 404);
    const del = once(sb, 'message_deleted');
    r = await j(`/api/messages/${m._id}?scope=everyone`, { method: 'DELETE', token: A.token });
    assert.equal(r.status, 200);
    await del;
    console.log('✓ authorization + delete');

    // link preview + SSRF guard
    r = await j('/api/links/preview?url=' + encodeURIComponent('http://127.0.0.1:5055/health'), { token: A.token });
    assert.equal(r.status, 200);
    assert.ok(!r.data.preview.title, 'private address must not be fetched');
    r = await j('/api/links/preview?url=' + encodeURIComponent('javascript:alert(1)'), { token: A.token });
    assert.equal(r.status, 422);
    console.log('✓ link preview SSRF guard');

    // ICE servers
    r = await j('/api/calls/ice-servers', { token: A.token });
    assert.ok(r.data.iceServers.length >= 1);

    // calls
    let incoming = once(sb, 'incoming_call');
    res = await ack(sa, 'incoming_call', { to: B.user._id, type: 'video' });
    assert.ok(res.ok, JSON.stringify(res));
    const inc = await incoming;
    assert.equal(inc.from.name, 'Alice');
    const accepted = once(sa, 'accept_call');
    res = await ack(sb, 'accept_call', { callId: inc.callId });
    assert.ok(res.ok);
    await accepted;
    const offer = once(sb, 'webrtc_offer');
    sa.emit('webrtc_offer', { callId: inc.callId, description: { type: 'offer', sdp: 'x' } });
    assert.equal((await offer).description.sdp, 'x');
    const ice = once(sa, 'ice_candidate');
    sb.emit('ice_candidate', { callId: inc.callId, candidate: { candidate: 'c' } });
    await ice;
    const share = once(sb, 'start_screen_share');
    sa.emit('start_screen_share', { callId: inc.callId });
    await share;
    // outsider cannot inject into the call
    const se = io(BASE, { auth: { token: E.token } });
    await once(se, 'connect');
    let leaked = false;
    sb.once('webrtc_offer', () => { leaked = true; });
    se.emit('webrtc_offer', { callId: inc.callId, description: { type: 'offer', sdp: 'evil' } });
    // busy
    res = await ack(se, 'incoming_call', { to: B.user._id, type: 'audio' });
    assert.ok(res.busy, 'busy expected');
    await sleep(300);
    assert.ok(!leaked);
    await sleep(1200);
    const ended = once(sb, 'end_call');
    sa.emit('end_call', { callId: inc.callId });
    await ended;
    r = await j('/api/calls/history', { token: A.token });
    const h = r.data.calls.find((c) => c.status === 'completed');
    assert.ok(h, JSON.stringify(r.data.calls));
    assert.ok(h.duration >= 1);
    console.log('✓ call signaling, busy, authorization, history');

    // reject + cancel
    incoming = once(sb, 'incoming_call');
    res = await ack(sa, 'incoming_call', { to: B.user._id, type: 'audio' });
    const inc2 = await incoming;
    const rejected = once(sa, 'reject_call');
    sb.emit('reject_call', { callId: inc2.callId });
    await rejected;
    incoming = once(sb, 'incoming_call');
    await ack(sa, 'incoming_call', { to: B.user._id, type: 'audio' });
    const inc3 = await incoming;
    const cancelled = once(sb, 'end_call');
    sa.emit('end_call', { callId: inc3.callId });
    await cancelled;
    r = await j('/api/notifications', { token: B.token });
    assert.ok(r.data.notifications.some((n) => n.type === 'missed_call'));
    console.log('✓ reject / cancel / missed-call notification');

    // offline presence
    const off = once(sa, 'user_offline');
    sb.close();
    assert.equal((await off).userId, B.user._id);
    res = await ack(sa, 'incoming_call', { to: B.user._id, type: 'audio' });
    assert.ok(res.offline);
    console.log('✓ presence');
    console.log('\nALL BACKEND CHECKS PASSED');
  } catch (e) {
    console.error('FAILED:', e);
    process.exitCode = 1;
  } finally {
    server.kill();
    await mongo.stop();
    process.exit(process.exitCode || 0);
  }
})();

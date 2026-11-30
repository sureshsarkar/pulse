// Group call signaling (mesh, up to 8): start/join/leave rules, invites, signal relay isolation, capacity,
// membership checks and interaction with 1:1 calls.
const { runSuite, startStack, register, connect, once, ack, sleep } = require('./helpers');
const { io } = require('socket.io-client');

runSuite('Group calls', async (t) => {
  const stack = await startStack({ port: 5085, db: 'gcalls' });
  t.onCleanup(() => stack.stop());
  const { j } = stack;

  const A = await register(j, 'Alice'); const B = await register(j, 'Bob'); const C = await register(j, 'Carol'); const D = await register(j, 'Dave');
  const S = {};
  for (const [k, u] of Object.entries({ A, B, C, D })) S[k] = await connect(stack.base, u.token);
  t.onCleanup(() => Object.values(S).forEach((s) => s.close()));
  for (const u of [B, C]) await j(`/api/users/contacts/${u.user._id}`, { method: 'POST', token: A.token });
  const gid = (await j('/api/groups', { method: 'POST', token: A.token, body: { name: 'Call crew', memberIds: [B.user._id, C.user._id] } })).data.group._id;
  await sleep(300);

  // ---------- start rules
  let r = await ack(S.D, 'group_call_start', { groupId: gid, type: 'audio' });
  t.check('a non-member cannot start a call', r.ok === false && /not found/i.test(r.error), JSON.stringify(r));
  r = await ack(S.A, 'group_call_start', { groupId: gid, type: 'screen' });
  t.check('unknown call type rejected', r.ok === false);
  r = await ack(S.A, 'group_call_start', { groupId: 'nope', type: 'audio' });
  t.check('invalid group id rejected', r.ok === false);

  const bInvite = once(S.B, 'group_call_invite'); const cInvite = once(S.C, 'group_call_invite'); const dInvite = once(S.D, 'group_call_invite', 1200);
  r = await ack(S.A, 'group_call_start', { groupId: gid, type: 'video' });
  t.check('a member starts a group call', r.ok === true && r.callId && r.maxParticipants === 8, JSON.stringify(r).slice(0, 140));
  const callId = r.callId;
  t.check('the starter is the first participant', r.participants?.length === 1 && String(r.participants[0]._id) === A.user._id);
  const inv = await bInvite;
  t.check('online members are invited', inv?.callId === callId && inv.type === 'video' && inv.groupName === 'Call crew', JSON.stringify(inv));
  t.check('every member gets the invitation', (await cInvite)?.callId === callId);
  t.check('non-members are NOT invited', (await dInvite) === null);

  r = await ack(S.B, 'group_call_start', { groupId: gid, type: 'audio' });
  t.check('a group can only have one active call', r.ok === false && /already/i.test(r.error), JSON.stringify(r));
  r = await ack(S.A, 'group_call_start', { groupId: gid, type: 'audio' });
  t.check('the caller cannot start a second call while in one', r.ok === false);

  // ---------- joining
  r = await ack(S.D, 'group_call_join', { callId });
  t.check('a non-member cannot join the call', r.ok === false && /not a member/i.test(r.error), JSON.stringify(r));
  r = await ack(S.B, 'group_call_join', { callId: 'does-not-exist' });
  t.check('joining a call that does not exist fails', r.ok === false && /ended/i.test(r.error));
  const joined = once(S.A, 'group_call_peer_joined');
  r = await ack(S.B, 'group_call_join', { callId });
  t.check('a member joins', r.ok === true && r.participants.length === 1, JSON.stringify(r).slice(0, 120));
  const pj = await joined;
  t.check('existing participants are told someone joined', pj?.participant && String(pj.participant._id) === B.user._id, JSON.stringify(pj));
  r = await ack(S.B, 'group_call_join', { callId });
  t.check('joining twice is refused', r.ok === false);

  // ---------- signaling relay: only between participants, only valid types
  const offerAtA = once(S.A, 'group_call_signal');
  S.B.emit('group_call_signal', { callId, to: A.user._id, signal: { type: 'offer', sdp: 'v=0' } });
  const got = await offerAtA;
  t.check('a signal is relayed to the chosen participant', got?.from === B.user._id && got.signal.sdp === 'v=0', JSON.stringify(got));

  let leaked = false; S.C.on('group_call_signal', () => { leaked = true; }); S.D.on('group_call_signal', () => { leaked = true; });
  S.B.emit('group_call_signal', { callId, to: C.user._id, signal: { type: 'offer', sdp: 'x' } }); // C is not in the call yet
  S.D.emit('group_call_signal', { callId, to: A.user._id, signal: { type: 'offer', sdp: 'evil' } }); // D is not a participant
  S.B.emit('group_call_signal', { callId, to: D.user._id, signal: { type: 'offer', sdp: 'x' } });
  let spoofed = false; S.A.on('group_call_signal', (m) => { if (m.signal?.type === 'evil') spoofed = true; });
  S.B.emit('group_call_signal', { callId, to: A.user._id, signal: { type: 'evil', sdp: 'x' } });
  S.B.emit('group_call_signal', { callId, to: A.user._id, signal: null });
  await sleep(500);
  t.check('signals to/from people outside the call are dropped', !leaked);
  t.check('unknown signal types are dropped', !spoofed);

  // ---------- 1:1 calls and group calls exclude each other
  r = await ack(S.B, 'incoming_call', { to: D.user._id, type: 'audio' });
  t.check('someone in a group call cannot start a 1:1 call', r.ok === false && /already in a call/i.test(r.error), JSON.stringify(r));
  r = await ack(S.D, 'incoming_call', { to: B.user._id, type: 'audio' });
  t.check('and cannot be called 1:1 while in a group call (busy)', r.ok === false && (r.busy === true || /busy|another call/i.test(r.error)), JSON.stringify(r));

  // ---------- declines, leaving, and late invites
  const declined = once(S.A, 'group_call_declined');
  S.C.emit('group_call_decline', { callId });
  t.check('a declined invitation is reported', (await declined)?.userId === C.user._id);
  // a member who comes online during the call is re-invited
  S.C.close(); await sleep(300);
  const C2 = io(stack.base, { auth: { token: C.token }, transports: ['websocket'] }); t.onCleanup(() => C2.close());
  const lateInvite = once(C2, 'group_call_invite', 5000); // listener is attached before the server can emit
  t.check('a member who connects mid-call is re-invited', (await lateInvite)?.callId === callId);

  const left = once(S.A, 'group_call_peer_left');
  S.B.emit('group_call_leave', { callId });
  t.check('leaving tells the others', (await left)?.userId === B.user._id);
  r = await ack(S.B, 'incoming_call', { to: D.user._id, type: 'audio' });
  t.check('after leaving, the user is free to start 1:1 calls again', r.ok === true || r.busy === true || r.offline === true, JSON.stringify(r));
  S.B.emit('end_call', { callId: r.callId });

  // a participant who is removed from the group is cut off at their next signal
  r = await ack(C2, 'group_call_join', { callId });
  t.check('a member can join a call after being re-invited', r.ok === true, JSON.stringify(r).slice(0, 100));
  await j(`/api/groups/${gid}/members/${C.user._id}`, { method: 'DELETE', token: A.token });
  const ended = once(C2, 'group_call_ended', 3000);
  C2.emit('group_call_signal', { callId, to: A.user._id, signal: { type: 'offer', sdp: 'x' } });
  t.check('a removed member is dropped from the call (membership_changed)', (await ended)?.reason === 'membership_changed');

  S.A.emit('group_call_leave', { callId });
  C2.emit('group_call_leave', { callId });
  await sleep(400);
  r = await ack(S.B, 'group_call_join', { callId });
  t.check('once everyone has left, the call is gone and cannot be joined', r.ok === false && /ended/i.test(r.error), JSON.stringify(r));
  r = await ack(S.A, 'group_call_start', { groupId: gid, type: 'audio' });
  t.check('...and the group can start a new call afterwards', r.ok === true || /wait/i.test(r.error || ''), JSON.stringify(r));

  // ---------- capacity (8 participants max)
  const people = []; for (let i = 0; i < 9; i++) people.push(await register(j, `Big${i}`));
  const owner = people[0];
  for (const p of people.slice(1)) await j(`/api/users/contacts/${p.user._id}`, { method: 'POST', token: owner.token });
  const big = (await j('/api/groups', { method: 'POST', token: owner.token, body: { name: 'Big group', memberIds: people.slice(1).map((p) => p.user._id) } })).data.group._id;
  const socks = []; for (const p of people) socks.push(await connect(stack.base, p.token));
  t.onCleanup(() => socks.forEach((s) => s.close()));
  await sleep(300);
  const start = await ack(socks[0], 'group_call_start', { groupId: big, type: 'audio' });
  t.check('big group call starts', start.ok === true);
  let okJoins = 0;
  for (let i = 1; i < 8; i++) { const x = await ack(socks[i], 'group_call_join', { callId: start.callId }); if (x.ok) okJoins++; }
  t.check('up to 8 participants can be in a call', okJoins === 7, okJoins);
  r = await ack(socks[8], 'group_call_join', { callId: start.callId });
  t.check('the 9th participant is refused', r.ok === false && /up to 8/i.test(r.error), JSON.stringify(r));
});

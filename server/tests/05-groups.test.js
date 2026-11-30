// Group chat: creation rules, membership & roles, invites/approvals, realtime messages, reactions/edit/delete,
// uploads, reports, leaving, and strict isolation from non-members.
const { runSuite, startStack, register, connect, once, ack, sleep } = require('./helpers');

runSuite('Groups', async (t) => {
  const stack = await startStack({ port: 5081, db: 'groups' });
  t.onCleanup(() => stack.stop());
  const { j } = stack;

  const A = await register(j, 'Alice'); const B = await register(j, 'Bob'); const C = await register(j, 'Carol');
  const D = await register(j, 'Dave'); const E = await register(j, 'Erin');
  const sockets = {};
  for (const [k, u] of Object.entries({ A, B, C, D, E })) sockets[k] = await connect(stack.base, u.token);
  t.onCleanup(() => Object.values(sockets).forEach((s) => s.close()));
  const addContact = (me, other) => j(`/api/users/contacts/${other.user._id}`, { method: 'POST', token: me.token });
  await addContact(A, B); await addContact(A, C);

  // ---------- creation rules
  let r = await j('/api/groups', { method: 'POST', token: A.token, body: { name: 'T', memberIds: [B.user._id] } });
  t.check('group name must be at least 2 characters', r.status === 400, r.status);
  r = await j('/api/groups', { method: 'POST', token: A.token, body: { name: 'Team', memberIds: [] } });
  t.check('a group needs at least one other member', r.status === 400, r.status);
  r = await j('/api/groups', { method: 'POST', token: A.token, body: { name: 'Team', memberIds: ['not-an-id'] } });
  t.check('invalid member id rejected', r.status === 400, r.status);
  r = await j('/api/groups', { method: 'POST', token: A.token, body: { name: 'Team', memberIds: [D.user._id] } });
  t.check('groups can only be created with your contacts', r.status === 403, r.status);
  r = await j('/api/groups', { method: 'POST', body: { name: 'Team', memberIds: [B.user._id] } });
  t.check('creating a group requires login', r.status === 401);

  r = await j('/api/groups', { method: 'POST', token: A.token, body: { name: 'Team Alpha', description: 'hello', memberIds: [B.user._id, C.user._id] } });
  t.check('group is created', r.status === 201 && r.data.group?._id, JSON.stringify(r.data).slice(0, 160));
  const gid = r.data.group._id;
  const roles = Object.fromEntries(r.data.group.members.map((m) => [m.user._id, m.role]));
  t.check('creator is owner, others are members', roles[A.user._id] === 'owner' && roles[B.user._id] === 'member' && roles[C.user._id] === 'member', JSON.stringify(roles));

  // ---------- isolation from non-members
  r = await j('/api/groups', { token: B.token });
  t.check('members see the group in their list', r.data.groups?.some((g) => g._id === gid));
  r = await j('/api/groups', { token: D.token });
  t.check('non-members do not see the group', !r.data.groups?.some((g) => g._id === gid));
  r = await j(`/api/groups/${gid}`, { token: D.token });
  t.check('non-member cannot open group details', [403, 404].includes(r.status), r.status);
  r = await j(`/api/groups/${gid}/messages`, { token: D.token });
  t.check('non-member cannot read group messages', [403, 404].includes(r.status), r.status);
  r = await j(`/api/groups/${gid}/activity`, { token: D.token });
  t.check('non-member cannot read group activity', [403, 404].includes(r.status), r.status);

  // ---------- realtime messaging
  let aGot = once(sockets.A, 'group_receive_message'); let cGot = once(sockets.C, 'group_receive_message'); let dGot = once(sockets.D, 'group_receive_message', 1200);
  const sent = await ack(sockets.B, 'send_group_message', { groupId: gid, text: 'hello team', tempId: 'x1' });
  t.check('member can send a group message', sent.ok === true, JSON.stringify(sent).slice(0, 140));
  t.check('other members receive it in realtime', (await aGot)?.text === 'hello team' && (await cGot)?.text === 'hello team');
  t.check('non-member does not receive it', (await dGot) === null);
  const msgId = sent.message?._id;
  r = await ack(sockets.D, 'send_group_message', { groupId: gid, text: 'intruder' });
  t.check('non-member cannot send to the group', r.ok === false, JSON.stringify(r).slice(0, 100));
  r = await ack(sockets.B, 'send_group_message', { groupId: gid, text: '   ' });
  t.check('empty group message rejected', r.ok === false);
  r = await ack(sockets.B, 'send_group_message', { groupId: 'nope', text: 'x' });
  t.check('invalid group id rejected', r.ok === false);
  const rep = await ack(sockets.C, 'send_group_message', { groupId: gid, text: 'replying', replyToMessageId: msgId });
  t.check('reply inside a group works', rep.ok === true);
  r = await ack(sockets.C, 'send_group_message', { groupId: gid, text: 'bad reply', replyToMessageId: '64b000000000000000000000' });
  t.check('reply to a missing message rejected', r.ok === false);
  r = await ack(sockets.B, 'send_group_message', { groupId: gid, text: '<img src=x onerror=alert(1)>' });
  t.check('HTML in group messages stays plain text', r.ok === true && r.message.text.includes('<img'));

  r = await j(`/api/groups/${gid}/messages`, { token: A.token });
  t.check('history returns the messages for members', r.data.messages?.length >= 3, r.data.messages?.length);
  r = await j(`/api/groups/${gid}/messages/${msgId}`, { token: C.token });
  t.check('a single message can be fetched by members', r.status === 200 && r.data.message?.text === 'hello team', r.status);

  // ---------- reactions, edit, delete
  r = await j(`/api/groups/${gid}/messages/${msgId}/reaction`, { method: 'PUT', token: C.token, body: { emoji: '👍' } });
  t.check('member can react to a message', r.status === 200 && r.data.message.reactions.length === 1, JSON.stringify(r.data).slice(0, 120));
  r = await j(`/api/groups/${gid}/messages/${msgId}/reaction`, { method: 'PUT', token: C.token, body: { emoji: '👍' } });
  t.check('same reaction again removes it (toggle)', r.data.message.reactions.length === 0);
  r = await j(`/api/groups/${gid}/messages/${msgId}/reaction`, { method: 'PUT', token: C.token, body: { emoji: 'x'.repeat(20) } });
  t.check('invalid reaction rejected', r.status === 400);
  r = await j(`/api/groups/${gid}/messages/${msgId}/reaction`, { method: 'PUT', token: D.token, body: { emoji: '👍' } });
  t.check('non-member cannot react', [403, 404].includes(r.status));

  r = await j(`/api/groups/${gid}/messages/${msgId}`, { method: 'PATCH', token: B.token, body: { text: 'hello team (edited)' } });
  t.check('sender can edit their message', r.status === 200 && r.data.message.text === 'hello team (edited)' && r.data.message.editedAt, JSON.stringify(r.data).slice(0, 120));
  r = await j(`/api/groups/${gid}/messages/${msgId}`, { method: 'PATCH', token: C.token, body: { text: 'hijack' } });
  t.check("others cannot edit someone's message", r.status === 403);
  r = await j(`/api/groups/${gid}/messages/${msgId}`, { method: 'PATCH', token: A.token, body: { text: 'owner hijack' } });
  t.check('even the owner cannot edit another person\'s text', r.status === 403);
  r = await j(`/api/groups/${gid}/messages/${msgId}`, { method: 'PATCH', token: B.token, body: { text: '' } });
  t.check('empty edit rejected', r.status === 400);

  const m2 = (await ack(sockets.B, 'send_group_message', { groupId: gid, text: 'to delete' })).message;
  r = await j(`/api/groups/${gid}/messages/${m2._id}`, { method: 'DELETE', token: C.token });
  t.check('a regular member cannot delete someone else\'s message', r.status === 403);
  r = await j(`/api/groups/${gid}/messages/${m2._id}`, { method: 'DELETE', token: A.token });
  t.check('the owner/admin can delete any message', r.status === 200 && r.data.deleted === true);
  r = await j(`/api/groups/${gid}/messages/${m2._id}`, { token: B.token });
  t.check('deleted message no longer exposes its text', !r.data.message?.text, JSON.stringify(r.data).slice(0, 120));
  r = await j(`/api/groups/${gid}/messages/${msgId}`, { method: 'PATCH', token: B.token, body: { text: 'x' } });
  t.check('editing still works on live messages after another was deleted', r.status === 200);

  // ---------- members & roles
  r = await j(`/api/groups/${gid}/members`, { method: 'POST', token: B.token, body: { memberIds: [D.user._id] } });
  t.check('a regular member cannot add people', r.status === 403);
  r = await j(`/api/groups/${gid}/members`, { method: 'POST', token: A.token, body: { memberIds: [D.user._id] } });
  t.check('admin can only add their own contacts', r.status === 403, r.status);
  await addContact(A, D);
  const removedEvt = once(sockets.D, 'group_removed', 4000);
  r = await j(`/api/groups/${gid}/members`, { method: 'POST', token: A.token, body: { memberIds: [D.user._id] } });
  t.check('owner adds a contact to the group', r.status === 200 && r.data.group.members.length === 4, r.status);
  r = await j(`/api/groups/${gid}/messages`, { token: D.token });
  t.check('new member can read the group', r.status === 200);
  r = await j(`/api/groups/${gid}/members/${D.user._id}`, { method: 'DELETE', token: B.token });
  t.check('a regular member cannot remove people', r.status === 403);
  r = await j(`/api/groups/${gid}/members/${D.user._id}`, { method: 'DELETE', token: A.token });
  t.check('admin can remove a member', r.status === 200, r.status);
  t.check('the removed member is told (group_removed)', (await removedEvt)?.groupId === gid);
  r = await j(`/api/groups/${gid}/messages`, { token: D.token });
  t.check('removed member loses access immediately', [403, 404].includes(r.status), r.status);
  r = await ack(sockets.D, 'send_group_message', { groupId: gid, text: 'still here?' });
  t.check('removed member cannot send any more', r.ok === false);

  r = await j(`/api/groups/${gid}/members/${B.user._id}/role`, { method: 'PATCH', token: C.token, body: { role: 'admin' } });
  t.check('a regular member cannot change roles', r.status === 403);
  r = await j(`/api/groups/${gid}/members/${B.user._id}/role`, { method: 'PATCH', token: A.token, body: { role: 'admin' } });
  t.check('owner promotes a member to admin', r.status === 200, r.status);
  r = await j(`/api/groups/${gid}/members/${A.user._id}/role`, { method: 'PATCH', token: B.token, body: { role: 'member' } });
  t.check('the owner role cannot be changed', r.status === 400 || r.status === 403, r.status);
  r = await j(`/api/groups/${gid}/members/${A.user._id}`, { method: 'DELETE', token: B.token });
  t.check('an admin cannot remove the owner', r.status === 403, r.status);
  r = await j(`/api/groups/${gid}/members/${B.user._id}/role`, { method: 'PATCH', token: A.token, body: { role: 'superuser' } });
  t.check('unknown role rejected', r.status === 400);

  // ---------- group settings
  r = await j(`/api/groups/${gid}`, { method: 'PATCH', token: A.token, body: { name: 'Team Beta' } });
  t.check('admin renames the group', r.status === 200 && r.data.group.name === 'Team Beta');
  r = await j(`/api/groups/${gid}`, { method: 'PATCH', token: A.token, body: { name: 'x' } });
  t.check('too-short group name rejected', r.status === 400);
  r = await j(`/api/groups/${gid}`, { method: 'PATCH', token: A.token, body: { onlyAdminsCanEditInfo: 'yes' } });
  t.check('settings must be real booleans', r.status === 400);
  await j(`/api/groups/${gid}`, { method: 'PATCH', token: A.token, body: { onlyAdminsCanEditInfo: true } });
  r = await j(`/api/groups/${gid}`, { method: 'PATCH', token: C.token, body: { name: 'Carol rules' } });
  t.check('only admins can edit info when restricted', r.status === 403);
  r = await j(`/api/groups/${gid}`, { method: 'PATCH', token: C.token, body: { onlyAdminsCanEditInfo: false } });
  t.check('members cannot change group settings', r.status === 403);
  r = await j(`/api/groups/${gid}/mute`, { method: 'PUT', token: C.token, body: { muted: true } });
  t.check('a member can mute the group for themselves', r.status === 200 && r.data.muted === true);
  r = await j(`/api/groups/${gid}/mute`, { method: 'PUT', token: C.token, body: { muted: 'yes' } });
  t.check('mute must be a boolean', r.status === 400);

  // ---------- invites and join approval
  r = await j(`/api/groups/${gid}/invite`, { method: 'POST', token: C.token, body: {} });
  t.check('only admins can create invite links', r.status === 403);
  r = await j(`/api/groups/${gid}/invite`, { method: 'POST', token: A.token, body: {} });
  t.check('admin creates an invite link', r.status === 200 && r.data.inviteCode && r.data.inviteUrl.includes(r.data.inviteCode), JSON.stringify(r.data).slice(0, 100));
  const code = r.data.inviteCode;
  r = await j(`/api/groups/${gid}/invite`, { method: 'POST', token: A.token, body: { origin: 'https://evil.example' } });
  t.check('invite link never uses an untrusted origin', !r.data.inviteUrl?.startsWith('https://evil.example'), r.data.inviteUrl);
  const rotated = r.data.inviteCode;
  t.check('creating a new invite link rotates the code', rotated && rotated !== code);
  r = await j(`/api/groups/join/${code}`, { method: 'POST', token: E.token });
  t.check('the previous invite code stops working', r.status === 404, r.status);
  r = await j('/api/groups/join/does-not-exist', { method: 'POST', token: E.token });
  t.check('invalid invite code → 404', r.status === 404);
  r = await j(`/api/groups/join/${rotated}`, { method: 'POST', token: E.token });
  t.check('anyone with the latest code can join when no approval is needed', r.status === 200, r.status);

  await j(`/api/groups/${gid}`, { method: 'PATCH', token: A.token, body: { approvalRequired: true } });
  const F = await register(j, 'Frank'); const G = await register(j, 'Grace');
  const code2 = (await j(`/api/groups/${gid}/invite`, { method: 'POST', token: A.token, body: {} })).data.inviteCode;
  r = await j(`/api/groups/join/${code2}`, { method: 'POST', token: F.token });
  t.check('with approval on, joining creates a request', r.status === 200 && r.data.requested === true, JSON.stringify(r.data));
  r = await j(`/api/groups/${gid}/messages`, { token: F.token });
  t.check('a pending requester cannot read messages yet', [403, 404].includes(r.status));
  r = await j('/api/groups/join/' + code2, { method: 'POST', token: G.token });
  const det = await j(`/api/groups/${gid}`, { token: A.token });
  const reqs = det.data.joinRequests || [];
  t.check('admins see the pending requests', reqs.length >= 2, reqs.length);
  const reqF = reqs.find((q) => String(q.user?._id || q.user) === F.user._id);
  const reqG = reqs.find((q) => String(q.user?._id || q.user) === G.user._id);
  r = await j(`/api/groups/${gid}/requests/${reqF._id}`, { method: 'POST', token: C.token, body: { approve: true } });
  t.check('regular members cannot review requests', r.status === 403);
  r = await j(`/api/groups/${gid}/requests/${reqF._id}`, { method: 'POST', token: A.token, body: { approve: true } });
  t.check('admin approves a request', r.status === 200);
  r = await j(`/api/groups/${gid}/messages`, { token: F.token });
  t.check('approved user can now read the group', r.status === 200);
  r = await j(`/api/groups/${gid}/requests/${reqG._id}`, { method: 'POST', token: A.token, body: { approve: false } });
  r = await j(`/api/groups/${gid}/messages`, { token: G.token });
  t.check('rejected user stays out', [403, 404].includes(r.status));

  // ---------- reports
  r = await j(`/api/groups/${gid}/reports`, { method: 'POST', token: C.token, body: { reason: 'ab' } });
  t.check('report needs a real reason', r.status === 400);
  r = await j(`/api/groups/${gid}/reports`, { method: 'POST', token: C.token, body: { reason: 'spam in this group', messageId: msgId } });
  t.check('member can report a message', [200, 201].includes(r.status), r.status);
  r = await j(`/api/groups/${gid}/reports`, { method: 'POST', token: C.token, body: { reason: 'spam', messageId: '64b000000000000000000000' } });
  t.check('reporting a message that does not exist → 404', r.status === 404);
  r = await j(`/api/groups/${gid}/reports`, { method: 'POST', token: D.token, body: { reason: 'spam from outsider' } });
  t.check('non-members cannot file reports', [403, 404].includes(r.status));

  // ---------- file upload / download
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001', 'hex');
  const form = (buf, name, type, extra = {}) => { const fd = new FormData(); fd.append('file', new Blob([buf], { type }), name); for (const [k, v] of Object.entries(extra)) fd.append(k, v); return fd; };
  const up = (token, fd) => fetch(`${stack.base}/api/groups/${gid}/messages/upload`, { method: 'POST', headers: token ? { authorization: `Bearer ${token}` } : {}, body: fd });
  let res = await up(B.token, form(png, 'pic.png', 'image/png', { text: 'look' }));
  let data = await res.json();
  t.check('member uploads an image to the group', res.status === 201 || res.status === 200, `${res.status} ${JSON.stringify(data).slice(0, 140)}`);
  const att = data.message?.attachment;
  t.check('attachment is stored with a random file id', /^[a-f0-9]{48}$/i.test(att?.fileId || ''), JSON.stringify(att));
  res = await up(B.token, form(Buffer.from('<?php echo 1; ?>'), 'x.png', 'image/png'));
  t.check('fake image (script with image MIME) rejected', res.status === 415, res.status);
  res = await up(null, form(png, 'pic.png', 'image/png'));
  t.check('upload requires login', res.status === 401);
  res = await up(D.token, form(png, 'pic.png', 'image/png'));
  t.check('non-members cannot upload', [403, 404].includes(res.status), res.status);
  res = await fetch(`${stack.base}/api/groups/${gid}/files/${att.fileId}`, { headers: { authorization: `Bearer ${C.token}` } });
  t.check('members can download the file', res.status === 200, res.status);
  res = await fetch(`${stack.base}/api/groups/${gid}/files/${att.fileId}`, { headers: { authorization: `Bearer ${D.token}` } });
  t.check('non-members cannot download the file', [403, 404].includes(res.status), res.status);
  res = await fetch(`${stack.base}/api/groups/${gid}/files/..%2f..%2fserver.js`, { headers: { authorization: `Bearer ${C.token}` } });
  t.check('path traversal on file download blocked', [400, 404].includes(res.status), res.status);
  res = await fetch(`${stack.base}/api/groups/${gid}/files/${att.fileId}`);
  t.check('file download requires login', res.status === 401);

  // ---------- leaving, ownership transfer, last member cleanup
  r = await j(`/api/groups/${gid}/leave`, { method: 'POST', token: A.token });
  t.check('owner can leave', r.status === 200);
  r = await j(`/api/groups/${gid}`, { token: B.token });
  const owner = r.data.group?.members?.find((m) => m.role === 'owner');
  t.check('ownership passes to an admin when the owner leaves', owner && owner.user._id === B.user._id, JSON.stringify(owner));
  r = await j(`/api/groups/${gid}/messages`, { token: A.token });
  t.check('a member who left loses access', [403, 404].includes(r.status));

  const pair = (await j('/api/groups', { method: 'POST', token: A.token, body: { name: 'Pair', memberIds: [B.user._id] } })).data.group._id;
  await ack(sockets.A, 'send_group_message', { groupId: pair, text: 'bye' });
  await j(`/api/groups/${pair}/leave`, { method: 'POST', token: A.token });
  await j(`/api/groups/${pair}/leave`, { method: 'POST', token: B.token });
  await sleep(300);
  const left = await stack.db.collection('groupmessages').countDocuments({ group: new (require('mongoose').Types.ObjectId)(pair) });
  t.check('when the last member leaves, the group\'s messages are deleted', left === 0, left);
});

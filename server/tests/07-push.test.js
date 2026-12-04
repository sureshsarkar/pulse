// Web-push: configuration states, subscription lifecycle & ownership, delivery receipts from the service worker.
const { runSuite, startStack, register, connect, once, ack, sleep } = require('./helpers');
const webpush = require('web-push');

runSuite('Push', async (t) => {
  // ---------- server WITHOUT VAPID keys: push is cleanly "not configured"
  const off = await startStack({ port: 5083, db: 'push', env: { VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '' } });
  t.onCleanup(() => off.stop());
  const U0 = await register(off.j, 'Nopush');
  let r = await off.j('/api/push/public-key');
  t.check('without VAPID keys the public key is null', r.status === 200 && r.data.publicKey === null, JSON.stringify(r.data));
  r = await off.j('/api/push/subscribe', { method: 'POST', token: U0.token, body: { endpoint: 'https://push.example/x', keys: { p256dh: 'a', auth: 'b' } } });
  t.check('subscribing is refused with 503 when push is not configured', r.status === 503, r.status);

  // ---------- server WITH VAPID keys
  const keys = webpush.generateVAPIDKeys();
  const on = await startStack({ port: 5084, db: 'push2', env: { VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey, VAPID_SUBJECT: 'mailto:test@example.com' } });
  t.onCleanup(() => on.stop());
  const { j, db } = on;
  const R = await register(j, 'Receiver'); const S = await register(j, 'Sender'); const X = await register(j, 'Other');

  r = await j('/api/push/public-key');
  t.check('public key is served when configured', r.data.publicKey === keys.publicKey);
  t.check('the private key is never exposed', !JSON.stringify(r.data).includes(keys.privateKey));

  const sub = (n) => ({ endpoint: `https://localhost:9/push/${n}`, keys: { p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM', auth: 'tBHItJI5svbpez7KI4CCXg' } });
  r = await j('/api/push/subscribe', { method: 'POST', body: sub('r1') });
  t.check('subscribe requires login', r.status === 401, r.status);
  r = await j('/api/push/subscribe', { method: 'POST', token: R.token, body: { endpoint: 'https://localhost:9/x' } });
  t.check('subscription without keys rejected', r.status === 400, r.status);
  r = await j('/api/push/subscribe', { method: 'POST', token: R.token, body: { keys: { p256dh: 'a', auth: 'b' } } });
  t.check('subscription without endpoint rejected', r.status === 400, r.status);
  r = await j('/api/push/subscribe', { method: 'POST', token: R.token, body: sub('r1') });
  t.check('a valid subscription is stored', r.status === 200 || r.status === 201, r.status);
  await j('/api/push/subscribe', { method: 'POST', token: R.token, body: sub('r1') });
  t.check('subscribing the same device twice does not duplicate', (await db.collection('pushsubscriptions').countDocuments({ endpoint: sub('r1').endpoint })) === 1);

  // ---------- unsubscribe is scoped to the owner
  r = await j('/api/push/subscribe', { method: 'DELETE', token: X.token, body: { endpoint: sub('r1').endpoint } });
  t.check("another user cannot remove my device's subscription", (await db.collection('pushsubscriptions').countDocuments({ endpoint: sub('r1').endpoint })) === 1);
  r = await j('/api/push/subscribe', { method: 'DELETE', token: R.token, body: {} });
  t.check('unsubscribe without an endpoint is harmless', r.status === 200);
  await j('/api/push/subscribe', { method: 'POST', token: R.token, body: sub('tmp') });
  await j('/api/push/subscribe', { method: 'DELETE', token: R.token, body: { endpoint: sub('tmp').endpoint } });
  t.check('the owner can unsubscribe a device', (await db.collection('pushsubscriptions').countDocuments({ endpoint: sub('tmp').endpoint })) === 0);

  // ---------- push must never break messaging (the fake endpoint is unreachable)
  const sS = await connect(on.base, S.token);
  t.onCleanup(() => sS.close());
  const sent = await ack(sS, 'send_message', { to: R.user._id, text: 'offline message' }); // R has no socket -> status "sent"
  t.check('sending still works when the recipient\'s push endpoint is unreachable', sent.ok === true, JSON.stringify(sent).slice(0, 100));
  t.check('message to an offline user starts as "sent"', sent.message?.status === 'sent', sent.message?.status);
  const mid = sent.message._id;

  // ---------- delivery receipts (called by the service worker, authenticated by the endpoint itself)
  r = await j('/api/push/delivery-ack', { method: 'POST', body: {} });
  t.check('receipt without fields rejected', r.status === 400);
  r = await j('/api/push/delivery-ack', { method: 'POST', body: { endpoint: 'https://localhost:9/unknown', messageId: mid } });
  t.check('receipt from an unknown device is ignored (204)', r.status === 204, r.status);
  await j('/api/push/subscribe', { method: 'POST', token: X.token, body: sub('x1') });
  r = await j('/api/push/delivery-ack', { method: 'POST', body: { endpoint: sub('x1').endpoint, messageId: mid } });
  t.check("another user's device cannot confirm delivery of my message", r.data.delivered === false, JSON.stringify(r.data));
  t.check('...and the message is still "sent"', (await db.collection('messages').findOne({ text: 'offline message' })).status === 'sent');

  const deliveredEvt = once(sS, 'messages_delivered', 4000);
  r = await j('/api/push/delivery-ack', { method: 'POST', body: { endpoint: sub('r1').endpoint, messageId: mid } });
  t.check('the recipient\'s device confirms delivery', r.status === 200 && r.data.delivered === true, JSON.stringify(r.data));
  t.check('message becomes "delivered"', (await db.collection('messages').findOne({ text: 'offline message' })).status === 'delivered');
  const evt = await deliveredEvt;
  t.check('the sender is notified in realtime', Array.isArray(evt?.messageIds) && evt.messageIds.includes(mid), JSON.stringify(evt));
  r = await j('/api/push/delivery-ack', { method: 'POST', body: { endpoint: sub('r1').endpoint, messageId: mid } });
  t.check('replaying a receipt does nothing', r.data.delivered === false);

  // ---------- group delivery receipts
  await j(`/api/users/contacts/${R.user._id}`, { method: 'POST', token: S.token });
  const g = (await j('/api/groups', { method: 'POST', token: S.token, body: { name: 'Push group', memberIds: [R.user._id] } })).data.group._id;
  const gm = await ack(sS, 'send_group_message', { groupId: g, text: 'group hello' });
  t.check('group message sent', gm.ok === true, JSON.stringify(gm).slice(0, 100));
  r = await j('/api/push/delivery-ack', { method: 'POST', body: { endpoint: sub('r1').endpoint, messageId: gm.message._id, groupId: g } });
  t.check('a group member\'s device confirms group delivery', r.data.delivered === true, JSON.stringify(r.data));
  r = await j('/api/push/delivery-ack', { method: 'POST', body: { endpoint: sub('x1').endpoint, messageId: gm.message._id, groupId: g } });
  t.check('a device of a non-member cannot confirm group delivery', r.status === 204, r.status);
  const stored = await db.collection('groupmessages').findOne({ text: 'group hello' });
  t.check('delivery is recorded per member (sender excluded)', (stored.deliveredBy || []).map(String).includes(R.user._id) && !(stored.deliveredBy || []).map(String).includes(S.user._id));
  // ---------- native Android app: Firebase device tokens (stored independently of web push)
  const fcm = (n) => 'fcm-token-' + String(n).repeat(30);
  r = await j('/api/push/fcm-token', { method: 'POST', body: { token: fcm('a') } });
  t.check('registering an FCM token requires login', r.status === 401, r.status);
  r = await j('/api/push/status');
  t.check('push status requires login', r.status === 401, r.status);
  r = await j('/api/push/status', { token: R.token });
  t.check('push status reports Firebase is not configured here and no devices', r.status === 200 && r.data.fcmConfigured === false && r.data.devices === 0, JSON.stringify(r.data));
  r = await j('/api/push/fcm-token', { method: 'POST', token: R.token, body: { token: 'short' } });
  t.check('a malformed FCM token is rejected', r.status === 400, r.status);
  r = await j('/api/push/fcm-token', { method: 'POST', token: R.token, body: { token: fcm('a') } });
  t.check('a valid FCM token is stored', r.status === 200 && r.data.enabled === true, r.status);
  await j('/api/push/fcm-token', { method: 'POST', token: R.token, body: { token: fcm('a') } });
  t.check('registering the same app install twice does not duplicate', (await db.collection('fcmtokens').countDocuments({ token: fcm('a') })) === 1);
  r = await j('/api/push/fcm-token', { method: 'POST', token: X.token, body: { token: fcm('a') } });
  t.check('a token re-registered by another login moves to that user (shared phone)', String((await db.collection('fcmtokens').findOne({ token: fcm('a') })).user) === X.user._id);
  await j('/api/push/fcm-token', { method: 'POST', token: R.token, body: { token: fcm('a') } });

  const sent2 = await ack(sS, 'send_message', { to: R.user._id, text: 'fcm message' });
  r = await j('/api/push/delivery-ack', { method: 'POST', body: { token: fcm('zzz'), messageId: sent2.message._id } });
  t.check('a receipt from an unknown app install is ignored (204)', r.status === 204, r.status);
  await j('/api/push/fcm-token', { method: 'POST', token: X.token, body: { token: fcm('x') } });
  r = await j('/api/push/delivery-ack', { method: 'POST', body: { token: fcm('x'), messageId: sent2.message._id } });
  t.check("another user's app install cannot confirm delivery of my message", r.data.delivered === false, JSON.stringify(r.data));
  const evt2 = once(sS, 'messages_delivered', 4000);
  r = await j('/api/push/delivery-ack', { method: 'POST', body: { token: fcm('a'), messageId: sent2.message._id } });
  t.check("the recipient's Android app confirms delivery", r.data.delivered === true, JSON.stringify(r.data));
  t.check('...and the sender gets the double tick in realtime', (await evt2)?.messageIds?.includes(sent2.message._id) === true);
  r = await j('/api/push/fcm-token', { method: 'DELETE', token: X.token, body: { token: fcm('a') } });
  t.check("another user cannot remove my device's token", (await db.collection('fcmtokens').countDocuments({ token: fcm('a') })) === 1);
  await j('/api/push/fcm-token', { method: 'DELETE', token: R.token, body: { token: fcm('a') } });
  t.check('the owner can unregister the device (logout)', (await db.collection('fcmtokens').countDocuments({ token: fcm('a') })) === 0);
  // ---------- a closed app has no socket but can be rung through its push notification
  await j('/api/push/fcm-token', { method: 'POST', token: R.token, body: { token: 'fcm-token-' + 'c'.repeat(30) } });
  const ring = await ack(sS, 'incoming_call', { to: R.user._id, type: 'audio' });
  t.check('calling a user with no socket but a push device rings instead of failing as offline', ring.ok === true && !ring.offline, JSON.stringify(ring).slice(0, 120));
  if (ring.callId) await ack(sS, 'end_call', { callId: ring.callId });
  await j('/api/push/subscribe', { method: 'DELETE', token: X.token, body: { endpoint: sub('x1').endpoint } });
  await db.collection('fcmtokens').deleteMany({ user: new (require('mongoose').Types.ObjectId)(X.user._id) });
  const offline = await ack(sS, 'incoming_call', { to: X.user._id, type: 'audio' });
  t.check('calling an offline user with no push device still fails as offline', offline.ok === false && offline.offline === true, JSON.stringify(offline).slice(0, 120));
  await sleep(200);
});

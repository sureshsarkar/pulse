const PushSubscription = require('../models/PushSubscription');
const FcmToken = require('../models/FcmToken');
const { enabled: fcmEnabled, problemText: fcmProblem } = require('../services/fcm');
const { ready } = require('../services/push');
const asyncHandler = require('../utils/asyncHandler');
const ApiError = require('../utils/ApiError');
const Message = require('../models/Message');
const Group = require('../models/Group');
const GroupMessage = require('../models/GroupMessage');
const { emitToUser } = require('../sockets/state');

exports.publicKey = (_req, res) => res.json({ publicKey: ready() ? require('../config/env').vapidPublicKey : null });

exports.subscribe = asyncHandler(async (req, res) => {
  const sub = req.body;
  if (!ready()) throw new ApiError(503, 'Push notifications are not configured on the server');
  if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) throw new ApiError(400, 'Invalid push subscription');
  await PushSubscription.findOneAndUpdate(
    { endpoint: sub.endpoint },
    { user: req.user._id, endpoint: sub.endpoint, keys: sub.keys, ackUrl: `${req.protocol}://${req.get('host')}/api/push/delivery-ack` },
    { upsert: true, returnDocument: 'after', runValidators: true }
  );
  res.json({ enabled: true });
});

// The push endpoint URL acts as a per-device bearer credential for the service worker ack.
exports.deliveryAck = asyncHandler(async (req, res) => {
  const { endpoint, token, messageId, groupId } = req.body || {};
  if ((!endpoint && !token) || !messageId) throw new ApiError(400, 'Invalid delivery receipt');
  // web push devices identify themselves by their push endpoint, the Android app by its FCM token
  const subscription = endpoint
    ? await PushSubscription.findOne({ endpoint }).select('user')
    : await FcmToken.findOne({ token: String(token) }).select('user');
  if (!subscription) return res.status(204).end();
  if (groupId) {
    const group = await Group.findOne({ _id: groupId, 'members.user': subscription.user }).select('_id');
    if (!group) return res.status(204).end();
    const message = await GroupMessage.findOneAndUpdate(
      { _id: messageId, group: group._id, sender: { $ne: subscription.user }, deliveredBy: { $ne: subscription.user } },
      { $addToSet: { deliveredBy: subscription.user } },
      { returnDocument: 'after' }
    ).select('_id');
    if (message) req.app.get('io')?.to(`group:${group._id}`).emit('group_receipts_updated', { groupId: String(group._id), messageIds: [String(message._id)], userId: String(subscription.user), delivered: true });
    return res.json({ delivered: Boolean(message) });
  }
  const message = await Message.findOneAndUpdate(
    { _id: messageId, receiver: subscription.user, status: 'sent' },
    { $set: { status: 'delivered', deliveredAt: new Date() } },
    { returnDocument: 'after' }
  ).select('_id sender');
  if (message) emitToUser(req.app.get('io'), message.sender, 'messages_delivered', { messageIds: [String(message._id)] });
  res.json({ delivered: Boolean(message) });
});

// Native Android app: store / remove this install's Firebase token.
exports.registerFcm = asyncHandler(async (req, res) => {
  const token = String(req.body?.token || '');
  if (token.length < 20 || token.length > 4096) throw new ApiError(400, 'Invalid device token');
  await FcmToken.findOneAndUpdate(
    { token },
    { user: req.user._id, token, platform: 'android', ackUrl: `${req.protocol}://${req.get('host')}/api/push/delivery-ack` },
    { upsert: true, returnDocument: 'after', runValidators: true }
  );
  res.json({ enabled: true });
});

// Lets the Android app show whether notifications can actually reach this phone.
exports.status = asyncHandler(async (req, res) => {
  res.json({ fcmConfigured: fcmEnabled(), fcmProblem: fcmProblem(), devices: await FcmToken.countDocuments({ user: req.user._id }) });
});

exports.unregisterFcm = asyncHandler(async (req, res) => {
  if (req.body?.token) await FcmToken.deleteOne({ user: req.user._id, token: String(req.body.token) });
  res.json({ enabled: false });
});

exports.unsubscribe = asyncHandler(async (req, res) => {
  if (req.body?.endpoint) await PushSubscription.deleteOne({ user: req.user._id, endpoint: req.body.endpoint });
  res.json({ enabled: false });
});

const mongoose = require('mongoose');

// One row per Android app install. The token is also the device's bearer credential for delivery receipts.
const fcmTokenSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  token: { type: String, required: true, unique: true },
  platform: { type: String, default: 'android' },
  ackUrl: { type: String, default: '' },
}, { timestamps: true });

module.exports = mongoose.model('FcmToken', fcmTokenSchema);

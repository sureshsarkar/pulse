// Firebase Cloud Messaging for the native Android app (the WebView app cannot use web push).
// Configure with FIREBASE_SERVICE_ACCOUNT_BASE64 (base64 of the service-account JSON) or FIREBASE_SERVICE_ACCOUNT (raw JSON).
const FcmToken = require('../models/FcmToken');

let messaging = null;
let attempted = false;
let problem = 'FIREBASE_SERVICE_ACCOUNT_BASE64 is not set on the server';
let override = null; // tests inject a fake sender

function loadCredentials() {
  const b64 = process.env.FIREBASE_SERVICE_ACCOUNT_BASE64;
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  const text = b64 ? Buffer.from(b64, 'base64').toString('utf8') : raw;
  if (!text) return null;
  const json = JSON.parse(text);
  if (json.private_key) json.private_key = json.private_key.replace(/\\n/g, '\n');
  return json;
}

function getMessaging() {
  if (messaging || attempted) return messaging;
  attempted = true;
  try {
    const credentials = loadCredentials();
    if (!credentials) return null;
    problem = '';
    // modular API (firebase-admin v12+): the old admin.credential / admin.initializeApp namespace is gone
    const { initializeApp, cert } = require('firebase-admin/app');
    const { getMessaging: messagingFor } = require('firebase-admin/messaging');
    const app = initializeApp({ credential: cert(credentials) }, 'pulse-fcm');
    messaging = messagingFor(app);
  } catch (err) {
    problem = `the Firebase key is invalid (${err.message.slice(0, 80)})`;
    console.error('[fcm] disabled - invalid Firebase credentials:', err.message);
  }
  return messaging;
}

const enabled = () => Boolean(override || getMessaging());
const problemText = () => (enabled() ? '' : problem);
const setSenderForTests = (fn) => { override = fn; };

const str = (v) => (v === undefined || v === null ? '' : String(v));

async function sendFcm(userId, payload) {
  if (!enabled()) return;
  const rows = await FcmToken.find({ user: userId }).lean();
  if (!rows.length) return;
  const call = payload.kind === 'call';
  await Promise.all(rows.map(async (row) => {
    // data-only so the app's own service decides how to show it and can confirm delivery
    const data = {
      kind: str(payload.kind), title: str(payload.title), body: str(payload.body), url: str(payload.url), tag: str(payload.tag),
      unread: str(payload.unread), messageId: str(payload.messageId), groupId: str(payload.groupId), callId: str(payload.callId),
      type: str(payload.type), token: row.token,
      ackUrl: payload.kind === 'message' && payload.messageId ? row.ackUrl || '' : '',
    };
    const message = { token: row.token, data, android: { priority: 'high', ttl: call ? 60 * 1000 : 24 * 3600 * 1000 } };
    try {
      if (override) await override(message); else await getMessaging().send(message);
    } catch (err) {
      const code = err.code || '';
      if (code.includes('registration-token-not-registered') || code.includes('invalid-registration-token') || code.includes('invalid-argument')) await FcmToken.deleteOne({ _id: row._id });
      else console.error('[fcm] delivery failed', code || err.message);
    }
  }));
}

module.exports = { enabled, problemText, sendFcm, setSenderForTests };

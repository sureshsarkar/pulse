// Push notifications for the Android app (Firebase Cloud Messaging). The browser/PWA keeps using web push (utils/push.js).
import { Capacitor } from '@capacitor/core';
import { pushApi } from '../services/api';

const KEY = 'pulse_fcm_token';
// The signed Android app, served from this site (also at github.com/sureshsarkar/pulse/raw/main/client/public/Pulse.apk)
export const ANDROID_APK_URL = '/Pulse.apk';
export const isNativeApp = () => Capacitor.isNativePlatform();

const remember = (token) => { try { localStorage.setItem(KEY, token); } catch { /* storage may be unavailable */ } };
const recall = () => { try { return localStorage.getItem(KEY); } catch { return null; } };

export async function nativePermission() {
  if (!isNativeApp()) return 'unsupported';
  const { PushNotifications } = await import('@capacitor/push-notifications');
  return (await PushNotifications.checkPermissions()).receive;
}

export async function registerNativePush() {
  if (!isNativeApp()) return false;
  const { PushNotifications } = await import('@capacitor/push-notifications');
  let permission = await PushNotifications.checkPermissions();
  if (permission.receive !== 'granted' && permission.receive !== 'denied') permission = await PushNotifications.requestPermissions();
  if (permission.receive !== 'granted') return false;

  await PushNotifications.removeAllListeners();
  await PushNotifications.addListener('registration', ({ value }) => {
    remember(value);
    pushApi.registerDevice(value).catch(() => {});
  });
  await PushNotifications.addListener('registrationError', (err) => console.warn('[push] registration failed', err?.error || err));
  await PushNotifications.register();
  return true;
}

// Called on logout (while the session is still valid) so this phone stops getting the previous user's notifications.
export async function unregisterNativePush() {
  const token = recall();
  if (!isNativeApp() || !token) return;
  try { await pushApi.unregisterDevice(token); } catch { /* best effort */ }
  try { localStorage.removeItem(KEY); } catch { /* ignore */ }
}

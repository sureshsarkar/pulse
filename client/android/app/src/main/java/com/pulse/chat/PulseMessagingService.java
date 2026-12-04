package com.pulse.chat;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;

import androidx.annotation.NonNull;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;

import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;

import org.json.JSONObject;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Map;

/**
 * Receives Firebase pushes (data-only) when the app is closed or in the background:
 *  1. confirms delivery to the server so the sender sees the double tick,
 *  2. shows the notification (skipped while the app is open - the socket already delivers it).
 */
public class PulseMessagingService extends FirebaseMessagingService {
    static final String CH_MESSAGES = "pulse_messages";
    static final String CH_CALLS = "pulse_calls";

    @Override
    public void onMessageReceived(@NonNull RemoteMessage message) {
        Map<String, String> d = message.getData();
        if (d.isEmpty()) return;

        if ("message".equals(d.get("kind"))) confirmDelivery(d);
        if (MainActivity.isForeground) return;
        show(d);
    }

    private void confirmDelivery(Map<String, String> d) {
        String ackUrl = d.get("ackUrl");
        String messageId = d.get("messageId");
        String token = d.get("token");
        if (isEmpty(ackUrl) || isEmpty(messageId) || isEmpty(token)) return;
        HttpURLConnection c = null;
        try {
            JSONObject body = new JSONObject();
            body.put("token", token);
            body.put("messageId", messageId);
            if (!isEmpty(d.get("groupId"))) body.put("groupId", d.get("groupId"));
            c = (HttpURLConnection) new URL(ackUrl).openConnection();
            c.setRequestMethod("POST");
            c.setConnectTimeout(8000);
            c.setReadTimeout(8000);
            c.setDoOutput(true);
            c.setRequestProperty("Content-Type", "application/json");
            try (OutputStream out = c.getOutputStream()) {
                out.write(body.toString().getBytes(StandardCharsets.UTF_8));
            }
            c.getResponseCode();
        } catch (Exception ignored) {
            // the next time the app opens it syncs delivery over the socket
        } finally {
            if (c != null) c.disconnect();
        }
    }

    private void show(Map<String, String> d) {
        NotificationManagerCompat nm = NotificationManagerCompat.from(this);
        if (!nm.areNotificationsEnabled()) return;
        createChannels();

        boolean call = "call".equals(d.get("kind"));
        String title = isEmpty(d.get("title")) ? "Pulse" : d.get("title");
        String body = d.get("body") == null ? "" : d.get("body");
        String url = isEmpty(d.get("url")) ? "/" : d.get("url");
        String tag = isEmpty(d.get("tag")) ? "pulse" : d.get("tag");
        int id = tag.hashCode();

        NotificationCompat.Builder b = new NotificationCompat.Builder(this, call ? CH_CALLS : CH_MESSAGES)
                .setSmallIcon(R.drawable.ic_stat_pulse)
                .setColor(0xFF00A884)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setAutoCancel(true)
                .setOnlyAlertOnce(false)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(call ? NotificationCompat.CATEGORY_CALL : NotificationCompat.CATEGORY_MESSAGE)
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setContentIntent(open(url, null, id));

        if (call) {
            b.setTimeoutAfter(60_000)
                    .setOngoing(false)
                    .addAction(0, "Answer", open(url, "accept", id + 1))
                    .addAction(0, "Reject", open(url, "reject", id + 2));
        } else {
            try { b.setNumber(Math.max(0, Integer.parseInt(d.get("unread")))); } catch (Exception ignored) { /* optional */ }
        }

        try { nm.notify(tag, id, b.build()); } catch (SecurityException ignored) { /* notification permission revoked */ }
    }

    private PendingIntent open(String url, String action, int requestCode) {
        Intent i = new Intent(this, MainActivity.class)
                .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP)
                .putExtra("pulse_url", url);
        if (action != null) i.putExtra("pulse_action", action);
        i.setAction("pulse.open." + requestCode); // distinct intents so the extras are not shared
        return PendingIntent.getActivity(this, requestCode, i, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private void createChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager m = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (m.getNotificationChannel(CH_MESSAGES) == null) {
            NotificationChannel ch = new NotificationChannel(CH_MESSAGES, "Messages", NotificationManager.IMPORTANCE_HIGH);
            ch.setDescription("New chat messages");
            ch.enableVibration(true);
            m.createNotificationChannel(ch);
        }
        if (m.getNotificationChannel(CH_CALLS) == null) {
            NotificationChannel ch = new NotificationChannel(CH_CALLS, "Incoming calls", NotificationManager.IMPORTANCE_HIGH);
            ch.setDescription("Audio and video call alerts");
            Uri ring = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE);
            ch.setSound(ring, new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build());
            ch.enableVibration(true);
            ch.setVibrationPattern(new long[]{0, 500, 250, 500, 250, 700});
            ch.setLockscreenVisibility(Notification.VISIBILITY_PRIVATE);
            m.createNotificationChannel(ch);
        }
    }

    private static boolean isEmpty(String s) { return s == null || s.isEmpty(); }
}

package com.pulse.chat;

import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.WebView;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    /** True while the app is on screen; the push service stays quiet then (the socket already delivers). */
    static volatile boolean isForeground = false;

    private static final String SITE = "https://pulse-delta-blue.vercel.app";

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        openFromNotification(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        openFromNotification(intent);
    }

    @Override
    public void onResume() {
        super.onResume();
        isForeground = true;
    }

    @Override
    public void onPause() {
        isForeground = false;
        super.onPause();
    }

    /** Notification tap -> open that chat / answer that call inside the app. */
    private void openFromNotification(Intent intent) {
        if (intent == null) return;
        String path = intent.getStringExtra("pulse_url");
        if (path == null || !path.startsWith("/")) return;
        String action = intent.getStringExtra("pulse_action");
        intent.removeExtra("pulse_url");
        intent.removeExtra("pulse_action");

        Uri.Builder target = Uri.parse(SITE + path).buildUpon();
        if (action != null) target.appendQueryParameter("pushAction", action);
        final String url = target.build().toString();

        final WebView web = getBridge() != null ? getBridge().getWebView() : null;
        if (web != null) web.post(() -> web.loadUrl(url));
    }
}

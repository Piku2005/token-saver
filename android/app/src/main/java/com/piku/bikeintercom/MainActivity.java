package com.piku.bikeintercom;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import androidx.webkit.WebViewAssetLoader;

import java.util.ArrayList;
import java.util.List;

public class MainActivity extends Activity {
    private static final String START_URL = "https://appassets.androidplatform.net/assets/index.html";
    private static final int REQ_PERMS = 7;

    private WebView web;
    private PermissionRequest pendingWebPermission;
    private AudioManager audio;
    private LocalLink link;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        audio = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        link = new LocalLink(this);
        setVolumeControlStream(AudioManager.STREAM_VOICE_CALL);

        final WebViewAssetLoader loader = new WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();

        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(false);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setGeolocationEnabled(true);

        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return loader.shouldInterceptRequest(request.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri u = request.getUrl();
                if ("appassets.androidplatform.net".equals(u.getHost())) return false;
                openExternal(u.toString());
                return true;
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onGeolocationPermissionsShowPrompt(String origin, android.webkit.GeolocationPermissions.Callback callback) {
                callback.invoke(origin, true, false);
            }

            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                runOnUiThread(() -> {
                    boolean wantsAudio = false;
                    for (String r : request.getResources()) {
                        if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(r)) wantsAudio = true;
                    }
                    if (!wantsAudio) { request.deny(); return; }
                    if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                        request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
                    } else {
                        pendingWebPermission = request;
                        askPermissions();
                    }
                });
            }
        });

        web.addJavascriptInterface(new Bridge(), "AndroidBridge");
        setContentView(web);
        askPermissions();
        web.loadUrl(START_URL);
    }

    /** Returns true (and asks) if any of these permissions are missing. */
    private boolean needPerms(String... perms) {
        List<String> missing = new ArrayList<>();
        for (String p : perms) if (checkSelfPermission(p) != PackageManager.PERMISSION_GRANTED) missing.add(p);
        if (missing.isEmpty()) return false;
        runOnUiThread(() -> requestPermissions(missing.toArray(new String[0]), REQ_PERMS));
        return true;
    }

    private void askPermissions() {
        List<String> need = new ArrayList<>();
        need.add(Manifest.permission.RECORD_AUDIO);
        need.add(Manifest.permission.ACCESS_FINE_LOCATION);
        need.add(Manifest.permission.ACCESS_COARSE_LOCATION);
        if (Build.VERSION.SDK_INT >= 33) need.add(Manifest.permission.POST_NOTIFICATIONS);
        if (Build.VERSION.SDK_INT >= 31) need.add(Manifest.permission.BLUETOOTH_CONNECT);
        List<String> missing = new ArrayList<>();
        for (String p : need) {
            if (checkSelfPermission(p) != PackageManager.PERMISSION_GRANTED) missing.add(p);
        }
        if (!missing.isEmpty()) requestPermissions(missing.toArray(new String[0]), REQ_PERMS);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);
        if (pendingWebPermission != null) {
            if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                pendingWebPermission.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
            } else {
                pendingWebPermission.deny();
            }
            pendingWebPermission = null;
        }
    }

    private void routeAudio(boolean speaker) {
        try {
            audio.setMode(AudioManager.MODE_IN_COMMUNICATION);
            if (Build.VERSION.SDK_INT >= 31) {
                AudioDeviceInfo pick = null;
                for (AudioDeviceInfo d : audio.getAvailableCommunicationDevices()) {
                    int t = d.getType();
                    if (speaker && t == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) { pick = d; break; }
                    if (!speaker && (t == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || t == AudioDeviceInfo.TYPE_BLE_HEADSET
                            || t == AudioDeviceInfo.TYPE_WIRED_HEADSET || t == AudioDeviceInfo.TYPE_USB_HEADSET)) {
                        pick = d; break;
                    }
                }
                if (pick != null) audio.setCommunicationDevice(pick);
                else audio.clearCommunicationDevice();
            } else {
                audio.setSpeakerphoneOn(speaker);
                if (!speaker && audio.isBluetoothScoAvailableOffCall()) {
                    audio.startBluetoothSco();
                    audio.setBluetoothScoOn(true);
                } else if (speaker) {
                    audio.setBluetoothScoOn(false);
                    audio.stopBluetoothSco();
                }
            }
        } catch (Exception ignored) { }
    }

    private void releaseAudio() {
        try {
            if (Build.VERSION.SDK_INT >= 31) audio.clearCommunicationDevice();
            else { audio.setBluetoothScoOn(false); audio.stopBluetoothSco(); audio.setSpeakerphoneOn(false); }
            audio.setMode(AudioManager.MODE_NORMAL);
        } catch (Exception ignored) { }
    }

    private void openExternal(String url) {
        try {
            Uri u = Uri.parse(url);
            String sch = u.getScheme() == null ? "" : u.getScheme();
            Intent i;
            if ("tel".equals(sch)) i = new Intent(Intent.ACTION_DIAL, u);
            else if ("sms".equals(sch) || "smsto".equals(sch)) {
                String ssp = u.getEncodedSchemeSpecificPart();
                String nums = ssp, body = null;
                int q = ssp.indexOf('?');
                if (q >= 0) {
                    nums = ssp.substring(0, q);
                    String qs = ssp.substring(q + 1);
                    for (String kv : qs.split("&")) if (kv.startsWith("body=")) body = Uri.decode(kv.substring(5));
                }
                i = new Intent(Intent.ACTION_SENDTO, Uri.parse("smsto:" + Uri.decode(nums)));
                if (body != null) i.putExtra("sms_body", body);
            } else i = new Intent(Intent.ACTION_VIEW, u);
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(i);
        } catch (Exception ignored) { }
    }

    private boolean intercomOn;

    private class Bridge {
        @JavascriptInterface
        public void openUrl(String url) { runOnUiThread(() -> openExternal(url)); }

        @JavascriptInterface
        public String offlineServe() { return link.serve(); }

        @JavascriptInterface
        public String offlinePoll() { return link.poll(); }

        @JavascriptInterface
        public void offlineAnswer(String id, String sdp) { link.answer(id, sdp); }

        @JavascriptInterface
        public String offlineHostIp() { return link.hostIp(); }

        @JavascriptInterface
        public void offlineSetHost(String ip) { link.setHost(ip); }

        @JavascriptInterface
        public String offlineOffer(String id, String sdp) { return link.sendOffer(id, sdp); }

        @JavascriptInterface
        public String offlineGetAnswer(String id) { return link.getAnswer(id); }

        @JavascriptInterface
        public void offlineStop() { link.stop(); }

        // ---- friend tracker over SMS (no internet) ----
        @JavascriptInterface
        public String trackStart(String num, int minutes) {
            if (needPerms(Manifest.permission.SEND_SMS, Manifest.permission.RECEIVE_SMS,
                    Manifest.permission.ACCESS_FINE_LOCATION)) return "perm";
            final String[] r = {""};
            final Object lock = new Object();
            runOnUiThread(() -> { synchronized (lock) { r[0] = Tracker.get(MainActivity.this).start(num, minutes); lock.notifyAll(); } });
            synchronized (lock) { try { if (r[0].isEmpty()) lock.wait(3000); } catch (InterruptedException ignored) {} }
            if (r[0].isEmpty() || r[0].equals("ok")) runOnUiThread(() -> {
                try {
                    Intent i = new Intent(MainActivity.this, IntercomService.class);
                    if (Build.VERSION.SDK_INT >= 26) startForegroundService(i); else startService(i);
                } catch (Exception ignored) { }
            });
            return r[0].isEmpty() ? "ok" : r[0];
        }

        @JavascriptInterface
        public void trackStop() {
            runOnUiThread(() -> {
                Tracker.get(MainActivity.this).stop();
                if (!intercomOn) stopService(new Intent(MainActivity.this, IntercomService.class));
            });
        }

        @JavascriptInterface
        public String trackState() { return Tracker.get(MainActivity.this).stateJson(); }

        @JavascriptInterface
        public String trackAsk() {
            if (needPerms(Manifest.permission.SEND_SMS)) return "perm";
            return Tracker.get(MainActivity.this).ask();
        }

        @JavascriptInterface
        public String trackSendNow() {
            if (needPerms(Manifest.permission.SEND_SMS)) return "perm";
            return Tracker.get(MainActivity.this).sendNow();
        }

        @JavascriptInterface
        public void trackAlertKm(double km) { Tracker.get(MainActivity.this).setAlertKm(km); }

        @JavascriptInterface
        public void trackReset() { Tracker.get(MainActivity.this).resetTrip(); }

        @JavascriptInterface
        public void trackVoice(boolean on) { Tracker.get(MainActivity.this).setVoice(on); }

        @JavascriptInterface
        public void speak(String text) { runOnUiThread(() -> Tracker.get(MainActivity.this).speak(text)); }

        // ---- normal phone call to the friend (needs only a cell tower) ----
        @JavascriptInterface
        public String callPartner(String num, boolean direct) {
            String n = Tracker.clean(num);
            if (n.length() < 5) return "err:Type your friend's phone number";
            boolean can = checkSelfPermission(Manifest.permission.CALL_PHONE) == PackageManager.PERMISSION_GRANTED;
            if (direct && !can) {
                requestPermissions(new String[]{Manifest.permission.CALL_PHONE}, REQ_PERMS);
                return "perm";
            }
            runOnUiThread(() -> {
                try {
                    Intent i = new Intent(can ? Intent.ACTION_CALL : Intent.ACTION_DIAL, Uri.parse("tel:" + n));
                    i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(i);
                } catch (Exception ignored) { }
            });
            return can ? "calling" : "dialer";
        }

        @JavascriptInterface
        public boolean canCall() {
            return checkSelfPermission(Manifest.permission.CALL_PHONE) == PackageManager.PERMISSION_GRANTED;
        }

        @JavascriptInterface
        public void askCallPermission() {
            runOnUiThread(() -> requestPermissions(new String[]{Manifest.permission.CALL_PHONE}, REQ_PERMS));
        }

        @JavascriptInterface
        public void started() {
            runOnUiThread(() -> {
                intercomOn = true;
                routeAudio(false);
                try {
                    Intent i = new Intent(MainActivity.this, IntercomService.class);
                    if (Build.VERSION.SDK_INT >= 26) startForegroundService(i); else startService(i);
                } catch (Exception ignored) { }
            });
        }

        @JavascriptInterface
        public void stopped() {
            runOnUiThread(() -> {
                intercomOn = false;
                if (!Tracker.get(MainActivity.this).running)
                    stopService(new Intent(MainActivity.this, IntercomService.class));
                releaseAudio();
            });
        }

        @JavascriptInterface
        public void setSpeaker(boolean on) {
            runOnUiThread(() -> routeAudio(on));
        }

        @JavascriptInterface
        public void linkState(boolean connected) {
            IntercomService.setConnected(MainActivity.this, connected);
        }
    }

    @Override
    public void onBackPressed() {
        // keep the intercom running; go to the home screen instead of closing
        moveTaskToBack(true);
    }

    @Override
    protected void onDestroy() {
        stopService(new Intent(this, IntercomService.class));
        releaseAudio();
        link.stop();
        if (web != null) { web.destroy(); web = null; }
        super.onDestroy();
    }
}

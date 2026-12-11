package com.piku.bikeintercom;

import android.content.Context;
import android.content.SharedPreferences;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.media.AudioAttributes;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.speech.tts.TextToSpeech;
import android.telephony.SmsManager;

import java.util.ArrayDeque;
import java.util.Locale;

/**
 * No-internet friend tracker. Each phone measures its own trip distance with GPS and
 * sends a short coded SMS ("BKIC1 P ...") to the partner's number every few minutes.
 * The other phone compares trip distances to estimate the gap along the road.
 */
public final class Tracker {
    static final String TAG = "BKIC1";
    private static Tracker inst;

    static synchronized Tracker get(Context c) {
        if (inst == null) inst = new Tracker(c.getApplicationContext());
        return inst;
    }

    private final Context ctx;
    private final SharedPreferences sp;
    private final Handler h = new Handler(Looper.getMainLooper());
    private TextToSpeech tts;
    private boolean ttsReady;

    boolean running;
    String partner = "";
    int minutes = 5;
    boolean voice = true;
    double alertKm = 3;
    boolean alerting;
    long lastAlertAt, lastSaidGot;
    int sentCount, failCount;
    long lastSentAt;
    String lastErr = "";

    // my state
    double odoM;           // metres travelled since trip reset
    Location lastGood;     // last fix used for the odometer
    Location fix;          // newest fix
    final ArrayDeque<double[]> hist = new ArrayDeque<>(); // [timeMs, odoM]

    // partner's last report
    double pLat, pLon, pKmh, pAvgKmh, pOdoKm, pAcc, pHead;
    long pTime, pGotAt;

    private Tracker(Context c) {
        ctx = c;
        sp = c.getSharedPreferences("trk", Context.MODE_PRIVATE);
        partner = sp.getString("partner", "");
        minutes = sp.getInt("minutes", 5);
        voice = sp.getBoolean("voice", true);
        alertKm = sp.getFloat("alertKm", 3f);
        odoM = sp.getFloat("odoM", 0f);
        pLat = sp.getFloat("pLat", 0f); pLon = sp.getFloat("pLon", 0f);
        pKmh = sp.getFloat("pKmh", 0f); pAvgKmh = sp.getFloat("pAvg", 0f);
        pOdoKm = sp.getFloat("pOdo", 0f); pAcc = sp.getFloat("pAcc", 0f);
        pHead = sp.getFloat("pHead", -1f);
        pTime = sp.getLong("pTime", 0); pGotAt = sp.getLong("pGot", 0);
    }

    // ---------- control ----------
    synchronized String start(String num, int mins) {
        partner = clean(num);
        if (partner.length() < 5) return "err:Type your friend's phone number";
        minutes = Math.max(1, Math.min(60, mins));
        sp.edit().putString("partner", partner).putInt("minutes", minutes).apply();
        try {
            LocationManager lm = (LocationManager) ctx.getSystemService(Context.LOCATION_SERVICE);
            lm.requestLocationUpdates(LocationManager.GPS_PROVIDER, 2000, 0, gps, Looper.getMainLooper());
        } catch (SecurityException e) {
            return "err:Allow location for Bike Intercom";
        } catch (Exception e) {
            return "err:GPS not available: " + e.getMessage();
        }
        running = true;
        initTts();
        h.removeCallbacks(tick);
        h.postDelayed(tick, 20000); // first report once GPS has a fix
        h.removeCallbacks(alertTick);
        h.postDelayed(alertTick, 30000);
        return "ok";
    }

    synchronized void stop() {
        running = false;
        h.removeCallbacks(tick);
        h.removeCallbacks(alertTick);
        alerting = false;
        try {
            ((LocationManager) ctx.getSystemService(Context.LOCATION_SERVICE)).removeUpdates(gps);
        } catch (Exception ignored) {}
        saveOdo();
    }

    synchronized void resetTrip() {
        odoM = 0; lastGood = null; hist.clear();
        saveOdo();
    }

    synchronized void setAlertKm(double km) {
        alertKm = Math.max(0.5, Math.min(50, km));
        sp.edit().putFloat("alertKm", (float) alertKm).apply();
    }

    private final Runnable alertTick = new Runnable() {
        @Override public void run() {
            if (!running) return;
            checkGap(false);
            h.postDelayed(this, 20000);
        }
    };

    /** Same formula as web/track.js estimate(): friend's trip km moved on by their speed, minus mine. */
    synchronized double[] gapKm() {
        if (pGotAt == 0) return null;
        long now = System.currentTimeMillis();
        double ageS = Math.max(0, (now - (pTime > 0 ? pTime : pGotAt)) / 1000.0);
        double speed = pAvgKmh > 0 ? pAvgKmh : pKmh;
        double friend = pOdoKm + speed * Math.min(ageS, 1800) / 3600;
        return new double[]{friend - odoM / 1000, ageS};
    }

    static String km(double k) {
        k = Math.abs(k);
        if (k < 1) return (Math.round(k * 1000 / 50) * 50) + " metres";
        return String.format(Locale.US, "%.1f kilometres", k);
    }

    /** Speaks the stop alert while the gap is over the limit, and "gap closed" once. */
    synchronized void checkGap(boolean fresh) {
        double[] g = gapKm();
        if (g == null) return;
        double gap = g[0];
        String about = g[1] > 90 ? "about " : "";
        long now = System.currentTimeMillis();
        if (Math.abs(gap) >= alertKm) {
            if (!alerting || fresh || now - lastAlertAt >= 60000) {
                alerting = true;
                lastAlertAt = now;
                if (gap < 0) sayAlways("Please stop. Your friend is " + about + km(gap) + " behind you.");
                else sayAlways("Your friend is " + about + km(gap) + " ahead of you. They have been asked to stop.");
            }
        } else if (alerting && Math.abs(gap) < alertKm - 0.3) {
            alerting = false;
            sayAlways("Gap closed. Your friend is " + about + km(gap) + (gap >= 0 ? " ahead." : " behind."));
        } else if (fresh && voice && !alerting) {
            speak(Math.abs(gap) < 0.05 ? "Your friend is right with you." :
                    "Friend " + about + km(gap) + (gap > 0 ? " ahead." : " behind."));
        }
    }

    synchronized void setVoice(boolean on) {
        voice = on;
        sp.edit().putBoolean("voice", on).apply();
    }

    /** Ask the partner phone to report right now. */
    synchronized String ask() {
        if (partner.isEmpty()) return "err:Save your friend's number first";
        return sendSms(TAG + " Q") ? "ok" : "err:" + lastErr;
    }

    synchronized String sendNow() {
        return report() ? "ok" : "err:" + lastErr;
    }

    private final Runnable tick = new Runnable() {
        @Override public void run() {
            if (!running) return;
            report();
            h.postDelayed(this, minutes * 60000L);
        }
    };

    // ---------- GPS ----------
    private final LocationListener gps = new LocationListener() {
        @Override public void onLocationChanged(Location l) { onFix(l); }
        @Override public void onStatusChanged(String p, int s, Bundle b) {}
        @Override public void onProviderEnabled(String p) {}
        @Override public void onProviderDisabled(String p) {}
    };

    synchronized void onFix(Location l) {
        fix = l;
        if (!l.hasAccuracy() || l.getAccuracy() > 35) return;
        if (lastGood == null) { lastGood = l; return; }
        double d = lastGood.distanceTo(l);
        double dt = (l.getTime() - lastGood.getTime()) / 1000.0;
        if (dt <= 0) return;
        // ignore jitter while standing and impossible jumps (>200 km/h)
        double minStep = Math.max(8, (l.getAccuracy() + lastGood.getAccuracy()) * 0.5);
        if (d < minStep) return;
        if (d / dt > 55) { lastGood = l; return; }
        odoM += d;
        lastGood = l;
        long now = System.currentTimeMillis();
        hist.addLast(new double[]{now, odoM});
        while (hist.size() > 2 && now - hist.peekFirst()[0] > 10 * 60000) hist.removeFirst();
        if (hist.size() % 10 == 0) saveOdo();
    }

    /** Average km/h over the last ~10 minutes (0 if unknown). */
    synchronized double avgKmh() {
        if (hist.size() < 2) return fix != null && fix.hasSpeed() ? fix.getSpeed() * 3.6 : 0;
        double[] a = hist.peekFirst();
        long now = System.currentTimeMillis();
        double dt = (now - a[0]) / 3600000.0;
        if (dt < 1.0 / 60) return 0;
        return (odoM - a[1]) / 1000.0 / dt;
    }

    private boolean report() {
        if (partner.isEmpty()) { lastErr = "no number"; return false; }
        Location l = fix;
        String body;
        if (l == null) {
            body = String.format(Locale.US, "%s P - - 0 0 -1 %.2f %d 0", TAG, odoM / 1000, System.currentTimeMillis() / 1000);
        } else {
            body = String.format(Locale.US, "%s P %.5f %.5f %.0f %.0f %.0f %.2f %d %.0f", TAG,
                    l.getLatitude(), l.getLongitude(),
                    l.hasSpeed() ? l.getSpeed() * 3.6 : 0, avgKmh(),
                    l.hasBearing() ? l.getBearing() : -1,
                    odoM / 1000, l.getTime() / 1000, l.hasAccuracy() ? l.getAccuracy() : 0);
        }
        return sendSms(body);
    }

    private boolean sendSms(String body) {
        try {
            SmsManager sm = Build.VERSION.SDK_INT >= 31 ? ctx.getSystemService(SmsManager.class) : SmsManager.getDefault();
            sm.sendTextMessage(partner, null, body, null, null);
            sentCount++;
            lastSentAt = System.currentTimeMillis();
            lastErr = "";
            return true;
        } catch (SecurityException e) {
            failCount++; lastErr = "Allow SMS for Bike Intercom"; return false;
        } catch (Exception e) {
            failCount++; lastErr = "SMS failed: " + e.getMessage(); return false;
        }
    }

    // ---------- incoming ----------
    synchronized void onSms(String from, String body) {
        if (body == null || !body.startsWith(TAG + " ")) return;
        if (partner.isEmpty() || !sameNumber(from, partner)) return; // only the saved friend
        String[] f = body.trim().split("\\s+");
        if (f.length >= 2 && f[1].equals("Q")) {
            if (running) report();
            return;
        }
        if (f.length < 10 || !f[1].equals("P")) return;
        try {
            boolean hasPos = !f[2].equals("-");
            if (hasPos) { pLat = Double.parseDouble(f[2]); pLon = Double.parseDouble(f[3]); }
            pKmh = Double.parseDouble(f[4]);
            pAvgKmh = Double.parseDouble(f[5]);
            pHead = Double.parseDouble(f[6]);
            pOdoKm = Double.parseDouble(f[7]);
            pTime = Long.parseLong(f[8]) * 1000;
            pAcc = Double.parseDouble(f[9]);
            pGotAt = System.currentTimeMillis();
            sp.edit().putFloat("pLat", (float) pLat).putFloat("pLon", (float) pLon)
                    .putFloat("pKmh", (float) pKmh).putFloat("pAvg", (float) pAvgKmh)
                    .putFloat("pHead", (float) pHead).putFloat("pOdo", (float) pOdoKm)
                    .putLong("pTime", pTime).putFloat("pAcc", (float) pAcc).putLong("pGot", pGotAt).apply();
            if (running) h.post(() -> checkGap(true));
        } catch (Exception ignored) {}
    }

    static String clean(String n) { return n == null ? "" : n.replaceAll("[^+0-9]", ""); }

    static boolean sameNumber(String a, String b) {
        String x = clean(a).replace("+", ""), y = clean(b).replace("+", "");
        if (x.length() < 7 || y.length() < 7) return false;
        int n = Math.min(10, Math.min(x.length(), y.length()));
        return x.substring(x.length() - n).equals(y.substring(y.length() - n));
    }

    // ---------- state for the screen ----------
    synchronized String stateJson() {
        Location l = fix;
        StringBuilder s = new StringBuilder("{");
        s.append("\"running\":").append(running);
        s.append(",\"partner\":\"").append(partner).append('"');
        s.append(",\"minutes\":").append(minutes);
        s.append(",\"voice\":").append(voice);
        s.append(",\"alertKm\":").append(alertKm).append(",\"alerting\":").append(alerting);
        s.append(",\"sent\":").append(sentCount).append(",\"failed\":").append(failCount);
        s.append(",\"lastSentAt\":").append(lastSentAt);
        s.append(",\"err\":\"").append(lastErr.replace("\"", "'")).append('"');
        s.append(",\"now\":").append(System.currentTimeMillis());
        s.append(",\"odoKm\":").append(String.format(Locale.US, "%.3f", odoM / 1000));
        s.append(",\"avgKmh\":").append(String.format(Locale.US, "%.1f", avgKmh()));
        if (l != null) {
            s.append(String.format(Locale.US, ",\"me\":{\"lat\":%.6f,\"lon\":%.6f,\"kmh\":%.1f,\"head\":%.0f,\"acc\":%.0f,\"t\":%d}",
                    l.getLatitude(), l.getLongitude(), l.hasSpeed() ? l.getSpeed() * 3.6 : 0,
                    l.hasBearing() ? l.getBearing() : -1, l.hasAccuracy() ? l.getAccuracy() : 0, l.getTime()));
        }
        if (pGotAt > 0) {
            s.append(String.format(Locale.US, ",\"p\":{\"lat\":%.6f,\"lon\":%.6f,\"kmh\":%.0f,\"avg\":%.0f,\"head\":%.0f,\"odoKm\":%.3f,\"t\":%d,\"acc\":%.0f,\"got\":%d}",
                    pLat, pLon, pKmh, pAvgKmh, pHead, pOdoKm, pTime, pAcc, pGotAt));
        }
        return s.append('}').toString();
    }

    // ---------- voice ----------
    private void initTts() {
        if (tts != null) return;
        tts = new TextToSpeech(ctx, st -> {
            ttsReady = st == TextToSpeech.SUCCESS;
            if (ttsReady) {
                tts.setLanguage(new Locale("en", "IN"));
                tts.setAudioAttributes(new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build());
            }
        });
    }

    /** Safety alert: spoken even when the normal voice readout is off. */
    void sayAlways(String text) {
        initTts();
        if (ttsReady) tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, "bkic-alert");
        else h.postDelayed(() -> { if (ttsReady) tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, "bkic-alert"); }, 1500);
    }

    void speak(String text) {
        initTts();
        if (ttsReady && voice) tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, "bkic");
    }

    private void saveOdo() { sp.edit().putFloat("odoM", (float) odoM).apply(); }
}

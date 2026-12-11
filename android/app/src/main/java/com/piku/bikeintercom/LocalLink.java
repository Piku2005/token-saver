package com.piku.bikeintercom;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.RouteInfo;
import android.os.Build;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/** No-internet pairing: the hotspot phone runs a tiny mailbox server; the other phone posts its offer and reads the answer. */
public class LocalLink {
    static final int PORT = 8765;
    private final Context ctx;
    private ServerSocket server;
    private volatile String offerId = "", offerSdp = "", deliveredId = "";
    private volatile String answerId = "", answerSdp = "";
    private volatile String manualHost = "";

    LocalLink(Context ctx) { this.ctx = ctx.getApplicationContext(); }

    // ---------- hotspot (host) side ----------
    synchronized String serve() {
        if (server == null || server.isClosed()) {
            try {
                server = new ServerSocket(PORT);
                final ServerSocket s = server;
                Thread t = new Thread(() -> {
                    while (!s.isClosed()) {
                        try { Socket c = s.accept(); handle(c); } catch (Exception ignored) { }
                    }
                }, "intercom-local");
                t.setDaemon(true);
                t.start();
            } catch (Exception e) {
                return "err:" + e.getMessage();
            }
        }
        return localIps();
    }

    synchronized void stop() {
        try { if (server != null) server.close(); } catch (Exception ignored) { }
        server = null;
        offerId = ""; offerSdp = ""; deliveredId = ""; answerId = ""; answerSdp = "";
    }

    String poll() {
        String id = offerId;
        if (id.isEmpty() || id.equals(deliveredId)) return "";
        deliveredId = id;
        return id + "\n" + offerSdp;
    }

    void answer(String id, String sdp) { answerSdp = sdp; answerId = id; }

    private void handle(Socket c) {
        try {
            c.setSoTimeout(4000);
            InputStream in = c.getInputStream();
            BufferedReader r = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8));
            String line = r.readLine();
            if (line == null) { c.close(); return; }
            String[] parts = line.split(" ");
            String method = parts[0], path = parts.length > 1 ? parts[1] : "/";
            int len = 0;
            String h;
            while ((h = r.readLine()) != null && !h.isEmpty()) {
                if (h.toLowerCase().startsWith("content-length:")) len = Integer.parseInt(h.substring(15).trim());
            }
            char[] body = new char[len];
            int got = 0;
            while (got < len) { int n = r.read(body, got, len - got); if (n < 0) break; got += n; }
            String id = "";
            int q = path.indexOf("?id=");
            if (q >= 0) id = URLDecoder.decode(path.substring(q + 4), "UTF-8");
            String route = q >= 0 ? path.substring(0, q) : path;
            String resp = "";
            int code = 200;
            if ("POST".equals(method) && "/offer".equals(route)) {
                answerId = ""; answerSdp = "";
                offerSdp = new String(body, 0, got);
                offerId = id;
                resp = "ok";
            } else if ("GET".equals(method) && "/answer".equals(route)) {
                if (id.equals(answerId)) resp = answerSdp; else code = 204;
            } else if ("GET".equals(method) && "/ping".equals(route)) {
                resp = "bike-intercom";
            } else {
                code = 404;
            }
            byte[] b = resp.getBytes(StandardCharsets.UTF_8);
            OutputStream out = c.getOutputStream();
            String head = "HTTP/1.1 " + code + (code == 200 ? " OK" : " X") + "\r\nContent-Type: text/plain\r\nContent-Length: " + b.length + "\r\nConnection: close\r\n\r\n";
            out.write(head.getBytes(StandardCharsets.UTF_8));
            out.write(b);
            out.flush();
        } catch (Exception ignored) {
        } finally {
            try { c.close(); } catch (Exception ignored) { }
        }
    }

    static String localIps() {
        List<String> ips = new ArrayList<>();
        try {
            for (NetworkInterface ni : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!ni.isUp() || ni.isLoopback()) continue;
                for (InetAddress a : Collections.list(ni.getInetAddresses())) {
                    if (a instanceof Inet4Address && a.isSiteLocalAddress()) ips.add(a.getHostAddress());
                }
            }
        } catch (Exception ignored) { }
        return android.text.TextUtils.join(", ", ips);
    }

    // ---------- joining side ----------
    void setHost(String ip) { manualHost = ip == null ? "" : ip.trim(); }

    private Network wifi() {
        ConnectivityManager cm = (ConnectivityManager) ctx.getSystemService(Context.CONNECTIVITY_SERVICE);
        for (Network n : cm.getAllNetworks()) {
            NetworkCapabilities cap = cm.getNetworkCapabilities(n);
            if (cap != null && cap.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) return n;
        }
        return null;
    }

    String hostIp() {
        if (!manualHost.isEmpty()) return manualHost;
        Network n = wifi();
        if (n == null) return "";
        ConnectivityManager cm = (ConnectivityManager) ctx.getSystemService(Context.CONNECTIVITY_SERVICE);
        LinkProperties lp = cm.getLinkProperties(n);
        if (lp == null) return "";
        for (RouteInfo ri : lp.getRoutes()) {
            if (ri.isDefaultRoute() && ri.getGateway() != null && ri.getGateway() instanceof Inet4Address) {
                return ri.getGateway().getHostAddress();
            }
        }
        if (Build.VERSION.SDK_INT >= 30 && lp.getDhcpServerAddress() != null) return lp.getDhcpServerAddress().getHostAddress();
        return "";
    }

    private HttpURLConnection open(String path) throws Exception {
        String ip = hostIp();
        if (ip.isEmpty()) throw new Exception("nowifi");
        URL u = new URL("http://" + ip + ":" + PORT + path);
        Network n = wifi();
        HttpURLConnection con = (HttpURLConnection) (n != null ? n.openConnection(u) : u.openConnection());
        con.setConnectTimeout(2500);
        con.setReadTimeout(2500);
        con.setUseCaches(false);
        return con;
    }

    String sendOffer(String id, String sdp) {
        try {
            HttpURLConnection con = open("/offer?id=" + java.net.URLEncoder.encode(id, "UTF-8"));
            con.setRequestMethod("POST");
            con.setDoOutput(true);
            byte[] b = sdp.getBytes(StandardCharsets.UTF_8);
            con.setFixedLengthStreamingMode(b.length);
            con.getOutputStream().write(b);
            int code = con.getResponseCode();
            con.disconnect();
            return code == 200 ? "ok" : "err:" + code;
        } catch (Exception e) {
            return "err:" + e.getMessage();
        }
    }

    String getAnswer(String id) {
        try {
            HttpURLConnection con = open("/answer?id=" + java.net.URLEncoder.encode(id, "UTF-8"));
            int code = con.getResponseCode();
            if (code != 200) { con.disconnect(); return ""; }
            InputStream in = con.getInputStream();
            ByteArrayOutputStream bo = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = in.read(buf)) > 0) bo.write(buf, 0, n);
            con.disconnect();
            return bo.toString("UTF-8");
        } catch (Exception e) {
            return "";
        }
    }
}

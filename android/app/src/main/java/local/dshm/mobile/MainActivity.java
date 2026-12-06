package local.dshm.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ContentValues;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.text.InputType;
import android.util.Base64;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

public class MainActivity extends Activity {

    private static final String PREFS = "dshm";
    private static final String K_TARGETS = "targets";   // JSON 数组
    private static final int REQ_FILE = 1001;

    private final Handler ui = new Handler(Looper.getMainLooper());
    private LinearLayout home;
    private final List<JSONObject> targets = new ArrayList<>();
    private WebView web;
    private TextView latencyPill;
    private Thread pingThread;
    private volatile boolean pinging = false;
    private ValueCallback<Uri[]> filePathCallback;
    private String currentUrl = "";

    private static final String SHIM = "(function(){"
        + "if(window.__DSHM_ANDROID_SHIM__)return;window.__DSHM_ANDROID_SHIM__=true;"
        + "window.__DSHM_NATIVE_DL__=true;"
        + "function mk(n){return {postMessage:function(p){try{DSHAndroid.post(n,JSON.stringify(p||{}));}catch(e){}}};}"
        + "window.webkit=window.webkit||{};window.webkit.messageHandlers=window.webkit.messageHandlers||{};"
        + "window.webkit.messageHandlers.dshmSave=mk('dshmSave');"
        + "window.webkit.messageHandlers.dshmDownload=mk('dshmDownload');"
        + "window.webkit.messageHandlers.dshmPing=mk('dshmPing');"
        + "window.webkit.messageHandlers.dshmMicEnd=mk('dshmMicEnd');"
        + "})();";

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        requestPermissions(new String[]{android.Manifest.permission.RECORD_AUDIO}, 9);
        loadTargets();
        showHome();
    }

    // ================= 数据层 =================
    private void loadTargets() {
        targets.clear();
        try {
            String s = getSharedPreferences(PREFS, MODE_PRIVATE).getString(K_TARGETS, "");
            if (s != null && !s.isEmpty()) {
                JSONArray arr = new JSONArray(s);
                for (int i = 0; i < arr.length(); i++) targets.add(arr.getJSONObject(i));
            }
        } catch (Exception ignored) {}
    }

    private void saveTargets() {
        try {
            JSONArray arr = new JSONArray();
            for (JSONObject o : targets) arr.put(o);
            getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString(K_TARGETS, arr.toString()).apply();
        } catch (Exception ignored) {}
    }

    private JSONObject findTarget(String id) {
        for (JSONObject o : targets) if (id.equals(o.optString("id"))) return o;
        return null;
    }

    // ================= 首页（三通道卡片，仿 iOS） =================
    private void showHome() {
        pinging = false;
        web = null;
        loadTargets();
        if (targets.isEmpty()) {
            try {
                JSONObject t = new JSONObject();
                t.put("id", "dsh");
                t.put("name", "天機系統");
                t.put("channels", new JSONObject());
                targets.add(t);
                saveTargets();
            } catch (Exception ignored) {}
        }
        final JSONObject target = targets.get(0);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.parseColor("#0E0E12"));
        int pad = dp(18);
        root.setPadding(pad, dp(26), pad, pad);

        // 顶部：返回（关闭）/标题
        LinearLayout top = new LinearLayout(this);
        top.setOrientation(LinearLayout.HORIZONTAL);
        top.setGravity(Gravity.CENTER_VERTICAL);
        TextView back = new TextView(this);
        back.setText("‹ 返回");
        back.setTextColor(Color.parseColor("#4C9BFF"));
        back.setTextSize(17);
        back.setPadding(0, dp(4), 0, dp(4));
        back.setOnClickListener(v -> finish());
        top.addView(back, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        TextView gear = new TextView(this);
        gear.setText("⚙");
        gear.setTextSize(24);
        gear.setTextColor(Color.WHITE);
        gear.setPadding(dp(8), dp(2), dp(8), dp(2));
        gear.setOnClickListener(v -> editChannels(target));
        top.addView(gear);
        root.addView(top);

        TextView title = new TextView(this);
        title.setText(target.optString("name", "天機系統"));
        title.setTextSize(34);
        title.setTextColor(Color.WHITE);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setPadding(0, dp(10), 0, dp(18));
        root.addView(title);

        root.addView(channelCard(target, "lan", "局域网", "📶", "#3B82F6"));
        root.addView(channelCard(target, "funnel", "Funnel", "🛰", "#8B5CF6"));
        root.addView(channelCard(target, "tailnet", "tailnet", "🌐", "#22C55E"));

        setContentView(root);
    }

    private View channelCard(final JSONObject target, final String key, String label, String emoji, String colorHex) {
        JSONObject ch = target.optJSONObject("channels");
        String url = ch == null ? "" : ch.optString(key, "").trim();

        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.HORIZONTAL);
        card.setGravity(Gravity.CENTER_VERTICAL);
        card.setPadding(dp(14), dp(14), dp(14), dp(14));
        card.setBackgroundColor(Color.parseColor("#1B1B21"));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = dp(12);
        card.setLayoutParams(lp);

        TextView icon = new TextView(this);
        icon.setText(emoji);
        icon.setTextSize(22);
        icon.setGravity(Gravity.CENTER);
        icon.setBackgroundColor(Color.parseColor("#26262E"));
        LinearLayout.LayoutParams ilp = new LinearLayout.LayoutParams(dp(44), dp(44));
        ilp.rightMargin = dp(12);
        card.addView(icon, ilp);

        LinearLayout texts = new LinearLayout(this);
        texts.setOrientation(LinearLayout.VERTICAL);
        TextView name = new TextView(this);
        name.setText(label);
        name.setTextColor(Color.WHITE);
        name.setTextSize(17);
        name.setTypeface(Typeface.DEFAULT_BOLD);
        TextView sub = new TextView(this);
        sub.setText(url.isEmpty() ? "未配置（点此填写）" : url);
        sub.setTextColor(url.isEmpty() ? Color.parseColor("#FFB86B") : Color.parseColor("#8A8A93"));
        sub.setTextSize(13);
        sub.setSingleLine(true);
        sub.setEllipsize(android.text.TextUtils.TruncateAt.MIDDLE);
        texts.addView(name);
        texts.addView(sub);
        card.addView(texts, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        TextView arrow = new TextView(this);
        arrow.setText("›");
        arrow.setTextSize(24);
        arrow.setTextColor(Color.parseColor("#6B6B76"));
        card.addView(arrow);

        card.setOnClickListener(v -> {
            String u = "";
            JSONObject c = target.optJSONObject("channels");
            if (c != null) u = c.optString(key, "").trim();
            if (u.isEmpty()) { editChannels(target); return; }
            connect(label, u);
        });
        return card;
    }

    private void editTargetMenu(JSONObject t) {
        String[] items = {"编辑通道", "重命名", "删除"};
        new AlertDialog.Builder(this)
            .setTitle(t.optString("name", "软件"))
            .setItems(items, (d, i) -> {
                if (i == 0) editChannels(t);
                else if (i == 1) renameTarget(t);
                else {
                    targets.remove(t);
                    saveTargets();
                    showHome();
                }
            }).show();
    }

    private void renameTarget(JSONObject t) {
        EditText et = new EditText(this);
        et.setText(t.optString("name", ""));
        new AlertDialog.Builder(this).setTitle("重命名").setView(et)
            .setPositiveButton("保存", (d, w) -> {
                try { t.put("name", et.getText().toString().trim()); saveTargets(); showHome(); } catch (Exception ignored) {}
            }).setNegativeButton("取消", null).show();
    }

    private void editChannels(JSONObject t) {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        int pad = dp(16);
        box.setPadding(pad, pad, pad, pad);

        JSONObject ch = t.optJSONObject("channels");
        if (ch == null) ch = new JSONObject();

        final EditText lan = new EditText(this);
        lan.setHint("局域网，例如 192.168.1.124:8765");
        lan.setText(ch.optString("lan", ""));
        final EditText tailnet = new EditText(this);
        tailnet.setHint("tailnet，例如 http://xxx.ts.net:8765");
        tailnet.setText(ch.optString("tailnet", ""));
        final EditText funnel = new EditText(this);
        funnel.setHint("Funnel，例如 https://xxx.ts.net");
        funnel.setText(ch.optString("funnel", ""));

        final EditText pin = new EditText(this);
        pin.setHint("PIN（6 位，配对用）");
        pin.setInputType(InputType.TYPE_CLASS_NUMBER);
        pin.setText(getSharedPreferences(PREFS, MODE_PRIVATE).getString("pin", ""));

        TextView l0 = new TextView(this); l0.setText("PIN"); l0.setTextColor(Color.GRAY);
        TextView l1 = new TextView(this); l1.setText("局域网"); l1.setTextColor(Color.GRAY);
        TextView l2 = new TextView(this); l2.setText("tailnet"); l2.setTextColor(Color.GRAY);
        TextView l3 = new TextView(this); l3.setText("Funnel"); l3.setTextColor(Color.GRAY);
        box.addView(l0); box.addView(pin);
        box.addView(l1); box.addView(lan);
        box.addView(l2); box.addView(tailnet);
        box.addView(l3); box.addView(funnel);

        new AlertDialog.Builder(this).setTitle("编辑通道").setView(box)
            .setPositiveButton("保存", (d, w) -> {
                try {
                    JSONObject c = new JSONObject();
                    c.put("lan", lan.getText().toString().trim());
                    c.put("tailnet", tailnet.getText().toString().trim());
                    c.put("funnel", funnel.getText().toString().trim());
                    t.put("channels", c);
                    getSharedPreferences(PREFS, MODE_PRIVATE).edit()
                        .putString("pin", pin.getText().toString().trim()).apply();
                    saveTargets();
                    showHome();
                } catch (Exception ignored) {}
            })
            .setNegativeButton("取消", null)
            .show();
    }

    private void chooseChannel(JSONObject t) {
        JSONObject ch = t.optJSONObject("channels");
        if (ch == null) ch = new JSONObject();
        final String[] labels = new String[3];
        final String[] urls = new String[3];
        String[] keys = {"lan", "tailnet", "funnel"};
        String[] titles = {"局域网", "tailnet", "Funnel"};
        List<String> items = new ArrayList<>();
        for (int i = 0; i < 3; i++) {
            String u = ch.optString(keys[i], "").trim();
            if (!u.isEmpty()) {
                urls[items.size()] = u;
                labels[items.size()] = titles[i];
                items.add(titles[i] + "\n" + u);
            }
        }
        if (items.isEmpty()) { editChannels(t); return; }
        final int count = items.size();
        new AlertDialog.Builder(this).setTitle("选择通道")
            .setItems(items.toArray(new String[0]), (d, i) -> {
                if (i < count) connect(t.optString("name", "DSH"), urls[i]);
            })
            .setNeutralButton("编辑通道", (d, w) -> editChannels(t))
            .show();
    }

    // ================= 连接 =================
    private void connect(String title, String raw) {
        String url = raw.trim();
        if (!url.startsWith("http://") && !url.startsWith("https://")) url = "http://" + url;
        String pin = getSharedPreferences(PREFS, MODE_PRIVATE).getString("pin", "");
        if (!pin.isEmpty() && !url.contains("k=")) {
            url = url + (url.contains("?") ? "&" : "?") + "k=" + pin;
        }
        currentUrl = url;
        buildWeb(title, url);
    }

    private void buildWeb(String title, String url) {
        pinging = false;
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#0E0E12"));

        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        s.setAllowFileAccess(true);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setSupportZoom(false);
        s.setUserAgentString(s.getUserAgentString() + " DSHMobileAndroid");
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, true);
        web.addJavascriptInterface(new Bridge(), "DSHAndroid");

        web.setWebViewClient(new WebViewClient() {
            @Override public void onPageStarted(WebView v, String u, android.graphics.Bitmap f) { v.evaluateJavascript(SHIM, null); }
            @Override public void onPageFinished(WebView v, String u) { v.evaluateJavascript(SHIM, null); }
            @Override public void onReceivedError(WebView v, WebResourceRequest req, WebResourceError err) {
                if (req.isForMainFrame()) showError(url, String.valueOf(err.getDescription()));
            }
            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                Uri u = req.getUrl();
                String sch = u.getScheme() == null ? "" : u.getScheme();
                if (sch.equals("http") || sch.equals("https")) return false;
                try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (Exception ignored) {}
                return true;
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override public void onPermissionRequest(final PermissionRequest r) { ui.post(() -> r.grant(r.getResources())); }
            @Override public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb, FileChooserParams params) {
                if (filePathCallback != null) filePathCallback.onReceiveValue(null);
                filePathCallback = cb;
                try {
                    Intent i = new Intent(Intent.ACTION_GET_CONTENT);
                    i.addCategory(Intent.CATEGORY_OPENABLE);
                    i.setType("*/*");
                    startActivityForResult(Intent.createChooser(i, "选择文件"), REQ_FILE);
                    return true;
                } catch (Exception e) { filePathCallback = null; return false; }
            }
        });

        root.addView(web, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        // 顶栏：返回 + 延迟
        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setPadding(dp(10), dp(8), dp(10), dp(8));
        bar.setBackgroundColor(Color.parseColor("#CC16161C"));

        TextView back = new TextView(this);
        back.setText("‹ " + title);
        back.setTextColor(Color.WHITE);
        back.setTextSize(15);
        back.setPadding(dp(6), dp(4), dp(12), dp(4));
        back.setOnClickListener(v -> showHome());
        bar.addView(back, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        latencyPill = new TextView(this);
        latencyPill.setText("… ms");
        latencyPill.setTextColor(Color.parseColor("#B8FFD8"));
        latencyPill.setTextSize(13);
        latencyPill.setPadding(dp(10), dp(4), dp(10), dp(4));
        latencyPill.setBackgroundColor(Color.parseColor("#33FFFFFF"));
        bar.addView(latencyPill);

        FrameLayout.LayoutParams blp = new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        blp.gravity = Gravity.TOP;
        root.addView(bar, blp);

        setContentView(root);
        web.loadUrl(url);
        startPing(url);
    }

    private void showError(String url, String msg) {
        String html = "<html><body style='background:#0E0E12;color:#ddd;font-family:sans-serif;padding:28px'>"
            + "<h3>连接失败</h3><p style='color:#f88'>" + msg + "</p>"
            + "<p style='color:#888;font-size:13px'>地址：" + url + "</p>"
            + "<p><a style='color:#7ab8ff' href='" + url + "'>点此重试</a></p>"
            + "</body></html>";
        if (web != null) web.loadDataWithBaseURL(url, html, "text/html", "utf-8", null);
    }

    private void startPing(String url) {
        pinging = true;
        final String statusUrl;
        try {
            URL u = new URL(url);
            String base = u.getProtocol() + "://" + u.getHost() + (u.getPort() > 0 ? ":" + u.getPort() : "");
            String q = u.getQuery();
            statusUrl = base + "/__m/status" + (q != null && !q.isEmpty() ? "?" + q : "");
        } catch (Exception e) { return; }
        pingThread = new Thread(() -> {
            while (pinging) {
                long t0 = System.currentTimeMillis();
                int code = -1;
                try {
                    HttpURLConnection c = (HttpURLConnection) new URL(statusUrl).openConnection();
                    c.setConnectTimeout(3000);
                    c.setReadTimeout(4000);
                    String ck = CookieManager.getInstance().getCookie(statusUrl);
                    if (ck != null) c.setRequestProperty("Cookie", ck);
                    code = c.getResponseCode();
                    c.disconnect();
                } catch (Exception ignored) {}
                long dt = System.currentTimeMillis() - t0;
                final String text = (code > 0 ? (dt + " ms") : "×");
                final int color = code > 0 ? Color.parseColor("#B8FFD8") : Color.parseColor("#FF9A9A");
                ui.post(() -> { if (latencyPill != null) { latencyPill.setText(text); latencyPill.setTextColor(color); } });
                try { Thread.sleep(2000); } catch (InterruptedException e) { return; }
            }
        });
        pingThread.start();
    }

    @Override protected void onPause() { super.onPause(); pinging = false; if (web != null) web.onPause(); }
    @Override protected void onResume() { super.onResume(); if (web != null) { web.onResume(); if (!currentUrl.isEmpty() && pingThread != null && !pingThread.isAlive()) startPing(currentUrl); } }

    @Override protected void onActivityResult(int req, int res, Intent data) {
        if (req == REQ_FILE) {
            if (filePathCallback != null) {
                Uri u = (res == RESULT_OK && data != null) ? data.getData() : null;
                filePathCallback.onReceiveValue(u == null ? null : new Uri[]{u});
                filePathCallback = null;
            }
            return;
        }
        super.onActivityResult(req, res, data);
    }

    @Override public void onBackPressed() {
        if (web != null) { showHome(); return; }
        super.onBackPressed();
    }

    private int dp(int v) { return Math.round(getResources().getDisplayMetrics().density * v); }

    // ================= JS 桥 =================
    class Bridge {
        @JavascriptInterface public void post(String handler, String json) {
            try {
                final JSONObject o = new JSONObject(json == null ? "{}" : json);
                if ("dshmDownload".equals(handler)) {
                    final String url = o.optString("url", "");
                    final String name = o.optString("name", "");
                    if (!url.isEmpty()) new Thread(() -> downloadNative(url, name)).start();
                } else if ("dshmSave".equals(handler)) {
                    final String name = o.optString("name", "download.bin");
                    final String data = o.optString("data", "");
                    if (!data.isEmpty()) new Thread(() -> saveBase64(name, data)).start();
                }
            } catch (Exception e) { toastOnUi("桥接错误: " + e.getMessage()); }
        }
    }

    private void toastOnUi(final String msg) { ui.post(() -> Toast.makeText(MainActivity.this, msg, Toast.LENGTH_LONG).show()); }

    private void downloadNative(String urlStr, String name) {
        try {
            URL u = new URL(urlStr);
            HttpURLConnection c = (HttpURLConnection) u.openConnection();
            c.setConnectTimeout(15000);
            c.setReadTimeout(60000);
            String cookie = CookieManager.getInstance().getCookie(urlStr);
            if (cookie != null) c.setRequestProperty("Cookie", cookie);
            c.connect();
            int code = c.getResponseCode();
            if (code < 200 || code >= 300) { toastOnUi("下载失败 HTTP " + code); return; }
            String fn = (name == null || name.isEmpty()) ? "download.bin" : name;
            try (InputStream in = c.getInputStream()) {
                Uri uri = writeToDownloads(fn, in);
                if (uri != null) share(uri, mimeOf(fn));
            }
            c.disconnect();
        } catch (Exception e) { toastOnUi("下载失败：" + e.getMessage()); }
    }

    private void saveBase64(String name, String b64) {
        try {
            byte[] data = Base64.decode(b64, Base64.DEFAULT);
            Uri uri = writeToDownloads(name, new java.io.ByteArrayInputStream(data));
            if (uri != null) share(uri, mimeOf(name));
        } catch (Exception e) { toastOnUi("保存失败：" + e.getMessage()); }
    }

    private Uri writeToDownloads(String name, InputStream in) {
        try {
            ContentValues v = new ContentValues();
            v.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
            v.put(MediaStore.MediaColumns.MIME_TYPE, mimeOf(name));
            v.put(MediaStore.MediaColumns.RELATIVE_PATH, "Download/DSH");
            Uri uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
            if (uri == null) { toastOnUi("无法创建文件"); return null; }
            try (OutputStream out = getContentResolver().openOutputStream(uri)) {
                byte[] buf = new byte[65536];
                int n;
                while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                out.flush();
            }
            return uri;
        } catch (Exception e) { toastOnUi("写入失败：" + e.getMessage()); return null; }
    }

    private String mimeOf(String name) {
        String n = name == null ? "" : name.toLowerCase();
        if (n.endsWith(".pdf")) return "application/pdf";
        if (n.endsWith(".docx")) return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
        if (n.endsWith(".doc")) return "application/msword";
        if (n.endsWith(".xlsx")) return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
        if (n.endsWith(".pptx")) return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
        if (n.endsWith(".zip")) return "application/zip";
        if (n.endsWith(".txt") || n.endsWith(".md") || n.endsWith(".json") || n.endsWith(".csv")) return "text/plain";
        if (n.endsWith(".png")) return "image/png";
        if (n.endsWith(".jpg") || n.endsWith(".jpeg")) return "image/jpeg";
        if (n.endsWith(".mp4")) return "video/mp4";
        if (n.endsWith(".mp3")) return "audio/mpeg";
        return "application/octet-stream";
    }

    private void share(Uri uri, String mime) {
        ui.post(() -> {
            try {
                Intent i = new Intent(Intent.ACTION_SEND);
                i.setType(mime);
                i.putExtra(Intent.EXTRA_STREAM, uri);
                i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                startActivity(Intent.createChooser(i, "保存 / 分享文件"));
            } catch (Exception e) { Toast.makeText(this, "文件已保存到 Download/DSH", Toast.LENGTH_LONG).show(); }
        });
    }
}

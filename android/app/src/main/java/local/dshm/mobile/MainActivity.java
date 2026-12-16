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
import android.widget.ArrayAdapter;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ListView;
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
    private static final String K_TARGETS = "targets";
    private static final int REQ_FILE = 1001;
    private static final String[] CH_KEYS = {"lan", "tailnet", "funnel"};
    private static final String[] CH_TITLES = {"局域网", "tailnet", "Funnel"};

    private final Handler ui = new Handler(Looper.getMainLooper());
    private final List<JSONObject> targets = new ArrayList<>();
    private String activeTargetId = "";
    private String activeChannel = "";
    private WebView web;
    private TextView latencyBadge;
    private Thread pingThread;
    private volatile boolean pinging = false;
    private ValueCallback<Uri[]> filePathCallback;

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

    @Override protected void onCreate(Bundle b) {
        super.onCreate(b);
        requestPermissions(new String[]{android.Manifest.permission.RECORD_AUDIO}, 9);
        loadTargets();
        if (targets.isEmpty()) {
            try {
                JSONObject t = new JSONObject();
                t.put("id", UUID.randomUUID().toString());
                t.put("name", "天機系統");
                t.put("channels", new JSONObject());
                targets.add(t);
                saveTargets();
            } catch (Exception ignored) {}
        }
        showTargets();
    }

    // ================= 数据 =================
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

    private JSONObject targetById(String id) {
        for (JSONObject o : targets) if (id.equals(o.optString("id"))) return o;
        return null;
    }

    private int configuredCount(JSONObject t) {
        JSONObject ch = t.optJSONObject("channels");
        if (ch == null) return 0;
        int n = 0;
        for (String k : CH_KEYS) if (!ch.optString(k, "").trim().isEmpty()) n++;
        return n;
    }

    private int dp(int v) { return Math.round(getResources().getDisplayMetrics().density * v); }

    private TextView tv(String s, int color, int size) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextColor(color);
        t.setTextSize(size);
        return t;
    }

    // ================= 首页：软件列表 =================
    private void showTargets() {
        stopPing();
        web = null;

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.parseColor("#0E0E12"));
        int pad = dp(16);
        root.setPadding(pad, dp(28), pad, pad);

        ListView lv = new ListView(this);
        lv.setDivider(null);
        lv.setDividerHeight(dp(10));
        lv.setCacheColorHint(Color.TRANSPARENT);
        ArrayAdapter<String> ad = new ArrayAdapter<String>(this, android.R.layout.simple_list_item_1, new ArrayList<>()) {
            @Override public View getView(int position, View cv, ViewGroup parent) {
                JSONObject t = targets.get(position);
                LinearLayout box = new LinearLayout(MainActivity.this);
                box.setOrientation(LinearLayout.VERTICAL);
                box.setPadding(dp(16), dp(14), dp(16), dp(14));
                box.setBackgroundColor(Color.parseColor("#1B1B21"));
                TextView n = tv(t.optString("name", "未命名"), Color.WHITE, 18);
                n.setTypeface(Typeface.DEFAULT_BOLD);
                int c = configuredCount(t);
                TextView s = tv(c > 0 ? (c + " 条通道已配置") : "未配置地址", Color.parseColor("#8A8A93"), 13);
                box.addView(n); box.addView(s);
                return box;
            }
        };
        lv.setAdapter(ad);
        lv.setOnItemClickListener((parent, view, pos, id) -> showChannels(targets.get(pos)));
        lv.setOnItemLongClickListener((parent, view, pos, id) -> { targetMenu(targets.get(pos)); return true; });

        // 数据变化后刷新
        Runnable refresh = () -> { ad.clear(); for (int i = 0; i < targets.size(); i++) ad.add(""); ad.notifyDataSetChanged(); };
        lv.setTag(refresh);
        root.addView(lv, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        Button add = new Button(this);
        add.setText("添加");
        add.setOnClickListener(v -> addTargetDialog(refresh));
        root.addView(add);

        setContentView(root);
        refresh.run();
    }

    private void addTargetDialog(Runnable refresh) {
        EditText et = new EditText(this);
        et.setHint("软件名称，例如 DSH");
        new AlertDialog.Builder(this).setTitle("添加软件").setView(et)
            .setPositiveButton("添加", (d, w) -> {
                try {
                    JSONObject t = new JSONObject();
                    t.put("id", UUID.randomUUID().toString());
                    String nm = et.getText().toString().trim();
                    t.put("name", nm.isEmpty() ? "DSH" : nm);
                    t.put("channels", new JSONObject());
                    targets.add(t);
                    saveTargets();
                    refresh.run();
                } catch (Exception ignored) {}
            })
            .setNegativeButton("取消", null).show();
    }

    private void targetMenu(JSONObject t) {
        String[] items = {"编辑软件 / 通道", "重命名", "删除"};
        new AlertDialog.Builder(this).setTitle(t.optString("name", "软件"))
            .setItems(items, (d, i) -> {
                if (i == 0) editChannels(t);
                else if (i == 1) {
                    EditText et = new EditText(this);
                    et.setText(t.optString("name", ""));
                    new AlertDialog.Builder(this).setTitle("重命名").setView(et)
                        .setPositiveButton("保存", (dd, w) -> { try { t.put("name", et.getText().toString().trim()); saveTargets(); showTargets(); } catch (Exception ignored) {} })
                        .setNegativeButton("取消", null).show();
                } else { targets.remove(t); saveTargets(); showTargets(); }
            }).show();
    }

    // ================= 通道列表（iOS 风格卡片页） =================
    private void showChannels(JSONObject target) {
        final JSONObject t = target;
        JSONObject ch = t.optJSONObject("channels");
        if (ch == null) ch = new JSONObject();

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.parseColor("#0E0E12"));
        int pad = dp(18);
        root.setPadding(pad, dp(22), pad, pad);

        LinearLayout top = new LinearLayout(this);
        top.setOrientation(LinearLayout.HORIZONTAL);
        top.setGravity(Gravity.CENTER_VERTICAL);
        TextView back = tv("‹ 返回", Color.parseColor("#4C9BFF"), 17);
        back.setPadding(0, dp(4), 0, dp(4));
        back.setOnClickListener(v -> showTargets());
        top.addView(back, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        TextView gear = tv("⚙", Color.WHITE, 22);
        gear.setPadding(dp(8), 0, dp(8), 0);
        gear.setOnClickListener(v -> editChannels(t));
        top.addView(gear);
        root.addView(top);

        TextView title = tv(t.optString("name", "天機系統"), Color.WHITE, 34);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setPadding(0, dp(6), 0, dp(10));
        root.addView(title);

        TextView pill = tv("● 未连接", Color.parseColor("#9AA0A6"), 13);
        pill.setPadding(dp(14), dp(6), dp(14), dp(6));
        pill.setBackgroundColor(Color.parseColor("#1F1F26"));
        LinearLayout pillRow = new LinearLayout(this);
        pillRow.setGravity(Gravity.CENTER_HORIZONTAL);
        pillRow.addView(pill);
        root.addView(pillRow);

        View gap = new View(this);
        gap.setLayoutParams(new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(16)));
        root.addView(gap);

        String[] emojis = {"📶", "🛰", "🌐"};
        for (int i = 0; i < 3; i++) root.addView(channelCard(t, CH_KEYS[i], CH_TITLES[i], emojis[i]));

        setContentView(root);
    }

    private View channelCard(JSONObject target, String key, String label, String emoji) {
        JSONObject ch = target.optJSONObject("channels");
        String url = ch == null ? "" : ch.optString(key, "").trim();

        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.HORIZONTAL);
        card.setGravity(Gravity.CENTER_VERTICAL);
        card.setPadding(dp(14), dp(16), dp(14), dp(16));
        card.setBackgroundColor(Color.parseColor("#1B1B21"));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = dp(10);
        card.setLayoutParams(lp);

        TextView icon = tv(emoji, Color.WHITE, 20);
        icon.setGravity(Gravity.CENTER);
        icon.setBackgroundColor(Color.parseColor("#2A2A33"));
        LinearLayout.LayoutParams ilp = new LinearLayout.LayoutParams(dp(44), dp(44));
        ilp.rightMargin = dp(12);
        card.addView(icon, ilp);

        LinearLayout texts = new LinearLayout(this);
        texts.setOrientation(LinearLayout.VERTICAL);
        TextView nm = tv(label, Color.WHITE, 17); nm.setTypeface(Typeface.DEFAULT_BOLD);
        TextView sub = tv(url.isEmpty() ? "未配置（点此填写）" : url,
                url.isEmpty() ? Color.parseColor("#FFB86B") : Color.parseColor("#8A8A93"), 13);
        sub.setSingleLine(true);
        sub.setEllipsize(android.text.TextUtils.TruncateAt.MIDDLE);
        texts.addView(nm); texts.addView(sub);
        card.addView(texts, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        TextView arrow = tv("›", Color.parseColor("#6B6B76"), 22);
        card.addView(arrow);

        card.setOnClickListener(v -> { if (url.isEmpty()) editChannels(target); else connect(target, key); });
        return card;
    }

    private void editChannels(JSONObject t) {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        int pad = dp(16);
        box.setPadding(pad, pad, pad, pad);
        JSONObject ch = t.optJSONObject("channels");
        if (ch == null) ch = new JSONObject();

        final EditText[] eds = new EditText[3];
        for (int i = 0; i < 3; i++) {
            TextView lab = tv(CH_TITLES[i], Color.GRAY, 12);
            EditText e = new EditText(this);
            e.setHint(i == 0 ? "http://192.168.1.124:8765/?k=338599" : (i == 1 ? "http://xxx.ts.net:8765/?k=338599" : "https://xxx.ts.net/?k=338599"));
            e.setText(ch.optString(CH_KEYS[i], ""));
            e.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
            eds[i] = e;
            box.addView(lab); box.addView(e);
        }
        new AlertDialog.Builder(this).setTitle("通道设置").setView(box)
            .setPositiveButton("保存", (d, w) -> {
                try {
                    JSONObject c = new JSONObject();
                    for (int i = 0; i < 3; i++) c.put(CH_KEYS[i], eds[i].getText().toString().trim());
                    t.put("channels", c);
                    saveTargets();
                    showTargets();
                } catch (Exception ignored) {}
            })
            .setNegativeButton("取消", null).show();
    }

    // ================= 会话（WebView） =================
    private void connect(JSONObject target, String channelKey) {
        JSONObject ch = target.optJSONObject("channels");
        String url = ch == null ? "" : ch.optString(channelKey, "").trim();
        if (url.isEmpty()) return;
        if (!url.startsWith("http://") && !url.startsWith("https://")) url = "http://" + url;
        activeTargetId = target.optString("id");
        activeChannel = channelKey;
        showSession(url);
    }

    private void showSession(String url) {
        stopPing();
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
                if (req.isForMainFrame()) showFailure(String.valueOf(err.getDescription()), url);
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

        // 顶部中央：延迟胶囊（点击 = 菜单）
        latencyBadge = new TextView(this);
        latencyBadge.setText("● 连接中…");
        latencyBadge.setTextColor(Color.parseColor("#B8FFD8"));
        latencyBadge.setTextSize(13);
        latencyBadge.setPadding(dp(14), dp(6), dp(14), dp(6));
        latencyBadge.setBackgroundColor(Color.parseColor("#B316161C"));
        latencyBadge.setOnClickListener(v -> showSessionMenu());
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.gravity = Gravity.TOP | Gravity.CENTER_HORIZONTAL;
        lp.topMargin = dp(6);
        root.addView(latencyBadge, lp);

        setContentView(root);
        web.loadUrl(url);
        startPing(url);
    }

    private void showSessionMenu() {
        JSONObject t = targetById(activeTargetId);
        String name = t == null ? "" : t.optString("name", "");
        String chan = activeChannel;
        String title = name + " · " + (chan.equals("lan") ? "局域网" : chan);

        List<String> items = new ArrayList<>();
        List<Runnable> acts = new ArrayList<>();
        items.add("重新加载"); acts.add(() -> web.reload());
        if (t != null) {
            JSONObject ch = t.optJSONObject("channels");
            for (String k : CH_KEYS) {
                if (k.equals(activeChannel)) continue;
                if (ch != null && !ch.optString(k, "").trim().isEmpty()) {
                    final String kk = k;
                    items.add("切换到 " + (k.equals("lan") ? "局域网" : k));
                    acts.add(() -> connect(t, kk));
                }
            }
        }
        items.add("切换软件"); acts.add(() -> showTargets());
        if (t != null) { items.add("通道设置"); acts.add(() -> editChannels(t)); }
        items.add("在浏览器打开"); acts.add(() -> { if (web != null) { try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(web.getUrl()))); } catch (Exception ignored) {} } });

        new AlertDialog.Builder(this).setTitle(title).setItems(items.toArray(new String[0]), (d, i) -> acts.get(i).run()).show();
    }

    private void showFailure(String msg, String url) {
        String html = "<html><body style='background:#0E0E12;color:#ddd;font-family:sans-serif;padding:24px'>"
            + "<h3>打不开这个地址</h3><p style='color:#f88'>" + msg + "</p>"
            + "<p style='color:#888;font-size:12px;word-break:break-all'>" + url + "</p>"
            + "<p><a style='color:#7ab8ff' href='" + url + "'>重试</a></p>"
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
                    c.setConnectTimeout(3000); c.setReadTimeout(4000);
                    String ck = CookieManager.getInstance().getCookie(statusUrl);
                    if (ck != null) c.setRequestProperty("Cookie", ck);
                    code = c.getResponseCode(); c.disconnect();
                } catch (Exception ignored) {}
                long dt = System.currentTimeMillis() - t0;
                final String text = code > 0 ? ("● " + dt + " ms") : "● 未连接";
                final int color = code > 0 ? Color.parseColor("#B8FFD8") : Color.parseColor("#FF9A9A");
                ui.post(() -> { if (latencyBadge != null) { latencyBadge.setText(text); latencyBadge.setTextColor(color); } });
                try { Thread.sleep(2000); } catch (InterruptedException e) { return; }
            }
        });
        pingThread.start();
    }

    private void stopPing() { pinging = false; }

    @Override protected void onPause() { super.onPause(); stopPing(); if (web != null) web.onPause(); }
    @Override protected void onResume() { super.onResume(); if (web != null) { web.onResume(); startPing(web.getUrl()); } }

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
        if (web != null) { showTargets(); return; }
        super.onBackPressed();
    }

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
            c.setConnectTimeout(15000); c.setReadTimeout(60000);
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
                byte[] buf = new byte[65536]; int n;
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

package local.dshm.mobile;

import android.app.Activity;
import android.content.ContentValues;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.util.Base64;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;

public class MainActivity extends Activity {

    private WebView web;
    private LinearLayout setup;
    private EditText etAddr, etPin;
    private ValueCallback<Uri[]> filePathCallback;
    private static final int REQ_FILE = 1001;
    private static final String PREFS = "dshm";
    private final Handler ui = new Handler(Looper.getMainLooper());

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
        buildSetup();
        requestPermissions(new String[]{android.Manifest.permission.RECORD_AUDIO}, 9);
    }

    // ---------------- 配置界面 ----------------
    private void buildSetup() {
        setup = new LinearLayout(this);
        setup.setOrientation(LinearLayout.VERTICAL);
        int pad = dp(20);
        setup.setPadding(pad, dp(60), pad, pad);

        TextView t = new TextView(this);
        t.setText("DSH Mobile（Android）");
        t.setTextSize(20);
        setup.addView(t);

        etAddr = new EditText(this);
        etAddr.setHint("地址，例如 192.168.1.124:8765 或 https://xxx.ts.net");
        setup.addView(etAddr);

        etPin = new EditText(this);
        etPin.setHint("PIN（6 位，可留空）");
        etPin.setInputType(android.text.InputType.TYPE_CLASS_NUMBER);
        setup.addView(etPin);

        Button conn = new Button(this);
        conn.setText("连接");
        conn.setOnClickListener(v -> connect());
        setup.addView(conn);

        Button save = new Button(this);
        save.setText("保存此地址");
        save.setOnClickListener(v -> saveAddr());
        setup.addView(save);

        SharedPreferences sp = getSharedPreferences(PREFS, MODE_PRIVATE);
        etAddr.setText(sp.getString("lastAddr", ""));
        etPin.setText(sp.getString("lastPin", ""));

        setContentView(setup);
    }

    private int dp(int v) { return Math.round(getResources().getDisplayMetrics().density * v); }

    private void saveAddr() {
        SharedPreferences.Editor e = getSharedPreferences(PREFS, MODE_PRIVATE).edit();
        e.putString("lastAddr", etAddr.getText().toString().trim());
        e.putString("lastPin", etPin.getText().toString().trim());
        e.apply();
        Toast.makeText(this, "已保存", Toast.LENGTH_SHORT).show();
    }

    private void connect() {
        String raw = etAddr.getText().toString().trim();
        String pin = etPin.getText().toString().trim();
        if (raw.isEmpty()) { Toast.makeText(this, "请填地址", Toast.LENGTH_SHORT).show(); return; }
        if (!raw.startsWith("http://") && !raw.startsWith("https://")) raw = "http://" + raw;
        if (!raw.contains("://")) return;
        String url = raw;
        if (!url.substring(url.indexOf("://") + 3).contains("/")) url = url + "/";
        if (!pin.isEmpty() && !url.contains("k=")) {
            url = url + (url.contains("?") ? "&" : "?") + "k=" + pin;
        }
        saveAddr();
        buildWeb();
        web.loadUrl(url);
    }

    // ---------------- WebView ----------------
    private void buildWeb() {
        if (web != null) { setContentView(web); return; }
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
            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                view.evaluateJavascript(SHIM, null);
            }
            @Override
            public void onPageFinished(WebView view, String url) {
                view.evaluateJavascript(SHIM, null);
            }
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                Uri u = req.getUrl();
                String sch = u.getScheme() == null ? "" : u.getScheme();
                if (sch.equals("http") || sch.equals("https")) return false;
                try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (Exception ignored) {}
                return true;
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                ui.post(() -> request.grant(request.getResources()));
            }
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> cb, FileChooserParams params) {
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

        setContentView(web, new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    @Override
    protected void onActivityResult(int req, int res, Intent data) {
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

    @Override
    public void onBackPressed() {
        if (web != null && web.canGoBack()) { web.goBack(); return; }
        if (web != null && setup != null) {
            web = null;
            setContentView(setup);
            return;
        }
        super.onBackPressed();
    }

    // ---------------- JS 桥 ----------------
    class Bridge {
        @JavascriptInterface
        public void post(String handler, String json) {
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
            } catch (Exception e) {
                toastOnUi("桥接错误: " + e.getMessage());
            }
        }
    }

    private void toastOnUi(final String msg) {
        ui.post(() -> Toast.makeText(MainActivity.this, msg, Toast.LENGTH_LONG).show());
    }

    private void downloadNative(String urlStr, String name) {
        try {
            URL u = new URL(urlStr);
            HttpURLConnection c = (HttpURLConnection) u.openConnection();
            c.setConnectTimeout(15000);
            c.setReadTimeout(60000);
            String cookie = CookieManager.getInstance().getCookie(urlStr);
            if (cookie != null) c.setRequestProperty("Cookie", cookie);
            c.setRequestProperty("User-Agent", "DSHMobileAndroid");
            c.connect();
            int code = c.getResponseCode();
            if (code < 200 || code >= 300) { toastOnUi("下载失败 HTTP " + code); return; }
            String finalName = name;
            if (finalName == null || finalName.isEmpty()) {
                String cd = c.getHeaderField("Content-Disposition");
                finalName = parseName(cd);
                if (finalName == null) finalName = "download.bin";
            }
            try (InputStream in = c.getInputStream()) {
                Uri uri = writeToDownloads(finalName, in);
                if (uri != null) share(uri, mimeOf(finalName));
            }
            c.disconnect();
        } catch (Exception e) {
            toastOnUi("下载失败：" + e.getMessage());
        }
    }

    private String parseName(String cd) {
        if (cd == null) return null;
        int i = cd.indexOf("filename*=UTF-8''");
        if (i >= 0) {
            String s = cd.substring(i + 17).trim();
            int semi = s.indexOf(';');
            if (semi >= 0) s = s.substring(0, semi);
            try { return java.net.URLDecoder.decode(s.replace("\"", ""), "UTF-8"); } catch (Exception ignored) {}
        }
        int j = cd.indexOf("filename=");
        if (j >= 0) {
            String s = cd.substring(j + 9).trim().replace("\"", "");
            int semi = s.indexOf(';');
            if (semi >= 0) s = s.substring(0, semi);
            return s;
        }
        return null;
    }

    private void saveBase64(String name, String b64) {
        try {
            byte[] data = Base64.decode(b64, Base64.DEFAULT);
            java.io.ByteArrayInputStream in = new java.io.ByteArrayInputStream(data);
            Uri uri = writeToDownloads(name, in);
            if (uri != null) share(uri, mimeOf(name));
        } catch (Exception e) {
            toastOnUi("保存失败：" + e.getMessage());
        }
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
        } catch (Exception e) {
            toastOnUi("写入失败：" + e.getMessage());
            return null;
        }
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
            } catch (Exception e) {
                Toast.makeText(this, "文件已保存到 Download/DSH", Toast.LENGTH_LONG).show();
            }
        });
    }
}

package com.pulsedesk.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.media.projection.MediaProjectionManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.provider.Settings;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import org.json.JSONObject;

public class MainActivity extends Activity {
    private static final int REQ_MEDIA_PROJECTION = 1001;
    private static final int REQ_FILE_CHOOSER = 1002;
    private static final int REQ_PERMS = 1003;

    private WebView _webView;
    private HostEngine _engine;
    private ValueCallback<Uri[]> _fileCallback;

    @SuppressLint({"SetJavaScriptEnabled", "JavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        _webView = new WebView(this);
        _webView.setBackgroundColor(Color.parseColor("#090B10"));
        setContentView(_webView);

        WebSettings s = _webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(true);
        s.setAllowContentAccess(true);
        s.setAllowFileAccessFromFileURLs(true);
        s.setAllowUniversalAccessFromFileURLs(false);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setSupportZoom(false);

        _engine = new HostEngine(this, new HostEngine.UiCallback() {
            @Override
            public void emit(String type, JSONObject payload) {
                String dataLiteral;
                if (payload != null && payload.has("__array")) {
                    dataLiteral = payload.optJSONArray("__array").toString();
                } else {
                    dataLiteral = payload != null ? payload.toString() : "{}";
                }
                final String js = "if (window.__pulseEvent) window.__pulseEvent(" + JSONObject.quote(type) + ", " + dataLiteral + ");";
                runOnUiThread(() -> {
                    if (_webView != null) _webView.evaluateJavascript(js, null);
                });
            }

            @Override
            public void toast(String msg, String kind) {
                runOnUiThread(() -> Toast.makeText(MainActivity.this, msg, Toast.LENGTH_SHORT).show());
            }
        });

        _webView.addJavascriptInterface(new NativeBridge(), "PulseNative");
        _webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, android.webkit.WebResourceRequest request) {
                return !"file:///android_asset/ui/index.html".equals(request.getUrl().toString());
            }
        });
        _webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(PermissionRequest request) {
                if (java.util.Arrays.asList(request.getResources()).contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE)
                        && checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                    request.grant(new String[]{PermissionRequest.RESOURCE_VIDEO_CAPTURE});
                } else {
                    request.deny();
                    requestPermissions(new String[]{Manifest.permission.CAMERA}, REQ_PERMS);
                }
            }

            @Override
            public boolean onShowFileChooser(WebView webView, ValueCallback<Uri[]> filePathCallback, FileChooserParams fileChooserParams) {
                if (_fileCallback != null) _fileCallback.onReceiveValue(null);
                _fileCallback = filePathCallback;
                try {
                    Intent i = fileChooserParams.createIntent();
                    startActivityForResult(i, REQ_FILE_CHOOSER);
                    return true;
                } catch (Throwable e) {
                    _fileCallback = null;
                    return false;
                }
            }
        });

        if (Build.VERSION.SDK_INT >= 33) {
            if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_PERMS);
            }
        }

        _engine.start();
        _webView.loadUrl("file:///android_asset/ui/index.html");
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (_engine != null) _engine.emitAndroidStatus();
    }

    @Override
    protected void onDestroy() {
        if (_engine != null) _engine.stop();
        if (_webView != null) _webView.destroy();
        super.onDestroy();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_MEDIA_PROJECTION) {
            if (resultCode == Activity.RESULT_OK && data != null) {
                Intent svc = new Intent(this, ScreenCaptureService.class);
                svc.putExtra(ScreenCaptureService.EXTRA_RESULT_CODE, resultCode);
                svc.putExtra(ScreenCaptureService.EXTRA_RESULT_DATA, data);
                if (Build.VERSION.SDK_INT >= 26) startForegroundService(svc);
                else startService(svc);
                Toast.makeText(this, "Screen hosting started!", Toast.LENGTH_SHORT).show();
            } else {
                Toast.makeText(this, "Screen capture permission cancelled.", Toast.LENGTH_SHORT).show();
            }
        } else if (requestCode == REQ_FILE_CHOOSER) {
            if (_fileCallback != null) {
                Uri[] res = (resultCode == Activity.RESULT_OK && data != null)
                        ? WebChromeClient.FileChooserParams.parseResult(resultCode, data)
                        : null;
                _fileCallback.onReceiveValue(res);
                _fileCallback = null;
            }
        }
    }

    private class NativeBridge {
        @JavascriptInterface public String getDeviceInfo() { return _engine.getDeviceInfoJson(); }
        @JavascriptInterface public String saveSettings(String json) { return _engine.saveSettingsJson(json); }
        @JavascriptInterface public String regeneratePin() { return _engine.regeneratePin(); }
        @JavascriptInterface public String regenerateToken() { return _engine.regenerateToken(); }
        @JavascriptInterface public String regenerateId() { return _engine.regenerateId(); }
        @JavascriptInterface public void respondIncoming(String sid, boolean accepted, String permsJson) { _engine.respondIncoming(sid, accepted, permsJson); }
        @JavascriptInterface public void disconnectIncoming(String sid) { _engine.disconnectIncoming(sid); }
        @JavascriptInterface public String getClipboard() { return _engine.getClipboard(); }
        @JavascriptInterface public void setClipboard(String t) { runOnUiThread(() -> _engine.setClipboard(t)); }
        @JavascriptInterface public void copyText(String t) { runOnUiThread(() -> _engine.setClipboard(t)); }
        @JavascriptInterface public void scanLanNow() { _engine.broadcastBeacon(); }
        @JavascriptInterface public void saveIncomingFile(String tid, String name, String b64) { _engine.saveBase64File(name, b64, "application/octet-stream"); }
        @JavascriptInterface public void saveScreenshot(String dataUrl) {
            int idx = dataUrl.indexOf(',');
            if (idx > 0) _engine.saveBase64File("PulseDesk-" + System.currentTimeMillis() + ".png", dataUrl.substring(idx + 1), "image/png");
        }
        @JavascriptInterface public String getAndroidHostStatus() { return _engine.getAndroidStatusObj().toString(); }

        @JavascriptInterface
        public void requestScreenCapture() {
            runOnUiThread(() -> {
                MediaProjectionManager mpm = (MediaProjectionManager) getSystemService(Context.MEDIA_PROJECTION_SERVICE);
                if (mpm != null) startActivityForResult(mpm.createScreenCaptureIntent(), REQ_MEDIA_PROJECTION);
            });
        }

        @JavascriptInterface
        public void stopScreenCapture() {
            Intent svc = new Intent(MainActivity.this, ScreenCaptureService.class);
            svc.setAction(ScreenCaptureService.ACTION_STOP);
            startService(svc);
        }

        @JavascriptInterface
        public void openAccessibilitySettings() {
            runOnUiThread(() -> {
                try {
                    startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS));
                    Toast.makeText(MainActivity.this, "Enable 'PulseDesk Remote Control' in Accessibility", Toast.LENGTH_LONG).show();
                } catch (Throwable ignored) {}
            });
        }

        @JavascriptInterface
        public void requestBatteryOptimization() {
            runOnUiThread(() -> {
                try {
                    PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
                    if (pm != null && !pm.isIgnoringBatteryOptimizations(getPackageName())) {
                        Intent i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
                        i.setData(Uri.parse("package:" + getPackageName()));
                        startActivity(i);
                    } else {
                        Toast.makeText(MainActivity.this, "Already exempt from battery optimization!", Toast.LENGTH_SHORT).show();
                    }
                } catch (Throwable ignored) {}
            });
        }
    }
}

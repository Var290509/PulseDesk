package com.pulsedesk.app;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.GestureDescription;
import android.accessibilityservice.AccessibilityServiceInfo;
import android.view.KeyEvent;
import android.content.ClipboardManager;
import android.content.Context;
import android.graphics.Path;
import android.os.Build;
import android.os.Bundle;
import android.util.DisplayMetrics;
import android.view.WindowManager;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;

public class RemoteControlService extends AccessibilityService {
    private static volatile RemoteControlService sInstance;

    public static RemoteControlService getInstance() {
        return sInstance;
    }

    public static boolean isRunning() {
        return sInstance != null;
    }

    @Override
    protected void onServiceConnected() {
        super.onServiceConnected();
        if (Build.VERSION.SDK_INT >= 33) {
            AccessibilityServiceInfo info = getServiceInfo();
            info.flags |= AccessibilityServiceInfo.FLAG_INPUT_METHOD_EDITOR;
            setServiceInfo(info);
        }
        sInstance = this;
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {
    }

    @Override
    public void onInterrupt() {
    }

    @Override
    public void onDestroy() {
        super.onDestroy();
        if (sInstance == this) sInstance = null;
    }

    private int[] getScreenSize() {
        WindowManager wm = (WindowManager) getSystemService(Context.WINDOW_SERVICE);
        DisplayMetrics dm = new DisplayMetrics();
        if (wm != null) {
            wm.getDefaultDisplay().getRealMetrics(dm);
        }
        int w = dm.widthPixels > 0 ? dm.widthPixels : 1080;
        int h = dm.heightPixels > 0 ? dm.heightPixels : 2400;
        return new int[]{w, h};
    }

    public void performTap(double nx, double ny, long durationMs) {
        int[] sz = getScreenSize();
        float x = clamp((float) (nx * sz[0]), 1f, sz[0] - 1f);
        float y = clamp((float) (ny * sz[1]), 1f, sz[1] - 1f);
        Path p = new Path();
        p.moveTo(x, y);
        long dur = Math.max(30L, Math.min(1200L, durationMs));
        GestureDescription.StrokeDescription stroke = new GestureDescription.StrokeDescription(p, 0L, dur);
        GestureDescription gd = new GestureDescription.Builder().addStroke(stroke).build();
        dispatchGesture(gd, null, null);
    }

    public void performSwipe(double x1n, double y1n, double x2n, double y2n, long durationMs) {
        int[] sz = getScreenSize();
        float x1 = clamp((float) (x1n * sz[0]), 1f, sz[0] - 1f);
        float y1 = clamp((float) (y1n * sz[1]), 1f, sz[1] - 1f);
        float x2 = clamp((float) (x2n * sz[0]), 1f, sz[0] - 1f);
        float y2 = clamp((float) (y2n * sz[1]), 1f, sz[1] - 1f);
        if (Math.hypot(x2 - x1, y2 - y1) < 2f) {
            performTap(x1n, y1n, 50L);
            return;
        }
        Path p = new Path();
        p.moveTo(x1, y1);
        p.lineTo(x2, y2);
        long dur = Math.max(80L, Math.min(1200L, durationMs));
        GestureDescription.StrokeDescription stroke = new GestureDescription.StrokeDescription(p, 0L, dur);
        GestureDescription gd = new GestureDescription.Builder().addStroke(stroke).build();
        dispatchGesture(gd, null, null);
    }

    public void performScroll(double nx, double ny, int dy) {
        double shift = dy > 0 ? 0.24 : -0.24;
        double y2 = Math.max(0.08, Math.min(0.92, ny + shift));
        performSwipe(nx, ny, nx, y2, 220L);
    }

    public void executeAction(String name) {
        if (name == null) return;
        switch (name) {
            case "back":
            case "esc":
                performGlobalAction(GLOBAL_ACTION_BACK);
                break;
            case "home":
            case "win_d":
                performGlobalAction(GLOBAL_ACTION_HOME);
                break;
            case "recents":
            case "alt_tab":
                performGlobalAction(GLOBAL_ACTION_RECENTS);
                break;
            case "notifs":
                performGlobalAction(GLOBAL_ACTION_NOTIFICATIONS);
                break;
            case "power":
                performGlobalAction(GLOBAL_ACTION_POWER_DIALOG);
                break;
            case "win_l":
            case "lock":
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    performGlobalAction(GLOBAL_ACTION_LOCK_SCREEN);
                }
                break;
            case "copy":
                ClipboardManager cmc = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                AccessibilityNodeInfo fc = findFocusedEditable();
                if (fc != null) {
                    fc.performAction(AccessibilityNodeInfo.ACTION_COPY);
                    fc.recycle();
                }
                break;
            case "paste":
                AccessibilityNodeInfo fp = findFocusedEditable();
                if (fp != null) {
                    fp.performAction(AccessibilityNodeInfo.ACTION_PASTE);
                    fp.recycle();
                }
                break;
        }
    }

    public void typeText(String text) {
        if (text == null || text.isEmpty()) return;
        edit(text, 0);
    }

    public void pressKey(String key) {
        if ("Backspace".equals(key)) edit("", KeyEvent.KEYCODE_DEL);
        else if ("Enter".equals(key)) edit("", KeyEvent.KEYCODE_ENTER);
        else if ("Tab".equals(key)) edit("", KeyEvent.KEYCODE_TAB);
        else if ("Escape".equals(key)) executeAction("back");
        else if (key.length() == 1) typeText(key);
    }

    private void edit(String text, int key) {
        new android.os.Handler(getMainLooper()).post(() -> {
            if (sInstance != this) return;
            if (Build.VERSION.SDK_INT >= 33 && getInputMethod() != null) {
                android.accessibilityservice.InputMethod.AccessibilityInputConnection connection =
                        getInputMethod().getCurrentInputConnection();
                if (connection != null) {
                    if (key == 0) connection.commitText(text, 1, null);
                    else {
                        connection.sendKeyEvent(new KeyEvent(KeyEvent.ACTION_DOWN, key));
                        connection.sendKeyEvent(new KeyEvent(KeyEvent.ACTION_UP, key));
                    }
                    return;
                }
            }
            AccessibilityNodeInfo node = findFocusedEditable();
            if (node == null) return;
            try {
                if (node.isPassword()) return;
                String old = node.getText() == null || node.isShowingHintText() ? "" : node.getText().toString();
                int a = node.getTextSelectionStart(), b = node.getTextSelectionEnd();
                if (a < 0 || b < 0 || a > old.length() || b > old.length()) a = b = old.length();
                int start = Math.min(a, b), end = Math.max(a, b);
                if (key == KeyEvent.KEYCODE_DEL && start == end && start > 0) start = old.offsetByCodePoints(start, -1);
                String insert = key == KeyEvent.KEYCODE_ENTER ? "\n" : key == KeyEvent.KEYCODE_TAB ? "\t" : text;
                Bundle args = new Bundle();
                args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE,
                        old.substring(0, start) + insert + old.substring(end));
                if (node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)) {
                    Bundle cursor = new Bundle();
                    cursor.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, start + insert.length());
                    cursor.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, start + insert.length());
                    node.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, cursor);
                }
            } finally {
                node.recycle();
            }
        });
    }

    private AccessibilityNodeInfo findFocusedEditable() {
        AccessibilityNodeInfo focused = findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
        if (focused == null) return null;
        if (focused.isEditable()) return focused;
        focused.recycle();
        return null;
    }

    private static float clamp(float v, float min, float max) {
        return Math.max(min, Math.min(max, v));
    }
}

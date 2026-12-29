package com.pulsedesk.app;

import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.util.DisplayMetrics;
import android.view.WindowManager;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;

public class ScreenCaptureService extends Service {
    public static final String EXTRA_RESULT_CODE = "result_code";
    public static final String EXTRA_RESULT_DATA = "result_data";
    public static final String ACTION_STOP = "com.pulsedesk.app.STOP_CAPTURE";
    private static final String CHANNEL_ID = "pulsedesk_capture";
    private static final int NOTIF_ID = 4789;

    private static volatile boolean sRunning = false;
    private static volatile ScreenCaptureService sInstance;

    private MediaProjection _projection;
    private VirtualDisplay _virtualDisplay;
    private ImageReader _imageReader;
    private HandlerThread _thread;
    private Handler _handler;
    private volatile byte[] _latestJpeg;
    private volatile int _srcW = 720;
    private volatile int _srcH = 1280;
    private volatile int _encW = 720;
    private volatile int _encH = 1280;
    private volatile int _quality = 68;
    private volatile double _scale = 0.65;
    private volatile long _lastCaptureMs = 0;

    public static boolean isRunning() { return sRunning; }
    public static ScreenCaptureService getInstance() { return sInstance; }

    public byte[] getLatestJpeg() { return _latestJpeg; }
    public int getSrcW() { return _srcW; }
    public int getSrcH() { return _srcH; }
    public int getEncW() { return _encW; }
    public int getEncH() { return _encH; }

    public void updateQuality(int q, double scale) {
        _quality = Math.max(25, Math.min(92, q));
        _scale = Math.max(0.35, Math.min(1.0, scale));
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            stopSelf();
            return START_NOT_STICKY;
        }

        ensureChannel();
        Notification notif = new Notification.Builder(this, CHANNEL_ID)
                .setContentTitle("PulseDesk Screen Hosting Active")
                .setContentText("Your screen can be viewed by authorized controllers.")
                .setSmallIcon(android.R.drawable.ic_menu_view)
                .setOngoing(true)
                .build();

        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
        } else {
            startForeground(NOTIF_ID, notif);
        }

        if (intent != null) {
            int code = intent.getIntExtra(EXTRA_RESULT_CODE, Activity.RESULT_CANCELED);
            Intent data = intent.getParcelableExtra(EXTRA_RESULT_DATA);
            if (code == Activity.RESULT_OK && data != null) {
                startProjection(code, data);
            }
        }
        return START_NOT_STICKY;
    }

    private void startProjection(int code, Intent data) {
        stopProjection();
        MediaProjectionManager mpm = (MediaProjectionManager) getSystemService(Context.MEDIA_PROJECTION_SERVICE);
        if (mpm == null) return;

        _projection = mpm.getMediaProjection(code, data);
        if (_projection == null) return;

        _thread = new HandlerThread("pd-capture");
        _thread.start();
        _handler = new Handler(_thread.getLooper());

        // Android 14+ requires registering callback before createVirtualDisplay
        _projection.registerCallback(new MediaProjection.Callback() {
            @Override
            public void onStop() {
                stopSelf();
            }
        }, _handler);

        WindowManager wm = (WindowManager) getSystemService(Context.WINDOW_SERVICE);
        DisplayMetrics dm = new DisplayMetrics();
        if (wm != null) wm.getDefaultDisplay().getRealMetrics(dm);
        _srcW = dm.widthPixels > 0 ? dm.widthPixels : 720;
        _srcH = dm.heightPixels > 0 ? dm.heightPixels : 1280;
        int density = dm.densityDpi > 0 ? dm.densityDpi : DisplayMetrics.DENSITY_DEFAULT;

        // Cap capture size to keep mobile encoding smooth and crisp
        double maxSide = 960.0;
        double ratio = Math.min(1.0, maxSide / Math.max(_srcW, _srcH));
        _encW = Math.max(320, ((int) Math.round(_srcW * ratio)) & ~1);
        _encH = Math.max(320, ((int) Math.round(_srcH * ratio)) & ~1);

        _imageReader = ImageReader.newInstance(_encW, _encH, PixelFormat.RGBA_8888, 2);
        _imageReader.setOnImageAvailableListener(reader -> {
            Image img = null;
            try {
                img = reader.acquireLatestImage();
                if (img == null) return;
                long now = System.currentTimeMillis();
                if (now - _lastCaptureMs < 55) return; // Cap ~18 FPS on phone for thermals & battery
                _lastCaptureMs = now;

                Image.Plane[] planes = img.getPlanes();
                if (planes == null || planes.length == 0) return;
                ByteBuffer buf = planes[0].getBuffer();
                int pixelStride = planes[0].getPixelStride();
                int rowStride = planes[0].getRowStride();
                int rowPadding = rowStride - pixelStride * _encW;
                int bmpW = _encW + Math.max(0, rowPadding / Math.max(1, pixelStride));

                Bitmap raw = Bitmap.createBitmap(bmpW, _encH, Bitmap.Config.ARGB_8888);
                raw.copyPixelsFromBuffer(buf);
                Bitmap cropped = (bmpW != _encW) ? Bitmap.createBitmap(raw, 0, 0, _encW, _encH) : raw;

                ByteArrayOutputStream baos = new ByteArrayOutputStream(64 * 1024);
                cropped.compress(Bitmap.CompressFormat.JPEG, _quality, baos);
                _latestJpeg = baos.toByteArray();

                if (cropped != raw) cropped.recycle();
                raw.recycle();
            } catch (Throwable ignored) {
            } finally {
                if (img != null) {
                    try { img.close(); } catch (Throwable ignored) {}
                }
            }
        }, _handler);

        _virtualDisplay = _projection.createVirtualDisplay(
                "PulseDeskCapture",
                _encW, _encH, density,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                _imageReader.getSurface(),
                null, _handler
        );

        sInstance = this;
        sRunning = true;
        HostEngine.notifyAndroidStatusStatic();
    }

    private void stopProjection() {
        sRunning = false;
        try { if (_virtualDisplay != null) _virtualDisplay.release(); } catch (Throwable ignored) {}
        _virtualDisplay = null;
        try { if (_imageReader != null) _imageReader.close(); } catch (Throwable ignored) {}
        _imageReader = null;
        try { if (_projection != null) _projection.stop(); } catch (Throwable ignored) {}
        _projection = null;
        try { if (_thread != null) _thread.quitSafely(); } catch (Throwable ignored) {}
        _thread = null;
        _latestJpeg = null;
        if (sInstance == this) sInstance = null;
        HostEngine.notifyAndroidStatusStatic();
    }

    private void ensureChannel() {
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) {
            NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "PulseDesk Screen Sharing", NotificationManager.IMPORTANCE_LOW);
            nm.createNotificationChannel(ch);
        }
    }

    @Override
    public void onDestroy() {
        stopProjection();
        super.onDestroy();
    }
}

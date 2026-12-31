package com.ahmadac.weblauncher;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.media.MediaMuxer;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.webkit.MimeTypeMap;

import com.chaquo.python.PyObject;
import com.chaquo.python.Python;
import com.chaquo.python.android.AndroidPlatform;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * Android twin of the iOS PythonHost plugin: runs the same engine (vs_ios.py) with Chaquopy's CPython
 * on a background thread. The engine is a small HTTP server on 127.0.0.1:8765.
 */
@CapacitorPlugin(name = "PythonHost")
public class PythonHostPlugin extends Plugin {
    private static final int PORT = 8765;
    private static volatile boolean started = false;
    private static volatile String lastError = "";

    private File dataDir() { return new File(getContext().getFilesDir(), "VideoSaver"); }

    private File downloadsDir() {
        File base = getContext().getExternalFilesDir(null);
        return new File(base != null ? base : getContext().getFilesDir(), "VideoSaver");
    }

    private JSObject state() {
        JSObject r = new JSObject();
        r.put("available", true);
        r.put("started", started);
        r.put("port", PORT);
        r.put("error", lastError);
        String crash = "";
        try (InputStream in = new FileInputStream(new File(dataDir(), "crash.txt"))) {
            byte[] b = new byte[4000];
            int n = in.read(b);
            if (n > 0) crash = new String(b, 0, n, "UTF-8");
        } catch (IOException ignored) { }
        r.put("crash", crash);
        return r;
    }

    @PluginMethod
    public void status(PluginCall call) {
        call.resolve(state());
    }

    @PluginMethod
    public synchronized void start(PluginCall call) {
        if (!started) {
            started = true;
            lastError = "";
            final Context context = getContext().getApplicationContext();
            new Thread(null, () -> runPython(context), "python-engine", 16L * 1024 * 1024).start();
        }
        call.resolve(state());
    }

    private void runPython(Context context) {
        try {
            File data = dataDir(), downloads = downloadsDir(), seed = new File(context.getFilesDir(), "py-seed");
            data.mkdirs();
            downloads.mkdirs();
            new File(data, "crash.txt").delete();
            unpackSeed(context, seed);
            if (!Python.isStarted()) Python.start(new AndroidPlatform(context));
            Python py = Python.getInstance();
            PyObject env = py.getModule("os").get("environ");
            put(env, "VS_PLATFORM", "android");
            put(env, "VS_DATA", data.getAbsolutePath());
            put(env, "VS_DOWNLOADS", downloads.getAbsolutePath());
            put(env, "VS_PORT", String.valueOf(PORT));
            put(env, "VS_SEED", seed.getAbsolutePath());
            File qjs = new File(context.getApplicationInfo().nativeLibraryDir, "libqjs.so");
            if (qjs.exists()) put(env, "VS_QJS", qjs.getAbsolutePath());
            py.getModule("vs_ios").callAttr("main");   // blocks for as long as the engine runs
            lastError = "The engine stopped.";
        } catch (Throwable t) {
            lastError = String.valueOf(t.getMessage());
            android.util.Log.e("WebLauncher", "Python engine failed", t);
        }
        started = false;
    }

    private static void put(PyObject env, String key, String value) {
        env.callAttr("__setitem__", key, value);
    }

    /** Unpacks the packages shipped in the APK (assets/seed.zip), once per installed build. */
    private static void unpackSeed(Context context, File target) throws Exception {
        long build = context.getPackageManager().getPackageInfo(context.getPackageName(), 0).lastUpdateTime;
        File stamp = new File(target, ".stamp-" + build);
        if (stamp.exists()) return;
        delete(target);
        target.mkdirs();
        String root = target.getCanonicalPath() + File.separator;
        try (ZipInputStream zip = new ZipInputStream(context.getAssets().open("seed.zip"))) {
            ZipEntry entry;
            byte[] buffer = new byte[65536];
            while ((entry = zip.getNextEntry()) != null) {
                File out = new File(target, entry.getName());
                if (!out.getCanonicalPath().startsWith(root)) continue;
                if (entry.isDirectory()) { out.mkdirs(); continue; }
                out.getParentFile().mkdirs();
                try (OutputStream os = new FileOutputStream(out)) {
                    int n;
                    while ((n = zip.read(buffer)) > 0) os.write(buffer, 0, n);
                }
            }
        }
        stamp.createNewFile();
    }

    private static void delete(File f) {
        File[] children = f.listFiles();
        if (children != null) for (File c : children) delete(c);
        f.delete();
    }

    /** Copies (or moves) downloaded files into the phone's Download/VideoSaver folder. */
    @PluginMethod
    public void exportFiles(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            call.reject("Saving to Downloads needs Android 10 or newer.");
            return;
        }
        final JSArray names = call.getArray("names");
        final boolean move = Boolean.TRUE.equals(call.getBoolean("move", false));
        new Thread(() -> {
            int count = 0;
            try {
                ContentResolver resolver = getContext().getContentResolver();
                for (int i = 0; names != null && i < names.length(); i++) {
                    String name = names.getString(i);
                    // plain file names from the downloads folder only
                    if (name.isEmpty() || name.startsWith(".") || !name.equals(new File(name).getName())) continue;
                    File source = new File(downloadsDir(), name);
                    if (!source.isFile()) continue;
                    String ext = name.substring(name.lastIndexOf('.') + 1).toLowerCase();
                    String mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, name);
                    values.put(MediaStore.Downloads.MIME_TYPE, mime != null ? mime : "application/octet-stream");
                    values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/VideoSaver");
                    values.put(MediaStore.Downloads.IS_PENDING, 1);
                    Uri uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                    if (uri == null) throw new IOException("Could not create " + name);
                    try (InputStream in = new FileInputStream(source); OutputStream out = resolver.openOutputStream(uri)) {
                        byte[] buffer = new byte[1 << 20];
                        int n;
                        while ((n = in.read(buffer)) > 0) out.write(buffer, 0, n);
                    } catch (Exception e) {
                        resolver.delete(uri, null, null);
                        throw e;
                    }
                    values.clear();
                    values.put(MediaStore.Downloads.IS_PENDING, 0);
                    resolver.update(uri, values, null, null);
                    if (move) source.delete();
                    count++;
                }
                JSObject r = new JSObject();
                r.put("done", count > 0);
                r.put("count", count);
                call.resolve(r);
            } catch (Exception e) {
                call.reject("Could not save: " + e.getMessage());
            }
        }).start();
    }

    /** Joins a video-only and an audio-only MP4/M4A without re-encoding. Called from Python. 0 = success. */
    public static int mergeAV(String video, String audio, String out) {
        MediaExtractor[] in = { new MediaExtractor(), new MediaExtractor() };
        MediaMuxer muxer = null;
        try {
            in[0].setDataSource(video);
            in[1].setDataSource(audio);
            muxer = new MediaMuxer(out, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4);
            String[] kind = { "video/", "audio/" };
            int[] track = new int[2];
            int size = 8 * 1024 * 1024;
            for (int s = 0; s < 2; s++) {
                int found = -1;
                for (int i = 0; i < in[s].getTrackCount(); i++) {
                    MediaFormat f = in[s].getTrackFormat(i);
                    if (f.getString(MediaFormat.KEY_MIME).startsWith(kind[s])) {
                        found = i;
                        if (f.containsKey(MediaFormat.KEY_MAX_INPUT_SIZE)) size = Math.max(size, f.getInteger(MediaFormat.KEY_MAX_INPUT_SIZE));
                        track[s] = muxer.addTrack(f);
                        break;
                    }
                }
                if (found < 0) return 2;
                in[s].selectTrack(found);
            }
            muxer.start();
            ByteBuffer buffer = ByteBuffer.allocate(size);
            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            while (true) {
                long v = in[0].getSampleTime(), a = in[1].getSampleTime();
                if (v < 0 && a < 0) break;
                int s = (a < 0 || (v >= 0 && v <= a)) ? 0 : 1;   // interleave by time
                int n = in[s].readSampleData(buffer, 0);
                if (n >= 0) {
                    boolean key = (in[s].getSampleFlags() & MediaExtractor.SAMPLE_FLAG_SYNC) != 0;
                    info.set(0, n, in[s].getSampleTime(), key ? MediaCodec.BUFFER_FLAG_KEY_FRAME : 0);
                    muxer.writeSampleData(track[s], buffer, info);
                }
                in[s].advance();
            }
            muxer.stop();
            return 0;
        } catch (Exception e) {
            android.util.Log.e("WebLauncher", "merge failed", e);
            new File(out).delete();
            return 4;
        } finally {
            if (muxer != null) try { muxer.release(); } catch (Exception ignored) { }
            in[0].release();
            in[1].release();
        }
    }
}

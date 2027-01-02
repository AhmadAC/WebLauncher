package com.ahmadac.weblauncher;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/** Downloads the newest WebLauncher APK and opens Android's installer for it. */
@CapacitorPlugin(name = "ApkUpdater")
public class ApkUpdaterPlugin extends Plugin {
    private static final String RELEASES = "https://github.com/AhmadAC/WebLauncher/releases/download/";
    private volatile boolean busy = false;

    /** Tells the launcher which of the two APKs fits this device. */
    @PluginMethod
    public void device(PluginCall call) {
        boolean arm64 = false;
        for (String abi : Build.SUPPORTED_ABIS) arm64 |= "arm64-v8a".equals(abi);
        JSObject info = new JSObject();
        info.put("arm64", arm64);
        call.resolve(info);
    }

    @PluginMethod
    public void install(final PluginCall call) {
        final String url = call.getString("url", "");
        if (!url.startsWith(RELEASES)) {
            call.reject("That is not a WebLauncher download.");
            return;
        }
        final Context context = getContext();
        // Android asks once for permission to let WebLauncher install its own update
        if (Build.VERSION.SDK_INT >= 26 && !context.getPackageManager().canRequestPackageInstalls()) {
            Intent settings = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:" + context.getPackageName()));
            settings.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(settings);
            call.reject("Turn on \"Allow from this source\", come back and tap Update again.");
            return;
        }
        if (busy) {
            call.reject("Already downloading.");
            return;
        }
        busy = true;
        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    File apk = download(url, new File(context.getCacheDir(), "WebLauncher-update.apk"));
                    Uri uri = FileProvider.getUriForFile(context, context.getPackageName() + ".fileprovider", apk);
                    Intent open = new Intent(Intent.ACTION_VIEW);
                    open.setDataAndType(uri, "application/vnd.android.package-archive");
                    open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    context.startActivity(open);
                    call.resolve();
                } catch (Exception e) {
                    call.reject("The update could not be downloaded: " + e.getMessage());
                } finally {
                    busy = false;
                }
            }
        }).start();
    }

    private File download(String url, File target) throws Exception {
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        connection.setConnectTimeout(20000);
        connection.setReadTimeout(30000);
        try {
            if (connection.getResponseCode() != 200) {
                throw new Exception("GitHub answered " + connection.getResponseCode());
            }
            long total = connection.getContentLength();
            long got = 0;
            int shown = -1;
            try (InputStream in = connection.getInputStream(); OutputStream out = new FileOutputStream(target)) {
                byte[] buffer = new byte[65536];
                for (int n; (n = in.read(buffer)) > 0; ) {
                    out.write(buffer, 0, n);
                    got += n;
                    int percent = total > 0 ? (int) (got * 100 / total) : -1;
                    if (percent != shown) {
                        shown = percent;
                        JSObject progress = new JSObject();
                        progress.put("percent", percent);
                        notifyListeners("progress", progress);
                    }
                }
            }
            if (total > 0 && got != total) {
                throw new Exception("the download was cut short");
            }
            return target;
        } finally {
            connection.disconnect();
        }
    }
}

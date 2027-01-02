package com.ahmadac.weblauncher;

import android.app.Dialog;
import android.graphics.Color;
import android.view.KeyEvent;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.Toast;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.LinkedHashSet;

/** Android twin of InstagramPlugin.swift. */
@CapacitorPlugin(name = "Instagram")
public class InstagramPlugin extends Plugin {
    private static final String HOME = "https://www.instagram.com/";
    private static final String FIND_LINK =
        "(function(){var re=/\\/(reel|reels|p|tv)\\/([A-Za-z0-9_-]{5,})/;"
        + "function clean(m){return m&&m[2]!=='audio'?'https://www.instagram.com/'+(m[1]==='p'?'p':'reel')+'/'+m[2]+'/':''}"
        + "var here=clean(location.pathname.match(re));if(here)return here;"
        + "var best='',score=0;document.querySelectorAll('article').forEach(function(a){"
        + "var r=a.getBoundingClientRect(),v=Math.min(r.bottom,innerHeight)-Math.max(r.top,0);if(v<=score)return;"
        + "var links=a.querySelectorAll('a[href]');for(var i=0;i<links.length;i++){var c=clean((links[i].getAttribute('href')||'').match(re));if(c){score=v;best=c;return}}});"
        + "return best})()";

    // Instagram draws Reels narrower than the screen, cutting off the side buttons: move those inside the visible area
    private static final String FIT_SCREEN =
        "(function(){if(window.__wlfit)return;window.__wlfit=1;"
        + "function edge(el){var right=innerWidth;for(var p=el.parentElement;p&&p!==document.body;p=p.parentElement){"
        + "var c=getComputedStyle(p);if(c.overflowX!=='visible'||c.clipPath!=='none'||c.contain.indexOf('paint')>=0)"
        + "right=Math.min(right,p.getBoundingClientRect().right)}return right}"
        + "function fit(){var icons=document.querySelectorAll('svg[aria-label=Like],svg[aria-label=Unlike],svg[aria-label^=Audio]');"
        + "for(var i=0;i<icons.length;i++){var rail=icons[i];"
        + "while(rail.parentElement&&rail.parentElement!==document.body&&rail.parentElement.getBoundingClientRect().width<90)rail=rail.parentElement;"
        + "var r=rail.getBoundingClientRect(),far=r.right,all=rail.querySelectorAll('*');"
        + "for(var j=0;j<all.length;j++){var b=all[j].getBoundingClientRect();if(b.width&&b.right>far)far=b.right}"
        + "if(!r.width||r.left>innerWidth)continue;"
        + "var old=Number(rail.getAttribute('data-wlshift'))||0,next=Math.max(0,Math.round(far+old-edge(rail)+8));"
        + "if(next!==old){rail.setAttribute('data-wlshift',next);rail.style.setProperty('translate',-next+'px 0','important')}}}"
        + "setInterval(fit,300);fit()})()";

    private WebView web;
    private Dialog dialog;
    private final LinkedHashSet<String> saved = new LinkedHashSet<>();

    private JSObject cookies() {
        String raw = CookieManager.getInstance().getCookie(HOME);
        long expires = System.currentTimeMillis() / 1000 + 365L * 24 * 3600;
        StringBuilder text = new StringBuilder("# Netscape HTTP Cookie File\n");
        boolean signedIn = false;
        for (String part : (raw == null ? "" : raw).split(";")) {
            int eq = part.indexOf('=');
            if (eq < 1) continue;
            String name = part.substring(0, eq).trim(), value = part.substring(eq + 1).trim();
            if (name.equals("sessionid") && !value.isEmpty()) signedIn = true;
            text.append(".instagram.com\tTRUE\t/\tTRUE\t").append(expires).append('\t').append(name).append('\t').append(value).append('\n');
        }
        JSObject r = new JSObject();
        r.put("text", text.toString());
        r.put("signedIn", signedIn);
        return r;
    }

    @PluginMethod
    public void export(PluginCall call) {
        call.resolve(cookies());
    }

    @PluginMethod
    public void clear(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            CookieManager manager = CookieManager.getInstance();
            String raw = manager.getCookie(HOME);
            for (String part : (raw == null ? "" : raw).split(";")) {
                int eq = part.indexOf('=');
                if (eq < 1) continue;
                String name = part.substring(0, eq).trim();
                for (String domain : new String[] { "; Domain=.instagram.com", "" }) {
                    manager.setCookie(HOME, name + "=; Max-Age=0; Path=/; Secure" + domain);
                }
            }
            manager.flush();
            if (web != null) { web.destroy(); web = null; }
            call.resolve();
        });
    }

    private void createWeb() {
        web = new WebView(getActivity());
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setUserAgentString(s.getUserAgentString().replace("; wv", ""));
        CookieManager.getInstance().setAcceptCookie(true);
        web.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                view.evaluateJavascript(FIT_SCREEN, null);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String scheme = String.valueOf(request.getUrl().getScheme());
                return !scheme.equals("https") && !scheme.equals("http");   // never jump out to another app
            }
        });
    }

    private Button button(LinearLayout bar, String label) {
        Button b = new Button(getActivity());
        b.setText(label);
        b.setAllCaps(false);
        bar.addView(b, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        return b;
    }

    @PluginMethod
    public void open(PluginCall call) {
        final boolean reels = "reels".equals(call.getString("section", "feed"));
        getActivity().runOnUiThread(() -> {
            if (dialog != null) { call.reject("Instagram is already open."); return; }
            saved.clear();
            if (web == null) createWeb();
            if (web.getParent() != null) ((ViewGroup) web.getParent()).removeView(web);

            dialog = new Dialog(getActivity(), android.R.style.Theme_Black_NoTitleBar);
            LinearLayout page = new LinearLayout(getActivity());
            page.setOrientation(LinearLayout.VERTICAL);
            page.setBackgroundColor(Color.BLACK);
            page.setFitsSystemWindows(true);
            LinearLayout bar = new LinearLayout(getActivity());
            Button close = button(bar, "Close"), feed = button(bar, "Feed"), reel = button(bar, "Reels"), save = button(bar, "Save");
            page.addView(bar);
            page.addView(web, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
            dialog.setContentView(page);

            close.setOnClickListener(v -> dialog.dismiss());
            feed.setOnClickListener(v -> web.loadUrl(HOME));
            reel.setOnClickListener(v -> web.loadUrl(HOME + "reels/"));
            save.setOnClickListener(v -> web.evaluateJavascript(FIND_LINK, value -> {
                String url = value == null ? "" : value.replace("\"", "").replace("\\/", "/");
                if (!url.startsWith("https://")) {
                    Toast.makeText(getContext(), "Open a Reel or post first, then tap Save.", Toast.LENGTH_SHORT).show();
                    return;
                }
                saved.add(url);
                save.setText("Save (" + saved.size() + ")");
                Toast.makeText(getContext(), "Added. It downloads when you close Instagram.", Toast.LENGTH_SHORT).show();
            }));
            dialog.setOnKeyListener((d, key, event) -> {
                if (key != KeyEvent.KEYCODE_BACK || !web.canGoBack()) return false;
                if (event.getAction() == KeyEvent.ACTION_UP) web.goBack();
                return true;
            });
            dialog.setOnDismissListener(d -> {
                web.evaluateJavascript("document.querySelectorAll('video').forEach(function(v){v.pause()})", null);
                page.removeView(web);
                dialog = null;
                CookieManager.getInstance().flush();
                JSObject r = cookies();
                JSArray urls = new JSArray();
                for (String u : saved) urls.put(u);
                r.put("urls", urls);
                call.resolve(r);
            });
            dialog.show();

            String at = web.getUrl();
            boolean onReels = at != null && at.startsWith(HOME + "reels");
            if (at == null || reels != onReels) web.loadUrl(reels ? HOME + "reels/" : HOME);
        });
    }
}

package com.goodfish.jarvy

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import org.json.JSONObject

/** Main mobile host: runs bundled `dist/web/` inside Android WebView through the hardened localhost BridgeServer,
 * coordinates background SSE notifications, and provides in-app SHA-256 APK updates. */
class MainActivity : AppCompatActivity() {
    private lateinit var config: MobileConfig
    private var bridge: BridgeServer? = null
    private var webView: WebView? = null
    private var updater: MobileUpdater? = null
    private var fileUploadCallback: ValueCallback<Array<Uri>>? = null
    private var pendingOpenChatId: String? = null
    private var pageReady = false

    private val notifPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (granted) NotificationService.sync(this)
    }

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) { result ->
        val cb = fileUploadCallback
        fileUploadCallback = null
        if (cb == null) return@registerForActivityResult
        if (result.resultCode != RESULT_OK || result.data == null) {
            cb.onReceiveValue(null)
            return@registerForActivityResult
        }
        val data = result.data!!
        val uris = mutableListOf<Uri>()
        data.clipData?.let { clip ->
            for (i in 0 until clip.itemCount) clip.getItemAt(i).uri?.let { uris.add(it) }
        }
        if (uris.isEmpty()) data.data?.let { uris.add(it) }
        cb.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        config = MobileConfig(this)
        NotificationHelper.ensureChannels(this)

        if (intent?.data?.scheme.equals("jarvy", ignoreCase = true)) {
            openSetup(intent.data.toString())
            return
        }
        pendingOpenChatId = intent?.getStringExtra(NotificationHelper.EXTRA_OPEN_CHAT_ID)

        val profile = config.load()
        if (profile == null) {
            openSetup(null)
            return
        }

        updater = MobileUpdater(this) { snap ->
            val json = JSONObject.quote(snap.toJsonString())
            runOnUiThread {
                webView?.evaluateJavascript("window.__jarvyMobileUpdate && window.__jarvyMobileUpdate($json);", null)
            }
        }

        val srv = BridgeServer(assets, profile) { sessionCookie ->
            val prev = config.loadSessionCookie()
            if (prev != sessionCookie) {
                config.saveSessionCookie(sessionCookie)
                runOnUiThread { syncNotifications() }
            }
        }
        srv.start()
        bridge = srv

        val container = FrameLayout(this).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        }
        val wv = createWebView(srv)
        webView = wv
        container.addView(
            wv,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            ),
        )
        setContentView(container)

        ViewCompat.setOnApplyWindowInsetsListener(container) { view, insets ->
            val sysBars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            val imeVisible = insets.isVisible(WindowInsetsCompat.Type.ime())
            view.setPadding(sysBars.left, sysBars.top, sysBars.right, maxOf(sysBars.bottom, ime.bottom))
            webView?.evaluateJavascript(
                "document.documentElement.toggleAttribute('data-keyboard', ${if (imeVisible) "true" else "false"});",
                null,
            )
            WindowInsetsCompat.CONSUMED
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                val current = webView
                if (current == null) {
                    moveTaskToBack(true)
                    return
                }
                current.evaluateJavascript("window.__jarvyBack ? window.__jarvyBack() : false") { raw ->
                    if (raw == "true") return@evaluateJavascript
                    if (current.canGoBack()) current.goBack() else moveTaskToBack(true)
                }
            }
        })

        wv.loadUrl(srv.mintBootUrl("/"))
        syncNotifications()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (intent.data?.scheme.equals("jarvy", ignoreCase = true)) {
            openSetup(intent.data.toString())
            return
        }
        val chatId = intent.getStringExtra(NotificationHelper.EXTRA_OPEN_CHAT_ID)
        if (!chatId.isNullOrBlank()) {
            pendingOpenChatId = chatId
            deliverPendingChat()
        }
    }

    override fun onPause() {
        isForeground = false
        super.onPause()
        webView?.onPause()
    }

    override fun onResume() {
        super.onResume()
        isForeground = true
        webView?.onResume()
        syncNotifications()
        deliverPendingChat()
    }

    override fun onDestroy() {
        isForeground = false
        super.onDestroy()
        fileUploadCallback?.onReceiveValue(null)
        fileUploadCallback = null
        updater?.close()
        updater = null
        webView?.destroy()
        webView = null
        bridge?.close()
        bridge = null
    }

    private fun syncNotifications() {
        if (!config.isPushEnabled() || config.loadSessionCookie() == null) {
            NotificationService.stop(this)
            return
        }
        if (NotificationHelper.hasPermission(this)) {
            NotificationService.sync(this)
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            notifPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    private fun deliverPendingChat() {
        val chatId = pendingOpenChatId ?: return
        if (!pageReady) return
        pendingOpenChatId = null
        val quoted = JSONObject.quote(chatId)
        webView?.evaluateJavascript("window.__jarvyOpenChat && window.__jarvyOpenChat($quoted);", null)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createWebView(srv: BridgeServer): WebView {
        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)
        val wv = WebView(this)
        val cookies = CookieManager.getInstance()
        cookies.setAcceptCookie(true)
        cookies.setAcceptThirdPartyCookies(wv, false)

        with(wv.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = true
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            useWideViewPort = true
            loadWithOverviewMode = true
            setSupportZoom(false)
            userAgentString = "$userAgentString JarvyMobile/${BuildConfig.VERSION_NAME} Android"
        }

        wv.addJavascriptInterface(JarvyMobileJs(srv.profile.server), "jarvyMobile")

        wv.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView, url: String?) {
                if (url?.startsWith(srv.origin) == true) {
                    pageReady = true
                    deliverPendingChat()
                }
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val url = request.url ?: return false
                val target = url.toString()
                if (target.startsWith(srv.origin)) return false
                if (url.scheme == "http" || url.scheme == "https" || url.scheme == "mailto") {
                    openExternalUrl(target)
                    return true
                }
                return true
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (!request.isForMainFrame) return
                MaterialAlertDialogBuilder(this@MainActivity)
                    .setTitle(R.string.bridge_error_title)
                    .setMessage(error.description)
                    .setPositiveButton(R.string.bridge_retry) { _, _ -> view.loadUrl(srv.mintBootUrl("/")) }
                    .setNegativeButton(R.string.bridge_switch_server) { _, _ -> openSetup(null) }
                    .show()
            }
        }

        wv.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                view: WebView,
                filePathCallback: ValueCallback<Array<Uri>>,
                fileChooserParams: FileChooserParams,
            ): Boolean {
                fileUploadCallback?.onReceiveValue(null)
                fileUploadCallback = filePathCallback
                val intent = try {
                    fileChooserParams.createIntent().apply {
                        if (fileChooserParams.mode == FileChooserParams.MODE_OPEN_MULTIPLE) {
                            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                        }
                    }
                } catch (_: Exception) {
                    Intent(Intent.ACTION_GET_CONTENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = "*/*"
                        putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                    }
                }
                try {
                    fileChooserLauncher.launch(intent)
                } catch (_: Exception) {
                    fileUploadCallback = null
                    filePathCallback.onReceiveValue(null)
                    return false
                }
                return true
            }
        }

        return wv
    }

    private fun openSetup(pairingUri: String?) {
        NotificationService.stop(this)
        val intent = Intent(this, SetupActivity::class.java).apply {
            if (!pairingUri.isNullOrBlank()) putExtra(SetupActivity.EXTRA_PAIRING_URI, pairingUri)
        }
        startActivity(intent)
        finish()
    }

    private fun openExternalUrl(url: String) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
        } catch (_: Exception) {}
    }

    /** Minimal JS bridge exposed as `window.jarvyMobile` (never exposes gate keys or credentials). */
    inner class JarvyMobileJs(private val remoteOrigin: String) {
        @JavascriptInterface
        fun getVersion(): String = MobileUpdater.cleanVersion(BuildConfig.VERSION_NAME)

        @JavascriptInterface
        fun getServerOrigin(): String = remoteOrigin

        @JavascriptInterface
        fun setTheme(mode: String, backgroundHex: String) {
            runOnUiThread {
                val isDark = mode == "dark"
                val parsedColor = try {
                    Color.parseColor(backgroundHex)
                } catch (_: Exception) {
                    if (isDark) Color.parseColor("#181B20") else Color.parseColor("#FDFDFE")
                }
                window.decorView.setBackgroundColor(parsedColor)
                val controller = WindowCompat.getInsetsController(window, window.decorView)
                controller.isAppearanceLightStatusBars = !isDark
                controller.isAppearanceLightNavigationBars = !isDark
            }
        }

        @JavascriptInterface
        fun switchServer() {
            runOnUiThread { openSetup(null) }
        }

        @JavascriptInterface
        fun openExternal(url: String) {
            if (url.startsWith("http://") || url.startsWith("https://")) {
                runOnUiThread { openExternalUrl(url) }
            }
        }

        @JavascriptInterface
        fun isPushEnabled(): Boolean = config.isPushEnabled()

        @JavascriptInterface
        fun setPushEnabled(enabled: Boolean) {
            config.setPushEnabled(enabled)
            runOnUiThread { syncNotifications() }
        }

        @JavascriptInterface
        fun getUpdateStatus(): String = updater?.current()?.toJsonString()
            ?: MobileUpdateSnapshot(currentVersion = getVersion()).toJsonString()

        @JavascriptInterface
        fun checkUpdate() {
            updater?.checkNow()
        }

        @JavascriptInterface
        fun installUpdate() {
            updater?.installNow()
        }
    }

    companion object {
        @Volatile
        var isForeground: Boolean = false
    }
}

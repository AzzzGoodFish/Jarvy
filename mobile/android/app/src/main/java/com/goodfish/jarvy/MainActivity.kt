package com.goodfish.jarvy

import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Color
import android.net.Uri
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

/** Main mobile host: runs the bundled `dist/web/` inside Android WebView through the hardened localhost BridgeServer. */
class MainActivity : AppCompatActivity() {
    private lateinit var config: MobileConfig
    private var bridge: BridgeServer? = null
    private var webView: WebView? = null
    private var fileUploadCallback: ValueCallback<Array<Uri>>? = null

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

        // Handle deep-link `jarvy://pair?...` directly.
        if (intent?.data?.scheme.equals("jarvy", ignoreCase = true)) {
            openSetup(intent.data.toString())
            return
        }

        val profile = config.load()
        if (profile == null) {
            openSetup(null)
            return
        }

        val srv = BridgeServer(assets, profile)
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

        // Edge-to-edge inset handling + soft-keyboard state synced to CSS (`data-keyboard`).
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

        // Intercept Android system Back gesture: let the Web UI close drawers/threads/dialogs first.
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
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (intent.data?.scheme.equals("jarvy", ignoreCase = true)) {
            openSetup(intent.data.toString())
        }
    }

    override fun onPause() {
        super.onPause()
        webView?.onPause()
    }

    override fun onResume() {
        super.onResume()
        webView?.onResume()
    }

    override fun onDestroy() {
        super.onDestroy()
        fileUploadCallback?.onReceiveValue(null)
        fileUploadCallback = null
        webView?.destroy()
        webView = null
        bridge?.close()
        bridge = null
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
        val intent = Intent(this, SetupActivity::class.java).apply {
            if (!pairingUri.isNullOrBlank()) putExtra(SetupActivity.EXTRA_PAIRING_URI, pairingUri)
        }
        startActivity(intent)
        finish()
    }

    private fun openExternalUrl(url: String) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
        } catch (_: Exception) {
            // No handler installed
        }
    }

    /** Minimal JS bridge exposed as `window.jarvyMobile` (never exposes gate keys or credentials). */
    inner class JarvyMobileJs(private val remoteOrigin: String) {
        @JavascriptInterface
        fun getVersion(): String = BuildConfig.VERSION_NAME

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
    }
}

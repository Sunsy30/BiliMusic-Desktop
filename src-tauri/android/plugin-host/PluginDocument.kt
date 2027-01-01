package app.bilimusic.plugins

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Message
import android.view.ViewGroup
import android.webkit.JsResult
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import java.io.ByteArrayInputStream
import java.util.concurrent.atomic.AtomicBoolean

/** The native container only loads documents and resources supplied by a single host page session. */
internal class PluginDocument(
    context: Context,
    private val entry: Uri,
    private val assets: (Uri) -> WebResourceResponse?,
    private val onMessage: (String) -> Unit,
    private val onReady: () -> Unit,
    private val onLost: () -> Unit,
) {
    private val closed = AtomicBoolean()
    private var waitingForVisualState = false
    private var ready = false
    private val readyFallback = Runnable { finishVisualState() }
    val view = WebView(context)

    init {
        view.setBackgroundColor(Color.TRANSPARENT)
        require(entry.scheme == "https" && entry.host != null && belongsToPage(entry, entry))
        // WebView debugging is configured once per process by PluginSurfaceService
        // after the data-directory suffix is set; never toggle it per document.
        view.settings.apply {
            javaScriptEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            blockNetworkLoads = true
            domStorageEnabled = false
            setGeolocationEnabled(false)
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(false)
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            mediaPlaybackRequiresUserGesture = true
            cacheMode = WebSettings.LOAD_NO_CACHE
            useWideViewPort = true
        }
        view.setDownloadListener { _, _, _, _, _ -> }
        view.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest) = request.deny()

            override fun onShowFileChooser(
                webView: WebView,
                filePathCallback: ValueCallback<Array<Uri>>,
                fileChooserParams: FileChooserParams,
            ): Boolean {
                filePathCallback.onReceiveValue(null)
                return true
            }

            override fun onCreateWindow(
                view: WebView,
                isDialog: Boolean,
                isUserGesture: Boolean,
                resultMsg: Message,
            ): Boolean = false

            override fun onJsAlert(view: WebView, url: String, message: String, result: JsResult): Boolean {
                result.cancel()
                return true
            }

            override fun onJsConfirm(view: WebView, url: String, message: String, result: JsResult): Boolean {
                result.cancel()
                return true
            }

            override fun onJsPrompt(
                view: WebView,
                url: String,
                message: String,
                defaultValue: String,
                result: android.webkit.JsPromptResult,
            ): Boolean {
                result.cancel()
                return true
            }
        }
        view.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean = true

            override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
                if (url != entry.toString()) view.stopLoading()
            }

            override fun onPageFinished(view: WebView, url: String) {
                if (closed.get() || ready || waitingForVisualState || url != entry.toString()) return
                waitingForVisualState = true
                view.postDelayed(readyFallback, 250L)
                try {
                    view.postVisualStateCallback(1L, object : WebView.VisualStateCallback() {
                        override fun onComplete(requestId: Long) = finishVisualState()
                    })
                } catch (_: RuntimeException) {
                    // Some WebView providers cannot schedule a callback during startup.
                }
            }

            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
                val url = request.url
                if (!closed.get() && request.method == "GET" && belongsToPage(entry, url) &&
                    (!request.isForMainFrame || url == entry)
                ) {
                    assets(url)?.let { return it }
                }
                return WebResourceResponse(
                    "text/plain", "UTF-8", 404, "Not Found", mapOf("Cache-Control" to "no-store"),
                    ByteArrayInputStream(byteArrayOf()),
                )
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                close(rendererGone = true)
                onLost()
                return true
            }
        }
        view.addJavascriptInterface(MessageBridge(), "__BiliMusicNativeView")
    }

    private fun finishVisualState() {
        if (closed.get() || ready) return
        ready = true
        view.removeCallbacks(readyFallback)
        onReady()
    }

    fun load() = view.loadUrl(entry.toString())

    fun evaluate(script: String) {
        if (!closed.get()) view.evaluateJavascript(script, null)
    }

    fun close(rendererGone: Boolean = false) {
        if (!closed.compareAndSet(false, true)) return
        view.removeCallbacks(readyFallback)
        (view.parent as? ViewGroup)?.removeView(view)
        if (!rendererGone) {
            view.removeJavascriptInterface("__BiliMusicNativeView")
            view.stopLoading()
        }
        view.destroy()
    }

    private inner class MessageBridge {
        @JavascriptInterface
        fun postMessage(value: String) {
            if (!closed.get() && value.length <= PAGE_MESSAGE_LIMIT) onMessage(value)
        }
    }

    companion object {
        internal const val PAGE_MESSAGE_LIMIT = 4 * 1024 * 1024

        internal fun belongsToPage(entry: Uri, candidate: Uri): Boolean =
            candidate.scheme == "https" && candidate.encodedAuthority == entry.host &&
                candidate.encodedPath?.startsWith('/') == true &&
                candidate.encodedQuery == null && candidate.encodedFragment == null
    }
}

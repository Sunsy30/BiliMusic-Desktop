package app.bilimusic.plugins

import android.annotation.TargetApi
import android.app.Dialog
import android.app.Service
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.drawable.ColorDrawable
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.Message
import android.os.Messenger
import android.os.ParcelFileDescriptor
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.Surface
import android.view.SurfaceControlViewHost
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.WebView
import androidx.webkit.ProcessGlobalConfig
import androidx.webkit.WebViewFeature
import java.io.ByteArrayOutputStream
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

internal object PluginSurfaceProtocol {
    const val OPEN = 1
    const val RESIZE = 2
    const val EVALUATE = 3
    const val CLOSE = 4
    const val FOCUS = 5
    const val TOUCH = 6
    const val MOTION = 7
    const val KEY = 8
    const val SURFACE = 10
    const val OPEN_FAILED = 11
    const val MAX_SCRIPT_BYTES = 8 * 1024 * 1024
    const val EXTRA_DEBUG = "bilimusic.plugin.testbed.debug"

    fun send(target: Messenger, type: Int, data: Bundle, reply: Messenger? = null): Boolean =
        runCatching {
            target.send(Message.obtain(null, type).apply {
                this.data = data
                replyTo = reply
            })
        }.isSuccess
}

internal fun supportsPrivatePluginWebView(context: Context): Boolean =
    Build.VERSION.SDK_INT >= Build.VERSION_CODES.P || runCatching {
        WebViewFeature.isStartupFeatureSupported(context, WebViewFeature.STARTUP_FEATURE_SET_DATA_DIRECTORY_SUFFIX)
    }.getOrDefault(false)

/** Hosts plugin documents in a private process with a separate WebView data directory. */
class PluginSurfaceService : Service() {
    private var rendererReady = false
    private var debuggingConfigured = false
    private val handler = Handler(Looper.getMainLooper())
    private val messages = Messenger(Handler(Looper.getMainLooper(), ::receive))
    private val frames = mutableMapOf<String, HostedPage>()
    private val transfers = ThreadPoolExecutor(1, 1, 0, TimeUnit.MILLISECONDS, ArrayBlockingQueue(32))

    override fun onCreate() {
        super.onCreate()
        // INVARIANT: set the private data-directory suffix before any WebView
        // static API (including the debugging switch) or WebView creation in
        // this :plugin_renderer process. Otherwise WebView aborts with the
        // "Using WebView from more than one process ... same data directory" error.
        rendererReady = supportsPrivatePluginWebView(this) && runCatching {
            if (!directoryConfigured) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    WebView.setDataDirectorySuffix("extensions")
                } else {
                    ProcessGlobalConfig.apply(ProcessGlobalConfig().setDataDirectorySuffix(this, "extensions"))
                }
                directoryConfigured = true
            }
        }.isSuccess
    }

    override fun onBind(intent: Intent): IBinder? {
        if (!rendererReady) return null
        // Debugging stays off for release builds and normal launches; the host
        // only requests it for an active debug testbed session with cdp=true.
        if (!debuggingConfigured) {
            val requested = intent.getBooleanExtra(PluginSurfaceProtocol.EXTRA_DEBUG, false)
            val debuggable = (applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0
            WebView.setWebContentsDebuggingEnabled(requested && debuggable)
            debuggingConfigured = true
        }
        return messages.binder
    }

    override fun onUnbind(intent: Intent): Boolean {
        closeAll()
        return false
    }

    override fun onDestroy() {
        closeAll()
        // Run queued pipe reads to close their descriptors if the client unbound first.
        transfers.shutdown()
        super.onDestroy()
    }

    private fun closeAll() {
        frames.keys.toList().forEach(::close)
    }

    private fun receive(message: Message): Boolean {
        val data = message.data
        val label = data.getString("label") ?: return false
        return when (message.what) {
            PluginSurfaceProtocol.OPEN -> {
                val reply = message.replyTo ?: return false
                if (!open(label, data, reply)) {
                    PluginSurfaceProtocol.send(reply, PluginSurfaceProtocol.OPEN_FAILED, Bundle().apply { putString("label", label) })
                }
                true
            }
            PluginSurfaceProtocol.RESIZE -> {
                val width = data.getInt("width")
                val height = data.getInt("height")
                if (validSize(width, height)) frames[label]?.target?.resize(width, height)
                true
            }
            PluginSurfaceProtocol.EVALUATE -> {
                val file = data.parcel<ParcelFileDescriptor>("script") ?: return false
                readScript(label, file)
                true
            }
            PluginSurfaceProtocol.CLOSE -> {
                close(label)
                true
            }
            PluginSurfaceProtocol.FOCUS -> {
                frames[label]?.document?.view?.requestFocus()
                true
            }
            PluginSurfaceProtocol.TOUCH, PluginSurfaceProtocol.MOTION -> {
                val event = data.parcel<MotionEvent>("touch") ?: return false
                try {
                    val frame = frames[label]?.takeIf { it.target is VirtualTarget }
                    if (message.what == PluginSurfaceProtocol.TOUCH) frame?.document?.view?.dispatchTouchEvent(event)
                    else frame?.document?.view?.dispatchGenericMotionEvent(event)
                } finally {
                    event.recycle()
                }
                true
            }
            PluginSurfaceProtocol.KEY -> {
                val event = data.parcel<KeyEvent>("key") ?: return false
                frames[label]?.takeIf { it.target is VirtualTarget }?.document?.view?.dispatchKeyEvent(event)
                true
            }
            else -> false
        }
    }

    private fun open(label: String, data: Bundle, reply: Messenger): Boolean {
        if (label in frames || frames.size >= 16) return false
        val url = data.getString("entry") ?: return false
        val socket = PluginPageSocket(data.getString("socket") ?: return false)
        val width = data.getInt("width")
        val height = data.getInt("height")
        if (!validSize(width, height)) return false
        var target: RenderTarget? = null
        var document: PluginDocument? = null
        return try {
            target = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) systemTarget(data) else virtualTarget(data, width, height)
            if (target == null) return false
            document = PluginDocument(target.context, Uri.parse(url), socket::asset, socket::message, {
                transfer(socket::ready)
            }, {
                close(label)
                transfer(socket::lost)
            })
            val mounted = target.mount(document.view, width, height, label, reply)
            if (mounted) {
                frames[label] = HostedPage(target, document)
                document.load()
            } else {
                document.close()
                target.close()
            }
            mounted
        } catch (_: RuntimeException) {
            if (label in frames) close(label) else {
                document?.close()
                target?.close()
            }
            false
        }
    }

    private fun readScript(label: String, file: ParcelFileDescriptor) {
        if (label !in frames) {
            file.close()
            return
        }
        if (!transfer {
            val script = runCatching {
                ParcelFileDescriptor.AutoCloseInputStream(file).use { input ->
                    val output = ByteArrayOutputStream()
                    val buffer = ByteArray(8192)
                    var read = input.read(buffer)
                    while (read >= 0) {
                        check(output.size() + read <= PluginSurfaceProtocol.MAX_SCRIPT_BYTES)
                        output.write(buffer, 0, read)
                        read = input.read(buffer)
                    }
                    String(output.toByteArray(), Charsets.UTF_8)
                }
            }.getOrNull()
            if (script != null) handler.post { frames[label]?.document?.evaluate(script) }
        }) file.close()
    }

    private fun transfer(work: Runnable): Boolean = try {
        transfers.execute(work)
        true
    } catch (_: RejectedExecutionException) {
        false
    }

    private fun close(label: String) {
        frames.remove(label)?.let { frame ->
            frame.document.close()
            frame.target.close()
        }
    }

    @TargetApi(30)
    private fun systemTarget(data: Bundle): RenderTarget? {
        val token = data.getBinder("hostToken") ?: return null
        val display = getSystemService(DisplayManager::class.java).getDisplay(data.getInt("display")) ?: return null
        val context = createDisplayContext(display)
        return SystemTarget(context, SurfaceControlViewHost(context, display, token))
    }

    private fun virtualTarget(data: Bundle, width: Int, height: Int): RenderTarget? {
        val output = data.parcel<Surface>("output") ?: return null
        val density = data.getInt("density")
        if (density !in 72..960 || !output.isValid) { output.release(); return null }
        val display = try {
            getSystemService(DisplayManager::class.java).createVirtualDisplay("BiliMusic plugin", width, height,
                density, output, DisplayManager.VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY)
        } catch (error: RuntimeException) {
            output.release()
            throw error
        }
        if (display == null) { output.release(); return null }
        return try {
            // Presentation cancels itself when display metrics change on Android 9.
            // A private display window stays attached and preserves the live document.
            val window = Dialog(createDisplayContext(display.display), android.R.style.Theme_Material_NoActionBar)
            checkNotNull(window.window).apply {
                setType(WindowManager.LayoutParams.TYPE_PRIVATE_PRESENTATION)
                setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
                setFormat(PixelFormat.TRANSLUCENT)
            }
            VirtualTarget(display, output, density, window, width, height)
        } catch (error: RuntimeException) {
            display.release()
            output.release()
            throw error
        }
    }

    private interface RenderTarget : AutoCloseable {
        val context: Context
        fun mount(view: WebView, width: Int, height: Int, label: String, reply: Messenger): Boolean
        fun resize(width: Int, height: Int)
    }

    @TargetApi(30)
    private class SystemTarget(override val context: Context, private val surface: SurfaceControlViewHost) : RenderTarget {
        override fun mount(view: WebView, width: Int, height: Int, label: String, reply: Messenger): Boolean {
            // The public size overloads use PixelFormat.TRANSPARENT for both mount and relayout.
            surface.setView(view, width, height)
            val contents = surface.surfacePackage ?: return false
            return try {
                PluginSurfaceProtocol.send(reply, PluginSurfaceProtocol.SURFACE, Bundle().apply {
                    putString("label", label)
                    putParcelable("surface", contents)
                })
            } finally {
                contents.release()
            }
        }

        override fun resize(width: Int, height: Int) = surface.relayout(width, height)
        override fun close() = surface.release()
    }

    private class VirtualTarget(
        private val display: VirtualDisplay,
        private val output: Surface,
        private val density: Int,
        private val dialog: Dialog,
        private var width: Int,
        private var height: Int,
    ) : RenderTarget {
        override val context: Context get() = dialog.context

        override fun mount(view: WebView, width: Int, height: Int, label: String, reply: Messenger): Boolean {
            dialog.setContentView(view)
            dialog.show()
            dialog.window?.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
            return true
        }

        override fun resize(width: Int, height: Int) {
            if (this.width == width && this.height == height) return
            display.resize(width, height, density)
            this.width = width
            this.height = height
        }

        override fun close() {
            dialog.dismiss()
            display.release()
            output.release()
        }
    }

    private data class HostedPage(val target: RenderTarget, val document: PluginDocument)

    private companion object {
        var directoryConfigured = false

        fun validSize(width: Int, height: Int): Boolean = width in 1..8192 && height in 1..8192

        @Suppress("DEPRECATION")
        fun <T : android.os.Parcelable> Bundle.parcel(name: String): T? = getParcelable(name)
    }
}

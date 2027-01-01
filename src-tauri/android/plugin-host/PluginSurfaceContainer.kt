package app.bilimusic.plugins

import android.annotation.TargetApi
import android.app.Activity
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.graphics.PixelFormat
import android.graphics.SurfaceTexture
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.Message
import android.os.Messenger
import android.os.ParcelFileDescriptor
import android.view.Gravity
import android.view.KeyEvent
import android.view.Surface
import android.view.SurfaceControlViewHost
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.TextureView
import android.view.View
import android.webkit.WebView
import android.widget.FrameLayout
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

internal class PluginSurfaceContainer(
    private val activity: Activity,
    private val main: WebView,
    private val testbedDebug: Boolean = false,
) : AutoCloseable {
    private val frames = mutableMapOf<String, MountedPage>()
    private val messages = Messenger(Handler(Looper.getMainLooper(), ::receive))
    private val output = ThreadPoolExecutor(1, 1, 0, TimeUnit.MILLISECONDS, ArrayBlockingQueue(32))
    private var connection: ServiceConnection? = null
    private var service: Messenger? = null

    fun open(label: String, entry: String, socket: String): Boolean {
        if (label in frames || frames.size >= 16) return false
        val root = activity.findViewById<FrameLayout>(android.R.id.content) ?: return false
        val slot = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) SystemSlot(activity) else VirtualSlot(activity)
        slot.view.apply {
            translationX = OFFSCREEN
            isEnabled = false
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
            isFocusable = true
            isFocusableInTouchMode = true
        }
        val page = MountedPage(label, entry, socket, slot)
        frames[label] = page
        slot.watch({ mount(page) }, { if (frames[label] === page && page.mounted) lost(page) })
        slot.input { type, bundle -> page.mounted && page.slot.view.isEnabled && send(page, type, bundle) }
        root.addView(slot.view, FrameLayout.LayoutParams(1, 1, Gravity.TOP or Gravity.LEFT))
        if (bind()) return true
        closePage(label)
        return false
    }

    fun layout(label: String, left: Int, top: Int, viewportWidth: Int, exposedWidth: Int, height: Int) {
        val page = frames[label] ?: return
        val surface = page.slot.view
        val parent = surface.parent as? FrameLayout ?: return
        val webviewOrigin = IntArray(2).also(main::getLocationInWindow)
        val parentOrigin = IntArray(2).also(parent::getLocationInWindow)
        surface.layoutParams = FrameLayout.LayoutParams(exposedWidth, height, Gravity.TOP or Gravity.LEFT).apply {
            leftMargin = left + webviewOrigin[0] - parentOrigin[0]
            topMargin = top + webviewOrigin[1] - parentOrigin[1]
        }
        page.width = viewportWidth
        page.height = height
        page.slot.resize(viewportWidth, height)
        if (page.mounted) send(page, PluginSurfaceProtocol.RESIZE) { size(page) } else mount(page)
    }

    fun show(label: String, shown: Boolean) {
        val page = frames[label] ?: return
        // Keep the surface alive and its input region outside the window while covered by an overlay.
        page.slot.view.translationX = if (shown) 0f else OFFSCREEN
        page.slot.view.isEnabled = shown
        page.slot.view.importantForAccessibility =
            if (shown) View.IMPORTANT_FOR_ACCESSIBILITY_AUTO else View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
    }

    fun focus(label: String) {
        val page = frames[label] ?: return
        page.slot.view.requestFocus()
        send(page, PluginSurfaceProtocol.FOCUS)
    }

    fun evaluate(label: String, script: String): Boolean {
        val page = frames[label] ?: return false
        // The first layout command can precede surface creation. The signed document
        // owns initialization, and its ready event follows the first mounted frame.
        if (!page.mounted) return true
        val bytes = script.toByteArray(Charsets.UTF_8)
        if (bytes.size > PluginSurfaceProtocol.MAX_SCRIPT_BYTES) return false
        val (input, outputFile) = ParcelFileDescriptor.createPipe()
        try {
            output.execute {
                runCatching { ParcelFileDescriptor.AutoCloseOutputStream(outputFile).use { it.write(bytes) } }
            }
        } catch (_: RejectedExecutionException) {
            input.close()
            outputFile.close()
            return false
        }
        return input.use { file -> send(page, PluginSurfaceProtocol.EVALUATE) { putParcelable("script", file) } }
    }

    fun closePage(label: String) {
        val page = frames.remove(label) ?: return
        if (page.mounted) send(page, PluginSurfaceProtocol.CLOSE)
        (page.slot.view.parent as? FrameLayout)?.removeView(page.slot.view)
        if (frames.isEmpty()) disconnect()
    }

    override fun close() {
        frames.keys.toList().forEach(::closePage)
        output.shutdown()
    }

    private fun bind(): Boolean {
        if (connection != null) return true
        val binding = object : ServiceConnection {
            override fun onServiceConnected(name: ComponentName, binder: IBinder) {
                if (connection !== this) return
                service = Messenger(binder)
                frames.values.toList().forEach(::mount)
            }

            override fun onServiceDisconnected(name: ComponentName) { failed(this) }
            override fun onBindingDied(name: ComponentName) { failed(this) }
            override fun onNullBinding(name: ComponentName) { failed(this) }
        }
        connection = binding
        val bound = try {
            activity.bindService(
                Intent(activity, PluginSurfaceService::class.java)
                    .putExtra(PluginSurfaceProtocol.EXTRA_DEBUG, testbedDebug),
                binding,
                Context.BIND_AUTO_CREATE,
            )
        } catch (_: SecurityException) {
            false
        }
        if (!bound) connection = null
        return bound
    }

    private fun failed(binding: ServiceConnection) {
        if (connection !== binding) return
        service = null
        frames.values.toList().forEach(::lost)
        disconnect()
    }

    private fun disconnect() {
        val binding = connection ?: return
        connection = null
        service = null
        activity.unbindService(binding)
    }

    private fun lost(page: MountedPage) {
        closePage(page.label)
        try {
            output.execute { PluginPageSocket(page.socket).lost() }
        } catch (_: RejectedExecutionException) {
            // The current activity can already be closing the plugin sessions.
        }
    }

    private fun mount(page: MountedPage) {
        if (frames[page.label] !== page || page.mounted || service == null || page.width == 0 || page.height == 0) return
        page.slot.connect { attach ->
            page.mounted = send(page, PluginSurfaceProtocol.OPEN) {
                attach()
                putString("entry", page.entry)
                putString("socket", page.socket)
                size(page)
            }
            if (!page.mounted) lost(page)
        }
    }

    private fun Bundle.size(page: MountedPage) {
        putInt("width", page.width)
        putInt("height", page.height)
    }

    private fun send(page: MountedPage, type: Int, build: Bundle.() -> Unit = {}): Boolean =
        service?.let { target ->
            PluginSurfaceProtocol.send(target, type, Bundle().apply { putString("label", page.label); build() }, messages)
        } ?: false

    private fun receive(message: Message): Boolean {
        val label = message.data.getString("label") ?: return false
        val page = frames[label]
        return when (message.what) {
            PluginSurfaceProtocol.SURFACE -> {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) attachSurface(message.data, page)
                true
            }
            PluginSurfaceProtocol.OPEN_FAILED -> {
                if (page != null) lost(page)
                true
            }
            else -> false
        }
    }

    @TargetApi(30)
    @Suppress("DEPRECATION")
    private fun attachSurface(bundle: Bundle, page: MountedPage?) {
        val surface = bundle.getParcelable<SurfaceControlViewHost.SurfacePackage>("surface") ?: return
        val slot = page?.slot as? SystemSlot
        if (page?.mounted == true && slot != null) slot.view.setChildSurfacePackage(surface) else surface.release()
    }

    private class MountedPage(val label: String, val entry: String, val socket: String, val slot: Slot) {
        var width = 0
        var height = 0
        var mounted = false
    }

    private interface Slot {
        val view: View
        fun watch(ready: () -> Unit, lost: () -> Unit)
        fun connect(attach: (Bundle.() -> Unit) -> Unit)
        fun resize(width: Int, height: Int) = Unit
        fun input(send: (Int, Bundle.() -> Unit) -> Boolean) = Unit
    }

    @TargetApi(30)
    private class SystemSlot(activity: Activity) : Slot {
        override val view = SurfaceView(activity).apply {
            setZOrderOnTop(true)
            holder.setFormat(PixelFormat.TRANSLUCENT)
        }

        override fun watch(ready: () -> Unit, lost: () -> Unit) {
            view.holder.addCallback(object : SurfaceHolder.Callback {
                override fun surfaceCreated(holder: SurfaceHolder) = ready()
                override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) = ready()
                override fun surfaceDestroyed(holder: SurfaceHolder) = lost()
            })
        }

        @Suppress("DEPRECATION") // SurfaceView host token is the Android 11–14 attachment token.
        override fun connect(attach: (Bundle.() -> Unit) -> Unit) {
            val token = view.hostToken ?: return
            val display = view.display ?: return
            attach {
                putBinder("hostToken", token)
                putInt("display", display.displayId)
            }
        }
    }

    private class VirtualSlot(activity: Activity) : Slot {
        private val texture = TextureView(activity).apply { isOpaque = false }
        override val view = FrameLayout(activity).apply { addView(texture) }
        private var width = 1
        private var height = 1

        override fun watch(ready: () -> Unit, lost: () -> Unit) {
            texture.surfaceTextureListener = object : TextureView.SurfaceTextureListener {
                override fun onSurfaceTextureAvailable(surface: SurfaceTexture, width: Int, height: Int) = ready()
                override fun onSurfaceTextureSizeChanged(surface: SurfaceTexture, width: Int, height: Int) = ready()
                override fun onSurfaceTextureDestroyed(surface: SurfaceTexture): Boolean {
                    lost()
                    return true
                }
                override fun onSurfaceTextureUpdated(surface: SurfaceTexture) = Unit
            }
        }

        override fun resize(width: Int, height: Int) {
            this.width = width
            this.height = height
            texture.layoutParams = FrameLayout.LayoutParams(width, height)
        }

        override fun connect(attach: (Bundle.() -> Unit) -> Unit) {
            val buffer = texture.surfaceTexture ?: return
            buffer.setDefaultBufferSize(width, height)
            val surface = Surface(buffer)
            try {
                attach {
                    putParcelable("output", surface)
                    putInt("density", texture.resources.displayMetrics.densityDpi)
                }
            } finally {
                surface.release()
            }
        }

        override fun input(send: (Int, Bundle.() -> Unit) -> Boolean) {
            texture.setOnTouchListener { _, event -> send(PluginSurfaceProtocol.TOUCH) { putParcelable("touch", event) } }
            texture.setOnGenericMotionListener { _, event -> send(PluginSurfaceProtocol.MOTION) { putParcelable("touch", event) } }
            view.setOnKeyListener { _, key, event ->
                val localKey = event.isPrintingKey || key in NAVIGATION_KEYS
                localKey && send(PluginSurfaceProtocol.KEY) { putParcelable("key", event) }
            }
        }
    }

    private companion object {
        const val OFFSCREEN = -16384f
        val NAVIGATION_KEYS = setOf(
            KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_TAB, KeyEvent.KEYCODE_DEL,
            KeyEvent.KEYCODE_DPAD_UP, KeyEvent.KEYCODE_DPAD_DOWN, KeyEvent.KEYCODE_DPAD_LEFT,
            KeyEvent.KEYCODE_DPAD_RIGHT, KeyEvent.KEYCODE_DPAD_CENTER,
        )
    }
}

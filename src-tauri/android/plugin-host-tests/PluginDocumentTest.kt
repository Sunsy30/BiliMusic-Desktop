package app.bilimusic.plugins

import android.graphics.Color
import android.net.Uri
import android.os.Looper
import android.webkit.WebView
import android.widget.FrameLayout
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.shadow.api.Shadow
import org.robolectric.shadows.ShadowWebView
import java.time.Duration

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28, 35], manifest = Config.NONE, shadows = [VisualWebViewShadow::class])
class PluginDocumentTest {
    @Test fun transparentDocumentWaitsForVisualStateAndCancelsItsTimeout() {
        checkReadiness { renderer, finished, count ->
            finished()
            finished()
            assertEquals(Color.TRANSPARENT, renderer.background)
            assertEquals(1, renderer.requests)
            assertEquals(0, count())
            renderer.commit()
            assertEquals(1, count())
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(250))
            assertEquals(1, count())
        }
    }

    @Test fun timeoutRevealsOnceAndLateVisualStateIsIgnored() {
        checkReadiness { renderer, finished, count ->
            finished()
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(249))
            assertEquals(0, count())
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(1))
            renderer.commit()
            assertEquals(1, count())
        }
    }

    @Test fun closedDocumentNeverSignalsReady() {
        checkReadiness(closeBeforeCompletion = true) { renderer, finished, count ->
            finished()
            renderer.commit()
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(250))
            assertEquals(0, count())
        }
    }

    private fun checkReadiness(
        closeBeforeCompletion: Boolean = false,
        check: (VisualWebViewShadow, () -> Unit, () -> Int) -> Unit,
    ) {
        val activity = Robolectric.buildActivity(android.app.Activity::class.java).setup().get()
        val root = FrameLayout(activity)
        activity.setContentView(root)
        val entry = Uri.parse("https://plugin.example/index.html")
        var count = 0
        val document = PluginDocument(activity, entry, { null }, {}, { count++ }, {})
        root.addView(document.view)
        val renderer = Shadow.extract<VisualWebViewShadow>(document.view)
        try {
            check(renderer, {
                document.view.webViewClient.onPageFinished(document.view, entry.toString())
                if (closeBeforeCompletion) document.close()
            }, { count })
        } finally {
            document.close()
        }
    }
}

@Implements(WebView::class)
class VisualWebViewShadow : ShadowWebView() {
    var background = Color.WHITE
        private set
    var requests = 0
        private set
    private var complete: (() -> Unit)? = null

    @Implementation
    override fun setBackgroundColor(color: Int) {
        background = color
    }

    @Implementation
    fun postVisualStateCallback(requestId: Long, callback: WebView.VisualStateCallback) {
        requests++
        complete = { callback.onComplete(requestId) }
    }

    fun commit() = checkNotNull(complete).invoke()
}

package app.bilimusic.player

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Switches the widget density at runtime; the settings screen and adb broadcasts both use it. */
class WidgetDensityReceiver : BroadcastReceiver() {
    override fun onReceive(
        context: Context,
        intent: Intent,
    ) {
        if (intent.action != WidgetDensity.ACTION) return
        WidgetDensity.set(context, intent.getStringExtra(WidgetDensity.EXTRA_DENSITY).orEmpty())
        val service = PlaybackService.instance
        if (service != null) service.refreshWidget() else PlaybackWidget.refresh(context, null)
    }
}

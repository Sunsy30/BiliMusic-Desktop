package app.bilimusic.player

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Switches the wide widget layout from adb or tests; the settings screen calls WidgetLayout.set directly. */
class WidgetLayoutReceiver : BroadcastReceiver() {
    override fun onReceive(
        context: Context,
        intent: Intent,
    ) {
        if (intent.action != WidgetLayout.ACTION) return
        WidgetLayout.set(context, intent.getStringExtra(WidgetLayout.EXTRA_LAYOUT).orEmpty())
        val service = PlaybackService.instance
        if (service != null) service.refreshWidget() else PlaybackWidget.refresh(context, null)
    }
}

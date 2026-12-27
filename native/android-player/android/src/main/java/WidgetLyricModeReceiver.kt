package app.bilimusic.player

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Switches the widget lyric mode from adb or tests; the settings screen calls WidgetLyricMode.set directly. */
class WidgetLyricModeReceiver : BroadcastReceiver() {
    override fun onReceive(
        context: Context,
        intent: Intent,
    ) {
        if (intent.action != WidgetLyricMode.ACTION) return
        WidgetLyricMode.set(context, intent.getStringExtra(WidgetLyricMode.EXTRA_MODE).orEmpty())
        val service = PlaybackService.instance
        if (service != null) service.refreshWidget() else PlaybackWidget.refresh(context, null)
    }
}

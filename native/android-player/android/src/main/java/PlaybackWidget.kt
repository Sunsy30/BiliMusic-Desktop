package app.bilimusic.player

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.view.View
import android.widget.RemoteViews

internal data class WidgetPlayback(
    val title: String,
    val artist: String,
    val cover: Bitmap?,
    val playing: Boolean,
    val canSkip: Boolean,
    val liked: Boolean,
    val mode: Int,
) {
    companion object {
        const val MODE_LIST = 0
        const val MODE_ONE = 1
        const val MODE_SHUFFLE = 2
    }
}

/** Mirrors the media card on the home screen. RemoteViews cannot blur, so the shell is a flat scrim. */
internal object PlaybackWidget {
    private const val REQUEST_PREVIOUS = 11
    private const val REQUEST_TOGGLE = 12
    private const val REQUEST_NEXT = 13
    private const val REQUEST_MODE = 14
    private const val REQUEST_FAVORITE = 15
    private const val REQUEST_OPEN = 16

    fun refresh(
        context: Context,
        state: WidgetPlayback?,
    ) {
        val manager = AppWidgetManager.getInstance(context) ?: return
        update(
            context,
            manager,
            ComponentName(context, MusicWidgetCompact::class.java),
            R.layout.widget_music_2x2,
            state,
            compact = true,
        )
        update(
            context,
            manager,
            ComponentName(context, MusicWidgetWide::class.java),
            R.layout.widget_music_2x4,
            state,
            compact = false,
        )
    }

    private fun update(
        context: Context,
        manager: AppWidgetManager,
        provider: ComponentName,
        layout: Int,
        state: WidgetPlayback?,
        compact: Boolean,
    ) {
        val ids = manager.getAppWidgetIds(provider)
        if (ids.isEmpty()) return
        val views = RemoteViews(context.packageName, layout)
        bind(context, views, state, compact)
        runCatching { manager.updateAppWidget(ids, views) }
            .onFailure { android.util.Log.w("BiliWidget", "update failed", it) }
    }

    private fun bind(
        context: Context,
        views: RemoteViews,
        state: WidgetPlayback?,
        compact: Boolean,
    ) {
        val playing = state?.playing == true
        val canSkip = state?.canSkip == true
        views.setTextViewText(R.id.widget_title, state?.title ?: context.getString(R.string.widget_idle_title))
        val cover = state?.cover
        if (cover != null) {
            views.setImageViewBitmap(R.id.widget_cover, cover)
        } else {
            views.setImageViewResource(R.id.widget_cover, R.drawable.ic_widget_cover_placeholder)
        }
        views.setImageViewResource(
            R.id.widget_toggle,
            if (playing) R.drawable.ic_widget_pause else R.drawable.ic_widget_play,
        )
        views.setContentDescription(
            R.id.widget_toggle,
            context.getString(if (playing) R.string.widget_pause else R.string.widget_play),
        )
        // Nothing is loaded in the native player: bringing the app up is the only useful action.
        val toggle =
            if (state == null) {
                open(context, REQUEST_TOGGLE)
            } else {
                control(context, "toggle", REQUEST_TOGGLE)
            }
        toggle?.let { views.setOnClickPendingIntent(R.id.widget_toggle, it) }
        val skip = if (canSkip) View.VISIBLE else View.INVISIBLE
        views.setViewVisibility(R.id.widget_previous, skip)
        views.setViewVisibility(R.id.widget_next, skip)
        views.setOnClickPendingIntent(R.id.widget_previous, control(context, "previous", REQUEST_PREVIOUS))
        views.setOnClickPendingIntent(R.id.widget_next, control(context, "next", REQUEST_NEXT))
        val liked = state?.liked == true
        views.setImageViewResource(
            R.id.widget_heart,
            if (liked) R.drawable.ic_widget_heart_filled else R.drawable.ic_widget_heart,
        )
        views.setContentDescription(
            R.id.widget_heart,
            context.getString(if (liked) R.string.widget_unfavorite else R.string.widget_favorite),
        )
        views.setOnClickPendingIntent(R.id.widget_heart, control(context, "favorite", REQUEST_FAVORITE))
        if (!compact) {
            views.setTextViewText(
                R.id.widget_artist,
                state?.artist.orEmpty().ifBlank { context.getString(R.string.widget_idle_subtitle) },
            )
            views.setImageViewResource(
                R.id.widget_mode,
                when (state?.mode ?: WidgetPlayback.MODE_LIST) {
                    WidgetPlayback.MODE_ONE -> R.drawable.ic_widget_repeat_one
                    WidgetPlayback.MODE_SHUFFLE -> R.drawable.ic_widget_shuffle
                    else -> R.drawable.ic_widget_repeat
                },
            )
            views.setOnClickPendingIntent(R.id.widget_mode, control(context, "cyclemode", REQUEST_MODE))
        }
        open(context, REQUEST_OPEN)?.let { views.setOnClickPendingIntent(R.id.widget_root, it) }
    }

    private fun control(
        context: Context,
        action: String,
        request: Int,
    ): PendingIntent =
        PendingIntent.getService(
            context,
            request,
            Intent(context, PlaybackService::class.java).setAction(action),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

    private fun open(
        context: Context,
        request: Int,
    ): PendingIntent? =
        context.packageManager
            .getLaunchIntentForPackage(context.packageName)
            ?.apply { addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) }
            ?.let {
                PendingIntent.getActivity(
                    context,
                    request,
                    it,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                )
            }
}

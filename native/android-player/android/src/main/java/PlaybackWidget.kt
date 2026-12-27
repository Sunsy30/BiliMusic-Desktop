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
    /** Current timed lyric line, null when the track has none. Only the wide layout shows it. */
    val lyric: SystemTitleLyric?,
    val cover: Bitmap?,
    val playing: Boolean,
    val canSkip: Boolean,
    val liked: Boolean,
    val mode: Mode,
    val canFavorite: Boolean = true,
    /** Playback position and duration in seconds; zero when nothing is loaded. */
    val position: Double = 0.0,
    val duration: Double = 0.0,
) {
    enum class Mode(
        val icon: Int,
        val description: Int,
    ) {
        SEQUENTIAL(R.drawable.ic_widget_sequential, R.string.widget_mode_sequential),
        REPEAT_ALL(R.drawable.ic_widget_repeat, R.string.widget_mode_repeat_all),
        REPEAT_ONE(R.drawable.ic_widget_repeat_one, R.string.widget_mode_repeat_one),
        SHUFFLE(R.drawable.ic_widget_shuffle, R.string.widget_mode_shuffle),
        ;

        companion object {
            fun fromQueue(queue: NativeQueue): Mode =
                when {
                    queue.isShuffled -> SHUFFLE
                    queue.repeat == "one" -> REPEAT_ONE
                    queue.repeat == "all" -> REPEAT_ALL
                    else -> SEQUENTIAL
                }
        }
    }
}

/**
 * The two text slots under the title on the wide widget: [upper] is the artist row and [lower] is
 * the lyric row. Bilingual moves the original line onto the artist row and the translation onto
 * the lyric row, so compact hosts do not need an extra row; without a translation it falls back to
 * the regular artist + original lyric layout.
 */
internal data class WidgetSubtitleRows(
    val upper: String,
    val lower: String?,
)

internal fun widgetSubtitleRows(
    state: WidgetPlayback?,
    mode: String,
    idleSubtitle: String,
    unknownArtist: String,
): WidgetSubtitleRows {
    val artist =
        state?.artist.orEmpty().ifBlank {
            if (state == null) idleSubtitle else unknownArtist
        }
    val lyric = state?.lyric?.takeIf { it.original.isNotBlank() }
    return when (mode) {
        WidgetLyricMode.TRANSLATION -> {
            val text = lyric?.let { it.translation.ifBlank { it.original } }
            WidgetSubtitleRows(artist, text)
        }

        WidgetLyricMode.BILINGUAL -> {
            when {
                lyric == null -> WidgetSubtitleRows(artist, null)
                lyric.translation.isNotBlank() -> WidgetSubtitleRows(lyric.original, lyric.translation)
                else -> WidgetSubtitleRows(artist, lyric.original)
            }
        }

        else -> {
            WidgetSubtitleRows(artist, lyric?.original)
        }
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
        val scaled = WidgetHostScale.rendersWidgetsScaled()
        update(
            context,
            manager,
            ComponentName(context, MusicWidgetCompact::class.java),
            compactLayout(context),
            state,
            compact = true,
            showRing = scaled,
        )
        update(
            context,
            manager,
            ComponentName(context, MusicWidgetWide::class.java),
            wideLayout(context),
            state,
            compact = false,
            showProgress = !scaled,
            showRing = scaled,
        )
    }

    private fun update(
        context: Context,
        manager: AppWidgetManager,
        provider: ComponentName,
        layout: Int,
        state: WidgetPlayback?,
        compact: Boolean,
        showProgress: Boolean = false,
        showRing: Boolean = false,
    ) {
        val ids = manager.getAppWidgetIds(provider)
        if (ids.isEmpty()) return
        val views = RemoteViews(context.packageName, layout)
        bind(context, views, state, compact, showProgress, showRing)
        runCatching { manager.updateAppWidget(ids, views) }
            .onFailure { android.util.Log.w("BiliWidget", "update failed", it) }
    }

    /*
     * The card keeps its design width (@dimen/widget_card_width_2x2 / _2x4) and is centred in the
     * cell; nothing is scaled at runtime.
     *
     * Scaling #widget_card by hostWidth / designWidth looked like the way to hold one design across
     * hosts, but OPTION_APPWIDGET_MIN_WIDTH reports the launcher's cell, never the widget view. On a
     * 440dpi AOSP Launcher3 it returns 166dp for a 130.2dp view (1.28x, which draws the card past its
     * bounds and clips the cover and the button row) and 349dp for a 276.4dp view; on One UI it returns
     * 108dp for a 183dp cell and 230dp for a 375dp one (0.83x, which shrinks the card to 61% of the
     * cell and leaves wide margins). With no reliable width there is nothing to scale by, so surplus
     * cell width becomes symmetric margin and every dp and sp stays at its design size.
     */

    private fun bind(
        context: Context,
        views: RemoteViews,
        state: WidgetPlayback?,
        compact: Boolean,
        showProgress: Boolean,
        showRing: Boolean,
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
        views.setViewVisibility(R.id.widget_heart, if (state?.canFavorite == false) View.INVISIBLE else View.VISIBLE)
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
            val rows =
                widgetSubtitleRows(
                    state,
                    WidgetLyricMode.mode(context),
                    context.getString(R.string.widget_idle_subtitle),
                    context.getString(R.string.widget_unknown_artist),
                )
            views.setTextViewText(R.id.widget_artist, rows.upper)
            views.setTextViewText(R.id.widget_lyric, rows.lower.orEmpty())
            // The lyric line only exists in the wide layout; an empty line collapses to GONE so the
            // title/artist column keeps its old two-line centring for tracks without lyrics.
            views.setViewVisibility(R.id.widget_lyric, if (rows.lower == null) View.GONE else View.VISIBLE)
            val mode = state?.mode
            views.setImageViewResource(R.id.widget_mode, mode?.icon ?: R.drawable.ic_widget_repeat)
            views.setContentDescription(R.id.widget_mode, context.getString(mode?.description ?: R.string.widget_mode))
            views.setOnClickPendingIntent(R.id.widget_mode, control(context, "cyclemode", REQUEST_MODE))
        }
        if (showProgress) {
            bindProgress(views, state)
        }
        if (showRing) {
            bindRing(context, views, state, compact)
        }
        open(context, REQUEST_OPEN)?.let { views.setOnClickPendingIntent(R.id.widget_root, it) }
    }

    /**
     * Updates the progress line or the vivo cover ring, about once a second while the player runs.
     * The widget is rebound every few seconds anyway; a partial update keeps the cover bitmap out of
     * the parcel. Hosts that scale widgets down have no progress row, so they get a ring around the
     * cover on both the 2x2 and 2x4 layouts instead.
     */
    fun refreshProgress(
        context: Context,
        position: Double,
        duration: Double,
    ) {
        if (duration <= 0.5) return
        val manager = AppWidgetManager.getInstance(context) ?: return
        if (WidgetHostScale.rendersWidgetsScaled()) {
            updateRing(context, manager, MusicWidgetCompact::class.java, compactLayout(context), compact = true, position, duration)
            updateRing(context, manager, MusicWidgetWide::class.java, wideLayout(context), compact = false, position, duration)
            return
        }
        val ids = manager.getAppWidgetIds(ComponentName(context, MusicWidgetWide::class.java))
        if (ids.isEmpty()) return
        val views = RemoteViews(context.packageName, wideLayout(context))
        fillProgress(views, position, duration)
        runCatching { manager.partiallyUpdateAppWidget(ids, views) }
            .onFailure { android.util.Log.w("BiliWidget", "progress update failed", it) }
    }

    private fun updateRing(
        context: Context,
        manager: AppWidgetManager,
        provider: Class<*>,
        layout: Int,
        compact: Boolean,
        position: Double,
        duration: Double,
    ) {
        val ids = manager.getAppWidgetIds(ComponentName(context, provider))
        if (ids.isEmpty()) return
        val views = RemoteViews(context.packageName, layout)
        fillRing(context, views, compact, position, duration)
        runCatching { manager.partiallyUpdateAppWidget(ids, views) }
            .onFailure { android.util.Log.w("BiliWidget", "ring update failed", it) }
    }

    private fun bindRing(
        context: Context,
        views: RemoteViews,
        state: WidgetPlayback?,
        compact: Boolean,
    ) {
        fillRing(context, views, compact, state?.position ?: 0.0, state?.duration ?: 0.0)
    }

    private fun fillRing(
        context: Context,
        views: RemoteViews,
        compact: Boolean,
        position: Double,
        duration: Double,
    ) {
        val size =
            context.resources.getDimensionPixelSize(
                if (compact) R.dimen.widget_cover_size_2x2_vivo else R.dimen.widget_cover_size_vivo,
            )
        val bitmap = WidgetProgressRing.draw(context, size, position, duration)
        if (bitmap == null) {
            views.setViewVisibility(R.id.widget_cover_ring, View.GONE)
            return
        }
        views.setViewVisibility(R.id.widget_cover_ring, View.VISIBLE)
        views.setImageViewBitmap(R.id.widget_cover_ring, bitmap)
    }

    // Hosts that draw widgets below nominal size (vivo) bind the *_vivo layouts, whose dimensions
    // are the 1:1 design multiplied by 1.22. Elsewhere the user picks a density: compact is the
    // 1:1 design, standard is 1.2x and roomy is 1.46x.
    private fun compactLayout(context: Context): Int {
        if (WidgetHostScale.rendersWidgetsScaled()) return R.layout.widget_music_2x2_vivo
        return when (WidgetDensity.density(context)) {
            WidgetDensity.ROOMY -> R.layout.widget_music_2x2_roomy
            WidgetDensity.STANDARD -> R.layout.widget_music_2x2_standard
            else -> R.layout.widget_music_2x2
        }
    }

    private fun wideLayout(context: Context): Int {
        if (WidgetHostScale.rendersWidgetsScaled()) return R.layout.widget_music_2x4_vivo
        return when (WidgetDensity.density(context)) {
            WidgetDensity.ROOMY -> R.layout.widget_music_2x4_roomy
            WidgetDensity.STANDARD -> R.layout.widget_music_2x4_standard
            else -> R.layout.widget_music_2x4
        }
    }

    private fun bindProgress(
        views: RemoteViews,
        state: WidgetPlayback?,
    ) {
        val duration = state?.duration ?: 0.0
        if (duration <= 0.5) {
            views.setViewVisibility(R.id.widget_progress_row, View.GONE)
            return
        }
        views.setViewVisibility(R.id.widget_progress_row, View.VISIBLE)
        fillProgress(views, (state?.position ?: 0.0).coerceIn(0.0, duration), duration)
    }

    private fun fillProgress(
        views: RemoteViews,
        position: Double,
        duration: Double,
    ) {
        views.setTextViewText(R.id.widget_elapsed, formatTime(position))
        views.setTextViewText(R.id.widget_duration, formatTime(duration))
        val progress = ((position / duration) * 1000).toInt().coerceIn(0, 1000)
        views.setProgressBar(R.id.widget_progress, 1000, progress, false)
    }

    private fun formatTime(seconds: Double): String {
        val total = seconds.toLong().coerceAtLeast(0L)
        val hours = total / 3600
        val minutes = (total % 3600) / 60
        val secs = total % 60
        return if (hours > 0) {
            "%d:%02d:%02d".format(hours, minutes, secs)
        } else {
            "%d:%02d".format(minutes, secs)
        }
    }

    private fun control(
        context: Context,
        action: String,
        request: Int,
    ): PendingIntent =
        // Broadcast instead of a service start: a widget tap is a background start,
        // which Android 12+ rejects once the player is gone.
        PendingIntent.getBroadcast(
            context,
            request,
            Intent(context, WidgetActionReceiver::class.java).setAction(action),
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

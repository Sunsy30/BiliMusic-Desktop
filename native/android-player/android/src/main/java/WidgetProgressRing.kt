package app.bilimusic.player

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PathMeasure
import android.graphics.RectF

/**
 * Draws the widget's cover progress ring: a rounded frame inside the cover edge plus a clockwise
 * progress stroke starting at 12 o'clock. RemoteViews cannot run a custom view, so the small square
 * bitmap is generated here and pushed with an ImageView update. The widget only shows it with a
 * known duration.
 */
internal object WidgetProgressRing {
    private const val STROKE_DP = 3.5f

    fun fraction(
        position: Double,
        duration: Double,
    ): Float? {
        if (!position.isFinite() || !duration.isFinite() || duration <= 0.5) return null
        return (position / duration).toFloat().coerceIn(0f, 1f)
    }

    fun draw(
        context: Context,
        sizePx: Int,
        position: Double,
        duration: Double,
    ): Bitmap? {
        val density = context.resources.displayMetrics.density
        return drawFrame(
            context,
            sizePx,
            position,
            duration,
            context.resources.getDimension(R.dimen.widget_cover_radius_vivo),
            STROKE_DP * density,
            context.getColor(R.color.widget_progress_ring),
        )
    }

    /**
     * Standard-host variant used by the standard 2×2 and long-lyrics layouts: same rounded frame
     * and clockwise fill, with the cover radius and ring thickness supplied by the caller so the
     * ring follows the selected widget density. The progress bar keeps the theme color while the
     * ring uses the shared green ring color so it stands out against the cover.
     */
    fun drawStandard(
        context: Context,
        sizePx: Int,
        radiusPx: Float,
        strokePx: Float,
        position: Double,
        duration: Double,
    ): Bitmap? =
        drawFrame(
            context,
            sizePx,
            position,
            duration,
            radiusPx,
            strokePx,
            context.getColor(R.color.widget_progress_ring),
        )

    private fun drawFrame(
        context: Context,
        sizePx: Int,
        position: Double,
        duration: Double,
        coverRadius: Float,
        stroke: Float,
        progressColor: Int,
    ): Bitmap? {
        val fraction = fraction(position, duration) ?: return null
        if (sizePx <= 0 || stroke <= 0f) return null
        val frameInset = stroke / 2f
        if (sizePx - frameInset * 2f <= 0f) return null
        val radius = (coverRadius - frameInset).coerceIn(0f, (sizePx - frameInset * 2f) / 2f)
        val bitmap = Bitmap.createBitmap(sizePx, sizePx, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bitmap)
        val frame = RectF(frameInset, frameInset, sizePx - frameInset, sizePx - frameInset)
        val paint =
            Paint(Paint.ANTI_ALIAS_FLAG).apply {
                style = Paint.Style.STROKE
                strokeWidth = stroke
                strokeCap = Paint.Cap.BUTT
            }
        val track = Path().apply { addRoundRect(frame, radius, radius, Path.Direction.CW) }
        paint.color = context.getColor(R.color.widget_progress_track)
        canvas.drawPath(track, paint)
        if (fraction > 0f) {
            paint.color = progressColor
            val progressPath = framePath(frame, radius)
            if (fraction < 1f) {
                paint.strokeCap = Paint.Cap.ROUND
                val measure = PathMeasure(progressPath, false)
                val segment = Path()
                if (measure.getSegment(0f, measure.length * fraction, segment, true)) {
                    canvas.drawPath(segment, paint)
                }
            } else {
                canvas.drawPath(progressPath, paint)
            }
        }
        return bitmap
    }

    private fun framePath(
        frame: RectF,
        radius: Float,
    ): Path {
        val path = Path()
        val centerX = frame.centerX()
        if (radius <= 0f) {
            path.moveTo(centerX, frame.top)
            path.lineTo(frame.right, frame.top)
            path.lineTo(frame.right, frame.bottom)
            path.lineTo(frame.left, frame.bottom)
            path.lineTo(frame.left, frame.top)
            path.lineTo(centerX, frame.top)
        } else {
            path.moveTo(centerX, frame.top)
            path.lineTo(frame.right - radius, frame.top)
            path.arcTo(RectF(frame.right - radius * 2f, frame.top, frame.right, frame.top + radius * 2f), -90f, 90f, false)
            path.lineTo(frame.right, frame.bottom - radius)
            path.arcTo(
                RectF(frame.right - radius * 2f, frame.bottom - radius * 2f, frame.right, frame.bottom),
                0f,
                90f,
                false,
            )
            path.lineTo(frame.left + radius, frame.bottom)
            path.arcTo(
                RectF(frame.left, frame.bottom - radius * 2f, frame.left + radius * 2f, frame.bottom),
                90f,
                90f,
                false,
            )
            path.lineTo(frame.left, frame.top + radius)
            path.arcTo(RectF(frame.left, frame.top, frame.left + radius * 2f, frame.top + radius * 2f), 180f, 90f, false)
            path.lineTo(centerX, frame.top)
        }
        path.close()
        return path
    }
}

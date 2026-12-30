package app.bilimusic.player

import android.graphics.Color
import kotlin.math.pow
import kotlin.math.roundToInt

/** Resolves the floating lyric backdrop palette from the lyric colors. */
object FloatingLyricBackground {
    const val DEFAULT_TONE = "auto"
    const val DEFAULT_OPACITY = 60
    const val MIN_OPACITY = 20
    const val MAX_OPACITY = 85

    fun normalizeTone(raw: String?): String = if (raw == "dark" || raw == "light") raw else DEFAULT_TONE

    fun normalizeOpacity(value: Int): Int = value.coerceIn(MIN_OPACITY, MAX_OPACITY)

    fun resolveTone(
        activeColor: Int,
        inactiveColor: Int,
        tone: String,
    ): String {
        val normalized = normalizeTone(tone)
        if (normalized != DEFAULT_TONE) return normalized
        val brightness = luminance(activeColor) * 0.65 + luminance(inactiveColor) * 0.35
        return if (brightness >= 0.55) "dark" else "light"
    }

    fun plateColor(
        activeColor: Int,
        inactiveColor: Int,
        tone: String,
        opacity: Int,
    ): Int {
        val base = if (resolveTone(activeColor, inactiveColor, tone) == "dark") Color.rgb(12, 20, 29) else Color.rgb(255, 255, 255)
        val alpha = (normalizeOpacity(opacity) / 100.0 * 255).roundToInt()
        return Color.argb(alpha, Color.red(base), Color.green(base), Color.blue(base))
    }

    fun borderColor(
        activeColor: Int,
        inactiveColor: Int,
        tone: String,
    ): Int =
        if (resolveTone(activeColor, inactiveColor, tone) == "dark") {
            Color.argb((0.16 * 255).roundToInt(), 255, 255, 255)
        } else {
            Color.argb((0.16 * 255).roundToInt(), 31, 46, 60)
        }

    private fun luminance(color: Int): Double {
        fun channel(value: Int): Double {
            val next = value / 255.0
            return if (next <= 0.04045) next / 12.92 else ((next + 0.055) / 1.055).pow(2.4)
        }
        return 0.2126 * channel(Color.red(color)) + 0.7152 * channel(Color.green(color)) + 0.0722 * channel(Color.blue(color))
    }
}

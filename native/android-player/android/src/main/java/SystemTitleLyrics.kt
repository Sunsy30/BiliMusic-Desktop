package app.bilimusic.player

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

internal data class SystemMediaText(
    val title: String,
    val subtitle: String,
)

/** The current timed lyric line: the original text and its optional translation. */
internal data class SystemTitleLyric(
    val original: String,
    val translation: String,
)

/** The widget needs a refresh even if only the translated text changed. */
internal class DisplayedLyric {
    var line: SystemTitleLyric? = null
        private set

    fun update(next: SystemTitleLyric?): Boolean {
        if (line == next) return false
        line = next
        return true
    }
}

/** Reuses the audio service clock; never creates another media session. */
internal object SystemTitleLyrics {
    private var data = JSONObject()
    private var inTitle = false

    fun configure(
        context: Context,
        value: Boolean,
    ) {
        inTitle = value
        context
            .getSharedPreferences("bilimusic-media", Context.MODE_PRIVATE)
            .edit()
            .putBoolean("lyricTitle", value)
            .apply()
    }

    fun attach(context: Context) {
        inTitle = context.getSharedPreferences("bilimusic-media", Context.MODE_PRIVATE).getBoolean("lyricTitle", false)
    }

    fun update(value: JSONObject) {
        data = value
    }

    fun mediaText(
        title: String,
        artist: String,
        lyric: String?,
    ): SystemMediaText =
        if (inTitle) {
            SystemMediaText(lyric ?: title, artist)
        } else {
            SystemMediaText(title, lyric ?: artist)
        }

    fun line(
        id: String,
        position: Double,
    ): String? = currentLine(id, position)?.original

    fun currentLine(
        id: String,
        position: Double,
    ): SystemTitleLyric? {
        if (!position.isFinite() || id.isEmpty() || data.optString("id") != id) return null
        val lines = data.optJSONArray("lines") ?: return null
        val time = position * 1000 - data.optDouble("biasMs", 0.0)
        val index = nativeLyricIndex(lines, time)
        if (index < 0) return null
        val line = lines.getJSONObject(index)
        if (data.optBoolean("subtitles") && line.has("endTimeMs") && time >= line.optDouble("endTimeMs")) return null
        val original = lyricDisplayText((line.opt("text") as? String).orEmpty()).trim()
        if (original.isEmpty()) return null
        return SystemTitleLyric(
            original = original,
            translation = lyricDisplayText((line.opt("translation") as? String).orEmpty()).trim(),
        )
    }
}

private val musicalDecorations = Regex("[♪♫♬♩🎵🎶]")

internal fun lyricDisplayText(text: String) = text.replace(musicalDecorations, "")

internal fun nativeLyricIndex(
    lines: JSONArray?,
    time: Double,
): Int {
    if (lines == null || !time.isFinite()) return -1
    var low = 0
    var high = lines.length()
    while (low <
        high
    ) {
        val mid =
            (low + high) ushr 1
        if ((lines.optJSONObject(mid)?.optDouble("timeMs", Double.MAX_VALUE) ?: Double.MAX_VALUE) <=
            time
        ) {
            low = mid + 1
        } else {
            high = mid
        }
    }
    return low - 1
}

package app.bilimusic.player

import org.json.JSONArray
import org.json.JSONObject

/** Called on the UI thread. Never expose an incomplete queue to the service. */
internal class QueuePages {
    private var first: JSONObject? = null
    private var pending = JSONArray()

    fun accept(page: JSONObject): JSONObject? {
        if (!page.has("pageOffset")) {
            first = null
            pending = JSONArray()
            val items = page.getJSONArray("tracks")
            if (items.length() > 10000) {
                val remote =
                    (0 until items.length()).count {
                        items.getJSONObject(it).getJSONObject("source").optString("provider") != "local"
                    }
                require(remote <= 10000)
            }
            return page
        }
        val offset = page.getInt("pageOffset")
        val total = page.getInt("pageTotal")
        val tracks = page.getJSONArray("tracks")
        require(offset in 0 until total && tracks.length() in 1..512 && tracks.length() <= total - offset)
        if (offset == 0) {
            first = page
            pending = JSONArray()
        }
        val start = requireNotNull(first)
        require(start.getString("owner") == page.getString("owner"))
        require(start.getString("accountSession") == page.getString("accountSession"))
        require(start.getLong("version") == page.getLong("version"))
        require(start.getInt("pageTotal") == total && pending.length() == offset)
        for (i in 0 until tracks.length()) pending.put(tracks.getJSONObject(i))
        if (pending.length() < total) return null
        page.put("tracks", pending)
        first = null
        pending = JSONArray()
        return page
    }
}

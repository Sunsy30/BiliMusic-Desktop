package app.bilimusic.player

import android.graphics.Color
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class FloatingLyricBackgroundTest {
    @Test
    fun toneFollowsExplicitChoiceAndLyricBrightness() {
        val active = Color.parseColor("#b4f3e9")
        val inactive = Color.parseColor("#91a6b5")
        assertEquals("dark", FloatingLyricBackground.resolveTone(active, inactive, "auto"))
        assertEquals("light", FloatingLyricBackground.resolveTone(Color.parseColor("#1f2e3c"), Color.parseColor("#8899aa"), "auto"))
        assertEquals("light", FloatingLyricBackground.resolveTone(active, inactive, "light"))
        assertEquals("dark", FloatingLyricBackground.resolveTone(Color.parseColor("#1f2e3c"), Color.parseColor("#8899aa"), "dark"))
        assertEquals("auto", FloatingLyricBackground.normalizeTone("system"))
    }

    @Test
    fun plateColorAndBorderUseResolvedToneAndClampedOpacity() {
        val active = Color.parseColor("#b4f3e9")
        val inactive = Color.parseColor("#91a6b5")
        val plate = FloatingLyricBackground.plateColor(active, inactive, "auto", 91)
        assertEquals(217, Color.alpha(plate))
        assertEquals(Color.rgb(12, 20, 29) and 0x00FFFFFF, plate and 0x00FFFFFF)
        assertEquals(217, Color.alpha(FloatingLyricBackground.plateColor(active, inactive, "dark", 85)))
        assertEquals(20, FloatingLyricBackground.normalizeOpacity(1))
        assertEquals(85, FloatingLyricBackground.normalizeOpacity(120))
        assertEquals(Color.argb(41, 255, 255, 255), FloatingLyricBackground.borderColor(active, inactive, "dark"))
        assertEquals(Color.argb(41, 31, 46, 60), FloatingLyricBackground.borderColor(active, inactive, "light"))
    }
}

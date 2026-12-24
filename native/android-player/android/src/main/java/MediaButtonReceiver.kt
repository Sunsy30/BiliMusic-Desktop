package app.bilimusic.player

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** System media-key destination; never opens an Activity or another player. */
class MediaButtonReceiver(
    private val registeredOnly: Boolean = false,
) : BroadcastReceiver() {
    override fun onReceive(
        context: Context,
        intent: Intent,
    ) {
        val key = intent.mediaButtonKey() ?: return
        val service = PlaybackService.instance
        // Some head units broadcast to running receivers instead of dispatching to a session.
        // Leave explicit system deliveries on the existing cold-resume path.
        val shared = isOrderedBroadcast && intent.component == null && intent.`package` == null
        if (registeredOnly && !shared) return
        if (shared && (registeredOnly || service?.receivesSharedKeys == true || context.packageName == LARGE_SCREEN_PACKAGE)) {
            if (service?.handleSharedMediaButton(key) == true) abortBroadcast()
            return
        }
        if (service?.hasResumeTarget() == true) {
            service.handleMediaButton(key)
        } else if (key.startsPausedPlayback()) {
            PlaybackService.restartPausedFromMediaButton(context)
        }
    }

    internal companion object {
        const val LARGE_SCREEN_PACKAGE = "app.bilimusic.large"
    }
}

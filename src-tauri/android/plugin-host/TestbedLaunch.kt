package app.bilimusic.plugins

import android.app.Activity
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.os.Process

/**
 * Forwards the testbed launchId Intent extra to the Rust entry point before
 * Tauri starts. Builds without the plugin-testbed feature ignore it and keep
 * normal startup behavior.
 */
object TestbedLaunch {
    const val EXTRA_LAUNCH_ID = "bilimusic.plugin.testbed.launchId"

    @Volatile
    private var activity: Activity? = null

    init {
        System.loadLibrary("bilimusic_lib")
    }

    @JvmStatic
    private external fun recordLaunch(launchId: String, packageName: String, dataDir: String)

    @JvmStatic
    private external fun deliverLaunch(launchId: String, packageName: String, dataDir: String)

    @JvmStatic
    fun onCreate(activity: Activity, intent: Intent?) {
        this.activity = activity
        val launchId = intent?.getStringExtra(EXTRA_LAUNCH_ID) ?: return
        recordLaunch(launchId, activity.packageName, activity.applicationInfo.dataDir)
    }

    @JvmStatic
    fun onNewIntent(activity: Activity, intent: Intent?) {
        this.activity = activity
        val launchId = intent?.getStringExtra(EXTRA_LAUNCH_ID) ?: return
        deliverLaunch(launchId, activity.packageName, activity.applicationInfo.dataDir)
    }

    /**
     * Removes the task before ending a rejected cold testbed launch. Killing
     * the process without finishing the Activity makes Android relaunch the
     * same top Activity in a loop; a libc exit also aborts inside ART.
     */
    @JvmStatic
    fun finishAndExit(code: Int) {
        val current = activity
        if (current == null) {
            Process.killProcess(Process.myPid())
            return
        }
        Handler(Looper.getMainLooper()).post {
            current.finishAndRemoveTask()
            Handler(Looper.getMainLooper()).postDelayed({
                Process.killProcess(Process.myPid())
            }, 250)
        }
    }
}

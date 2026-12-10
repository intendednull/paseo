package sh.paseo.stayconnected

import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.util.Log
import androidx.core.content.ContextCompat

/** Process-wide state shared by the JS module, the service and the boot receiver. */
internal object StayConnected {
  private const val TAG = "PaseoStayConnected"
  private const val PREFS = "paseo_stay_connected"
  const val KEY_MODE = "mode"
  const val KEY_LAST_ON_CALL = "lastOnCall"
  const val KEY_TITLE = "title"
  const val KEY_TEXT = "text"
  const val KEY_CHANNEL = "channelName"

  /** JS (or the boot receiver) wants the service; false makes a pending start end at once. */
  @Volatile var wanted = false
  @Volatile var service: PaseoStayConnectedService? = null

  fun prefs(context: Context): SharedPreferences =
    context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

  /** What the boot receiver and a sticky restart go by: the mode and the last on-call flag. */
  fun shouldRunWithoutJs(context: Context): Boolean {
    val prefs = prefs(context)
    return when (prefs.getString(KEY_MODE, "off")) {
      "always" -> true
      "onCall" -> prefs.getBoolean(KEY_LAST_ON_CALL, false)
      else -> false
    }
  }

  fun start(context: Context): Boolean {
    wanted = true
    return try {
      ContextCompat.startForegroundService(
        context,
        Intent(context, PaseoStayConnectedService::class.java),
      )
      true
    } catch (error: Exception) {
      // Android 12+ refuses a start from the background.
      Log.w(TAG, "Could not start the stay-connected service", error)
      wanted = false
      false
    }
  }
}

package sh.paseo.stayconnected

import android.os.Handler
import android.os.Looper
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record

/** The ongoing notification's text, already translated by JS. */
class StayConnectedDisplay : Record {
  @Field val title: String = "Paseo: on call"
  @Field val text: String = ""
  @Field val channelName: String = "Stay connected"
}

class PaseoStayConnectedModule : Module() {
  private val mainHandler = Handler(Looper.getMainLooper())

  override fun definition() = ModuleDefinition {
    Name("PaseoStayConnected")

    Function("getMode") {
      val context = appContext.reactContext ?: return@Function "off"
      StayConnected.prefs(context).getString(StayConnected.KEY_MODE, "off") ?: "off"
    }

    Function("setMode") { mode: String ->
      val context = appContext.reactContext ?: return@Function
      StayConnected.prefs(context).edit().putString(StayConnected.KEY_MODE, mode).apply()
    }

    Function("setLastOnCall") { active: Boolean ->
      val context = appContext.reactContext ?: return@Function
      StayConnected.prefs(context).edit().putBoolean(StayConnected.KEY_LAST_ON_CALL, active).apply()
    }

    Function("getLastOnCall") {
      val context = appContext.reactContext ?: return@Function false
      StayConnected.prefs(context).getBoolean(StayConnected.KEY_LAST_ON_CALL, false)
    }

    // Call it while the app is in the foreground: Android only lets a foreground service start
    // from there (or from the boot receiver).
    Function("start") { display: StayConnectedDisplay ->
      val context = appContext.reactContext ?: return@Function false
      StayConnected.prefs(context).edit()
        .putString(StayConnected.KEY_TITLE, display.title)
        .putString(StayConnected.KEY_TEXT, display.text)
        .putString(StayConnected.KEY_CHANNEL, display.channelName)
        .apply()
      StayConnected.start(context)
    }

    // Never stopService(): a start still on its way would crash the app. The service ends
    // itself once it sees it is no longer wanted.
    Function("stop") {
      StayConnected.wanted = false
      mainHandler.post { StayConnected.service?.end() }
      null
    }

    Function("isRunning") {
      StayConnected.wanted && StayConnected.service != null
    }
  }
}

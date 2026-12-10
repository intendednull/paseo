package sh.paseo.stayconnected

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Restarts the service after a reboot or an app update if it was meant to be running. */
class PaseoStayConnectedBootReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    when (intent.action) {
      Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED -> {
        if (StayConnected.shouldRunWithoutJs(context)) StayConnected.start(context)
      }
    }
  }
}

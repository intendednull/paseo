package sh.paseo.stayconnected

import android.app.Notification
import android.app.PendingIntent
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationChannelCompat
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import com.facebook.react.HeadlessJsTaskService
import com.facebook.react.bridge.Arguments
import com.facebook.react.jstasks.HeadlessJsTaskConfig

/**
 * Keeps the app's daemon connections open in the background: a foreground service with a quiet
 * ongoing notification. It runs the JS task "PaseoStayConnected", which boots the host runtime
 * when no UI is running (after a reboot) and otherwise just waits; JS raises the alerts itself.
 * While the task runs, HeadlessJsTaskService holds a partial wake lock, so sockets keep up
 * with the screen off. The task ends when JS no longer wants the service, which stops it.
 */
class PaseoStayConnectedService : HeadlessJsTaskService() {
  private var inForeground = false
  /** Created for a start whose onStartCommand has not run yet. */
  private var awaitingStart = false
  private var taskStarted = false
  private var lastStartId = 0

  override fun onCreate() {
    super.onCreate()
    awaitingStart = true
    StayConnected.service = this
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    awaitingStart = false
    lastStartId = startId
    // A sticky restart after the process died has no JS state: go by what was saved.
    if (intent == null) StayConnected.wanted = StayConnected.shouldRunWithoutJs(this)
    // startForegroundService() requires startForeground() even when the service is not wanted.
    if (!inForeground) startInForeground()
    if (!StayConnected.wanted || !inForeground) {
      end()
      return START_NOT_STICKY
    }
    if (!taskStarted) {
      taskStarted = true
      try {
        super.onStartCommand(intent, flags, startId)
      } catch (error: Exception) {
        Log.w(TAG, "Could not start the stay-connected JS task", error)
      }
    }
    return START_STICKY
  }

  override fun getTaskConfig(intent: Intent?): HeadlessJsTaskConfig =
    // No timeout; the app may already be in front when the service starts.
    HeadlessJsTaskConfig(TASK_NAME, Arguments.createMap(), 0, true)

  // The base class calls a bare stopSelf() here, which would also tear down a start still on
  // its way (Android then crashes the app). end() stops only for the starts seen so far, and the
  // next onStartCommand starts a fresh task if the service is wanted again.
  override fun onHeadlessJsTaskFinish(taskId: Int) {
    taskStarted = false
    end()
  }

  override fun onDestroy() {
    if (StayConnected.service === this) StayConnected.service = null
    inForeground = false
    super.onDestroy()
  }

  /** Stop, unless a start is still on its way (it ends itself in onStartCommand). */
  fun end() {
    if (awaitingStart) return
    if (inForeground) {
      ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
      inForeground = false
    }
    stopSelf(lastStartId)
  }

  private fun startInForeground() {
    try {
      val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
      } else {
        0
      }
      ServiceCompat.startForeground(this, NOTIFICATION_ID, buildNotification(), type)
      inForeground = true
    } catch (error: Exception) {
      Log.w(TAG, "Could not hold the stay-connected service in the foreground", error)
      inForeground = false
    }
  }

  private fun buildNotification(): Notification {
    val prefs = StayConnected.prefs(this)
    ensureChannel(prefs.getString(StayConnected.KEY_CHANNEL, null) ?: "Stay connected")
    val builder = NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(smallIcon())
      .setContentTitle(prefs.getString(StayConnected.KEY_TITLE, null) ?: "Paseo: on call")
      .setContentText(prefs.getString(StayConnected.KEY_TEXT, null) ?: "")
      .setCategory(NotificationCompat.CATEGORY_SERVICE)
      .setOngoing(true)
      .setSilent(true)
      .setShowWhen(false)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
    openAppIntent()?.let { builder.setContentIntent(it) }
    return builder.build()
  }

  private fun ensureChannel(name: String) {
    val channel = NotificationChannelCompat.Builder(CHANNEL_ID, NotificationManagerCompat.IMPORTANCE_LOW)
      .setName(name)
      .setSound(null, null)
      .setVibrationEnabled(false)
      .setShowBadge(false)
      .build()
    NotificationManagerCompat.from(this).createNotificationChannel(channel)
  }

  private fun smallIcon(): Int {
    val icon = resources.getIdentifier("notification_icon", "drawable", packageName)
    return if (icon != 0) icon else android.R.drawable.stat_notify_sync
  }

  private fun openAppIntent(): PendingIntent? {
    val intent = packageManager.getLaunchIntentForPackage(packageName) ?: return null
    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    return PendingIntent.getActivity(
      this,
      REQUEST_OPEN,
      intent,
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )
  }

  companion object {
    /** Must match the JS registerHeadlessTask name (src/stay-connected/register.android.ts). */
    const val TASK_NAME = "PaseoStayConnected"
    private const val TAG = "PaseoStayConnected"
    private const val CHANNEL_ID = "paseo-stay-connected"
    private const val NOTIFICATION_ID = 0x5A5ED
    private const val REQUEST_OPEN = 1
  }
}

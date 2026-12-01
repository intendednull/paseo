package sh.paseo.voicecall

import android.annotation.SuppressLint
import android.app.Notification
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.net.Uri
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import android.view.KeyEvent
import androidx.core.app.NotificationChannelCompat
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import androidx.core.app.ServiceCompat

/**
 * Holds a voice call like a phone call: a microphone foreground service keeps capture running
 * with the app in the background or the screen off, an ongoing-call notification shows who the
 * call is with and offers mute and hang up, and a headset's play/pause toggles mute.
 *
 * JS stays the owner of the call. Notification and media-button actions go to JS, which mutes
 * or hangs up and pushes the new state back through the module.
 */
class PaseoVoiceCallService : Service() {
  private var mediaSession: MediaSession? = null
  private var cpuLock: PowerManager.WakeLock? = null
  private var proximityLock: PowerManager.WakeLock? = null
  private var inForeground = false
  private val callStartedAt = System.currentTimeMillis()
  /** Created for a start whose onStartCommand has not run yet. */
  private var awaitingStart = false
  private var lastStartId = 0

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    awaitingStart = true
    VoiceCall.service = this
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    awaitingStart = false
    lastStartId = startId
    when (intent?.action) {
      ACTION_TOGGLE_MUTE -> {
        VoiceCall.dispatch("toggleMute")
        // An action from a stale notification must not leave a service behind without a call.
        if (!inForeground) stopSelf(startId)
        return START_NOT_STICKY
      }
      ACTION_HANG_UP -> {
        // JS hangs up and stops the service; with no JS the call is already gone.
        if (!VoiceCall.dispatch("hangUp") || !inForeground) end()
        return START_NOT_STICKY
      }
    }
    val state = VoiceCall.state
    if (state == null) {
      // startForegroundService() requires startForeground() even when the call ended meanwhile.
      if (intent?.action == ACTION_START) startInForeground(placeholderState())
      end()
      return START_NOT_STICKY
    }
    startInForeground(state)
    if (!inForeground) {
      // Android still requires startForeground() after startForegroundService(): reach it without
      // the microphone type, then end. The call goes on in the app, without background capture.
      try {
        ServiceCompat.startForeground(this, NOTIFICATION_ID, buildNotification(placeholderState()), 0)
        inForeground = true
      } catch (error: Exception) {
        Log.w(TAG, "Could not reach the foreground at all", error)
      }
      end()
      return START_NOT_STICKY
    }
    startMediaSession()
    acquireWakeLocks()
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    release()
    if (VoiceCall.service === this) VoiceCall.service = null
    super.onDestroy()
  }

  /** Show the call's latest state. */
  @SuppressLint("MissingPermission")
  internal fun render(state: VoiceCallState) {
    if (!inForeground) return
    try {
      NotificationManagerCompat.from(this).notify(NOTIFICATION_ID, buildNotification(state))
    } catch (error: Exception) {
      // Notifications are off for the app (SecurityException): the call runs on unseen.
      Log.w(TAG, "Could not update the call notification", error)
    }
  }

  /**
   * A service started with startForegroundService() must reach startForeground() before it stops,
   * or Android crashes the app: a start still on its way ends there instead (the state is gone, so
   * it shows a placeholder and ends). stopSelf(startId) keeps the service for a newer start.
   */
  fun end() {
    if (awaitingStart) return
    release()
    if (inForeground) {
      ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
      inForeground = false
    }
    stopSelf(lastStartId)
  }

  private fun startInForeground(state: VoiceCallState) {
    try {
      val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
      } else {
        0
      }
      ServiceCompat.startForeground(this, NOTIFICATION_ID, buildNotification(state), type)
      inForeground = true
    } catch (error: Exception) {
      // Android 12+ refuses a start from the background; 14+ refuses a microphone type
      // without the permission.
      Log.w(TAG, "Could not hold the voice call in the foreground", error)
      inForeground = false
    }
  }

  private fun placeholderState() = VoiceCallState("Paseo", "", null, false, "Mute", "Unmute", "Hang up")

  private fun buildNotification(state: VoiceCallState): Notification {
    ensureChannel()
    val caller = Person.Builder().setName(state.title).setImportant(true).build()
    val muteAction = NotificationCompat.Action.Builder(
      if (state.muted) android.R.drawable.ic_btn_speak_now else android.R.drawable.ic_lock_silent_mode,
      if (state.muted) state.unmuteLabel else state.muteLabel,
      servicePendingIntent(ACTION_TOGGLE_MUTE, REQUEST_TOGGLE_MUTE),
    ).build()
    val builder = NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(smallIcon())
      .setContentTitle(state.title)
      .setContentText(state.text)
      .setCategory(NotificationCompat.CATEGORY_CALL)
      .setOngoing(true)
      .setSilent(true)
      .setOnlyAlertOnce(true)
      .setShowWhen(true)
      .setUsesChronometer(true)
      .setWhen(callStartedAt)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
      .setStyle(
        NotificationCompat.CallStyle.forOngoingCall(
          caller,
          servicePendingIntent(ACTION_HANG_UP, REQUEST_HANG_UP),
        ),
      )
      .addAction(muteAction)
    openIntent(state.url)?.let { builder.setContentIntent(it) }
    return builder.build()
  }

  private fun ensureChannel() {
    val channel = NotificationChannelCompat.Builder(CHANNEL_ID, NotificationManagerCompat.IMPORTANCE_DEFAULT)
      .setName("Voice call")
      .setDescription("The ongoing voice call with an agent")
      .setSound(null, null)
      .setVibrationEnabled(false)
      .setShowBadge(false)
      .build()
    NotificationManagerCompat.from(this).createNotificationChannel(channel)
  }

  private fun smallIcon(): Int {
    val icon = resources.getIdentifier("notification_icon", "drawable", packageName)
    return if (icon != 0) icon else android.R.drawable.sym_call_outgoing
  }

  private fun servicePendingIntent(action: String, requestCode: Int): PendingIntent =
    PendingIntent.getService(
      this,
      requestCode,
      Intent(this, PaseoVoiceCallService::class.java).setAction(action),
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

  /** Tapping the notification opens the session the call is with (the app's deep link). */
  private fun openIntent(url: String?): PendingIntent? {
    val intent = if (url != null) {
      Intent(Intent.ACTION_VIEW, Uri.parse(url)).setPackage(packageName)
    } else {
      packageManager.getLaunchIntentForPackage(packageName)
    } ?: return null
    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    return PendingIntent.getActivity(
      this,
      REQUEST_OPEN,
      intent,
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )
  }

  /**
   * A headset's play/pause (wired button, earbud tap) mutes and unmutes. Android sends media
   * buttons to the session that is playing, so the session reports itself as playing.
   */
  private fun startMediaSession() {
    if (mediaSession != null) return
    val session = MediaSession(this, "PaseoVoiceCall")
    // Implied from Android 8; earlier releases route media buttons only with the flag.
    @Suppress("DEPRECATION")
    session.setFlags(MediaSession.FLAG_HANDLES_MEDIA_BUTTONS or MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS)
    session.setCallback(object : MediaSession.Callback() {
      override fun onMediaButtonEvent(mediaButtonIntent: Intent): Boolean {
        val event = keyEventOf(mediaButtonIntent) ?: return super.onMediaButtonEvent(mediaButtonIntent)
        if (event.keyCode !in MUTE_KEYS) return super.onMediaButtonEvent(mediaButtonIntent)
        if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) {
          VoiceCall.dispatch("toggleMute")
        }
        return true
      }
    })
    session.setPlaybackState(
      PlaybackState.Builder()
        .setActions(PlaybackState.ACTION_PLAY_PAUSE or PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE)
        .setState(PlaybackState.STATE_PLAYING, PlaybackState.PLAYBACK_POSITION_UNKNOWN, 1f)
        .build(),
    )
    session.isActive = true
    mediaSession = session
  }

  private fun keyEventOf(intent: Intent): KeyEvent? =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      intent.getParcelableExtra(Intent.EXTRA_KEY_EVENT, KeyEvent::class.java)
    } else {
      @Suppress("DEPRECATION")
      intent.getParcelableExtra(Intent.EXTRA_KEY_EVENT)
    }

  /**
   * The CPU stays up with the screen off, and, as in a phone call, the screen goes dark while
   * something covers the proximity sensor: a phone in a pocket can't press anything.
   */
  private fun acquireWakeLocks() {
    val power = getSystemService(PowerManager::class.java) ?: return
    if (cpuLock == null) {
      cpuLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "paseo:voice-call").apply {
        setReferenceCounted(false)
        acquire()
      }
    }
    if (proximityLock == null && power.isWakeLockLevelSupported(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK)) {
      proximityLock = power.newWakeLock(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK, "paseo:voice-call-proximity").apply {
        setReferenceCounted(false)
        acquire()
      }
    }
  }

  private fun release() {
    mediaSession?.let {
      it.isActive = false
      it.release()
    }
    mediaSession = null
    cpuLock?.let { if (it.isHeld) it.release() }
    cpuLock = null
    proximityLock?.let { if (it.isHeld) it.release() }
    proximityLock = null
  }

  companion object {
    const val ACTION_START = "sh.paseo.voicecall.START"
    const val ACTION_TOGGLE_MUTE = "sh.paseo.voicecall.TOGGLE_MUTE"
    const val ACTION_HANG_UP = "sh.paseo.voicecall.HANG_UP"
    private const val TAG = "PaseoVoiceCall"
    private const val CHANNEL_ID = "paseo-voice-call"
    private const val NOTIFICATION_ID = 0x5A5EC
    private const val REQUEST_TOGGLE_MUTE = 1
    private const val REQUEST_HANG_UP = 2
    private const val REQUEST_OPEN = 3
    private val MUTE_KEYS = setOf(
      KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE,
      KeyEvent.KEYCODE_HEADSETHOOK,
      KeyEvent.KEYCODE_MEDIA_PLAY,
      KeyEvent.KEYCODE_MEDIA_PAUSE,
    )
  }
}

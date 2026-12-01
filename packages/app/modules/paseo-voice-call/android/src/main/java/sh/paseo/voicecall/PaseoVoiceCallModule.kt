package sh.paseo.voicecall

import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.core.content.ContextCompat
import androidx.core.os.bundleOf
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record

/** What the ongoing-call notification shows; JS owns it and pushes every change. */
internal data class VoiceCallState(
  val title: String,
  val text: String,
  val url: String?,
  val muted: Boolean,
  val muteLabel: String,
  val unmuteLabel: String,
  val hangUpLabel: String,
)

/** The call as JS describes it, with the notification's labels already translated. */
class VoiceCallOptions : Record {
  @Field val title: String = ""
  @Field val text: String = ""
  @Field val url: String? = null
  @Field val muted: Boolean = false
  @Field val muteLabel: String = "Mute"
  @Field val unmuteLabel: String = "Unmute"
  @Field val hangUpLabel: String = "Hang up"

  internal fun toState() = VoiceCallState(title, text, url, muted, muteLabel, unmuteLabel, hangUpLabel)
}

/** Process-wide call state shared by the JS module and the foreground service. */
internal object VoiceCall {
  @Volatile var module: PaseoVoiceCallModule? = null
  @Volatile var state: VoiceCallState? = null
  @Volatile var service: PaseoVoiceCallService? = null

  /** Hand a notification or media-button action to JS; false when no JS is listening. */
  fun dispatch(action: String): Boolean {
    val target = module ?: return false
    target.emitAction(action)
    return true
  }
}

class PaseoVoiceCallModule : Module() {
  private val mainHandler = Handler(Looper.getMainLooper())

  override fun definition() = ModuleDefinition {
    Name("PaseoVoiceCall")
    Events("onCallAction")

    OnCreate { VoiceCall.module = this@PaseoVoiceCallModule }
    OnDestroy {
      if (VoiceCall.module === this@PaseoVoiceCallModule) VoiceCall.module = null
    }

    // Starts the foreground service. Call it while the app is in the foreground (the user just
    // started the call): Android only lets a microphone service start from there.
    Function("start") { options: VoiceCallOptions ->
      val context = appContext.reactContext ?: return@Function false
      VoiceCall.state = options.toState()
      try {
        ContextCompat.startForegroundService(
          context,
          Intent(context, PaseoVoiceCallService::class.java).setAction(PaseoVoiceCallService.ACTION_START),
        )
        true
      } catch (error: Exception) {
        Log.w(TAG, "Could not start the voice call service", error)
        VoiceCall.state = null
        false
      }
    }

    Function("update") { options: VoiceCallOptions ->
      if (VoiceCall.state == null) return@Function null
      val next = options.toState()
      VoiceCall.state = next
      mainHandler.post { VoiceCall.service?.render(next) }
      null
    }

    // Never stopService(): a start still on its way would crash the app. The service ends
    // itself once it sees the call gone (PaseoVoiceCallService.end).
    Function("stop") {
      VoiceCall.state = null
      mainHandler.post { VoiceCall.service?.end() }
      null
    }
  }

  internal fun emitAction(action: String) {
    sendEvent("onCallAction", bundleOf("action" to action))
  }

  private companion object {
    const val TAG = "PaseoVoiceCall"
  }
}

package expo.modules.twowayaudio

import android.app.Activity
import expo.modules.core.interfaces.ReactActivityLifecycleListener

class ExpoTwoWayAudioLifeCycleListener : ReactActivityLifecycleListener {
    override fun onPause(activity: Activity?) {
        super.onPause(activity)
        // Background audio runs only while a voice call's foreground service holds the mic.
        if (ExpoTwoWayAudioModule.keepRunningInBackground) return
        ExpoTwoWayAudioModule.audioEngine?.pauseRecordingAndPlayer()
    }

    override fun onResume(activity: Activity?) {
        super.onResume(activity)
        if (ExpoTwoWayAudioModule.keepRunningInBackground) return
        ExpoTwoWayAudioModule.audioEngine?.resumeRecordingAndPlayer()
    }
}

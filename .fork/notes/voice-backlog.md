# Voice layer backlog

Rebuilt 2026-12-01 after the reboot wiped `/tmp/voice-work` (the old scratch backlog lived there).

## Held for the operator

- Held restart: fly-dev-machine `stage/voice-tone-latency` @ feb0a5e (paseo 48702a33, voxswap a92e829 with tone).
  After it: watch the first session (`voice_agent.turn_timing`, TTS `firstByteMs`/`firstChunkMs`, `flushes`,
  `groupId` joins, `voice_noise.dropped`, `voice_inbox.auto_read`, `voice_agent.silent`, `voice_tone.*` shadow,
  playback gaps/underruns) and fill the "–" fields in `~/concierge/artifacts/voice-latency/index.html`.
- Latency fix 2: voice-agent model swap. Held.
- Latency fix 3: turn decider on. Held.

## Next

- After the restart, check the operator-feedback fixes (2026-12-01) in the first session:
  `voice_turn.short_speech` turns (a bare "yeah" should land; keyboard noise should not), `voice_barge_in.*`
  lines (duck, stop, dismiss with score), `voice_reconnect.parked/adopted` on relay blips, and fewer `late: true`
  voice-lock lines (shadow now waits up to 300 ms).

- Vendor voxswap after the held restart, not before: merge tts-clone (live d96506b, includes a92e829 tone) with
  main >= 41b8406 (STT round 4: voice-lock score as prepare hint, WER split realtime/batch). Brings
  `voxswap.prebuffer_ms` (e9224e7), which Paseo already reads.
- Capabilities cheap fixes (see `voice-stack-capabilities.md`): speak style guidance only with `instructions` or
  `direction` caps; turn and speaker stages from declared `signals`; Silero constants from the turn-detection session.
- Noise stage B (VAD tuning) needs a capture of the VAD's actual input; the journaled STT audio is not it.
  Stage C (denoise) only if B falls short.
- Android dictation bar under the system nav (operator, 2026-12-02, voiceagent7, 3-button nav, portrait). With a
  lot of text in the dictation box, the green bar (X, waveform, timer, pencil, send ↑) is drawn under the nav
  buttons, and the back "<" covers the area left of ↑ and below the pencil. Likely the bottom navigation inset
  (edge-to-edge safe area) isn't applied in the long-text layout. Check it with and without the keyboard. Fix in the
  fork with a test or a screenshot check on a 3-button-nav device profile; ship it with the next app build.
- feat/android-voice-call commits live only in the APK build branch (`build/android-voice-agent-8`), not in sync.

## Older

- #19 dynamic endpointing.
- Voice tab "open file".
- HTML-preview APK verification.
- Bad-example list for the direction prompt. Paseo now drops unknown values and caps a stack at 3
  (2026-12-01 Higgs probe); the remaining examples belong in voxswap's `direction.rules`.

## State (2026-12-02 ~03:50Z)

- Live: pin db58318a + voxswap a92e829 (tone), applied 02:33Z. The voice settings, voice call and stale-routed-hosts
  commits (2d4e68103..133c609b4) are the next pin; it needs a paseo-daemon restart only.
- The voice picker lists TTS models only while voice mode is on (the host runs no TTS otherwise).
- Fly: the full suites for bc342e4e7 matched the 1ebf8aee baseline except environmental failures (the
  paseo-config-file stale-write test fails on the Fly volume on both trees; protocol and plugins fail on both).
  Browser e2e runs locally with nixpkgs Chromium (`PLAYWRIGHT_BROWSERS_PATH` with `chromium-1208` and
  `chromium_headless_shell-1208` linked to `nixpkgs#playwright-driver.browsers`); the Fly image has no Chromium libs.

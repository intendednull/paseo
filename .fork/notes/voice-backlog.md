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
- feat/android-voice-call commits live only in the APK build branch (`build/android-voice-agent-8`), not in sync.

## Older

- #19 dynamic endpointing.
- Voice tab "open file".
- Voice settings tab.
- HTML-preview APK verification.
- Bad-example list for the direction prompt. Paseo now drops unknown values and caps a stack at 3
  (2026-12-01 Higgs probe); the remaining examples belong in voxswap's `direction.rules`.

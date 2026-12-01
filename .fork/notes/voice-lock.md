# Voice lock (design note, 2026-11-30)

Status: built; off by default and running in shadow. The operator asked for it ("let's get the
voice detection going too") through the concierge. Backlog item: voice mode and dictation respond
only to the operator's voice.

## What it does

voxswap's realtime STT can carry a speaker model (`speaker_model` next to `turn_model`; voxswap
`voxswap/adapters/speaker.py`). It scores each committed item against the operator's enrolled
voice and sends `speaker.verify {item_id, score, verdict, threshold, speech_ms}`. With
`partial_every_s`, it also scores the open item mid-turn as `speaker.partial`. `realtime-stt.ts`
turns both into a `speaker_verdict` session event, keyed by segment. A verdict can arrive after
its item's final, so completed items are remembered.

- Voice mode (`voice-turn-controller.ts`, `voice-session.ts`):
  - A turn whose worded segments were all rejected is dropped like a false start: no interrupt,
    no delivery, and playback resumes. A quiet `activity_log` note says so.
  - In a mixed turn, only the rejected segments' words go.
  - A mid-turn reject holds barge-in escalation.
  - An enabled lock waits up to `waitMs` (300) for a verdict still on its way. It waits only once
    the stream has sent a verdict, so without a speaker model nothing waits.
- Dictation (`dictation-stream-manager.ts`): rejected segments are left out of the partial and
  final text. Dictation does not wait for verdicts.
- `unknown` (under 1.5 s of speech, or no profile) fails open.

Timing: a streaming final can come 1-50 ms after its commit, while scoring takes about 90 ms.
- An enabled lock waits up to `waitMs` for the verdict.
- Shadow never waits. A verdict that comes after its turn went out is logged on arrival, as
  `voice_turn.voice_lock` with `late: true` and `wouldDrop`. Dictation keeps its STT stream open
  500 ms after the final for this.
- Before this fix, the live shadow logs showed every verdict as "missing" (voice lead,
  2026-12-01).

Settings: `features.voiceMode.voiceLock` and `features.dictation.voiceLock`, each
`{enabled, waitMs}`. When off, every turn logs `voice_turn.voice_lock` / `dictation.voice_lock`
with its verdicts and what the lock would have dropped.

## Numbers

From voxswap `notes/2026-11-30-voice-lock.md` (NeMo TitaNet-Large on CPU, 11-45 ms per turn).

- Data: 139 journaled operator turns; impostors are LibriSpeech, the agent's TTS voices and other
  TTS voices, each raw and through a simulated speaker, room and mic.
- At threshold 0.35, on turns with at least 1.5 s of speech:
  - 0.5% of the operator's turns rejected;
  - 0.09% of other people's turns accepted;
  - 0% of agent-voice turns accepted (Sohee scores 0.13 at most).

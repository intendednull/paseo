# Voice stack: every stage optional, selected by declared capabilities

Operator, 2026-12-01: "a lot of this voice mode stuff is building a stack of pipelines to get
the desired behaviour. Keep it modular, not too static: different models require different
stuff, and I could imagine a model that takes audio input and directly infers emotes, so a
layer like this would not be necessary."

## The rule

1. **Every stage is optional.** Paseo runs a stage only when the component that feeds it
   declares the capability, or the operator's config turns it on. The stages:

   | Stage                                      | Fed by                          | Declared as                                                             |
   | ------------------------------------------ | ------------------------------- | ----------------------------------------------------------------------- |
   | Transcripts, partials                      | STT / realtime stream           | `segmentsItself`, partial events                                        |
   | Turn signals (`turn.signal`, `pEndOfTurn`) | realtime stream's turn model    | stream `signals.turn`                                                   |
   | Short speech (a lone "yeah" as a turn)     | turn detector                   | `speech_onset_dropped` with `durationMs`                                |
   | Turn decider                               | turn signals                    | config (off by default), needs `signals.turn`                           |
   | Speaker verdicts / voice lock              | realtime stream's speaker model | stream `signals.speaker`                                                |
   | Operator tone                              | realtime stream's tone model    | stream `signals.tone`                                                   |
   | Echo guard                                 | Paseo (text of what is playing) | on while Paseo plays TTS; off for a model that declares `hears.echo`    |
   | TTS delivery                               | TTS model                       | `instructions` (style text), `direction` (inline tags), or neither      |
   | Voice agent                                | agent model                     | text-only (default) or audio-native, with `hears: [tone, speaker, ...]` |

2. **No stage assumes another exists.** A missing signal is never an error or a "missing"
   verdict: the stage that needs it stays off, and its shadow log says so once.
3. **Prompt sections and context blocks follow the capability.** `<operator-tone>`, voice-lock
   notes, the direction vocabulary and the style guidance appear only when the stage that
   produces or consumes them is on. The voice agent is never told about a stage it cannot use.
4. **An audio-native voice agent replaces stages, not just feeds them.** A model that hears
   tone and speaker itself declares that (`hears: ["tone", "speaker"]`), and the classifier and
   verifier stages are skipped for it; one that takes audio in skips STT for its own turns
   (Paseo may still transcribe for the journal and captions).
5. **Vocabularies come from the model.** Tag sets, tone labels and thresholds are read from
   the declaration (as `direction` is), never from a list in Paseo. Paseo code names no model
   except in comments that record where a number was measured.

Directed speech is the reference implementation: voxswap's `/v1/models` entry carries
`direction`; Paseo parses it (`speech/direction-caps.ts`), adds the prompt section only with
caps, and strips every tag without them.

## Where capabilities are declared

- **TTS model:** its `/v1/models` entry (`direction`, with `max_stack`, the most tags at one spot,
  3 when undeclared; `instructions: true` to come).
- **Realtime stream:** `session.created.session.signals`, one key per side model attached to
  the stream, each with its own vocabulary:
  `{"turn": {}, "speaker": {"enrolled": true}, "tone": {"labels": [...]}}`. Absent `signals`
  (voxswap before this contract): Paseo falls back to the signals it actually receives.
- **Voice agent model:** the voice-agent config (`hears`, `audioInput`); text-only by default.
- **Turn detector:** the events it emits. `speech_onset` lets playback duck at once;
  `speech_onset_dropped` with `durationMs` turns on short speech (Silero does both).

## What a client sees

`voice.capabilities.request` (feature `voiceCapabilities`) returns what the host's providers
declare: the TTS provider's speech models (voxswap `/v1/models` entries with `voxswap.task: "tts"`),
the realtime STT stream's side models (a probe reads its `session.created`, cached 60 s), and
whether the turn detector reports onset lengths. The per-host Voice settings page shows the voice
picker and each behaviour row (voice lock, turn decider, operator tone, short speech) only when
the matching capability is there; barge-in (soft/hard) and reply style always apply. The settings
live in `features.voiceMode` and reach the running daemon without a restart
(`voice-layer-settings.ts`); the decider, lock and tone apply from the next voice-mode start.

## Hard-wired today (2026-12-01 audit)

| Spot                                                                                 | What is assumed                                                                                                                                                                                                                                                            | Fix                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `realtime-stt.ts` turn / speaker events                                              | signals inferred from events arriving, no declaration                                                                                                                                                                                                                      | done for tone (2026-12-01): `signals` is read from `session.created` and exposed on the session, and the tone stage needs `signals.tone`. Turn and speaker still infer from events arriving |
| `voice-config.ts` speak `style` guidance                                             | every TTS takes a style                                                                                                                                                                                                                                                    | include only with `instructions` or `direction` caps                                                                                                                                        |
| `voice-session.ts` `DETECTOR_SILENCE_MS`, `DIDNT_CATCH_SPAN_MS`, turn-detection docs | Silero's 800 ms confirm and 1 s silence                                                                                                                                                                                                                                    | the turn-detection session declares `confirmMs` / `silenceMs`; Silero values become its defaults                                                                                            |
| `tts-manager.ts` PCM chunking, app `voice-runtime.ts` prebuffer                      | done (2026-12-01): the first chunk is the model's `voxswap.prebuffer_ms` (1.0 s when undeclared), announced to the app as `startAfterSeconds` so it starts on that chunk, and the daemon flushes what it holds when the app has under 0.5 s left. Still 24 kHz PCM assumed | rate from the stream format                                                                                                                                                                 |
| Echo guard                                                                           | always on while TTS plays                                                                                                                                                                                                                                                  | skip when the input side declares echo-free audio or the agent hears echo itself                                                                                                            |
| Voice agent pipeline                                                                 | STT → text → agent → TTS                                                                                                                                                                                                                                                   | the audio-native seam in rule 4; not built                                                                                                                                                  |

Fix the cheap ones while touching those files. None of them blocks a restart.

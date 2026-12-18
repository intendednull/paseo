# Operator tone (design note, 2026-12-01)

Status: built; off by default and running in shadow.

## What and why

voxswap can run a tone side model beside its realtime STT. It reads how the operator sounded on
each committed turn. The voice agent gets that reading as a soft hint, so it can adapt its delivery
and length: brief and calm when the operator sounds low or irritated, matching their energy when
they're upbeat. It is a hint, not a fact, and the agent never brings it up.

The stage is optional (voice-stack-capabilities.md). It runs only when the stream declares
`signals.tone`. Readings from a stream that declares no tone are ignored, and a voice agent that
hears audio itself (a future `hears: ["tone"]`) would skip it. No voice agent setting has a
`hears` list yet, so nothing checks for one.

## Wire shape

- `session.created.session.signals.tone`: `{model, labels, events, cues}`. `realtime-stt.ts`
  exposes the whole `signals` object as the session's `signals`. It is undefined when the stream
  declares nothing (voxswap before the contract).
- `tone.classify {item_id, model, labels: [{label, p}], top | null, speech_ms, elapsed_ms, early?,
  events?: [{event, p}], cues?: {name: value}, reason?}` becomes a `tone` session event, keyed by
  segment. A reading can come before or after the item's final; completed items are remembered.
  `prosody` is ignored.

## Turn → block

- `operator-tone.ts` summarises a turn's segments into one reading. The segment with the most
  `speech_ms` gives the emotion and cues; events from all segments merge by max p.
- The block (`voice-config.ts`, right after `<spoken-input>`):
  `<operator-tone note="...">upbeat (0.72); laughed; energy low, rate fast</operator-tone>`.
  - The emotion is named only if `top` is set and its p ≥ `minP`. A lone neutral says nothing.
  - Known event names become verbs ("laughed", "sighed"); others go through as the model names
    them.
  - Nothing to say: no block.
- The rule lives in the block's note, not the system prompt. The voice agent's prompt is built
  when the agent is created, before the STT stream opens (`voice-session.ts`), so the prompt
  can't know yet whether the stream declares tone. The note appears only when the stage is on.
- Mute: a line `Operator tone: off` in the voice agent's `preferences.md` (a list bullet is
  allowed) drops the block. `voice_tone.muted` is logged once per session.

## Timing

When enabled on a declaring stream, a finished turn waits up to `waitMs` (150) for a reading still
missing. When the voice lock is waiting too, there is one wait, bounded by the larger of the two.
A reading that comes after its turn went out is logged as `voice_tone.late {turnId, lateMs, top}`
and dropped; it never rides on the next input.

## Config

`features.voiceMode.operatorTone {enabled?: false, waitMs?: 150 (0..2000), minP?: 0.5 (0..1)}`.

## Shadow log keys

- `voice_tone.declared {tone, enabled}`: once per stream, when the stream declares tone. A stream
  that doesn't gets one debug line, `voice_tone.undeclared`.
- `voice_tone.reading {enabled, top, p, events, cues, early, elapsedMs, waitedMs, missing, reason?,
  block, sent, muted}`: every delivered turn on a declaring stream, with the block it sent or
  would have sent.
- `voice_tone.late`, `voice_tone.muted`: as above.

## Numbers

Model and measurements: voxswap notes/2026-12-01-tone.md

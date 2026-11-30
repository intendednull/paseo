# End-of-turn decider (design note, 2026-11-30)

Status (2026-11-30, 12:40Z): built, off by default, running in shadow. Live it never fired
before the steady-quiet re-check fix (voxswap sends signals only on change). The operator chose
to stay on the 1 s rule for now; each turn logs `voice_turn.decider` with what it would have
done. Opt in with `features.voiceMode.turnDecider.enabled: true`. See Results and Built.
Operator idea, 2026-11-30, relayed by the concierge.

## Problem

Today the end of a user turn is a fixed silence rule
(`speech/providers/local/sherpa/silero-vad-session.ts`):

- speech is confirmed after 800 ms of detection, and stops after 1000 ms of silence;
- `speech_stopped` commits the segment to STT, and the turn ends when its transcript is final
  (`voice-turn-controller.ts`).

So every turn waits 1 s of silence plus STT before the voice agent hears it, and a thinking pause
over 1 s cuts the user off. An "um... and also" after a pause arrives as a second turn, merged only
if the first transcript has not fired yet.

## Shape

A decider answers yes/no questions about the user's speech as probabilities, from context and the
words so far, in one forward pass with no generation. Silence thresholds act on that probability. It only
chooses how long to wait; the VAD still owns speech and silence.

```ts
interface TurnDecider {
  readonly id: string;
  /** One forward pass, no generation. Resolves with P(yes) for the question, in [0, 1]. */
  pYes(question: TurnQuestion, input: TurnDeciderInput, signal: AbortSignal): Promise<number>;
}

interface TurnDeciderInput {
  /** The last few exchanges, oldest first: what the voice agent said, what the user said. */
  context: Array<{ role: "user" | "assistant"; text: string }>;
  /** The user's words this turn so far. */
  transcript: string;
  /** True for a streaming partial; false for a final transcript of the segment so far. */
  partial: boolean;
  silenceSinceLastWordMs: number;
  agentState: "listening" | "speaking" | "thinking";
  /** What the voice agent is saying now, for taking_floor. */
  agentSpeech?: string;
  /** The turn's last ~8 s of 16 kHz PCM, for audio models; text models ignore it. */
  audio?: Buffer;
}
```

### Providers (`features.voiceMode.turnDecider.provider`)

| kind        | what it does                                                                                                                                                                                                                                                       | candidates                                                                                            |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| `llama-cpp` | POST `/completion` on a llama.cpp server: a fixed prompt (context, transcript, "Has the user finished? Answer yes or no:") with `n_predict: 1`, `n_probs: 10` and a `yes`/`no` grammar. Reads the two token probabilities and returns `p(yes) / (p(yes) + p(no))`. | a small instruct LM (SmolLM2-135M/360M, Qwen3-0.6B) on Vulkan; Qwen3.6-35B-A3B as the large reference |
| `http`      | POST `{context, transcript, partial, audio?}` to an endpoint that returns `{p}`. Model hosting stays outside the daemon (voxswap, which already hosts the speech models).                                                                                          | Namo-Turn-Detector-v1 (text, ONNX), Turnsense (text), Smart Turn v3 (audio), Inworld SAVA (audio)     |

Cloud (Haiku) is not a provider: a network round trip per pause defeats the purpose, and the
Anthropic API has no token probabilities.

Licences, checked against each repo's LICENSE before any weights are used: Smart Turn v3
BSD-2-Clause, Namo Apache-2.0, Turnsense (latishab) Apache-2.0, SAVA Apache-2.0 (keep its NOTICE).
LiveKit's turn-detector is under the LiveKit Model License, so it is not used. TEN is
"Apache plus restrictions" and too big at 7B.

### Two questions (after Agora's open "Jev VAD" recipe)

The reference is TypeSafe's Jev, a hosted, non-generative model that answers typed yes/no
questions. Jev itself is off-limits: it is a paid US API, and transcripts stay on the laptop.
This copies the design of Agora's open recipe (https://recipes.agora.io/recipes/jev-vad) with a
local Jev-style scorer: P(yes) from next-token logprobs ("LLM-as-Jev", arXiv 2610.02076), or a
small classifier.

```ts
type TurnQuestion = "turn_complete" | "taking_floor";
// pYes(question, input, signal): P(yes), one forward pass.
```

- `turn_complete`, asked always. The prompt says it reads text from a streaming recognizer, not
  audio; that punctuation is a guess; and that fillers are expected.
- `taking_floor`, asked only while the voice agent speaks (or a reply is pending). Is it a
  backchannel or echo, or a real interruption? An answer to the agent's own question counts as
  taking the floor. This is soft barge-in's commit decision (item 1). Its "500 ms of speech or any
  word" heuristic stays as the fallback when there is no decider.
- Inputs: the transcript, a little context, `silenceSinceLastWordMs`, the agent's state (listening,
  speaking, thinking) and what it is saying now.

### Policy (the recipe's numbers, to tune on the journal)

- The end-of-turn bar starts at P >= 0.72 and relaxes linearly to 0.55 over 3 s of silence.
- Once the score clears it, wait for 400 ms of mic quiet, then end the turn.
- If the score is short, re-judge after 900 ms of silence.
- 5 s of silence ends the turn regardless. An empty turn never ends (nothing to send).
- Barge-in: `taking_floor` >= 0.5 commits it (stop playback, take the turn). Otherwise hold the
  words as a backchannel, resume playback, and judge them again as a turn when the agent stops.
- Debounce transcript updates by 150 ms (0 ms during barge-in), and never cancel an in-flight
  judgement: a newer one simply wins.
- Their hosted calls take 200-400 ms; a local scorer has to beat that, and is measured.

Mapping onto Paseo:

- **No partials** (final-only STT): commit the segment at 400 ms of silence, so STT runs while we
  wait. The transcript update is the segment's final; resumed speech joins the same turn.
- **Partials** (the streaming-STT lead's provider): judge each debounced partial, and no early commit.
- **It never blocks.** Each call has a budget (`timeoutMs`, 250 ms). A late, failing or disabled
  decider means today's rule (1000 ms of silence; soft barge-in's heuristic).
- **The consent gate is unchanged:** approval still needs a final transcript, said after the
  question finished playing.
- Off by default: `features.voiceMode.turnDecider = { enabled: false, provider, url, model, … }`.

## Evaluation (journal clips)

The voxswap journal has 103 real turns (wav plus transcript, `~/.local/share/voxswap/journal/stt`).
For each turn:

- **"not done" samples:** cut at each internal pause of at least 300 ms (found by energy, or by
  Silero offline), transcribe the prefix with the same STT, and expect a low P(end);
- **"done" sample:** the full transcript, where a high P(end) is expected. If the next journal turn
  starts within 3 s, it was probably a continuation, so label it "not done".

Metrics, for each provider and threshold:

- false end-of-turn rate (cut-offs);
- false wait rate (an end judged "keep waiting");
- added latency: the mean wait chosen at true ends;
- single forward-pass latency (p50/p95) on the laptop GPU (Vulkan llama.cpp) or CPU (ONNX).

The baseline is today's fixed 1000 ms. One extra experiment is fusion: the mean of audio P and
text P. LiveKit's eot-bench method and data may be used where its licence allows.

## Results (journal, 2026-11-30)

Eval scripts are in `/tmp/voice-work/eval`, with locked uv envs in `/tmp/voice-work/envs`
(voxswap's env pattern). No eval audio went through voxswap, which journals every request.

**Audio alone, SAVA** (Inworld, Apache-2.0, PyTorch; 1.3 ms per 40 ms frame on one CPU thread).
Today's rule (1 s of silence) waits 1000 ms after every turn; about 2 of 102 turn pairs look like
cut-offs. SAVA closes after a median of 420 ms of silence, but it closed early inside 38 of the
103 turns (127 early closes). At a turn threshold of 0.99 with a 3 s ceiling: 12 of 103 turns,
and a 3.1 s wait. The operator speaks in multi-sentence monologues with sub-second pauses, and
SAVA reads the falling pitch at a sentence end as a turn end.

**Text alone, on sentence and comma prefixes** (the hard case). AUC by scorer:

- Qwen3-0.6B: 0.60 (14 ms);
- Qwen3-1.7B: 0.69 (31 ms);
- Qwen3-4B: 0.65 (68 ms);
- Qwen3.6-35B-A3B: 0.73 (416 ms on Vulkan);
- Namo-English: 0.65 (12 ms on one CPU thread).

Yes/no-logprob scores from the small models are nearly binary.

**At SAVA's candidate closes** (105 mid-turn pauses where SAVA reached 0.9, and 102 true ends):

| text scorer | AUC  | SAVA >= 0.9 and text >= 0.72: cut-offs kept / true ends delayed |
| ----------- | ---- | --------------------------------------------------------------- |
| SAVA alone  | 0.48 | -                                                               |
| Qwen3-1.7B  | 0.73 | 7 / 59                                                          |
| Qwen3-4B    | 0.74 | 31 / 40                                                         |
| 35B         | 0.92 | 2 / 63                                                          |
| Namo        | 0.93 | 9 / 21                                                          |

The text at a SAVA point is the transcript prefix in proportion to elapsed speech, so some
negatives end mid-sentence and are easier than real partials. Repeat this on real streaming
partials once they exist.

**Choice: SAVA plus Namo, gated.** End the turn fast when SAVA's turn p >= 0.9 _and_ Namo >= 0.72.
Otherwise keep today's rule (1 s, or the recipe's decaying bar against a longer ceiling).
About 80% of true ends would close in about 0.4 s instead of 1 s, for about 9 extra cut-offs per
100 turns. Two mitigations follow:

- **Resume-merge:** speech within about 1.5 s of a fast close, before the voice agent has spoken,
  interrupts its turn and resends the joined transcript. Soft barge-in already holds speech.
- The thresholds are config.

The yes/no-logprob LLM provider stays an option for a fine-tuned model later. No general
model small enough to be fast was good enough here.

**Where it runs:** SAVA is PyTorch (Mamba-2) with no official ONNX, so it belongs in voxswap (a
Python service that already hosts the speech models), beside streaming STT. One audio stream
would produce partials, per-frame speech and turn p, and a Namo p per partial. The daemon gets a
turn-detection provider that consumes that stream and applies the policy. It falls back to
Silero plus 1 s whenever the stream is missing or late.

## Retune toward waiting (2026-11-30)

After a live mid-thought cut, the operator ruled that a cut-off is worse than a few hundred ms.
The defaults moved to SAVA 0.95, Namo 0.95 and 600 ms of quiet. On 120 journal turns that is 1
turn cut (it was 3), 49 of 117 ends fast, and a mean wait of 839 ms (it was 685). 800 ms of quiet
gives none cut and a 918 ms mean. `voice_turn.ended_early` logs the scores now, so live cuts can
be checked against this.

## Built (daemon side)

- `session/voice/turn-decider.ts` (`TurnEndDecider`): the gated policy, settings
  `features.voiceMode.turnDecider`. Defaults, chosen as "on, tuned cautious" (operator,
  2026-11-30):
  - `audioThreshold` 0.9, `textThreshold` 0.9, `minQuietMs` 400, `resumeMergeSeconds` 1.5.
  - On the journal (120 turns): 2.5 turns cut per 100; 64 of 117 ends fast; wait p50 480 ms,
    p90 1000 ms, mean 685 ms. 300 ms of quiet doubles the cut-offs (5.0) for 48 ms less mean wait.
  - Sweep: `/tmp/voice-work/eval/tune.py`.
- Signals: the turn controller reads optional events from the streaming STT session:
  - `turn_signal {speech, turn}` (SAVA);
  - `pEndOfTurn` on a transcript event (Namo).
    The contract was proposed to the streaming-STT lead. With no signals it never fires.
- An early end calls the detector's optional `endSpeech()` (Silero, through the worker), so the
  rest of the pipeline (commit, transcript, delivery) is unchanged. The controller reports
  `onSpeechStopped({early})`.
- Resume-merge: speech within `resumeMergeSeconds` of an early end, before any speak call, is
  sent as `<spoken-input continues-previous="true">`. Its worded transcript interrupts the voice
  agent's turn, as any does.
- The text gate needs the words at the pause, so it pays off only with streaming partials: with
  batch STT a transcript comes about 0.6 s after a commit.

## Inputs still to come

- The LiveKit study (agent a32bd811) is sending how their turn detector is wired: inputs,
  thresholds, and min/max endpointing delays. Fold those into the policy table.
- The streaming-STT lead (agent 7a9e84e2, voxswap workspace) is building partials on this branch.
  The `partial` flag is the seam between the two.

## Plan

1. Eval harness and measurements, offline against the journal, so the providers and thresholds are
   chosen on data.
2. Build: the `TurnDecider` interface; `llama-cpp` and `http` providers; the policy in the VAD
   session (a per-pause silence threshold) and the turn controller (an early commit); config
   and docs; tests with a fake decider.
3. Gate, push, restage the pin, report.

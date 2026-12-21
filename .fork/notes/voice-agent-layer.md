# Voice agent layer (design note, 2026-11-29)

Architecture rule (operator, 2026-12-01): every stage of the voice stack is optional and selected
by declared capabilities; see [voice-stack-capabilities.md](voice-stack-capabilities.md).

## Status (2026-11-30, late): live, iterating on operator feedback

### Pins and activation

- **Folded into `sync/v0.17.4`** (23:57Z, operator: merge, apply, push): the branch the flakes
  pin, per FORK.md. Live since 23:53Z: fdm main 6be37af = `pin/2026-11-30-59b2e6b4`.
- **Live** (11:59Z): fdm main 439b544 = Paseo `pin/2026-11-30-5c024994` + TTS Q8/cuda_perf.
  APK voiceagent4 (17008) from `pin/2026-11-30-c8b2db10`: chunk-join stutter fixed, verified live
  (9 replies in a row, 0 underruns; voiceagent3 had chunks - 1).
- **Staged, not live:** fdm `feat/paseo-voice-agent` 4b72156 = `pin/2026-11-30-59b2e6b4`
  (decider re-check fix, shipped off by default in shadow). Server only; rides the next restart.
  The live 5c024994 still has the decider on with the old bug; it fires only by coincidence near
  the 1 s mark.
- **Unpushed docs:** nothing beyond 59b2e6b4 except this note.
- The concierge times restarts and APKs. Push only with `&&` after a gate that exited 0
  (memory "gate-before-push").

### Queue (in order)

0. **Mid-sentence stutter on the phone** (operator, 12:00Z, voiceagent3): fixed in the app, needs
   an APK. Every chunk join starved the AudioTrack: chunk N+1 was written only after N's JS timer
   (its length) fired, and the timers ran 20-70 ms late. Underruns were chunks - 1 on most replies
   (4/5, 6/8, 5/8, 9/10, 8/9); JS gaps 0, every chunk arrived early, TTS RTF 0.29 (the Q8 TTS is
   not the cause). Fix: the native engine resolves a chunk 250 ms before the written audio ends
   (`PCM_HANDOFF_LEAD_MS`), tracking the end across writes, and defers the session release to
   it. Check after the APK: `voice_playback.report` underruns 0.
1. **Composer during voice mode: built** (operator). Realtime voice is a strip above the composer
   (`presentation.tsx` `above` slot), not an overlay; the input, paste and attachments stay live
   and send to the session as usual. The link records the session's `user_message` items (typed;
   the voice agent's forwards are agent messages, not user messages) and hands them to the voice
   agent once, as `<typed-to-session>` in the next spoken input or ahead of the next relay.
   Pinned 63986e7b. Browser e2e `packages/app/e2e/browser/realtime-voice-composer.spec.ts`
   (desktop and phone widths, stubbed `set_voice_mode`) passes. On fly-z13, run it with nixpkgs
   Chromium: `PLAYWRIGHT_BROWSERS_PATH=/tmp/voice-work/pw-browsers` with `chromium-1208` and
   `chromium_headless_shell-1208` symlinked to `nixpkgs#playwright-driver.browsers` (1217).
2. **voxswap realtime journal: answered.** `RealtimeTap` (voxswap `front.py`) journals each
   committed turn's whole buffer (pre-roll included) with its final transcript. Cleared audio
   (noise, dropped false starts) and turns without `transcript.completed` are not journaled.
3. **LiveKit #13, sub-chunk heard position: built** (server only, no APK). Between chunk
   confirmations `PlaybackClock` (`agent/playback-clock.ts`) advances the heard position on the
   wall clock every 250 ms, capped at the end of the chunk playing now. The first chunk is
   anchored to the app's prebuffer rule. While a barge-in is pending the heard position freezes,
   so a cut counts only what played before the user started talking.
4. LiveKit leftovers: #19 (dynamic endpointing) waits for a day of live decider data (it learns
   from false early ends); #14 (away state) recommended skipped (silence often means
   listening). The local Qwen voice agent is closed (operator: not as the voice agent).

Done today, in order: stutter (1.2 s prebuffer, `voice_tts.stream` timing, playback timeline
`voice_playback_report` to `$PASEO_HOME/voice-journal/playback/<date>.jsonl`), echo guard,
escalation, decider retune, agent-home.

- **Decider never fired live** (found 12:30Z): every turn showed `endpointingMs` 1000. voxswap
  sends `turn.signal` only when the turn probability moves by 0.05 or speech crosses 0.5
  (`voxswap/realtime.py` `TurnConnection`), so in steady quiet no event arrived to re-check the
  600 ms floor; the offline eval fed every 40 ms frame and missed it. Fixed: a timer re-checks
  once the quiet is long enough. Also: a partial re-sent with the same words keeps its Namo
  score. Each turn now logs `voice_turn.decider` (signals, scored texts, turnP, textP, quietMs,
  maxQuietTurnP, early), the data for the 600 vs 800 ms decision. A replayed live turn gave
  35 signals in 8.8 s, Namo 0.9999 at the end, SAVA turn 0.75: SAVA may be the usual blocker on
  phone audio.
  **Operator, 12:40Z: leave it off for now** (turn-taking feels fine on the 1 s rule). Shipped
  with `turnDecider.enabled` false by default; off, it runs in shadow and logs
  `wouldEndAtQuietMs` and `shadowResumes` (the user spoke again after it would have ended the
  turn) in `voice_turn.decider`. Opt in with `features.voiceMode.turnDecider.enabled: true`.

- **"Didn't catch that" on long turns** (operator, 00:09-00:12Z, 2026-12-01): three turns of
  21-35 s each timed out at the 1.5 s final wait with the words in their partials. STT decodes
  ran ~4x slower under machine load (voice-lock lead's speaker benches, load average 55; TTS slow
  too, RTF 1.25-2.05). Fixed: the streaming final wait is 3 s, and a turn whose final has not come
  takes its latest partial (`voice_turn.final_transcript_timeout` logs `fromPartials`).

- **Async session inbox** (operator, 2026-12-01: "keep having a conversation with the voice agent
  as the session is working in the background, and then when the session replies… it's just
  queued in the inbox"). Results (finished, failed, stopped, progress) go to `SessionInbox`
  (`session-inbox.ts`) instead of starting a voice agent turn. After 1.5 s of quiet (user turn
  closed, speech idle, voice agent idle) one heads-up turn names them and offers them; unread
  items ride every spoken input as `<session-inbox>`; `inbox_read` marks them told (8 items
  max, 30 min expiry). Permission requests and questions still come at once. `tell_session`
  never waits (a steer no longer waits up to 10 s for its outcome) and takes
  `notify_when_done` for "tell me as soon as it's done". Logs: `voice_inbox.queued`,
  `heads_up` (waitedMs), `read` (waitedMs, afterHeadsUpMs), `expired`, `immediate`.
  Silence is a valid outcome (operator, 2026-12-01), in the harness, not only the prompt:
  - A finished result with nothing new is auto-read, with no heads-up turn
    (`voice_inbox.auto_read`, a dim line in the Voice tab): a bare ack (at most four words, all
    ack words like "Noted, thanks."; "Done." is not one, it is the news after a request), or a
    repeat of a message the session agent itself sent the voice agent during that turn (contained
    in it, or 80% of words shared; this link's own notifications don't count). Not when the user
    asked to hear it the moment it's done.
  - The voice agent can call `stay_silent {reason}`: that turn's text is neither spoken nor
    captioned, and the Voice tab gets "voice stayed silent". A reply that is only punctuation or a
    marker ("." or "(silent)") counts as silent too (`voice_agent.silent`).

- **Voice tab** (operator, 2026-12-01). `ConversationJournal` (`session/voice/
conversation-journal.ts`) writes `$PASEO_HOME/voice-journal/conversations/<sessionAgentId>/
<UTC day>.jsonl` (0700/0600, 30 days) plus `live.json` (the partial, throttled to 200 ms):
  your turns (`fromPartials` when a final was late), voice replies, `tell_session` sends, inbox
  queued/heads-up/read, and cards. The voice agent's `send_to_operator` (and `show_on_screen`)
  makes a card linked to its session. The built-in plugin `plugins/voice-transcript` (the first
  built-in with a client entry) streams it: a subscription polls file sizes every 500 ms and
  pushes a snapshot, appends and live changes to an agent panel "Voice", opened from the Command
  Center or `/voice`. No APK (plugin bundles ship from the daemon). Browser e2e
  `voice-transcript-panel.spec.ts` (desktop and phone). Backlog: an "open file" action for paths
  (the plugin SDK has no open-local-file call; paths are copyable text), and voice settings in
  the host's voice settings tab (voice picker, decider, voice lock, barge-in, brevity).

- **Directed speech** (operator, 2026-12-01: Higgs Audio v3 is the daily voice). Voice-agnostic:
  voxswap's `/v1/models` entry carries `direction` (contract with the voxswap TTS lead, tts-clone
  d96506b): syntax, categories with `placement` `sentence_start|inline`, per-value
  `value_placement` (pause inline), sfx `attach: onomatopoeia`, plus the model's own `rules` and
  `examples`. `OpenAITTS.directionCaps()` reads it (60 s cache); voice mode reads it before the
  voice agent exists, so its prompt teaches that vocabulary (none: no section). Each speak splits
  (`directed-text.ts`) into `plain` (caption, journal, Voice tab, echo guard, heard prefix, cut
  notes, delegation check) and `directed`. The parser mirrors voxswap's sanitizer so valid text
  passes both unchanged: sentence tags only at a sentence start, inline tags never inside a word,
  sfx only with its sound attached, one tag per slot at one spot; dropped tags log
  `voice_direction.dropped`. A reply with no lead gets tags from its `style` (the comparison
  worker's mapping). Tuning lives in agent-home `preferences.md` "## Voice direction" (seeded, and
  appended once to older files): `Delivery tags`, `Sound effects` (off by default) and `Avoid` are
  enforced in code (`parseDirectionPolicy`, read in full each input); the rest (sarcastic, dry
  delivery; drop the act when something broke) guides the voice agent. Voices without caps: all
  tags stripped, style still sent as instructions.

- **Voice tab** (operator, 2026-12-01). `ConversationJournal` (`session/voice/
conversation-journal.ts`) writes `$PASEO_HOME/voice-journal/conversations/<sessionAgentId>/
<UTC day>.jsonl` (0700/0600, 30 days) plus `live.json` (the partial, throttled to 200 ms):
  your turns (`fromPartials` when a final was late), voice replies, `tell_session` sends, inbox
  queued/heads-up/read, and cards. The voice agent's `send_to_operator` (and `show_on_screen`)
  makes a card linked to its session. The built-in plugin `plugins/voice-transcript` (the first
  built-in with a client entry) streams it: a subscription polls file sizes every 500 ms and
  pushes a snapshot, appends and live changes to an agent panel "Voice", opened from the Command
  Center or `/voice`. No APK (plugin bundles ship from the daemon). Browser e2e
  `voice-transcript-panel.spec.ts` (desktop and phone). Backlog: an "open file" action for paths
  (the plugin SDK has no open-local-file call; paths are copyable text), and voice settings in
  the host's voice settings tab (voice picker, decider, voice lock, barge-in, brevity).

- **Directed speech** (operator, 2026-12-01: Higgs Audio v3 is the daily voice). Voice-agnostic:
  voxswap's `/v1/models` entry carries `direction` (contract with the voxswap TTS lead, tts-clone
  d96506b): syntax, categories with `placement` `sentence_start|inline`, per-value
  `value_placement` (pause inline), sfx `attach: onomatopoeia`, plus the model's own `rules` and
  `examples`. `OpenAITTS.directionCaps()` reads it (60 s cache); voice mode reads it before the
  voice agent exists, so its prompt teaches that vocabulary (none: no section). Each speak splits
  (`directed-text.ts`) into `plain` (caption, journal, Voice tab, echo guard, heard prefix, cut
  notes, delegation check) and `directed`. The parser mirrors voxswap's sanitizer so valid text
  passes both unchanged: sentence tags only at a sentence start, inline tags never inside a word,
  sfx only with its sound attached, one tag per slot at one spot; dropped tags log
  `voice_direction.dropped`. A reply with no lead gets tags from its `style` (the comparison
  worker's mapping). Tuning lives in agent-home `preferences.md` "## Voice direction" (seeded, and
  appended once to older files): `Delivery tags`, `Sound effects` (off by default) and `Avoid` are
  enforced in code (`parseDirectionPolicy`, read in full each input); the rest (sarcastic, dry
  delivery; drop the act when something broke) guides the voice agent. Voices without caps: all
  tags stripped, style still sent as instructions.

### Open decisions

- App prebuffer (1.2 s) once the TTS speed lead's audio.cpp Q8_0 talker goes live (staged by
  9ca9b57, the concierge times it): first audio 0.06 s, RTF 0.35, and no start buffer needed
  (voxswap `notes/2026-11-30-tts-speed.md`). Batched by the concierge in
  `stage/batch-20261130c`. Measured at the server, starting at the first byte needs about 0 s of
  buffer (0.48 s worst with STT decoding nonstop). The 1.2 s then only covers network jitter. Check the
  live `voice_playback.report` start delays and underruns before lowering it; the operator
  prefers smooth over fast.
- Decider quiet floor: 600 ms (default, 1 journal cut per 120, mean 839 ms) or 800 ms (0 cuts,
  918 ms mean). Check live with the new `voice_turn.ended_early` scores (turnP/textP/quietMs).
- Echo guard thresholds: 70% content-word overlap, at least 3 words, a 10 s window. Native AEC is
  already on; watch `voice_echo.dropped` lines live.
- Scripts in agent-home: backlog (operator not sold).

### Live-log watch

A Monitor on `~/.paseo/daemon.log` (re-arm every 30 min) for `voice_turn.latency`,
`ended_early`, `delegation_check`, `action_held/_released/_dropped_for_review`,
`voice_echo.dropped`, `Barge-in escalated` and errors.

### Built so far (each gated and pinned)

- **Barge-in and turns:** LiveKit-style barge-in (duck at onset, commit on words, reply moments)
  plus sustained-speech escalation; native ducking via player volume.
- **Speaking:** non-blocking speak; heard tracking; unheard relays; speech priorities; no
  duplicate forwards; style per reply.
- **The voice agent's tools and inputs:** `show_on_screen`; structured session results; tool
  preload; Claude-derived providers; spoken plain replies; delegation check (a note, never a
  forward); session status line per input; held session actions; agent-home notes.
- **STT and turn-taking:** STT pre-roll; updates held while the user speaks; latency records;
  streaming STT merged (from agent 7a9e84e2), live caption, 3 s final wait (1.5 s until 2026-12-01) and "didn't catch
  that"; the end-of-turn decider (SAVA + Namo, voxswap `turn-signals` adapter, written by me and
  merged into voxswap); the echo guard.

Branch `feat/voice-agent`, cut from `feat/offline-finish` (2ef5b63a4, the staged bundle).
Plan and prior art: ~/concierge/notes/2026-11-28-paseo-voice-fork-plan.md. User docs:
`public-docs/voice.md#voice-agent`.

## Problem

Voice mode was a prompt on the session agent: `voice-config.ts` reloaded it with "always use the
speak tool", and transcripts went straight to it. So a spoken turn waited on the session's long
turns, a barge-in cancelled the session's work (`interruptAgentIfRunning` on every worded
transcript), enabling voice mode reloaded (and so interrupted) the session, and `speak` blocked
until playback ended, so long text hit the MCP tool timeout.

## Shape: talker/reasoner over Paseo's own agent plumbing

The talker-reasoner pattern: the talker runs a latency-optimised model, never blocks, hands slow
work to a background agent through an async tool and delivers the result as a follow-up
(LiveKit, https://docs.livekit.io/agents/logic/patterns/subagent-delegation/ and
https://livekit.com/blog/talker-reasoner-pattern-voice-agents ; the update queue of
https://arxiv.org/pdf/2510.16156v1). Paseo already had the parts:

| part                      | Paseo piece reused                                                                       |
| ------------------------- | ---------------------------------------------------------------------------------------- |
| a second, hidden agent    | internal agents (`AgentSessionConfig.internal`): unlisted, no attention, nothing on disk |
| a per-caller tool surface | `VoiceCallerContext`, read by `createPaseoToolCatalog` (how `speak` was already added)   |
| talker → reasoner         | `agentMessages.enqueue`, agent-message envelope, queue / steer / interrupt               |
| reasoner → talker         | the same queue, `agent-notification` envelopes, `activeTurnBehavior: "queue"`            |
| deep dive                 | `summarizeAgentActivity` (what `get_agent_activity` returns)                             |
| permission relay          | `respondToAgentPermission`                                                               |

`session/voice/voice-agent.ts` (`VoiceAgentLink`) owns one voice agent and its bond to the session
agent; `voice-session.ts` routes transcripts and speech; `agent/tools/voice-agent-tools.ts` holds
the voice agent's tools.

## Operator decisions (2026-11-29) that shaped it

- Default voice model: Paseo's default Claude model, which follows an alias in Claude's `settings.json` (since 2026-12-21; Opus 5.6 then, and the measurements below are Opus 5.5), at low effort, configurable.
- Speak unprompted only on finish, failure, permission request and question. Periodic progress is
  off by default (`progressUpdateSeconds`, 0).
- No thinking cue at all with a voice agent: silence or speech.
- No screen-only permission class: any prompt that reaches the user can be approved by voice.
  The voice agent describes the intent in plain words ("looks like it wants to clean up the build
  directory, OK?") and gives exact paths or commands only when asked or when the summary would
  hide something that matters (deleting outside the repo, pushing to main). An earlier
  daemon-side destructive classifier was dropped on this decision.
- The voice agent's context resets on each toggle; it catches up through a warm-up turn carrying
  the session's state, and `get_session_status` (status, pending requests, last reply, last 8
  activity entries).

## Behaviour worth knowing

- `speak` queues (`speech-queue.ts`) and returns `{utteranceId, queuedAhead}` at once, in both
  modes.
- Barge-in (report rec 1; LiveKit's model since 2026-11-30), for clients that send
  `set_voice_mode.softBargeIn`:
  - The detector's first, unconfirmed detection (`speech_onset`, before Silero's 800 ms confirm)
    holds the queue and sends `voice_input_state.bargeIn: "pending"`, and the client ducks to 0.25.
    The web engine uses a gain node. Native (fix after the 2026-11-30 phone stutter) sets the
    player's volume in the in-repo Expo module (`setPlaybackVolume`: `AudioTrack.setVolume`,
    `AVAudioPlayerNode.volume`), so the duck covers audio already queued, at once.
    The #12 attempt handed chunks over in timer-driven 0.5 s pieces. It stuttered on Android when
    the JS thread was busy (live caption, meter), and the native queue had a race (a write right
    as the drain loop ended sat until the next write). Chunks are one write again, and the race
    is fixed. `speech_onset_dropped` resumes.
  - Nothing commits by time. Only a worded transcript commits (stop, and the client drops its
    queue), and only if it is not a backchannel. "no", "wait" and "stop" always commit.
  - It is dismissed (playback restored) on an empty transcript, a backchannel (`isBackchannel`:
    at most 3 listener words), or no transcript within 2 s of the speech ending.
  - A reply moment is never a backchannel, so "yes", "okay" and "sure" there count as answers:
    - a permission request or question is pending;
    - the utterance ends in "?";
    - the user came in on its last 3 words, or it finished while they spoke.
  - A false start re-queues the unheard rest of a cut utterance.
  - Old clients and old daemons keep the hard stop on `isSpeaking`.
  - Live: "Mm-hm" over a long answer ducked 0.5 s in, the STT heard "Uh huh", and it was
    dismissed. "Wait, stop…" committed when its transcript arrived.
- STT pre-roll: between turns the controller keeps only the last 1.5 s of STT audio (the 800 ms
  confirm plus 0.5 s). Before, STT got every second since the last commit; the journal has a clip
  with 88 s of leading silence.
- Session updates (finish, failure, permission, question) are held while the user speaks. They
  ride along with the user's turn as `<session-updates>`, merged; a false start sends them as
  one merged update instead.
- Unheard relays (LiveKit study #9): a session update relayed to the voice agent stays "unheard"
  until speech queued after it plays in full. Otherwise the next spoken input carries it as
  `<undelivered-updates>`. The warm-up is not a relay; updates held while the user speaks ride
  along with the user's turn instead.
- Delegation check (LiveKit study #11; the operator's design, 2026-11-30):
  - **When:** 0.5 s after a voice agent turn that answered the user without `tell_session`,
    `answer_permission` or `stop_session`.
  - **Who:** a persistent internal Haiku 5.5 low checker with no tools.
  - **Input:** the exchange, the last 4 exchanges, the session's last report, and what the voice
    agent read itself.
  - **Output:** a "yes" is only a `<delegation-check>` note to the voice agent, which decides
    whether to forward. The checker never forwards, and a verdict on a superseded turn is dropped.
  - **Logs and config:** every verdict is logged as `voice_agent.delegation_check`.
    `features.voiceMode.agent.delegationCheck` (default true) and `delegationCheckModel` configure
    it.
  - **Live:** about 1 s a check once warm, 3 s cold. The first prompt flagged answers given from
    the session's report and from the voice agent's own reads, so both are now in the prompt; the
    remaining borderline case (an offer to ask the session) is a rule too.
- Live caption: with a streaming STT, the controller joins the turn's finals with the current
  partial (`onCaption`), and the daemon sends `voice_partial_transcript {stable, unstable}` to
  clients that set `set_voice_mode.partialCaptions`. The voice overlay shows it in place of the
  volume meter, the unstable tail dim and italic, until the final arrives. Partials never reach
  the voice agent as messages: a message would start a Claude turn while the user is still talking.
- Finals (LiveKit #10): a streaming STT (`segmentsItself`) gets at most 1.5 s to deliver a stale
  final after the turn ends; batch STT keeps 10 s, since a long clip takes seconds to transcribe.
  About 1.5 s of real speech that yields no words (not over playback) gets "Sorry, I didn't catch
  that." Shorter sounds are taken for noise.
- Held session actions (operator, 2026-11-30): while the user's turn is open, `tell_session`,
  `answer_permission` and `stop_session` are held in the link and answer "held" at once. The turn
  is open from the first detection until the transcript is handled, plus the resume-merge window
  after an early end. A turn that ends without words releases them as issued. One with words
  runs none of them: they reach the voice agent as `<held-actions>` with the new words, and it
  re-issues, changes or drops each ("yes… actually no" drops a held approval). Each step is
  logged: `voice_agent.action_held`, `_released`, `_dropped_for_review`.
- Echo (phone speaker, 2026-11-30): native capture already uses the platform echo canceller
  (Android: VOICE_COMMUNICATION + AcousticEchoCanceler + USAGE_VOICE_COMMUNICATION +
  MODE_IN_COMMUNICATION; iOS: voiceChat with voice processing), but residual echo still reached
  STT. `echo-guard.ts` drops a transcript or partial whose content words are at least 70%
  (3 words or more) what the agent is saying or said in the last 10 s, logging
  `voice_echo.dropped`.
- Barge-in escalation: speech over playback that lasts `bargeInCancelMs` (2 s) from onset, with a
  streaming partial that isn't echo, commits the barge-in and interrupts the voice agent's turn
  before the transcript. Without streaming partials it never fires.
- Decider retune toward waiting after a live mid-thought cut: 0.95 / 0.95 / 600 ms (see
  `voice-turn-decider.md`). `voice_turn.ended_early` now logs `turnP`, `textP` and `quietMs`.
- One `voice_turn.latency` log line per turn, back-dated to the true end of speech
  (`speech_stopped` minus the detector's 1 s window). Fields: endpointing, STT, deliver, agent
  (input to first speak), TTS (first speak to first audio, queue wait included) and end to end.
  Live, Haiku: STT 0.6 s, agent 2.1-2.4 s, TTS 1.9 s (4.1 s behind queued speech), end to end
  5.6 s.
- Screen handoff (report rec 2): `show_on_screen {title?, content}` adds a `notification`
  timeline item to the session agent's chat, with the new optional `title` and `markdown`
  fields. It is a timeline record only, so the session agent's provider never sees it and no
  turn starts. The app renders it as a titled Markdown card; old apps show the text plain.
  Both prompts dropped "the user cannot see your chat messages". The voice agent uses
  show_on_screen. Single-agent mode puts details in its chat messages, which do show.
  Live: "put the readme text on screen" produced a "Voice: README.md" card and one spoken line.
- No ToolSearch: Claude Code defers MCP tools behind a ToolSearch call, a model round trip
  before each first use (first speak, first tell_session). The voice agent sets
  `eagerPaseoTools`, which marks its injected Paseo MCP server `alwaysLoad`, a per-server option
  the bundled Claude Code (SDK 0.3.326) supports. Other agents keep deferral.
  Measured, Opus 5.5 low, transcript to speak, turns 1 / 2 / 3:

  | run    | turn 1 | turn 2 | turn 3 | ToolSearch calls |
  | ------ | ------ | ------ | ------ | ---------------- |
  | before | 6.07 s | 7.64 s | 2.79 s | -                |
  | before | 4.21 s | 5.65 s | 2.36 s | 2                |
  | after  | 2.31 s | 2.84 s | 2.19 s | 0                |
  | after  | 2.71 s | 2.99 s | 2.10 s | 0                |

- Structured results (report rec 4): `session-result.ts` records the turn's tool calls and builds
  `<session-result>` by fixed rules, not a model call, on finish, failure and an outside stop:
  - verdict: done, needs_you (the reply ends on a question), failed or stopped;
  - headline: the reply's first sentence;
  - at most 3 facts: last check passed or failed, files changed, commands run or failed;
  - decision: the closing question;
  - artifacts: changed files and links, for show_on_screen.
    The full reply follows, marked for detail only, and `get_session_status` carries `lastResult`.
    Live: "add a hello line to the readme and cat it" was relayed as "Done. The session added a Hello
    line to the README and cat confirms it…".
- Model choice, measured 2026-11-30 after the tool preload (transcript to speech, turns 1 / 2 / 3;
  turn 2 forwards to the session):

  | voice agent                       | turn 1  | turn 2  | turn 3  | notes                                                           |
  | --------------------------------- | ------- | ------- | ------- | --------------------------------------------------------------- |
  | Opus 5.5 low (default)            | 2.3-2.7 | 2.8-3.0 | 2.1-2.2 |                                                                 |
  | Haiku 5.5 low                     | 1.15    | 2.00    | 1.01    |                                                                 |
  | Qwen3.6-35B-A3B local (llama.cpp) | 2.77    | 6.59    | 1.36    | 17 s cold prefill (10.5k tokens) once; never calls speak itself |

  Operator decision (2026-11-30): no local model as the voice agent, since delegating intent needs
  a strong model. Qwen stays a documented, non-default option, with no more tuning. Local models are
  fine for measured mechanical decisions (turn decider, backchannel, normalisation).
  Qwen runs as a provider that extends claude with `ANTHROPIC_BASE_URL` pointing at llama-server
  (its Anthropic `/v1/messages` API). The link now resolves the provider's adapter, so a
  Claude-derived provider gets the same tool limits. Qwen answered well but wrote plain messages
  instead of calling speak. A voice-agent turn that ends without speak now has its reply spoken
  (`speakUnspokenReply`), which also guards a rare Claude slip. The warm-up's "ready" is never
  spoken.
  Test-harness gotcha: a daemon started from inside a Claude session inherits
  `CLAUDE_ACCOUNT_ROUTER_ACTIVE`, and the operator's `claude` wrapper then unsets
  `ANTHROPIC_BASE_URL`, provider overrides included. Start test daemons without the session's
  `CLAUDE_*` and `ANTHROPIC_BASE_URL` variables.

- What was heard: the TTS manager counts confirmed audio per chunk and maps played seconds to a
  word prefix. Replies are one TTS segment (up to 4000 chars), so segment-level counting would be
  too coarse. A worded transcript sends the cut as `<unheard-speech>` ("heard about: … but not:
  …"). The voice agent's own history can't be trimmed (Claude Code owns it); the prompt tells it
  to trust `<unheard-speech>` over its history.
- Live (2026-11-30): the synthetic "Mm-hm" runs about 1 s and the VAD fires about 0.7 s after onset,
  so it committed at 500 ms. STT's "Uh huh." then counted as a false start and the reply resumed
  where it was cut. That run also found that a cut never closed the TTS HTTP request (the eager
  body reader kept reading), so voxswap kept generating and the next reply waited behind it
  for 20 s or more. Fixed: closing the stream aborts the request, and the next synthesis starts in
  about 140 ms.
- The voice agent is created with `allowedTools` for its own tools and Claude built-ins other than
  reads disallowed. A `toolPolicy` would need the Paseo MCP server in the saved config
  (`validateToolPolicyServers`), which the runtime only injects at launch, so it is not used. Any
  other permission the voice agent asks for is denied by the link.
- A stop the voice agent asked for is not reported back to it; a stop from elsewhere is.
- Voice agent start failure falls back to single-agent mode with an activity-log line.
- App: `set_voice_mode {voiceAgent: true}`; a response with `voiceAgentId` switches the runtime to
  `hasVoiceAgent` (no cue, the session's turns ignored, stopping voice does not cancel the
  session). `server_info.features.voiceAgent` lets the composer start voice while the session runs.

## Measurements (isolated daemon on 127.0.0.1:6791, voxswap STT/TTS, 2026-11-29)

Transcript to the voice agent's `speak` call, Claude Code provider:

| model                     | turn 1 | turn 2                                     | turn 3 |
| ------------------------- | ------ | ------------------------------------------ | ------ |
| Opus 5.5, low, no warm-up | 4.39 s | 2.39 s                                     | –      |
| Opus 5.5, low, warm-up    | 3.45 s | 2.60 s                                     | 1.88 s |
| Haiku 5.5, low, warm-up   | 1.69 s | 2.18 s                                     | 0.90 s |
| single-agent (before)     | 4.86 s | 23.7 s (waited on the session's Bash turn) | –      |

Speech end to transcript is about 1.4 s (VAD tail plus STT); `speak` to first audio about 1.1 s
(130 ms synthesis plus the 0.8 s first PCM chunk). Haiku also forwarded a question it couldn't
answer to the session and relayed the result. The local Qwen3.6-35B-A3B was not measured: it needs
an OpenCode or Pi provider pointed at llama.cpp.

## Not in scope

Streamed text into TTS, full barge-in/turn-taking, the native (Android) app rebuild.

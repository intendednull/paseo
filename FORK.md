# intendednull/paseo — downstream source fork of getpaseo/paseo

The operator's NixOS flakes (private, one per machine) build this fork from source with
upstream's own Nix files (`nix/package.nix` for the daemon/CLI, `nix/desktop-package.nix`
for the Electron app), called with each flake's own nixpkgs. Every machine pins the same
`sync/<tag>` branch, so nothing machine-specific belongs in this fork.

One commit fixes upstream's Nix desktop packaging itself (the unpackaged Electron
fetched React DevTools).

## Why this fork exists

The operator's flake carried these changes as diffs against the shipped release's dist JS
(forks/paseo/patches, asar patching). Keeping them as TypeScript commits here
makes them readable, testable with upstream's suite, and rebasable.

## Notes

`.fork/notes/` keeps investigation write-ups behind carried patches (e.g. the
remote-finish analysis behind the #8575 backport, with its earlier dist-format
backport patch for reference). The backport itself was dropped at v0.17.0-beta.1
(upstream shipped #8575 in v0.16.0); the notes stay as history.

## Upstream contribution policy

Contributions upstream are OFF unless the operator asks, for that change only.

## Queue

`git log --reverse $(cat .fork/base)..sync/<tag>` — `.fork/base` names the upstream tag the
queue sits on. Every commit carries `Upstream-Status:`
(backport | submitted | closed (<reason>) | unsent | local | fork-only) and `Drop-When:`.

## Drop-When at a glance

The commit trailers are authoritative; this is the summary.

| commit                                                                     | drop when                                                             |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| fix(voice): honour the requested cwd                                       | upstream honours or rejects explicit cwds under voice                 |
| fix(stt): reset the OpenAI STT buffer on commit                            | upstream resets the buffer before awaiting                            |
| fix(voice): keep a pending turn                                            | upstream stops dropping in-flight turns on speech start               |
| fix(voice): interrupt only once the transcript has words                   | upstream gates barge-in on words                                      |
| feat(app): "Recent activity" sidebar sort                                  | upstream ships an activity sort                                       |
| fix(desktop): React DevTools only when asked                               | upstream's Nix desktop runs packaged, or gates DevTools               |
| feat(server): add compact_agent MCP tool                                   | upstream ships a remote compaction MCP tool (#8708)                   |
| feat(server): auto-compact idle agents before cache TTL                    | upstream ships per-provider idle auto-compaction                      |
| fix(server): forward supportsCompaction in wrapper                         | upstream forwards supportsCompaction in provider wrap                 |
| fix(server): harden ACP safety and compaction plumbing                     | upstream forwards compaction flags and ACP safety checks              |
| feat(server): support compact_agent for Codex & OpenCode                   | upstream ships multi-provider compact_agent (#8708)                   |
| feat(server): support compact_agent and idle compaction for OMP            | upstream ships multi-provider compact_agent (#8708)                   |
| feat(server): allow manual compact_agent with children                     | upstream allows manual compaction with live children                  |
| feat(server): raise idle auto-compaction minimum to 400k                   | upstream ships per-provider idle auto-compaction                      |
| feat(app): stream large session file downloads to disk                     | upstream streams session downloads directly to disk                   |
| feat(server): send focus instructions on idle compaction                   | upstream supports focus instructions for idle compaction              |
| feat(plugin): add the host.route.offline hook                              | upstream ships a host-offline/wake hook                               |
| feat(server): wake a sleeping connected host for work                      | upstream wakes offline connected hosts before routing work            |
| feat(app): wake a sleeping routed host when sending                        | upstream's app wakes offline routed hosts before sending              |
| fix(server): give Codex's daemon MCP server a wake-length tool timeout     | upstream wakes offline connected hosts before routing work            |
| feat(server): say when a woken host is gone; keep MCP callers waiting      | upstream wakes offline connected hosts before routing work            |
| fix(server): cancel, grace and lookup fixes for host wakes                 | upstream wakes offline connected hosts before routing work            |
| fix(app): say so when a woken routed host doesn't come online              | upstream's app wakes offline routed hosts before sending              |
| fix(server): honour a cancel until the send; tell the plugin the time left | upstream wakes offline connected hosts before routing work            |
| fix(app): reorder the sidebar on a 30 s tick, not on every update          | upstream steadies the sidebar order under live activity               |
| feat(voice): speak whole replies and stream TTS audio as it arrives        | upstream streams TTS audio and synthesizes whole replies              |
| feat(app): play streamed PCM chunks gaplessly in the web audio engine      | upstream's web audio engine schedules streamed PCM gaplessly          |
| feat(server): route agent management MCP tools to connected hosts          | upstream's agent management MCP tools take serverId                   |
| feat(server): finish subscriptions survive an absent host                  | upstream keeps remote finish subscriptions across host absence        |
| fix(server): intent waiting on an absent host stops protecting its caller  | upstream keeps remote finish subscriptions across host absence        |
| test(server): an absent host's observation retries never wake it           | upstream wakes offline connected hosts before routing work            |
| feat(voice): a voice agent talks while the session agent works             | upstream separates the voice talker from the working agent            |
| feat(voice): duck on barge-in; resume on a backchannel or a false start    | upstream ducks playback on barge-in and resumes on backchannel        |
| fix(voice): abort the TTS request when its audio stream closes early       | upstream's OpenAI TTS cancels the request on stream close             |
| feat(voice): the voice agent shows paths, diffs and logs on screen         | upstream lets a voice agent post a card to the session's chat         |
| feat(voice): relay a session turn as a structured result                   | upstream summarises session turns for its voice agent                 |
| perf(voice): load the voice agent's Paseo tools up front                   | upstream loads a voice agent's tools without tool search              |
| feat(voice): any Claude-derived voice agent; speak replies it didn't speak | upstream supports local models as voice agents                        |
| feat(voice): LiveKit-style barge-in, reply moments, held updates           | upstream ducks on onset, commits on words, holds updates              |
| feat(voice): end the turn early when audio and text signals agree          | upstream has a semantic end-of-turn decider                           |
| feat(voice): tell the voice agent which relays the user never heard        | upstream tracks undelivered voice relays                              |
| feat(voice): check replies that passed nothing to the session              | upstream checks its voice agent's missed delegations                  |
| fix(app): duck native voice playback within a second                       | upstream's native engine has output volume or short chunks            |
| feat(voice): a live caption of the user's words in voice mode              | upstream shows streaming partials in voice mode                       |
| feat(voice): short wait for streaming finals; "didn't catch that"          | upstream bounds the final wait and reprompts on wordless speech       |
| fix(app): live text in a caption box that follows the latest words         | upstream shows streaming partials in a caption box                    |
| fix(app): native voice playback without stutter; duck by player volume     | upstream's native engine has output volume and a race-free queue      |
| feat(voice): speech priorities and no duplicate forwards                   | upstream orders voice speech by priority and drops duplicate forwards |
| feat(voice): a one-line session status with every spoken input             | upstream sends session status with each voice input                   |
| feat(voice): hold session actions while the user is still talking          | upstream holds a voice agent's actions during the user's turn         |
| feat(voice): shorter, casual replies with a tone chosen per reply          | upstream's voice agent speaks briefly and passes a TTS style          |
| feat(voice): echo guard, barge-in escalation, a more patient decider       | upstream guards against echo and cancels on sustained barge-in        |
| feat(voice): the voice agent's own notes: preferences and memory           | upstream gives its voice agent a notes directory                      |
| fix(app): prebuffer a reply's start so it plays smoothly                   | upstream prebuffers streamed TTS before playback                      |
| feat(voice): journal what the client played for each reply                 | upstream records client playback timelines                            |
| feat(voice): the composer stays usable in voice mode                       | upstream keeps the composer live in voice mode                        |
| feat(voice): track what was heard within a playing chunk                   | upstream tracks heard speech below chunk granularity                  |
| fix(app): hand the next voice chunk to native before the current ends      | upstream's native PCM playback has no join underruns                  |
| fix(voice): the end-of-turn decider re-checks in steady quiet              | upstream's end-of-turn decider handles change-only signals            |
| fix(voice): a late streaming final falls back to the latest partial        | upstream keeps the words when a streaming final is late               |
| feat(voice): session results wait in the voice agent's inbox               | upstream's voice agent queues session results instead of pushing them |
| feat(voice): a Voice tab with the conversation and the voice agent's cards | upstream ships a voice conversation view                              |
| fix(app): an HTML preview loads the media and images next to it            | upstream's HTML preview resolves files next to the page               |
| fix(app): links between HTML pages open the linked page in Paseo           | upstream's HTML preview resolves files next to the page               |
| feat(voice): directed speech for voices that take delivery tags            | upstream's voice agent directs a TTS model's delivery tags            |
| feat(voice): voice lock: act only on the operator's voice                  | upstream verifies the speaker before acting on voice input            |
| feat(app): group ephemeral hosts and hide inactive ones                    | upstream groups or hides short-lived connected hosts                  |
| feat(voice): operator tone: a hint of how the user sounded                 | the voice agent hears the user's audio, or upstream passes tone       |
| feat(app): forget routed hosts whose origin is no longer saved             | upstream prunes routed hosts whose origin is removed                  |
| fix(server): bound relay password checks; remember a verified one          | upstream lets a verified password skip its attempt limiter            |
| fix(server): cap relay data sockets and their message size                 | upstream caps relay data sockets and their message size               |
| fix(server): accept the local credential only from local peers             | upstream ties the local credential to local transports                |
| fix(client): keep reconnecting after an endpoint security close            | upstream stops treating unauthenticated handshake failures as final   |
| fix(client): a relay close reason is never a password verdict              | upstream stops reading relay close reasons as auth failures           |
| fix(app): a pairing link with a new daemon key drops the saved password    | upstream binds saved host credentials to the daemon key               |
| fix(app): one relay key per host; no password over routed links            | upstream stops sending a host's saved password over routed links      |
| fix(server): log rejected passwords with where they came from              | upstream logs rejected daemon credentials with their source           |
| test(server): a throttled hello closes as retryable                        | upstream tests that a throttled hello closes as retryable             |
| fix(server): idle compaction follows the prompt cache alone                | upstream ships per-provider idle auto-compaction                      |
| feat(client): jitter reconnect waits; a settable backoff cap               | upstream jitters daemon-client reconnects                             |
| fix(client): an immediate retry advertises no wait; validate jitter        | upstream jitters daemon-client reconnects                             |
| feat(server): reset host links on resume; back off stopped hosts further   | upstream redials connected hosts on resume and backs off idle links   |
| feat(server): offer an absent host to the wake hook for a pending finish   | upstream wakes offline connected hosts before routing work            |
| fix(server): finish offers go to an opt-in host.observe.offline hook       | upstream wakes offline connected hosts before routing work            |
| fix(server): host link reset review fixes                                  | upstream redials connected hosts on resume and backs off idle links   |
| fix(server): redial a host nobody wakes; cap a long-offline link at 5 min  | upstream redials connected hosts on resume and backs off idle links   |
| fix(server): only a finish wake that woke the host uses up the absence     | upstream wakes offline connected hosts before routing work            |
| feat(server): notify the operator from agents and plugins                  | upstream ships operator notifications over client connections         |
| feat(app): Android "stay connected" alerts without Firebase                | upstream's Android app gets alerts without Firebase                   |
| fix(server): show images from Codex code-mode exec output                  | Codex sends exec output images as items, or upstream reads them       |
| fix(app): a one-line live caption that always shows the newest words       | upstream shows streaming partials in a one-line caption               |
| feat(claude): add Opus 5.6 and Sonnet 5.6; Opus 5.6 is the default         | upstream adds Opus 5.6 and Sonnet 5.6 to its catalog                  |
| feat(voice): the voice agent defaults to Opus 5.6                          | upstream separates the voice talker from the working agent            |
| feat(claude): settings.json's alias picks the default; voice follows it    | upstream follows settings.json for its default Claude model           |
| feat(server): say when a message or an answer came from a local process    | upstream labels messages by the connection they came from             |
| fix(server): a marked slash command keeps the arguments its sender typed   | upstream labels messages by the connection they came from             |
| feat(app): a plugin approval covers only the code that was approved        | upstream ties plugin approvals to the approved code                   |
| fix(dictation): keep waiting while a slow transcription makes progress     | upstream extends the dictation finish timeout on progress             |
| fix(app): the microphone button says why dictation can't start             | upstream answers clicks while dictation can't start                   |
| feat(app): offer a reload when the server has a newer page                 | upstream's web app offers a reload for a newer build                  |
| feat(app): a usage card can show what an amount is made of                 | upstream's usage reports carry nested costs                           |
| feat(app): links leave a window that reaches only its host                 | upstream's web app hands links to a helper of the serving machine     |
| fix(app): an opened preview has none of the page's rights                  | upstream opens active file types outside the page's origin            |
| fix(app): terminal programs can't read or silently set the clipboard       | upstream asks or limits OSC 52 in its web terminal                    |

## Branches

- `sync/<tag>`: upstream `<tag>` plus the patch queue; what the flakes pin. A new
  upstream tag gets a new `sync/<tag>` branch; existing ones are never rewritten.
- `nixos`: the queue on v0.17.0-beta.1, from before `sync/*`. Kept as history.
- `patch/<slug>`: one change, cut from the current `sync/<tag>`.
- `feat/<slug>`: a stack of related patches under development on top of the queue (for
  example `feat/voice-agent`). When it is done, `sync/<tag>` is fast-forwarded to it; the
  `feat/` branch stays as history.
- `pin/<date>-<short8>` tags: every pinned rev. Never moved or deleted.

## Remotes

`origin` is intendednull/paseo; `upstream`'s push URL is `no_push`, which guards
only `git push`. `gh repo set-default intendednull/paseo` keeps `gh` off the upstream.

## Before a machine pins a new commit

A machine can serve the app and run the daemon from different builds: they are switched at
different times, and a phone can lag both. Two checks come before a pin moves:

1. `.fork/gate` passes on the commit.
2. The new build works with the build that is running there, both ways, and the running build can
   still open the data the new one has written (`docs/protocol-compatibility.md`, and "Daemon
   database" in `docs/data-model.md`). On fly-z13 one command tests this:
   `~/concierge/bin/paseo-pair-check --config <checkout with the new pin>`. Quote its result where
   the pin is handed off. If it fails, say there that app and daemon must switch together, or that
   there is no way back.

## Updating to a new upstream tag

Upstream tags each sit on their own release branch: the old tag is usually not an
ancestor of the new one. Replaying `<old-tag>..sync/<old-tag>` still works.

1. `git fetch upstream --tags`. This clone is `blob:none`: check the new tag out in a
   scratch worktree (`git worktree add --detach /tmp/paseo-<tag> <tag>`) before grepping
   it, or `git grep <tag>` fetches blobs one at a time.
2. Check every commit's `Drop-When:` against the release notes and the new tag's source.
3. In that worktree, `git switch -c sync/<tag>` and cherry-pick the kept commits
   (`git log --reverse --format=%h $(cat .fork/base)..sync/<old-tag>`). Nothing pins
   the new branch until the gate passes.
4. Write the tag into `.fork/base`, drop the dropped commits' paths from `.fork/gate`,
   and update the table above.
5. `npm ci --ignore-scripts`, `node scripts/postinstall-patches.mjs`, then `.fork/gate`.
6. Check `nix/npm-deps.hash`: upstream's hash bot runs on main, not on `release/*`,
   so a release commit that touches `package-lock.json` after the bot's last commit
   leaves it stale (v0.17.0-beta.1). Compare
   `git log -1 --format=%ci <tag> -- nix/npm-deps.hash` with the same for
   `package-lock.json`. If the hash is older, or the queue changes the lock, refresh
   it (the npm-deps FOD's "got" hash, or `scripts/update-nix.sh`) in a
   `fix(nix): refresh npm-deps.hash` commit.
7. Push `sync/<tag>` as a new branch (no force-push; older `sync/*` and `nixos` stay put).
8. In each machine's flake: pin `paseo-src` to the branch head rev, `nix flake lock
--update-input paseo-src`, then build the daemon and desktop packages.

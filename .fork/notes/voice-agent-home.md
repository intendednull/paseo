# Voice agent home: memory and preferences (design note, 2026-11-30)

Status: built (2026-11-30). Live check: "don't read file names out loud" was written to
preferences.md, the old version went to `.history/`, and the reply was "Got it, no file names." The operator's request, scoped by the concierge in three steps:
preferences, then a directory of its own, then no scripts.

## What it is

The voice agent gets a small directory of its own, for preferences ("shorter", "don't read paths
aloud") and notes it wants to keep across sessions. It edits the directory when the operator states
a preference; the operator can read and edit it by hand too.

- **Where:** `$PASEO_HOME/voice/agent-home/`. Directory 0700, files 0600. Per operator (per
  daemon), shared by every voice session; not per session.
- **Layout:**
  - `preferences.md` and `INDEX.md` are loaded with every spoken input;
  - `memory/` holds notes, read on demand;
  - anything else is organised by the voice agent.
- **Seed:** if `preferences.md` is missing, it is created with today's feedback: shorter and more
  casual, same information.

## Tools (voice agent only)

`home_list {path?}`, `home_read {path}`, `home_write {path, content}`, `home_delete {path}`. Every
check is in daemon code (`voice-agent-home.ts`), not in the prompt:

- **Paths:** relative only, and normalised; `..`, absolute paths, NUL and backslashes are rejected.
  The real path of the parent must sit inside the root, and a symlink or any file that isn't
  regular is refused.
- **Files:** text only (`.md`, `.txt`), valid UTF-8 with no NUL. At most 16 KB a file, 256 KB in
  total, and 200 files.
- **Not reachable:** nothing outside the root, nothing on PATH, no config. The daemon never reads
  anything in it except the two loaded files.
- **History:** before an overwrite or delete, the old content is copied to
  `.history/<UTC time>-<path>`, keeping the last 100 copies, so a change can be undone by hand.
  `.history/` is not writable through the tools.
- **Feedback:** the voice agent says what it changed ("Got it, I'll keep it shorter").

## Live, no restart

The two loaded files are read from disk for every spoken input, which takes microseconds, and sent
as `<voice-preferences>` and `<voice-memory-index>`, each capped at 2 KB. A change applies from the
next input. The warm-up turn carries them too. The system prompt is fixed when the voice agent is
created, which is why they ride per input rather than in the prompt.

## Safety unchanged

The contents are the voice agent's own notes on style and memory. They shape how it talks, never
what it is allowed to do:

- the prompt says so;
- approvals still need a clear spoken yes said after the question, which the daemon checks;
- the tools can't touch config, permissions, models or delegation rules.

## Backlog: scripts (operator, 2026-11-30: not now)

Letting the voice agent write small scripts there was considered. The pick was to let it write
them but never run them itself: it would ask the session through `tell_session`, under the
session's normal approval. A sandboxed `run_voice_script` (no network, read-only outside the home,
CPU and time limits, spoken approval) was the off-by-default extra. The operator dropped scripts
for now. The home is text notes only, and no script tools exist.

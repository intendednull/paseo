---
title: Voice
description: Paseo voice architecture, local-first model execution, and provider configuration.
nav: Voice
order: 41
category: Configuration
---

# Voice

Paseo has first-class voice support for dictation and voice mode conversations with your coding environment.

## Philosophy

Voice is local-first. You can run speech fully on-device, or choose OpenAI for speech features. For voice reasoning/orchestration, Paseo reuses agent providers already installed and authenticated on your machine.

This keeps credentials and execution in your environment and avoids introducing a separate cloud-only voice stack.

## Architecture

- Speech I/O: STT and TTS providers per feature (`local` or `openai`)
- Local speech runtime: ONNX models executed on CPU by default
- Voice agent: a hidden agent, on a provider you configure, talks with you while the agent you opened voice mode on keeps working ([Voice agent](#voice-agent))
- Tooling path: MCP stdio bridge for voice tools and agent control

## Local Speech

Local speech defaults to model IDs `parakeet-tdt-0.6b-v2-int8` (STT) and `kokoro-en-v0_19` (TTS, speaker 0 / voice 00).

Dictation is on by default. Voice mode is off until you turn it on in **Settings > Voice** or set `features.voiceMode.enabled: true`.

Missing models for enabled features are downloaded at daemon startup into `$PASEO_HOME/models/local-speech`. Downloads happen only for missing files. **Settings > Voice** lists every local model with its size and languages, and lets you download or delete each one.

### Local STT models and language support

**Settings > Voice** lists every local STT model with the languages it supports. The default, `parakeet-tdt-0.6b-v2-int8`, is English-only. For other languages, pick a multilingual model such as `parakeet-tdt-0.6b-v3-int8` (25 European languages) or `whisper-base` (99 languages). The `language` field is passed to STT sessions for both providers. Local recognizers currently detect the spoken language themselves; setting `language` does not expand a model’s supported languages.

```json
{
  "version": 1,
  "features": {
    "dictation": {
      "stt": { "provider": "local", "model": "parakeet-tdt-0.6b-v2-int8" }
    },
    "voiceMode": {
      "stt": { "provider": "local", "model": "parakeet-tdt-0.6b-v2-int8" },
      "tts": { "provider": "local", "model": "kokoro-en-v0_19", "speakerId": 0 }
    }
  },
  "providers": {
    "local": {
      "modelsDir": "~/.paseo/models/local-speech"
    }
  }
}
```

For multilingual local dictation, set a multilingual model. No `language` field is needed:

```json
{
  "version": 1,
  "features": {
    "dictation": {
      "stt": { "provider": "local", "model": "parakeet-tdt-0.6b-v3-int8" }
    }
  }
}
```

For either STT provider, set `features.dictation.stt.language` for dictation and `features.voiceMode.stt.language` for voice mode. Leave the dictation language unset for automatic detection. If voice language is omitted, Paseo uses the dictation language before falling back to `en`.

## Voice agent

When you turn voice mode on, a separate voice agent answers you while the session agent, the one
whose chat you are in, does the work. You never wait for the session's turn to end:

- The voice agent forwards requests and corrections to the session agent. You see them in its chat.
- You keep talking while the session works; nothing waits on it. When the session finishes or
  fails, the result waits in the voice agent's inbox. At the next quiet moment it says what came
  back in a line and asks if you want it now. Say "yes", "later" or ask about it any time. To hear
  something the moment it's done, say so when you ask ("tell me as soon as it's done").
- The Voice tab shows the conversation as it happens: what you said (and what you are saying), its
  replies, what it sent the session and what came back. Open it from the Command Center ("Open
  voice transcript") or with `/voice` in the session's composer. Links, paths, commands and
  results it would rather you read land there as cards, each linked to its session. The
  conversation is kept on the daemon host for 30 days, under
  `~/.paseo/voice-journal/conversations/`.
- With a voice that takes delivery tags (a voxswap model that advertises `direction` caps, such as
  Higgs Audio v3's `<|emotion:happy|>`), the voice agent directs its own delivery, sparingly.
  The tags reach only the voice; captions, the Voice tab and everything else show the words.
  Voices without tags ignore them. Tune it in the "Voice direction" section of
  `~/.paseo/voice/agent-home/preferences.md`, or just say so ("more expressive", "no sound
  effects"): `Delivery tags`, `Sound effects` and `Avoid` there are enforced.
- Permission requests and questions from the session come at once, since the session waits on
  your answer. Beyond that it says nothing unless you ask ("how's it going?", "what exactly did
  it change?").
- It reads permission requests and questions to you and passes on your spoken answer.
- It keeps speech short. Anything you need to read exactly, such as paths, commands, diffs or
  logs, it puts on screen as a "Voice" card in the session's chat. The session agent never sees
  these cards.
- Saying "stop" stops the session's turn. Turning voice mode off leaves the session running.
- Talking over it lowers its voice at once instead of cutting it off. "Mm-hm" or "okay" lets it
  carry on. Words, including "no", "wait" or "stop", take the turn, and it knows how much you
  heard. A "yes" right after it asks something counts as your answer.
- Updates from the session wait while you are talking, then arrive together.
- The composer stays usable. Typed messages, images and attachments go straight to the session
  agent as usual, and the voice agent is told what you typed.
- If you spoke for a moment and it heard no words, it says "Sorry, I didn't catch that."
- It keeps its own notes across sessions in `~/.paseo/voice/agent-home/` (private to you):
  `preferences.md` for how you want it to talk, and memory notes. Tell it "shorter" or "don't read
  paths" and it updates them; the change applies from your next sentence. You can edit the files
  too; earlier versions are kept in `.history/`.
- If it answers a request itself that only the session can handle, a quick check (Haiku) points
  that out to it, and it decides whether to pass the request on. Turn the check off with
  `"delegationCheck": false` under `features.voiceMode.agent`.

The voice agent is internal: it has no chat of its own and starts fresh each time voice mode turns
on. Configure it under `features.voiceMode.agent`; these are the defaults:

```json
{
  "version": 1,
  "features": {
    "voiceMode": {
      "agent": {
        "enabled": true,
        "provider": "claude",
        "thinking": "low",
        "progressUpdateSeconds": 0
      }
    }
  }
}
```

Without a `model`, the voice agent runs Paseo's default Claude model; set one (`"model": "claude-haiku-5-5"`)
to pick another. `thinking` is the provider's thinking option ID. `progressUpdateSeconds` above 0 adds a spoken
progress line at most that often while the session works. Set `enabled: false` to have the
session agent speak for itself, as before. Clients that predate the voice agent, and hosts where it
fails to start, also get that mode.

Haiku 5.5 at `low` is the faster choice: on this laptop it speaks first in about 1 s, against
about 2.5 s for Opus 5.5 `low`. `provider` can also be a [custom provider](/docs/custom-providers)
that extends `claude`, such as a local model behind llama.cpp's Anthropic-compatible API
(`ANTHROPIC_BASE_URL`). If the model replies in plain text instead of calling `speak`, the reply
is spoken anyway. A local model isn't recommended as the voice agent: it has to pass on what you
meant to the session agent, and that needs a strong model.

### End of turn

A turn ends after 1 s of silence. With a streaming STT that sends end-of-turn signals, you can opt
in to ending it sooner: an audio model (SAVA) and a text model (Namo) both have to agree, and you
have to have been quiet for 600 ms. If you carry on within 1.5 s, before the voice agent has said
anything, your words join the same request. It is off by default. While off it still logs, per
turn, when it would have ended the turn (`voice_turn.decider` in the daemon log), so you can see
how it would behave before turning it on. Turn it on and tune it under
`features.voiceMode.turnDecider`:

```json
{
  "version": 1,
  "features": {
    "voiceMode": {
      "turnDecider": {
        "enabled": true,
        "audioThreshold": 0.95,
        "textThreshold": 0.95,
        "minQuietMs": 600,
        "resumeMergeSeconds": 1.5,
        "bargeInCancelSeconds": 2
      }
    }
  }
}
```

Lower thresholds or a shorter `minQuietMs` end turns sooner and cut you off more often. `bargeInCancelSeconds` is how long you can talk over the voice agent before it stops its reply
and its turn (it ducks at once either way). Its own voice heard back through the speaker is
recognised and ignored.

## OpenAI Voice Option

Set `provider` to `openai` and enter credentials at each use site that needs them.
Dictation, listening and speaking each own their key, base URL and model:

```json
{
  "version": 1,
  "features": {
    "dictation": {
      "stt": { "provider": "openai", "apiKey": "sk-...", "model": "gpt-4o-mini-transcribe" }
    },
    "voiceMode": {
      "enabled": true,
      "stt": {
        "provider": "openai",
        "apiKey": "sk-...",
        "baseUrl": "https://api.openai.com/v1",
        "model": "gpt-4o-transcribe",
        "language": "en"
      },
      "tts": { "provider": "openai", "apiKey": "sk-...", "model": "tts-1", "voice": "alloy" }
    }
  }
}
```

| Provider | Speech-to-text fields                                           | Text-to-speech fields                 |
| -------- | --------------------------------------------------------------- | ------------------------------------- |
| `local`  | `model`, `language`                                             | `model`, `speakerId`, `speed`         |
| `openai` | `apiKey`, `baseUrl`, `model`, `language`, `confidenceThreshold` | `apiKey`, `baseUrl`, `model`, `voice` |

Fields other than `provider` are optional. Omit `model` to use the provider's default.
OpenAI model and voice names accept custom IDs from compatible servers. Keys saved
on the host are write-only in the app.

A saved `apiKey` or `baseUrl` wins over env settings. Without a saved value, STT
uses `OPENAI_STT_API_KEY` / `OPENAI_STT_BASE_URL`, TTS uses
`OPENAI_TTS_API_KEY` / `OPENAI_TTS_BASE_URL`, and both fall back to
`OPENAI_API_KEY` / `OPENAI_BASE_URL`. These settings affect Paseo speech traffic.

Existing `providers.openai` settings load automatically into OpenAI use sites that
lack inline values. Endpoint settings take precedence over the old shared settings.
The next save writes the inline shape. A legacy key without an OpenAI site to
receive it is dropped with a warning; enter a key when you later select OpenAI.

Paseo uses these paths under the configured OpenAI base URL:

- dictation STT: `/v1/audio/transcriptions`
- voice mode STT: `/v1/audio/transcriptions`
- voice mode TTS: `/v1/audio/speech`

## Environment Variables

Provider, enablement, model, language, voice and tuning env vars override config.
Keys and base URLs follow the fallback rule above.

- `PASEO_DICTATION_ENABLED`, `PASEO_VOICE_MODE_ENABLED`, feature enablement
- `STT_MODEL`, model override for both OpenAI STT sites
- `STT_CONFIDENCE_THRESHOLD`, confidence threshold for both OpenAI STT sites
- `TTS_MODEL`, `TTS_VOICE`, OpenAI speaking model and voice

- `PASEO_DICTATION_STT_PROVIDER`, `PASEO_VOICE_STT_PROVIDER`, `PASEO_VOICE_TTS_PROVIDER`, speech provider selection (`local` or `openai`)
- `OPENAI_STT_API_KEY`, `OPENAI_STT_BASE_URL`, OpenAI speech-to-text endpoint (dictation + voice mode STT)
- `OPENAI_TTS_API_KEY`, `OPENAI_TTS_BASE_URL`, OpenAI text-to-speech endpoint (voice mode TTS)
- `PASEO_LOCAL_MODELS_DIR`, local model storage directory
- `PASEO_DICTATION_LOCAL_STT_MODEL`, local dictation STT model ID
- `PASEO_VOICE_LOCAL_STT_MODEL`, `PASEO_VOICE_LOCAL_TTS_MODEL`, local voice STT/TTS model IDs
- `PASEO_DICTATION_LANGUAGE`, dictation STT language
- `PASEO_DICTATION_TRANSCRIPTION_PROMPT`, dictation prompt. Set it to an empty string to omit `prompt` for OpenAI-compatible endpoints that do not accept it.
- `PASEO_VOICE_LANGUAGE`, voice mode STT language; falls back to `PASEO_DICTATION_LANGUAGE` when unset
- `PASEO_VOICE_LOCAL_TTS_SPEAKER_ID`, `PASEO_VOICE_LOCAL_TTS_SPEED`, optional local voice TTS tuning

## Operational Notes

Voice mode can launch and control agents. Treat voice prompts with the same care as direct agent instructions, especially when specifying working directories or destructive operations.

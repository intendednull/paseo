---
title: 语音
description: Paseo 的语音架构、本地优先的模型执行以及 Provider 配置。
nav: 语音
---

# 语音 {#voice}

Paseo 对语音提供一流的支持，可用于口述输入，以及与编程环境进行语音模式对话。

## 设计理念 {#philosophy}

语音以本地优先。你可以完全在设备上运行语音功能，也可以为语音功能选择 OpenAI。对于语音推理和编排，Paseo 复用你机器上已安装并完成认证的 Agent Provider。

这让凭据和执行都留在你的环境中，也避免了引入一套独立的、只能在云端运行的语音系统。

## 架构 {#architecture}

- 语音输入输出：每个功能各自的 STT 和 TTS Provider（`local` 或 `openai`）
- 本地语音运行时：默认在 CPU 上执行的 ONNX 模型
- 语音 Agent：一个隐藏 Agent 使用你配置的 Provider 与你对话，而你开启语音模式的 Agent 继续工作（[语音 Agent](#voice-agent)）
- 工具路径：用于语音工具和 Agent 控制的 MCP stdio 桥

## 本地语音 {#local-speech}

本地语音默认使用模型 ID `parakeet-tdt-0.6b-v2-int8`（STT）和 `kokoro-en-v0_19`（TTS，speaker 0 / voice 00）。

缺失的模型会在 daemon 启动时下载到 `$PASEO_HOME/models/local-speech`。只会下载缺失的文件。

### 本地 STT 模型与语言支持 {#local-stt-models-and-language-support}

| 模型 ID                     | 语言                                                                                                                                                                                                                                                                  |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `parakeet-tdt-0.6b-v2-int8` | 仅英语（默认）。包含标点和大小写。                                                                                                                                                                                                                                    |
| `parakeet-tdt-0.6b-v3-int8` | 25 种欧洲语言，自动检测：保加利亚语、克罗地亚语、捷克语、丹麦语、荷兰语、英语、爱沙尼亚语、芬兰语、法语、德语、希腊语、匈牙利语、意大利语、拉脱维亚语、立陶宛语、马耳他语、波兰语、葡萄牙语、罗马尼亚语、俄语、斯洛伐克语、斯洛文尼亚语、西班牙语、瑞典语、乌克兰语。 |

**要使用英语以外的语言，请把本地 STT 模型切换为 `parakeet-tdt-0.6b-v3-int8`。** v3 会自动检测说话的语言，没有针对单个语言的设置。下面的 `language` 字段**不会**影响本地 Parakeet 模型（v2 仅支持英语，v3 自动检测）；它只适用于 OpenAI STT Provider。

```json
{
  "version": 1,
  "features": {
    "dictation": {
      "stt": { "provider": "local", "model": "parakeet-tdt-0.6b-v2-int8", "language": "en" }
    },
    "voiceMode": {
      "stt": { "provider": "local", "model": "parakeet-tdt-0.6b-v2-int8", "language": "en" },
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

对于多语言的本地口述，请把模型设置为 v3。它会自动检测语言，因此不需要 `language` 字段：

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

`language` 字段只适用于 OpenAI STT Provider：口述使用 `features.dictation.stt.language`，语音模式使用 `features.voiceMode.stt.language`。如果省略语音语言，Paseo 会先使用口述语言，再退回到 `en`。它对本地 Parakeet 模型没有任何作用。

## 语音 Agent {#voice-agent}

开启语音模式后，由一个单独的语音 Agent 回答你，而会话 Agent（也就是你所在聊天的 Agent）负责实际工作。你无需等待会话的回合结束：

- 语音 Agent 把请求和更正转交给会话 Agent，你可以在它的聊天中看到。
- 会话工作时你可以继续和它聊，不必等待。会话完成或失败时，结果先放进语音 Agent 的收件箱；等对话安静下来，它会用一句话告诉你有什么结果，并问你现在要不要听。你可以说“要”“等会儿”，或随时问起。想在完成时立刻知道，提出请求时就说（“一做完就告诉我”）。
- Voice 标签页实时显示对话：你说了什么（以及正在说的话）、它的回复、它发给会话的内容和会话的回复。可以在命令中心（“Open voice transcript”）或在会话输入框中用 `/voice` 打开。它认为你更适合阅读的链接、路径、命令和结果会以卡片形式出现在这里，并附带来源会话的链接。对话在守护进程所在主机上保存 30 天，位于 `~/.paseo/voice-journal/conversations/`。
- 如果语音支持语气标签（声明了 `direction` 能力的 voxswap 模型，例如 Higgs Audio v3 的 `<|emotion:happy|>`），语音 Agent 会少量地自行指导语气。标签只发给语音模型；字幕、Voice 标签页及其他地方只显示文字。不支持标签的语音会忽略它们。可以在 `~/.paseo/voice/agent-home/preferences.md` 的 “Voice direction” 部分调整，也可以直接说（“更有表现力一点”“不要音效”）：其中的 `Delivery tags`、`Sound effects` 和 `Avoid` 会被强制执行。
- 会话的权限请求和问题会立刻告诉你，因为会话在等你的回答。除此之外，除非你主动问（“进展如何？”“具体改了什么？”），它不会多说。
- 它把权限请求和问题读给你听，并转达你的口头回答。
- 它说话简短。需要逐字查看的内容（路径、命令、diff、日志）会以 “Voice” 卡片的形式显示在会话聊天中。会话 Agent 看不到这些卡片。
- 说“停止”会停止会话的当前回合。关闭语音模式不会停止会话。
- 你插话时，它会立即压低音量而不是停下。说“嗯”或“好的”，它会继续说；说出实际内容（包括“不”“等等”“停”）就轮到你说话，它也知道你听到了哪里。它刚问完问题时你说“是”，算作你的回答。
- 你说话时，会话的更新会先等一等，然后一起送达。
- 输入框仍可使用。输入的消息、图片和附件照常直接发给会话 Agent，语音 Agent 也会知道你输入了什么。
- 如果你说了一会儿但它没听到任何词，它会说“Sorry, I didn't catch that.”（抱歉，我没听清）。
- 它在 `~/.paseo/voice/agent-home/`（仅你可访问）中跨会话保存自己的笔记：`preferences.md` 记录你希望它如何说话，另有记忆笔记。告诉它“简短一点”或“不要念路径”，它会更新这些笔记，从你的下一句话起生效。你也可以手动编辑这些文件，旧版本保存在 `.history/` 中。
- 如果它自己回答了只有会话能处理的请求，一个快速检查（Haiku）会向它指出，由它决定是否转交。在 `features.voiceMode.agent` 下设置 `"delegationCheck": false` 可关闭此检查。

语音 Agent 是内部 Agent：它没有自己的聊天，每次开启语音模式都会重新开始。在 `features.voiceMode.agent` 下配置；以下是默认值：

```json
{
  "version": 1,
  "features": {
    "voiceMode": {
      "agent": {
        "enabled": true,
        "provider": "claude",
        "model": "claude-opus-5-5",
        "thinking": "low",
        "progressUpdateSeconds": 0
      }
    }
  }
}
```

`thinking` 是 Provider 的思考选项 ID。`progressUpdateSeconds` 大于 0 时，会话工作期间最多每隔这么多秒播报一次进展。设置 `enabled: false` 则由会话 Agent 自己说话，与以前相同。早于语音 Agent 的客户端，以及语音 Agent 启动失败的主机，也使用这种模式。

Haiku 5.5 `low` 更快：在这台笔记本上约 1 秒开口，Opus 5.5 `low` 约 2.5 秒。`provider` 也可以是继承 `claude` 的[自定义 Provider](/docs/custom-providers)，例如通过 llama.cpp 的 Anthropic 兼容 API（`ANTHROPIC_BASE_URL`）运行的本地模型。如果模型用普通文本回复而不调用 `speak`，回复仍会被读出来。不建议用本地模型做语音 Agent：它要把你的意图准确转达给会话 Agent，这需要足够强的模型。

### 轮次结束

静音 1 秒后轮次结束。如果流式 STT 提供轮次结束信号，你可以选择让轮次更早结束：音频模型（SAVA）和文本模型（Namo）都要同意，并且你已经安静了 600 毫秒。如果你在 1.5 秒内、语音 Agent 还没开口时接着说，你的话会并入同一个请求。此功能默认关闭。关闭时它仍会在每个轮次记录它本会在何时结束轮次（守护进程日志中的 `voice_turn.decider`），方便你在开启前了解它的表现。在 `features.voiceMode.turnDecider` 下开启并调整：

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

阈值越低、`minQuietMs` 越短，轮次结束得越早，你被打断的次数也越多。`bargeInCancelSeconds` 是你压过语音 Agent 说话多久后，它会停止回复并结束它的轮次（无论如何它都会立即压低音量）。从扬声器传回的它自己的声音会被识别并忽略。

## OpenAI 语音选项 {#openai-voice-option}

把 Provider 字段设置为 `openai` 并提供 OpenAI 凭据，即可把口述、语音 STT 和语音 TTS 切换到 OpenAI。

```json
{
  "version": 1,
  "features": {
    "dictation": { "stt": { "provider": "openai" } },
    "voiceMode": {
      "stt": { "provider": "openai" },
      "tts": { "provider": "openai" }
    }
  },
  "providers": {
    "openai": {
      "stt": {
        "apiKey": "...",
        "baseUrl": "https://api.openai.com/v1"
      },
      "tts": {
        "apiKey": "...",
        "baseUrl": "https://api.openai.com/v1"
      }
    }
  }
}
```

`providers.openai.stt` 用于口述和语音模式的语音转文字，`providers.openai.tts` 用于语音模式的文字转语音。由于两者独立解析，你可以把 STT 和 TTS 指向不同的端点。未设置时，各自先退回到 `providers.openai.apiKey`/`baseUrl`，再退回到 `OPENAI_API_KEY`/`OPENAI_BASE_URL`。这些设置只配置 Paseo 的 OpenAI 语音流量，不会改变 Codex 或其他基于 OpenAI 的工具。

Paseo 在配置的 OpenAI base URL 下使用以下路径：

- 口述 STT：`/v1/audio/transcriptions`
- 语音模式 STT：`/v1/audio/transcriptions`
- 语音模式 TTS：`/v1/audio/speech`

## 环境变量 {#environment-variables}

- `PASEO_DICTATION_STT_PROVIDER`、`PASEO_VOICE_STT_PROVIDER`、`PASEO_VOICE_TTS_PROVIDER`：选择语音 Provider（`local` 或 `openai`）
- `OPENAI_STT_API_KEY`、`OPENAI_STT_BASE_URL`：OpenAI 语音转文字端点（口述 + 语音模式 STT）
- `OPENAI_TTS_API_KEY`、`OPENAI_TTS_BASE_URL`：OpenAI 文字转语音端点（语音模式 TTS）
- `PASEO_LOCAL_MODELS_DIR`：本地模型存储目录
- `PASEO_DICTATION_LOCAL_STT_MODEL`：本地口述 STT 模型 ID
- `PASEO_VOICE_LOCAL_STT_MODEL`、`PASEO_VOICE_LOCAL_TTS_MODEL`：本地语音 STT/TTS 模型 ID
- `PASEO_DICTATION_LANGUAGE`：口述 STT 语言（仅限 OpenAI STT；本地 Parakeet 会忽略）
- `PASEO_VOICE_LANGUAGE`：语音模式 STT 语言；未设置时退回到 `PASEO_DICTATION_LANGUAGE`（仅限 OpenAI STT；本地 Parakeet 会忽略）
- `PASEO_VOICE_LOCAL_TTS_SPEAKER_ID`、`PASEO_VOICE_LOCAL_TTS_SPEED`：可选的本地语音 TTS 调优

## 使用须知 {#operational-notes}

语音模式可以启动和控制 Agent。请像对待直接的 Agent 指令一样谨慎对待语音提示词，尤其是在指定工作目录或执行破坏性操作时。

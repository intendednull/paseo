import type pino from "pino";
import type { VoiceCapabilities, VoiceTtsModel } from "@getpaseo/protocol/speech/rpc-schemas";

import type {
  SpeechToTextProvider,
  TextToSpeechProvider,
  TtsModelInfo,
} from "../../speech/speech-provider.js";
import type { TurnDetectionProvider } from "../../speech/turn-detection-provider.js";

/** How long a probed STT declaration is reused: opening a stream to read it costs a socket. */
const STT_PROBE_TTL_MS = 60_000;
const STT_PROBE_TIMEOUT_MS = 5_000;

type SttSignals = NonNullable<VoiceCapabilities["stt"]>["signals"];

let sttProbe: { at: number; provider: SpeechToTextProvider; signals: SttSignals | null } | null =
  null;

/**
 * What the host's voice providers declare, so a client shows only the settings that apply
 * (voice-stack-capabilities.md): the TTS provider's speech models, the realtime STT stream's
 * side models (from its `session.created`), and whether the turn detector reports onset lengths.
 */
export async function readVoiceCapabilities(params: {
  tts: TextToSpeechProvider | null;
  stt: SpeechToTextProvider | null;
  turnDetection: TurnDetectionProvider | null;
  logger: pino.Logger;
}): Promise<VoiceCapabilities> {
  const [models, signals] = await Promise.all([
    params.tts?.listModels?.().catch(() => null) ?? Promise.resolve(null),
    params.stt ? probeSttSignals(params.stt, params.logger) : Promise.resolve(null),
  ]);
  return {
    tts: models ? { models: models.map(toWireModel) } : null,
    stt: signals ? { signals } : null,
    shortSpeech: params.turnDetection?.reportsOnsetDuration === true,
  };
}

/** A plain object for the wire schema (a passthrough object, so an index signature). */
function toWireModel(model: TtsModelInfo): VoiceTtsModel {
  const wire: VoiceTtsModel = {
    id: model.id,
    direction: model.direction,
    instructions: model.instructions,
  };
  if (model.defaultVoice !== undefined) wire.defaultVoice = model.defaultVoice;
  return wire;
}

/** Open a stream, read the side models it declares, close it. Null: it declares none. */
async function probeSttSignals(
  provider: SpeechToTextProvider,
  logger: pino.Logger,
): Promise<SttSignals | null> {
  const cached = sttProbe;
  if (cached && cached.provider === provider && Date.now() - cached.at < STT_PROBE_TTL_MS)
    return cached.signals;
  const session = provider.createSession({ logger: logger.child({ component: "stt-probe" }) });
  let signals: SttSignals | null = null;
  try {
    await Promise.race([
      session.connect(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("STT probe timed out")), STT_PROBE_TIMEOUT_MS),
      ),
    ]);
    const declared = session.signals;
    if (declared && Object.keys(declared).length > 0) {
      signals = {
        turn: declared.turn !== undefined,
        speaker: declared.speaker !== undefined,
        tone: declared.tone !== undefined,
      };
    }
  } catch (error) {
    logger.debug({ err: error }, "voice_capabilities.stt_probe_failed");
  } finally {
    try {
      session.close();
    } catch {
      // a probe that never opened has nothing to close
    }
  }
  sttProbe = { at: Date.now(), provider, signals };
  return signals;
}

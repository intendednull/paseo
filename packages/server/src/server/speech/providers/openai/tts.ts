import type pino from "pino";
import { OpenAI } from "openai";
import { PassThrough, Readable } from "node:stream";
import { parsePcmRateFromFormat } from "../../audio.js";
import type { SpeechStreamResult, TextToSpeechProvider } from "../../speech-provider.js";
import { parseDirectionCaps, type DirectionCaps } from "../../direction-caps.js";

/** voxswap's caps change only with its config; re-read them at most this often. */
const DIRECTION_CAPS_TTL_MS = 60_000;
const DIRECTION_CAPS_TIMEOUT_MS = 2_000;

export type { SpeechStreamResult };

function resolveResponseFormat(
  requestedFormat: string,
  contentType: string | null | undefined,
): string {
  if (requestedFormat === "pcm" && contentType) {
    const sampleRate = parsePcmRateFromFormat(contentType);
    if (sampleRate !== null) {
      return `pcm;rate=${sampleRate}`;
    }
  }
  return requestedFormat;
}

export interface TTSConfig {
  apiKey: string;
  baseUrl?: string;
  model?: "tts-1" | "tts-1-hd" | (string & {});
  voice?: "alloy" | "echo" | "fable" | "onyx" | "nova" | "shimmer" | (string & {});
  responseFormat?: "mp3" | "opus" | "aac" | "flac" | "wav" | "pcm";
}

export class OpenAITTS implements TextToSpeechProvider {
  private readonly openaiClient: OpenAI;
  private readonly config: TTSConfig;
  private readonly logger: pino.Logger;

  constructor(ttsConfig: TTSConfig, parentLogger: pino.Logger) {
    this.config = {
      model: "tts-1",
      voice: "alloy",
      responseFormat: "pcm",
      ...ttsConfig,
    };
    this.logger = parentLogger.child({
      module: "agent",
      provider: "openai",
      component: "tts",
    });
    this.openaiClient = new OpenAI({
      apiKey: ttsConfig.apiKey,
      ...(ttsConfig.baseUrl ? { baseURL: ttsConfig.baseUrl } : {}),
    });

    this.logger.info(
      {
        voice: this.config.voice,
        model: this.config.model,
        format: this.config.responseFormat,
      },
      "TTS (OpenAI) initialized",
    );
  }

  public getConfig(): TTSConfig {
    return this.config;
  }

  private directionCache: { at: number; caps: DirectionCaps | null } | null = null;

  /**
   * The model's direction caps from `<baseUrl>/models` (voxswap adds `direction` to a model that
   * takes inline delivery tags). OpenAI itself and any failure mean none.
   */
  public async directionCaps(): Promise<DirectionCaps | null> {
    const cached = this.directionCache;
    if (cached && Date.now() - cached.at < DIRECTION_CAPS_TTL_MS) return cached.caps;
    let caps: DirectionCaps | null = null;
    if (this.config.baseUrl) {
      try {
        const response = await fetch(`${this.config.baseUrl.replace(/\/+$/, "")}/models`, {
          headers: { Authorization: `Bearer ${this.config.apiKey}` },
          signal: AbortSignal.timeout(DIRECTION_CAPS_TIMEOUT_MS),
        });
        if (response.ok) {
          const body = (await response.json()) as { data?: Array<Record<string, unknown>> };
          const entry = body.data?.find((model) => model.id === this.config.model);
          caps = parseDirectionCaps(entry?.direction);
        }
      } catch (error) {
        this.logger.debug({ err: error }, "TTS direction caps unavailable");
      }
    }
    this.directionCache = { at: Date.now(), caps };
    return caps;
  }

  public async synthesizeSpeech(
    text: string,
    options?: { instructions?: string },
  ): Promise<SpeechStreamResult> {
    if (!text || text.trim().length === 0) {
      throw new Error("Cannot synthesize empty text");
    }

    const startTime = Date.now();

    try {
      this.logger.debug(
        { textLength: text.length, preview: text.substring(0, 50) },
        "Synthesizing speech",
      );

      // Aborted when the consumer closes the stream early (a barge-in): the provider stops
      // generating only when the request goes away, and until then later speech waits behind it.
      const request = new AbortController();
      const response = await this.openaiClient.audio.speech.create(
        {
          model: this.config.model!,
          voice: this.config.voice!,
          input: text,
          response_format: this.config.responseFormat as
            | "mp3"
            | "opus"
            | "aac"
            | "flac"
            | "wav"
            | "pcm",
          ...(options?.instructions ? { instructions: options.instructions } : {}),
        },
        { signal: request.signal },
      );

      // Stream the body as the provider generates it. Read it eagerly into a PassThrough so a
      // prefetched response that waits behind an earlier one is buffered here, not left
      // unread (fetch could collect and cancel an unread body).
      const audioStream = new PassThrough({ highWaterMark: 64 * 1024 * 1024 });
      audioStream.once("close", () => {
        if (!audioStream.writableFinished) request.abort();
      });
      const body = response.body;
      if (!body) {
        audioStream.end(Buffer.from(await response.arrayBuffer()));
      } else {
        void (async () => {
          try {
            for await (const chunk of Readable.fromWeb(body as never)) {
              if (audioStream.destroyed) return;
              audioStream.write(chunk);
            }
            audioStream.end();
          } catch (error) {
            if (audioStream.destroyed) return;
            audioStream.destroy(error instanceof Error ? error : new Error(String(error)));
          }
        })();
      }

      const requestedFormat = this.config.responseFormat || "mp3";
      const contentType = response.headers?.get("content-type");
      const format = resolveResponseFormat(requestedFormat, contentType);

      const duration = Date.now() - startTime;
      this.logger.debug({ duration, format }, "Speech synthesis stream ready");

      return {
        stream: audioStream,
        format,
      };
    } catch (error) {
      this.logger.error({ err: error }, "Speech synthesis error");
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`TTS synthesis failed: ${message}`, { cause: error });
    }
  }
}

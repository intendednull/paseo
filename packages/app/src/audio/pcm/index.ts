const floatToInt16 = (sample: number): number => {
  const clamped = Math.max(-1, Math.min(1, sample));
  return clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
};

export const resampleToPcm16 = (
  input: Float32Array,
  inputRate: number,
  outputRate: number,
): Int16Array => {
  if (input.length === 0) {
    return new Int16Array(0);
  }
  if (inputRate === outputRate) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      out[i] = floatToInt16(input[i]);
    }
    return out;
  }

  const ratio = inputRate / outputRate;
  const outputLength = Math.max(1, Math.round(input.length / ratio));
  const out = new Int16Array(outputLength);
  for (let i = 0; i < outputLength; i++) {
    const sourceIndex = i * ratio;
    const i0 = Math.floor(sourceIndex);
    const i1 = Math.min(input.length - 1, i0 + 1);
    const frac = sourceIndex - i0;
    const sample = input[i0] * (1 - frac) + input[i1] * frac;
    out[i] = floatToInt16(sample);
  }
  return out;
};

export function parsePcmSampleRate(mimeType: string): number | null {
  const match = /rate=(\d+)/i.exec(mimeType);
  if (!match) {
    return null;
  }
  const rate = Number(match[1]);
  return Number.isFinite(rate) && rate > 0 ? rate : null;
}

function resamplePcm16(pcm: Uint8Array, fromRate: number, toRate: number): Uint8Array {
  if (fromRate === toRate) {
    return pcm;
  }

  const inputSamples = Math.floor(pcm.length / 2);
  const outputSamples = Math.floor((inputSamples * toRate) / fromRate);
  const out = new Uint8Array(outputSamples * 2);
  const ratio = fromRate / toRate;

  const readInt16 = (sampleIndex: number): number => {
    const i = sampleIndex * 2;
    if (i + 1 >= pcm.length) {
      return 0;
    }
    const lo = pcm[i];
    const hi = pcm[i + 1];
    let value = (hi << 8) | lo;
    if (value & 0x8000) {
      value = value - 0x10000;
    }
    return value;
  };

  const writeInt16 = (sampleIndex: number, value: number): void => {
    const clamped = Math.max(-32768, Math.min(32767, Math.round(value)));
    const i = sampleIndex * 2;
    out[i] = clamped & 0xff;
    out[i + 1] = (clamped >> 8) & 0xff;
  };

  for (let i = 0; i < outputSamples; i++) {
    const srcPos = i * ratio;
    const i0 = Math.floor(srcPos);
    const frac = srcPos - i0;
    const s0 = readInt16(i0);
    const s1 = readInt16(Math.min(inputSamples - 1, i0 + 1));
    writeInt16(i, s0 + (s1 - s0) * frac);
  }

  return out;
}

/** Scale 16-bit little-endian PCM by `gain`; returns the input itself at unity gain. */
export function scalePcm16(pcm: Uint8Array, gain: number): Uint8Array {
  if (gain === 1) return pcm;
  const out = new Uint8Array(pcm.length - (pcm.length % 2));
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const outView = new DataView(out.buffer);
  for (let i = 0; i + 1 < pcm.length; i += 2) {
    outView.setInt16(i, Math.round(view.getInt16(i, true) * gain), true);
  }
  return out;
}

interface PcmOutput {
  resumePlayback(): void;
  playPCMData(bytes: Uint8Array): void;
  stopPlayback(): void;
}

/** Audio handed to the native player at a time: a duck reaches what plays within this long. */
const PIECE_SECONDS = 0.5;
/** How far ahead of the playhead the next piece goes in, so playback stays gapless. */
const HANDOFF_LEAD_SECONDS = 0.3;

/**
 * Keep voice output on the native communication engine and its echo reference.
 *
 * A chunk goes to the native player in 0.5 s pieces, each a little before the last runs out, and
 * each scaled by `gain()` as it is handed over. A duck (barge-in) then takes effect within about
 * 0.8 s; when a whole chunk went at once (up to 4 s), it only reached the next chunk. The native
 * module has no volume control.
 */
export function playPcm16(
  bytes: Uint8Array,
  mimeType: string,
  signal: AbortSignal,
  output: PcmOutput,
  gain: number | (() => number) = 1,
): Promise<number> {
  if (signal.aborted) return Promise.reject(new Error("Playback stopped"));
  const pcm = resamplePcm16(bytes, parsePcmSampleRate(mimeType) ?? 24000, 16000);
  const duration = pcm.length / 2 / 16000;
  const gainNow = typeof gain === "function" ? gain : () => gain;
  const pieceBytes = Math.round(PIECE_SECONDS * 16000) * 2;
  return new Promise((resolve, reject) => {
    const timers: ReturnType<typeof setTimeout>[] = [];
    const clear = () => {
      for (const timer of timers) clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    };
    const abort = () => {
      clear();
      output.stopPlayback();
      reject(new Error("Playback stopped"));
    };
    signal.addEventListener("abort", abort, { once: true });
    const handOff = (offset: number) => {
      output.playPCMData(scalePcm16(pcm.subarray(offset, offset + pieceBytes), gainNow()));
    };
    try {
      output.resumePlayback();
      handOff(0);
      for (let offset = pieceBytes; offset < pcm.length; offset += pieceBytes) {
        const at = offset / 2 / 16000 - HANDOFF_LEAD_SECONDS;
        timers.push(setTimeout(() => handOff(offset), Math.max(0, at * 1000)));
      }
      timers.push(
        setTimeout(() => {
          clear();
          resolve(duration);
        }, duration * 1000),
      );
    } catch (error) {
      clear();
      reject(error);
    }
  });
}

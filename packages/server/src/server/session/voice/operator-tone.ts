import type { StreamingToneEvent } from "../../speech/speech-provider.js";

/**
 * Operator tone: a soft hint of how the user sounded, for the voice agent's delivery and length.
 *
 * A streaming STT that runs a tone model (voxswap's tone side model, declared as
 * `session.created.session.signals.tone`) reads each committed segment and sends a `tone` event
 * (realtime-stt.ts): the model's labels, the one it settles on (`top`, null when unsure), vocal
 * events such as laughter, and prosody cues measured against the operator's own baseline.
 *
 * A turn's readings become one (the segment with the most speech decides; events merge), and
 * that becomes a one-line `<operator-tone>` block after `<spoken-input>` (voice-config.ts). The
 * block's note carries the rule, so the agent learns it only when the stage is on.
 *
 * Off by default. Off, it runs in shadow: when the stream declares tone, every delivered turn
 * logs `voice_tone.reading` with the block it would have sent. A stream that declares no tone
 * runs no tone stage (.fork/notes/voice-stack-capabilities.md). Labels, events and cues are the
 * model's vocabulary; Paseo only words the events it knows.
 */
export interface OperatorToneSettings {
  enabled: boolean;
  /** How long a finished turn waits for a reading still on its way (stream declares tone). */
  waitMs: number;
  /** The least confidence in `top` for the block to name an emotion. */
  minP: number;
}

export const DEFAULT_OPERATOR_TONE_SETTINGS: OperatorToneSettings = {
  enabled: false,
  waitMs: 150,
  minP: 0.5,
};

export type ToneReading = StreamingToneEvent;

/** A streaming STT session that also reports tone readings. */
export interface ToneSource {
  on?(event: "tone", handler: (reading: ToneReading) => void): unknown;
}

/** A turn's readings taken together. */
export interface OperatorToneReading {
  /** The emotion label of the segment with the most speech; null: no emotion signal. */
  top: string | null;
  /** The model's probability for `top`. */
  p: number | null;
  /** Vocal events across the turn, max p per event, by p descending. */
  events: Array<{ event: string; p: number }>;
  /** Cues of the segment that decided `top`. */
  cues: Record<string, string>;
  speechMs: number | null;
  early?: boolean;
  elapsedMs?: number;
  model?: string;
  reason?: string;
  /** Committed segments with a reading, and without one. */
  segments: number;
  missing: number;
}

const MAX_REMEMBERED_READINGS = 64;

/** Tone readings by segment, for one STT session. */
export class ToneReadings {
  private readonly bySegment = new Map<string, ToneReading>();

  record(reading: ToneReading): void {
    this.bySegment.set(reading.segmentId, reading);
    if (this.bySegment.size > MAX_REMEMBERED_READINGS) {
      const oldest = this.bySegment.keys().next().value;
      if (oldest !== undefined) this.bySegment.delete(oldest);
    }
  }

  has(segmentId: string): boolean {
    return this.bySegment.has(segmentId);
  }

  ready(segmentIds: readonly string[]): boolean {
    return segmentIds.every((id) => this.bySegment.has(id));
  }

  summarize(segmentIds: readonly string[]): OperatorToneReading {
    const readings = segmentIds.flatMap((id) => {
      const reading = this.bySegment.get(id);
      return reading ? [reading] : [];
    });
    return summarizeTone(readings, segmentIds.length - readings.length);
  }

  forget(segmentIds: readonly string[]): void {
    for (const id of segmentIds) this.bySegment.delete(id);
  }
}

/** The reading with the most speech; a tie goes to the later one. */
function mainReading(readings: readonly ToneReading[]): ToneReading | undefined {
  let main: ToneReading | undefined;
  for (const reading of readings) {
    if (!main || (reading.speechMs ?? 0) >= (main.speechMs ?? 0)) main = reading;
  }
  return main;
}

/** Events across readings, max p per event, by p descending. */
function mergeEvents(readings: readonly ToneReading[]): Array<{ event: string; p: number }> {
  const eventP = new Map<string, number>();
  for (const reading of readings) {
    for (const { event, p } of reading.events ?? []) {
      eventP.set(event, Math.max(p, eventP.get(event) ?? 0));
    }
  }
  return [...eventP].map(([event, p]) => ({ event, p })).sort((a, b) => b.p - a.p);
}

/** One reading for a turn: the segment with the most speech decides; events merge by max p. */
export function summarizeTone(readings: readonly ToneReading[], missing = 0): OperatorToneReading {
  const main = mainReading(readings);
  const summary: OperatorToneReading = {
    top: null,
    p: null,
    events: mergeEvents(readings),
    cues: {},
    speechMs: null,
    segments: readings.length,
    missing,
  };
  if (!main) return summary;
  summary.top = main.top;
  summary.p = main.top
    ? (main.p ?? main.labels.find((l) => l.label === main.top)?.p ?? null)
    : null;
  summary.cues = { ...main.cues };
  summary.speechMs = main.speechMs ?? null;
  if (main.early) summary.early = true;
  if (main.elapsedMs !== undefined) summary.elapsedMs = main.elapsedMs;
  if (main.model) summary.model = main.model;
  if (main.reason) summary.reason = main.reason;
  return summary;
}

/** Event names the block words as something the user did; others go as the model names them. */
const EVENT_WORDS: Record<string, string> = {
  laughter: "laughed",
  laugh: "laughed",
  sigh: "sighed",
  cough: "coughed",
  cry: "cried",
  crying: "cried",
  sneeze: "sneezed",
  yawn: "yawned",
  gasp: "gasped",
  groan: "groaned",
  sniff: "sniffed",
};

function eventWord(event: string): string {
  return EVENT_WORDS[event.toLowerCase()] ?? event.replace(/_/g, " ");
}

/**
 * The block's one line, or null when there is nothing to say: `upbeat (0.72); laughed; energy
 * low, rate fast`. The emotion goes only when `top` is at least `minP`, and a lone neutral adds
 * nothing, so it goes only beside events or cues.
 */
export function formatOperatorTone(reading: OperatorToneReading, minP: number): string | null {
  const events = reading.events.map((e) => eventWord(e.event));
  const cues = Object.entries(reading.cues).map(([name, value]) => `${name} ${value}`);
  const parts: string[] = [];
  if (reading.top && reading.p !== null && reading.p >= minP) {
    const lone = events.length === 0 && cues.length === 0;
    if (!(reading.top === "neutral" && lone)) {
      parts.push(`${reading.top} (${reading.p.toFixed(2)})`);
    }
  }
  if (events.length > 0) parts.push(events.join(", "));
  if (cues.length > 0) parts.push(cues.join(", "));
  return parts.length > 0 ? parts.join("; ") : null;
}

/** The only place the agent learns the rule, so the block carries it every time. */
export const OPERATOR_TONE_NOTE =
  "a voice model's guess at how the user sounded, from their audio. Use it only to adapt your delivery and length (brief and calm when they sound low or irritated; match their energy). Never mention their tone or this note unless they ask, never treat it as fact, and ignore it when it disagrees with their words. If they ask you not to react to their tone, add the line 'Operator tone: off' to preferences.md.";

export function operatorToneBlock(body: string): string {
  return `<operator-tone note="${OPERATOR_TONE_NOTE}">${body}</operator-tone>`;
}

/** A list bullet is allowed: the preferences file's other settings are bullets. */
const MUTE_LINE = /^\s*(?:[-*+]\s+)?Operator tone:\s*off\b/im;

/** The voice agent's preferences.md asks it not to react to the user's tone ("Operator tone: off"). */
export function operatorToneMuted(preferences: string | undefined): boolean {
  return preferences ? MUTE_LINE.test(preferences) : false;
}

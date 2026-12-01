import { v4 as uuidv4 } from "uuid";
import type { VoiceSpeakReceipt } from "../../voice-types.js";

/**
 * How queued speech is ordered (LiveKit study #17). "urgent" (a permission request or question
 * waiting on the user) goes ahead of anything queued that is not urgent. "progress" is replaced
 * by newer progress, never played stale. Everything else plays in order.
 */
export type SpeechPriority = "urgent" | "normal" | "progress";

export interface QueuedUtterance {
  id: string;
  text: string;
  /** When speak queued it (ms since epoch). */
  queuedAt?: number;
  priority?: SpeechPriority;
  /** How to say it (tone), passed to TTS. */
  style?: string;
  /** What the TTS model gets when it differs from `text` (directed speech: delivery tags). */
  ttsText?: string;
}

/** An utterance a cut stopped partway, with the part the client confirmed playing. */
export interface InterruptedUtterance extends QueuedUtterance {
  heard: string;
}

/** What a cut took away from the user: the utterance it stopped, and the ones it dropped. */
export interface SpeechCut {
  interrupted: InterruptedUtterance[];
  unplayed: QueuedUtterance[];
}

interface SpeechQueueDependencies {
  /**
   * Play one utterance; resolves when playback ends or the signal aborts it. `onHeard` gets the
   * prefix of the text the client has played so far, each time it grows.
   */
  play(
    text: string,
    signal: AbortSignal,
    onHeard: (heardPrefix: string) => void,
    style?: string,
    ttsText?: string,
  ): Promise<void>;
  onPlayed?(utterance: QueuedUtterance): void;
  onError(error: unknown, utterance: QueuedUtterance): void;
}

/**
 * Speech in order, decoupled from the speak call that asked for it. A speak call returns at once
 * with its place in the queue, so long text never runs into a tool-call timeout. A cut (barge-in,
 * abort) stops the current utterance, drops the rest, and remembers both so the agent can be told
 * what the user did not hear. A hold (the user is speaking) lets the current cut stand and keeps
 * new speech queued until release.
 */
export class SpeechQueue {
  private readonly pending: QueuedUtterance[] = [];
  private current: QueuedUtterance | null = null;
  private currentHeard = "";
  private controller = new AbortController();
  private draining = false;
  private held = false;
  private closed = false;
  private cut: SpeechCut = { interrupted: [], unplayed: [] };

  constructor(private readonly dependencies: SpeechQueueDependencies) {}

  get isIdle(): boolean {
    return this.current === null && this.pending.length === 0;
  }

  /** The utterance playing now and the prefix of it heard so far, if any. */
  get playing(): InterruptedUtterance | null {
    return this.current ? { ...this.current, heard: this.currentHeard } : null;
  }

  enqueue(
    text: string,
    priority: SpeechPriority = "normal",
    style?: string,
    ttsText?: string,
  ): VoiceSpeakReceipt {
    if (this.closed) throw new Error("Voice output is closed");
    const utterance: QueuedUtterance = {
      id: uuidv4(),
      text,
      queuedAt: Date.now(),
      priority,
      ...(style ? { style } : {}),
      ...(ttsText && ttsText !== text ? { ttsText } : {}),
    };
    if (priority === "progress") {
      // Stale progress is dropped, not played late.
      for (let i = this.pending.length - 1; i >= 0; i -= 1)
        if (this.pending[i]!.priority === "progress") this.pending.splice(i, 1);
    }
    let at = this.pending.length;
    if (priority === "urgent") {
      const firstNotUrgent = this.pending.findIndex((queued) => queued.priority !== "urgent");
      if (firstNotUrgent !== -1) at = firstNotUrgent;
    }
    this.pending.splice(at, 0, utterance);
    const queuedAhead = at + (this.current ? 1 : 0);
    this.drain();
    return { utteranceId: utterance.id, queuedAhead };
  }

  /** Stop what is playing and drop what is queued. Returns everything cut since the last take. */
  stop(): SpeechCut {
    if (this.current) this.cut.interrupted.push({ ...this.current, heard: this.currentHeard });
    this.cut.unplayed.push(...this.pending.splice(0));
    this.current = null;
    this.controller.abort();
    this.controller = new AbortController();
    return { interrupted: [...this.cut.interrupted], unplayed: [...this.cut.unplayed] };
  }

  hold(): void {
    this.held = true;
  }

  release(): void {
    this.held = false;
    this.drain();
  }

  /**
   * A false barge-in: queue again, ahead of anything newer, what the user did not get to hear:
   * the unheard rest of an interrupted utterance, then the ones that never started.
   */
  restoreCut(): void {
    const rests = this.cut.interrupted.splice(0).flatMap((utterance) => {
      const rest = utterance.heard ? unheardRest(utterance) : utterance.text;
      return rest ? [{ id: utterance.id, text: rest }] : [];
    });
    this.pending.unshift(...rests, ...this.cut.unplayed.splice(0));
  }

  /** The cut speech not yet reported to the agent; reporting it clears it. */
  takeCut(): SpeechCut | null {
    const cut = this.cut;
    this.cut = { interrupted: [], unplayed: [] };
    return cut.interrupted.length || cut.unplayed.length ? cut : null;
  }

  close(): void {
    this.closed = true;
    this.pending.splice(0);
    this.current = null;
    this.controller.abort();
  }

  private drain(): void {
    if (this.draining || this.held || this.closed) return;
    this.draining = true;
    void this.run().finally(() => {
      this.draining = false;
      // Speech queued after the loop's last check, or released while it finished.
      if (this.pending.length && !this.held && !this.closed) this.drain();
    });
  }

  private async run(): Promise<void> {
    while (!this.held && !this.closed) {
      const utterance = this.pending.shift();
      if (!utterance) return;
      this.current = utterance;
      this.currentHeard = "";
      const signal = this.controller.signal;
      try {
        await this.dependencies.play(
          utterance.text,
          signal,
          (heardPrefix) => {
            // Held means the user is talking over it: what plays now counts as not heard.
            if (!signal.aborted && this.current === utterance && !this.held)
              this.currentHeard = heardPrefix;
          },
          utterance.style,
          utterance.ttsText,
        );
        if (!signal.aborted) this.dependencies.onPlayed?.(utterance);
      } catch (error) {
        if (!signal.aborted) this.dependencies.onError(error, utterance);
      } finally {
        if (this.current === utterance) this.current = null;
      }
    }
  }
}

const CUT_TEXT_LIMIT = 600;

function clip(text: string): string {
  return text.length > CUT_TEXT_LIMIT ? `${text.slice(0, CUT_TEXT_LIMIT)}…` : text;
}

/** The text after the heard part, when the heard part is a prefix of it (modulo whitespace). */
export function unheardRest(utterance: InterruptedUtterance): string {
  const words = utterance.text.split(/\s+/).filter(Boolean);
  const heardCount = utterance.heard.split(/\s+/).filter(Boolean).length;
  return words.slice(heardCount).join(" ");
}

/**
 * Tells the agent which of its speech the user did not hear, for the next spoken input. Its own
 * history still holds the whole text (the provider owns it), so this is how it learns the cut.
 */
export function describeSpeechCut(cut: SpeechCut): string {
  const lines: string[] = [];
  for (const utterance of cut.interrupted) {
    if (!utterance.heard) {
      lines.push(
        `Cut off at the start (the user heard almost none of it): "${clip(utterance.text)}"`,
      );
      continue;
    }
    const rest = unheardRest(utterance);
    lines.push(
      rest
        ? `Cut off partway. The user heard about: "${clip(utterance.heard)}" but not: "${clip(rest)}"`
        : `Cut off at the very end (the user heard it): "${clip(utterance.text)}"`,
    );
  }
  for (const utterance of cut.unplayed)
    lines.push(`Never played (the user did not hear it): "${clip(utterance.text)}"`);
  return lines.join("\n");
}

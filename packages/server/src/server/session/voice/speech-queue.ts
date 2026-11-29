import { v4 as uuidv4 } from "uuid";
import type { VoiceSpeakReceipt } from "../../voice-types.js";

export interface QueuedUtterance {
  id: string;
  text: string;
}

/** What a cut took away from the user: the utterance it stopped, and the ones it dropped. */
export interface SpeechCut {
  interrupted: QueuedUtterance[];
  unplayed: QueuedUtterance[];
}

interface SpeechQueueDependencies {
  /** Play one utterance; resolves when playback ends or the signal aborts it. */
  play(text: string, signal: AbortSignal): Promise<void>;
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
  private controller = new AbortController();
  private draining = false;
  private held = false;
  private closed = false;
  private cut: SpeechCut = { interrupted: [], unplayed: [] };

  constructor(private readonly dependencies: SpeechQueueDependencies) {}

  get isIdle(): boolean {
    return this.current === null && this.pending.length === 0;
  }

  enqueue(text: string): VoiceSpeakReceipt {
    if (this.closed) throw new Error("Voice output is closed");
    const utterance = { id: uuidv4(), text };
    const queuedAhead = this.pending.length + (this.current ? 1 : 0);
    this.pending.push(utterance);
    this.drain();
    return { utteranceId: utterance.id, queuedAhead };
  }

  /** Stop what is playing and drop what is queued. Returns everything cut since the last take. */
  stop(): SpeechCut {
    if (this.current) this.cut.interrupted.push(this.current);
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

  /** A false barge-in: queue again, ahead of anything newer, the utterances that never started. */
  restoreUnplayed(): void {
    this.pending.unshift(...this.cut.unplayed.splice(0));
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
      const signal = this.controller.signal;
      try {
        await this.dependencies.play(utterance.text, signal);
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

/** Tells the agent which of its speech the user did not hear, for the next spoken input. */
export function describeSpeechCut(cut: SpeechCut): string {
  const lines: string[] = [];
  for (const utterance of cut.interrupted)
    lines.push(`Cut off while playing (the user heard only the start): "${clip(utterance.text)}"`);
  for (const utterance of cut.unplayed)
    lines.push(`Never played (the user did not hear it): "${clip(utterance.text)}"`);
  return lines.join("\n");
}

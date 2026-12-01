import { appendFile, chmod, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type pino from "pino";

/**
 * The voice conversation, journaled for the Voice tab (operator, 2026-12-01: "a way to view the
 * voice mode transcript, and for the voice mode to send stuff to me directly"). One directory per
 * session agent under `$PASEO_HOME/voice-journal/conversations/`, one JSONL file per UTC day, and
 * `live.json` holding what the user is saying right now. It is the operator's own work
 * conversation: local only, 0700/0600, kept 30 days, read by the built-in `voice-transcript`
 * plugin (`plugins/voice-transcript`).
 */
export type ConversationEntry =
  | { kind: "you"; text: string; fromPartials?: boolean }
  | { kind: "voice"; text: string }
  | { kind: "to-session"; text: string; when: string }
  | {
      kind: "inbox";
      event: "queued" | "heads-up" | "read" | "auto-read";
      ids: number[];
      headline?: string;
      text?: string;
      waitedMs?: number;
      /** auto-read: why it was not worth a heads-up ("ack", "repeat"). */
      reason?: string;
    }
  /** The voice agent chose to say nothing (stay_silent, or a reply that only marked silence). */
  | { kind: "silent"; reason?: string }
  /** Noise the detector took for speech (not the operator's voice, no real words): ignored. */
  | { kind: "noise"; text?: string }
  | {
      kind: "card";
      title?: string;
      markdown: string;
      via: "send_to_operator" | "show_on_screen";
      session: { agentId: string; title?: string };
    }
  | { kind: "voice-mode"; event: "on" | "off" };

export type JournaledEntry = ConversationEntry & { at: string; seq: number };

const KEEP_DAYS = 30;
/** Live partials arrive several times a second; the tab needs a few updates a second at most. */
const LIVE_MIN_INTERVAL_MS = 200;

export class ConversationJournal {
  private readonly dir: string;
  private seq = 0;
  private writes: Promise<void> = Promise.resolve();
  private ready: Promise<void> | null = null;
  private liveTimer: ReturnType<typeof setTimeout> | null = null;
  private lastLiveAt = 0;
  private pendingLive: string | null | undefined = undefined;

  constructor(
    root: string,
    sessionAgentId: string,
    private readonly logger: pino.Logger,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.dir = join(root, sessionAgentId);
  }

  append(entry: ConversationEntry): void {
    const at = this.now();
    const line = `${JSON.stringify({ ...entry, at: at.toISOString(), seq: (this.seq += 1) })}\n`;
    const file = join(this.dir, `${at.toISOString().slice(0, 10)}.jsonl`);
    this.enqueue(async () => {
      await appendFile(file, line, { mode: 0o600 });
    });
  }

  /** What the user is saying right now (null: nothing). Throttled; the last value always lands. */
  setLive(text: string | null): void {
    this.pendingLive = text;
    if (this.liveTimer) return;
    const wait = Math.max(0, this.lastLiveAt + LIVE_MIN_INTERVAL_MS - this.now().getTime());
    this.liveTimer = setTimeout(() => {
      this.liveTimer = null;
      this.writePendingLive();
    }, wait);
  }

  /** Wait for queued writes (tests, shutdown); a throttled live value is written first. */
  async flush(): Promise<void> {
    if (this.liveTimer) {
      clearTimeout(this.liveTimer);
      this.liveTimer = null;
      this.writePendingLive();
    }
    await this.writes;
  }

  private writePendingLive(): void {
    const value = this.pendingLive;
    this.pendingLive = undefined;
    if (value === undefined) return;
    this.lastLiveAt = this.now().getTime();
    const body = JSON.stringify({ text: value, at: this.now().toISOString() });
    const target = join(this.dir, "live.json");
    this.enqueue(async () => {
      const temp = `${target}.${process.pid}.tmp`;
      await writeFile(temp, body, { mode: 0o600 });
      await rename(temp, target);
    });
  }

  private enqueue(write: () => Promise<void>): void {
    this.writes = this.writes
      .then(() => this.ensureReady())
      .then(write)
      .catch((error: unknown) => {
        this.logger.warn({ err: error }, "Voice conversation journal write failed");
      });
  }

  private ensureReady(): Promise<void> {
    this.ready ??= (async () => {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      await chmod(this.dir, 0o700);
      await this.prune();
    })();
    return this.ready;
  }

  /** Drop day files older than the retention, once per journal. */
  private async prune(): Promise<void> {
    const cutoff = this.now().getTime() - KEEP_DAYS * 86_400_000;
    for (const name of await readdir(this.dir).catch(() => [] as string[])) {
      if (!name.endsWith(".jsonl")) continue;
      const day = Date.parse(`${name.slice(0, 10)}T00:00:00Z`);
      if (Number.isFinite(day) && day < cutoff) await rm(join(this.dir, name), { force: true });
    }
  }
}

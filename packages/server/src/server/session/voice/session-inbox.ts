import type pino from "pino";

/**
 * The voice agent's inbox for session results (operator, 2026-12-01: "I should be able to keep
 * having a conversation with the voice agent as the session is working in the background, and
 * then when the session replies to the voice agent, it's just queued in the inbox").
 *
 * A finished, failed or progress result waits here instead of starting a voice agent turn that
 * speaks it over whatever the user is doing. Once the conversation has been quiet for a moment,
 * the voice agent gets one short heads-up (headlines only) and offers it; unread items ride the
 * user's next words, so "yes", "later" or "what did it say?" work, and the voice agent marks an
 * item read once it has told it. Permission requests and questions never wait here: the session
 * is blocked on them.
 */
export interface InboxItem {
  id: number;
  event: string;
  /** One line naming the result, for the heads-up. */
  headline: string;
  /** The whole update, for when the user wants it. */
  text: string;
  queuedAt: number;
  heraldedAt: number | null;
}

interface SessionInboxOptions {
  logger: pino.Logger;
  /** The conversation is quiet: the user's turn is closed, nothing is playing or queued, and the
   * voice agent is not mid-turn. */
  quiet: () => boolean;
  /** Start the heads-up turn for these items. */
  herald: (items: InboxItem[]) => void;
  /** The conversation journal (Voice tab): what arrived, was heralded and was read. */
  record?: (entry: {
    event: "queued" | "heads-up" | "read" | "auto-read";
    ids: number[];
    headline?: string;
    text?: string;
    waitedMs?: number;
    reason?: string;
  }) => void;
  now?: () => number;
  schedule?: (run: () => void, ms: number) => () => void;
}

/** Quiet this long before a heads-up, so it never lands in a pause mid-thought. */
export const INBOX_QUIET_MS = 1500;
const POLL_MS = 250;
const MAX_ITEMS = 8;
/** Unread results older than this are dropped from the user's input; the session still has them. */
const MAX_AGE_MS = 30 * 60_000;
const ITEM_TEXT_LIMIT = 2500;

export class SessionInbox {
  private readonly items: InboxItem[] = [];
  private nextId = 1;
  private quietSince: number | null = null;
  private cancelPoll: (() => void) | null = null;
  private readonly now: () => number;
  private readonly schedule: (run: () => void, ms: number) => () => void;

  constructor(private readonly options: SessionInboxOptions) {
    this.now = options.now ?? Date.now;
    this.schedule =
      options.schedule ??
      ((run, ms) => {
        const timer = setTimeout(run, ms);
        return () => clearTimeout(timer);
      });
  }

  add(event: string, headline: string, text: string): InboxItem {
    const item: InboxItem = {
      id: this.nextId++,
      event,
      headline: headline.trim() || event,
      text: text.length > ITEM_TEXT_LIMIT ? `${text.slice(0, ITEM_TEXT_LIMIT)}…` : text,
      queuedAt: this.now(),
      heraldedAt: null,
    };
    this.items.push(item);
    while (this.items.length > MAX_ITEMS) this.items.shift();
    this.options.logger.info({ id: item.id, event, headline: item.headline }, "voice_inbox.queued");
    this.options.record?.({
      event: "queued",
      ids: [item.id],
      headline: item.headline,
      text: item.text,
    });
    this.watch();
    return item;
  }

  /**
   * A result with nothing new in it (a bare ack, a repeat of a message the voice agent already
   * has): journaled as read at once, with no heads-up turn (operator, 2026-12-01).
   */
  autoRead(event: string, headline: string, text: string, reason: string): void {
    const id = this.nextId++;
    this.options.logger.info({ id, event, headline, reason }, "voice_inbox.auto_read");
    this.options.record?.({
      event: "auto-read",
      ids: [id],
      headline: headline.trim() || event,
      text: text.length > ITEM_TEXT_LIMIT ? `${text.slice(0, ITEM_TEXT_LIMIT)}…` : text,
      reason,
    });
  }

  get unreadCount(): number {
    this.expire();
    return this.items.length;
  }

  /** The unread results, oldest first, for the user's next spoken input. */
  forInput(): string | undefined {
    this.expire();
    if (!this.items.length) return undefined;
    return this.items
      .map((item) => {
        const minutes = Math.round((this.now() - item.queuedAt) / 60_000);
        const age = minutes < 1 ? "just now" : `${minutes} min ago`;
        return `<item id="${item.id}" event="${item.event}" arrived="${age}">\n${item.text}\n</item>`;
      })
      .join("\n");
  }

  /** The voice agent told these (no ids: all of them). Returns how many were read. */
  markRead(ids?: number[]): { read: number; left: number } {
    const now = this.now();
    let read = 0;
    for (let i = this.items.length - 1; i >= 0; i -= 1) {
      const item = this.items[i]!;
      if (ids && !ids.includes(item.id)) continue;
      this.items.splice(i, 1);
      read += 1;
      this.options.logger.info(
        {
          id: item.id,
          event: item.event,
          waitedMs: now - item.queuedAt,
          afterHeadsUpMs: item.heraldedAt === null ? null : now - item.heraldedAt,
        },
        "voice_inbox.read",
      );
      this.options.record?.({ event: "read", ids: [item.id], waitedMs: now - item.queuedAt });
    }
    return { read, left: this.items.length };
  }

  dispose(): void {
    this.cancelPoll?.();
    this.cancelPoll = null;
    this.items.splice(0);
  }

  private expire(): void {
    const now = this.now();
    for (let i = this.items.length - 1; i >= 0; i -= 1) {
      const item = this.items[i]!;
      if (now - item.queuedAt < MAX_AGE_MS) continue;
      this.items.splice(i, 1);
      this.options.logger.info({ id: item.id, event: item.event }, "voice_inbox.expired");
    }
  }

  /** Poll for a quiet moment while there is something to herald. */
  private watch(): void {
    if (this.cancelPoll) return;
    this.cancelPoll = this.schedule(() => {
      this.cancelPoll = null;
      this.check();
    }, POLL_MS);
  }

  private check(): void {
    const pending = this.items.filter((item) => item.heraldedAt === null);
    if (!pending.length) {
      this.quietSince = null;
      return;
    }
    const now = this.now();
    if (!this.options.quiet()) {
      this.quietSince = null;
    } else {
      this.quietSince ??= now;
      if (now - this.quietSince >= INBOX_QUIET_MS) {
        this.quietSince = null;
        for (const item of pending) item.heraldedAt = now;
        this.options.logger.info(
          {
            ids: pending.map((item) => item.id),
            waitedMs: Math.max(...pending.map((item) => now - item.queuedAt)),
          },
          "voice_inbox.heads_up",
        );
        this.options.record?.({
          event: "heads-up",
          ids: pending.map((item) => item.id),
          waitedMs: Math.max(...pending.map((item) => now - item.queuedAt)),
        });
        this.options.herald(pending);
        return;
      }
    }
    this.watch();
  }
}

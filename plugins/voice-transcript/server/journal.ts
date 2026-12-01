import { open, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { TranscriptEntry } from "../shared/transcript.js";

const SNAPSHOT_DAYS = 2;
const SNAPSHOT_ENTRIES = 400;

/** The daemon's resolution of PASEO_HOME (paseo-home.ts); a plugin inherits the daemon's env. */
export function conversationsRoot(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.PASEO_HOME ?? "~/.paseo";
  const expanded = raw === "~" || raw.startsWith("~/") ? path.join(homedir(), raw.slice(1)) : raw;
  return path.join(path.resolve(expanded), "voice-journal", "conversations");
}

function parseLines(text: string): TranscriptEntry[] {
  const out: TranscriptEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as TranscriptEntry);
    } catch {
      // A line cut by a concurrent write is read whole on the next poll.
    }
  }
  return out;
}

export interface Live {
  text: string | null;
  at: string;
}

/** Follows one session agent's journal directory by polling sizes; cheap, and no watcher state. */
export class JournalFollower {
  private readonly offsets = new Map<string, number>();
  private liveStamp = "";

  constructor(private readonly dir: string) {}

  /** Recent entries, oldest first; marks everything read so far. */
  async snapshot(): Promise<{ entries: TranscriptEntry[]; live: Live | null }> {
    const files = await this.dayFiles();
    const entries: TranscriptEntry[] = [];
    for (const file of files.slice(-SNAPSHOT_DAYS)) {
      const text = await readFile(path.join(this.dir, file), "utf8").catch(() => "");
      const complete = text.slice(0, text.lastIndexOf("\n") + 1);
      this.offsets.set(file, Buffer.byteLength(complete));
      entries.push(...parseLines(complete));
    }
    for (const file of files) if (!this.offsets.has(file)) this.offsets.set(file, Infinity);
    return { entries: entries.slice(-SNAPSHOT_ENTRIES), live: (await this.readLive(true)) ?? null };
  }

  /** Entries appended since the last call, and the live partial if it changed. */
  async poll(): Promise<{ entries: TranscriptEntry[]; live: Live | null | undefined }> {
    const entries: TranscriptEntry[] = [];
    for (const file of await this.dayFiles()) {
      const offset = this.offsets.get(file) ?? 0;
      if (offset === Infinity) continue;
      const size = (await stat(path.join(this.dir, file)).catch(() => null))?.size ?? 0;
      if (size <= offset) continue;
      const handle = await open(path.join(this.dir, file), "r");
      try {
        const buffer = Buffer.alloc(size - offset);
        await handle.read(buffer, 0, buffer.length, offset);
        const text = buffer.toString("utf8");
        const complete = text.slice(0, text.lastIndexOf("\n") + 1);
        this.offsets.set(file, offset + Buffer.byteLength(complete));
        entries.push(...parseLines(complete));
      } finally {
        await handle.close();
      }
    }
    return { entries, live: await this.readLive(false) };
  }

  private async dayFiles(): Promise<string[]> {
    const names = await readdir(this.dir).catch(() => [] as string[]);
    return names.filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)).sort();
  }

  /** The live partial; `undefined` when unchanged since the last read (unless `always`). */
  private async readLive(always: boolean): Promise<Live | null | undefined> {
    const text = await readFile(path.join(this.dir, "live.json"), "utf8").catch(() => null);
    const stamp = text ?? "";
    if (!always && stamp === this.liveStamp) return undefined;
    this.liveStamp = stamp;
    if (!text) return null;
    try {
      const parsed = JSON.parse(text) as Live;
      return { text: typeof parsed.text === "string" ? parsed.text : null, at: String(parsed.at) };
    } catch {
      return null;
    }
  }
}

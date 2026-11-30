import { appendFile, chmod, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

/**
 * The client's playback timeline per voice reply, one JSON line each, in
 * `<dir>/<YYYY-MM-DD>.jsonl`: dir 0700, files 0600, days older than 30 pruned. It records what
 * was actually played and when, so stutter shows as gaps and underruns (2026-11-30).
 */
const RETENTION_DAYS = 30;

export interface PlaybackReport {
  groupId: string;
  platform?: string;
  chunks: Array<{
    index: number;
    bytes: number;
    arrivedMs: number;
    startedMs?: number;
    endedMs?: number;
  }>;
  underruns?: number;
}

/** Gaps between one chunk ending and the next starting, over 50 ms, and the worst. */
export function summarizePlayback(report: PlaybackReport): {
  chunks: number;
  gaps: number;
  maxGapMs: number;
  startDelayMs: number | null;
  underruns: number | null;
} {
  let gaps = 0;
  let maxGapMs = 0;
  const played = report.chunks
    .filter((chunk) => chunk.startedMs !== undefined && chunk.endedMs !== undefined)
    .sort((a, b) => a.index - b.index);
  for (let i = 1; i < played.length; i += 1) {
    const gap = played[i]!.startedMs! - played[i - 1]!.endedMs!;
    if (gap > 50) gaps += 1;
    maxGapMs = Math.max(maxGapMs, gap);
  }
  return {
    chunks: report.chunks.length,
    gaps,
    maxGapMs: Math.round(maxGapMs),
    startDelayMs: played[0]?.startedMs ?? null,
    underruns: report.underruns ?? null,
  };
}

export class PlaybackJournal {
  private prunedFor: string | null = null;

  constructor(
    private readonly dir: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async append(report: PlaybackReport, sessionId: string): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const now = this.now();
    const day = now.toISOString().slice(0, 10);
    const file = join(this.dir, `${day}.jsonl`);
    await appendFile(file, `${JSON.stringify({ at: now.toISOString(), sessionId, ...report })}\n`, {
      mode: 0o600,
    });
    await chmod(file, 0o600);
    if (this.prunedFor !== day) {
      this.prunedFor = day;
      await this.prune(now);
    }
  }

  private async prune(now: Date): Promise<void> {
    const oldest = new Date(now.getTime() - RETENTION_DAYS * 86_400_000).toISOString().slice(0, 10);
    for (const name of await readdir(this.dir).catch(() => [])) {
      const match = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
      if (match && match[1]! < oldest) await rm(join(this.dir, name), { force: true });
    }
  }
}

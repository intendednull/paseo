import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { PlaybackJournal, summarizePlayback } from "./playback-journal.js";

let base: string | null = null;
afterEach(async () => {
  if (base) await rm(base, { recursive: true, force: true });
});

const report = {
  groupId: "g1",
  platform: "android",
  underruns: 2,
  chunks: [
    { index: 0, bytes: 38400, arrivedMs: 0, startedMs: 1200, endedMs: 2000 },
    { index: 1, bytes: 42240, arrivedMs: 900, startedMs: 2000, endedMs: 2880 },
    { index: 2, bytes: 46464, arrivedMs: 3000, startedMs: 3000, endedMs: 3968 },
  ],
};

describe("playback journal", () => {
  test("summarises gaps and underruns", () => {
    expect(summarizePlayback(report)).toEqual({
      chunks: 3,
      gaps: 1,
      maxGapMs: 120,
      startDelayMs: 1200,
      underruns: 2,
    });
  });

  test("appends one private line per reply and prunes days past 30", async () => {
    base = await mkdtemp(join(tmpdir(), "playback-"));
    const dir = join(base, "playback");
    const journal = new PlaybackJournal(dir, () => new Date("2026-11-30T12:00:00Z"));
    await journal.append(report, "s1");
    await writeFile(join(dir, "2026-10-01.jsonl"), "{}\n");
    await journal.append(report, "s1");
    const day = join(dir, "2026-11-30.jsonl");
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(day)).mode & 0o777).toBe(0o600);
    const lines = (await readFile(day, "utf8")).trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toMatchObject({ sessionId: "s1", groupId: "g1", underruns: 2 });
    // The old file was written after the first append's prune, so it stays until the next day.
    expect(await readdir(dir)).toContain("2026-10-01.jsonl");
    const nextDay = new PlaybackJournal(dir, () => new Date("2026-12-01T00:00:00Z"));
    await nextDay.append(report, "s1");
    expect(await readdir(dir)).not.toContain("2026-10-01.jsonl");
  });
});

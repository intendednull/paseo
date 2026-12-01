import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { conversationsRoot, JournalFollower } from "./journal.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "voice-transcript-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const line = (seq: number, kind: string, text: string) =>
  `${JSON.stringify({ kind, text, seq, at: "2026-12-01T01:00:00.000Z" })}\n`;

describe("JournalFollower", () => {
  test("snapshots recent entries, then follows appends and the live partial", async () => {
    await writeFile(path.join(dir, "2026-11-30.jsonl"), line(1, "you", "old"));
    await writeFile(path.join(dir, "2026-12-01.jsonl"), line(2, "voice", "hi"));
    const follower = new JournalFollower(dir);
    const snapshot = await follower.snapshot();
    expect(snapshot.entries.map((entry) => entry.text)).toEqual(["old", "hi"]);
    expect(snapshot.live).toBeNull();

    expect((await follower.poll()).entries).toEqual([]);
    // A half-written line waits for its newline.
    await appendFile(path.join(dir, "2026-12-01.jsonl"), line(3, "you", "next").slice(0, 10));
    expect((await follower.poll()).entries).toEqual([]);
    await appendFile(path.join(dir, "2026-12-01.jsonl"), line(3, "you", "next").slice(10));
    expect((await follower.poll()).entries.map((entry) => entry.text)).toEqual(["next"]);

    await writeFile(path.join(dir, "live.json"), JSON.stringify({ text: "push the", at: "x" }));
    expect((await follower.poll()).live).toEqual({ text: "push the", at: "x" });
    expect((await follower.poll()).live).toBeUndefined();
  });

  test("an empty or missing directory is an empty conversation", async () => {
    const follower = new JournalFollower(path.join(dir, "nobody"));
    expect(await follower.snapshot()).toEqual({ entries: [], live: null });
  });

  test("finds the conversations the way the daemon resolves PASEO_HOME", () => {
    expect(conversationsRoot({ PASEO_HOME: "/srv/paseo" })).toBe(
      "/srv/paseo/voice-journal/conversations",
    );
  });
});

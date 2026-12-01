import { mkdtemp, readdir, readFile, rm, stat, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ConversationJournal } from "./conversation-journal.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "voice-conversations-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("ConversationJournal", () => {
  test("appends numbered entries to a private per-session day file", async () => {
    const at = new Date("2026-12-01T01:30:00Z");
    const journal = new ConversationJournal(root, "agent-1", pino({ level: "silent" }), () => at);
    journal.append({ kind: "you", text: "Run the soak test." });
    journal.append({ kind: "to-session", text: "Run the soak test.", when: "queue" });
    journal.append({ kind: "voice", text: "On it." });
    await journal.flush();
    const dir = join(root, "agent-1");
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    const file = join(dir, "2026-12-01.jsonl");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const lines = (await readFile(file, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(lines.map((line) => [line.seq, line.kind])).toEqual([
      [1, "you"],
      [2, "to-session"],
      [3, "voice"],
    ]);
    expect(lines[0].at).toBe("2026-12-01T01:30:00.000Z");
  });

  test("keeps the latest live partial, and clears it", async () => {
    const journal = new ConversationJournal(root, "agent-1", pino({ level: "silent" }));
    journal.setLive("push the");
    journal.setLive("push the branch");
    await journal.flush();
    const live = () => readFile(join(root, "agent-1", "live.json"), "utf8").then(JSON.parse);
    expect((await live()).text).toBe("push the branch");
    journal.setLive(null);
    await journal.flush();
    expect((await live()).text).toBeNull();
  });

  test("drops day files older than 30 days", async () => {
    const dir = join(root, "agent-1");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "2026-10-01.jsonl"), "{}\n");
    await writeFile(join(dir, "2026-11-20.jsonl"), "{}\n");
    const journal = new ConversationJournal(
      root,
      "agent-1",
      pino({ level: "silent" }),
      () => new Date("2026-12-01T00:00:00Z"),
    );
    journal.append({ kind: "voice-mode", event: "on" });
    await journal.flush();
    expect((await readdir(dir)).sort()).toEqual(["2026-11-20.jsonl", "2026-12-01.jsonl"]);
  });
});

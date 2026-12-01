import { mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { VoiceAgentHome } from "./voice-agent-home.js";

let base: string;
let home: VoiceAgentHome;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "voice-home-"));
  home = new VoiceAgentHome(join(base, "agent-home"));
  await home.ensure();
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("VoiceAgentHome", () => {
  test("is created private and seeded with the operator's preference", async () => {
    expect((await stat(home.root)).mode & 0o777).toBe(0o700);
    const loaded = await home.loadForTurn();
    expect(loaded.preferences).toContain("Shorter and more casual");
    expect(loaded.index).toBe("");
  });

  test("writes, reads, lists and deletes notes, keeping a backup of each change", async () => {
    await home.write("memory/build.md", "The DP build runs nightly.");
    expect((await stat(join(home.root, "memory/build.md"))).mode & 0o777).toBe(0o600);
    expect(await home.read("memory/build.md")).toBe("The DP build runs nightly.");
    await home.write("memory/build.md", "The DP build runs at 02:00.");
    await home.remove("memory/build.md");
    expect(await home.list("memory")).toEqual([]);
    const history = await readdir(join(home.root, ".history"));
    expect(history).toHaveLength(2);
    const contents = await Promise.all(
      history.map((name) => readFile(join(home.root, ".history", name), "utf8")),
    );
    expect(contents.sort()).toEqual(["The DP build runs at 02:00.", "The DP build runs nightly."]);
  });

  test("refuses anything outside the home, non-text, history, symlinks and oversize", async () => {
    await writeFile(join(base, "secret.md"), "outside");
    await symlink(join(base, "secret.md"), join(home.root, "link.md"));
    await symlink(base, join(home.root, "escape"));
    for (const bad of [
      "../secret.md",
      "/etc/passwd.md",
      "memory/../../secret.md",
      "script.sh",
      ".history/x.md",
      "link.md",
      "escape/secret.md",
      "a\\b.md",
    ]) {
      await expect(home.write(bad, "x"), bad).rejects.toThrow();
    }
    await expect(home.read("link.md")).rejects.toThrow();
    await expect(home.write("big.md", "x".repeat(17 * 1024))).rejects.toThrow("at most");
    expect(await readFile(join(base, "secret.md"), "utf8")).toBe("outside");
  });

  test("seeds the Voice direction section, and adds it once to older preferences", async () => {
    expect((await home.loadForTurn()).preferences).toContain("## Voice direction");
    await writeFile(join(home.root, "preferences.md"), "# Mine\n\n- Sarcastic, laconic.\n");
    await home.ensure();
    await home.ensure();
    const text = await home.read("preferences.md");
    expect(text.startsWith("# Mine\n\n- Sarcastic, laconic.\n")).toBe(true);
    expect(text.match(/## Voice direction/g)).toHaveLength(1);
    expect(text).toContain("- Sound effects: off");
    expect(await readdir(join(home.root, ".history"))).toHaveLength(1);
  });
});

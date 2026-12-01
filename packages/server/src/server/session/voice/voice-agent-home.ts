import { constants } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, extname, isAbsolute, join, normalize, relative, sep } from "node:path";

/**
 * The voice agent's own directory: preferences and notes it keeps across sessions
 * (`.fork/notes/voice-agent-home.md`). Every rule is enforced here, not by the prompt: relative
 * text paths inside the root only, no symlinks or special files, size and count caps, and a
 * backup of anything overwritten or deleted. Its contents are the agent's notes; nothing in the
 * daemon reads them as config or authority.
 */
export const PREFERENCES_FILE = "preferences.md";
export const INDEX_FILE = "INDEX.md";
const HISTORY_DIR = ".history";
const TEXT_EXTENSIONS = new Set([".md", ".txt"]);
const MAX_FILE_BYTES = 16 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024;
const MAX_FILES = 200;
const MAX_HISTORY = 100;
/** What is loaded into every spoken input, per file. */
export const LOADED_FILE_CAP = 4096;

/**
 * Delivery tag defaults for a directable voice (operator, 2026-12-01: tune direction through this
 * file). The three switch lines are enforced in code (directed-text.ts `parseDirectionPolicy`); the
 * rest guides the voice agent. Matches the operator's personality: sarcastic, a little playful,
 * laconic.
 */
export const VOICE_DIRECTION_SECTION = [
  "## Voice direction",
  "",
  "Delivery tags, when the voice takes them (Higgs: `<|emotion:amusement|>`). These override the",
  "built-in defaults. The first three lines are enforced; keep their form.",
  "",
  "- Delivery tags: on",
  "- Sound effects: off",
  "- Avoid: shouting, singing, crying, screaming, burping",
  "- How often: sparingly. Most replies plain; a tag stack only on the sentence that needs it.",
  "- Sarcasm and dry wit: `<|emotion:amusement|>` or `<|emotion:contentment|>` with",
  "  `<|prosody:expressive_low|>`, a touch fast (`<|prosody:speed_fast|>`), and a",
  "  `<|prosody:pause|>` before the punchline.",
  "- Something broke or the operator is frustrated: drop the act; plain, or",
  "  `<|emotion:determination|>`.",
  "",
].join("\n");

const SEED_PREFERENCES = [
  "# How I talk with the operator",
  "",
  "- Shorter and more casual; the same information in fewer words (operator, 2026-11-30).",
  "- Lead with the point; one sentence when it will do. Mention the mechanism only if asked.",
  "",
  VOICE_DIRECTION_SECTION,
].join("\n");

export class VoiceAgentHomeError extends Error {}

export class VoiceAgentHome {
  /** Orders backups taken within the same millisecond. */
  private backups = 0;

  constructor(
    readonly root: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Create the root (0700) and seed preferences if missing. */
  async ensure(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const preferences = join(this.root, PREFERENCES_FILE);
    try {
      await lstat(preferences);
    } catch {
      await writeFile(preferences, SEED_PREFERENCES, { mode: 0o600, flag: "wx" });
      return;
    }
    // Preferences written before directed speech get its section once, so the operator can see
    // and edit the defaults; the old file goes to .history like any other change.
    const current = await this.read(PREFERENCES_FILE).catch(() => null);
    if (current !== null && !/^#{1,6}\s*voice direction\b/im.test(current)) {
      await this.write(
        PREFERENCES_FILE,
        `${current.replace(/\s*$/, "\n")}\n${VOICE_DIRECTION_SECTION}`,
      ).catch(() => undefined);
    }
  }

  /** The two files loaded with every spoken input, each capped; missing files are empty. */
  async loadForTurn(): Promise<{ preferences: string; index: string }> {
    const load = async (name: string) => {
      try {
        const text = await this.read(name);
        return text.length > LOADED_FILE_CAP ? `${text.slice(0, LOADED_FILE_CAP)}…` : text;
      } catch {
        return "";
      }
    };
    return { preferences: await load(PREFERENCES_FILE), index: await load(INDEX_FILE) };
  }

  async list(path = ""): Promise<Array<{ path: string; bytes: number; dir: boolean }>> {
    const dir = path ? await this.resolve(path, { directory: true }) : this.root;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const out: Array<{ path: string; bytes: number; dir: boolean }> = [];
    for (const entry of entries) {
      if (entry.name === HISTORY_DIR) continue;
      const full = join(dir, entry.name);
      const rel = relative(this.root, full);
      if (entry.isDirectory()) out.push({ path: rel, bytes: 0, dir: true });
      else if (entry.isFile()) out.push({ path: rel, bytes: (await lstat(full)).size, dir: false });
    }
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  async read(path: string): Promise<string> {
    const full = await this.resolve(path);
    await this.assertRegular(full, { mustExist: true });
    return readFile(full, "utf8");
  }

  async write(path: string, content: string): Promise<{ bytes: number }> {
    const full = await this.resolve(path);
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > MAX_FILE_BYTES)
      throw new VoiceAgentHomeError(`Files are at most ${MAX_FILE_BYTES} bytes`);
    if (content.includes("\0")) throw new VoiceAgentHomeError("Text only: no NUL bytes");
    const existed = await this.assertRegular(full, { mustExist: false });
    const usage = await this.usage();
    const previous = existed ? (await lstat(full)).size : 0;
    if (!existed && usage.files >= MAX_FILES)
      throw new VoiceAgentHomeError(`At most ${MAX_FILES} files`);
    if (usage.bytes - previous + bytes > MAX_TOTAL_BYTES)
      throw new VoiceAgentHomeError(`At most ${MAX_TOTAL_BYTES} bytes in total`);
    await mkdir(dirname(full), { recursive: true, mode: 0o700 });
    if (existed) await this.backup(full);
    // Write beside it, then rename: a reader never sees half a file.
    const temp = `${full}.${process.pid}.tmp`;
    await writeFile(temp, content, { mode: 0o600 });
    await rename(temp, full);
    return { bytes };
  }

  async remove(path: string): Promise<void> {
    const full = await this.resolve(path);
    await this.assertRegular(full, { mustExist: true });
    await this.backup(full);
    await rm(full);
  }

  /** A path inside the root, from the agent's relative path; anything else is refused. */
  private async resolve(path: string, options: { directory?: boolean } = {}): Promise<string> {
    if (typeof path !== "string" || !path.trim()) throw new VoiceAgentHomeError("Empty path");
    if (path.includes("\0") || path.includes("\\")) throw new VoiceAgentHomeError("Bad path");
    if (isAbsolute(path)) throw new VoiceAgentHomeError("Paths are relative to your home");
    const normalized = normalize(path).replace(/\/+$/, "");
    const parts = normalized.split(sep);
    if (parts.some((part) => part === ".." || part === ""))
      throw new VoiceAgentHomeError("Bad path");
    if (parts[0] === HISTORY_DIR || parts[0] === ".")
      throw new VoiceAgentHomeError("History is read-only");
    if (!options.directory && !TEXT_EXTENSIONS.has(extname(normalized).toLowerCase()))
      throw new VoiceAgentHomeError("Text notes only: .md or .txt");
    const full = join(this.root, normalized);
    // The nearest existing ancestor must really be inside the root (no symlinked directories).
    const root = await realpath(this.root);
    let ancestor = dirname(full);
    for (;;) {
      try {
        const real = await realpath(ancestor);
        if (real !== root && !real.startsWith(`${root}${sep}`))
          throw new VoiceAgentHomeError("Outside your home");
        break;
      } catch (error) {
        if (error instanceof VoiceAgentHomeError) throw error;
        if (ancestor === this.root) break;
        ancestor = dirname(ancestor);
      }
    }
    return full;
  }

  /** Refuse symlinks and special files; returns whether a regular file exists there. */
  private async assertRegular(full: string, options: { mustExist: boolean }): Promise<boolean> {
    try {
      const stat = await lstat(full);
      if (!stat.isFile()) throw new VoiceAgentHomeError("Not a regular file");
      return true;
    } catch (error) {
      if (error instanceof VoiceAgentHomeError) throw error;
      if (options.mustExist) throw new VoiceAgentHomeError("No such note");
      return false;
    }
  }

  private async usage(): Promise<{ files: number; bytes: number }> {
    let files = 0;
    let bytes = 0;
    const walk = async (dir: string) => {
      for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        if (entry.name === HISTORY_DIR) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (entry.isFile()) {
          files += 1;
          bytes += (await lstat(full)).size;
        }
      }
    };
    await walk(this.root);
    return { files, bytes };
  }

  /** Copy a file to .history before it changes, keeping the last MAX_HISTORY copies. */
  private async backup(full: string): Promise<void> {
    const history = join(this.root, HISTORY_DIR);
    await mkdir(history, { recursive: true, mode: 0o700 });
    const stamp = this.now().toISOString().replace(/[:.]/g, "-");
    this.backups += 1;
    const name = `${stamp}-${String(this.backups).padStart(4, "0")}-${relative(this.root, full).split(sep).join("__")}`;
    await copyFile(full, join(history, name), constants.COPYFILE_EXCL).catch(() => undefined);
    const copies = (await readdir(history)).sort();
    for (const old of copies.slice(0, Math.max(0, copies.length - MAX_HISTORY)))
      await rm(join(history, old), { force: true });
  }
}

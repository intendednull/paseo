import type { ClipboardSelectionType, IClipboardProvider } from "@xterm/addon-clipboard";

/** Copying in a program (tmux, vim) follows the key press or mouse release that asked for it. */
const INPUT_LIFETIME_MS = 2000;
const INPUT_EVENTS = ["keydown", "mouseup"] as const;

/**
 * What a program in the terminal may do with the clipboard through OSC 52. Anything that writes to the
 * terminal can send it: a program on the host, or a file someone shows with `cat`.
 *
 * It never reads: the answer would go to the program. It writes only right after the user did something
 * in this terminal, and the app says so, since the text is pasted elsewhere.
 */
export class ProgramClipboard implements IClipboardProvider {
  private lastInputAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly host: HTMLElement,
    private readonly clipboard: { writeText(text: string): Promise<void> },
    private readonly onCopied: () => void,
  ) {
    for (const type of INPUT_EVENTS) host.addEventListener(type, this.recordInput, true);
  }

  private readonly recordInput = (event: Event): void => {
    if (event.isTrusted) this.lastInputAt = performance.now();
  };

  readText(): string {
    return "";
  }

  async writeText(_selection: ClipboardSelectionType, text: string): Promise<void> {
    if (!text || performance.now() - this.lastInputAt > INPUT_LIFETIME_MS) return;
    try {
      await this.clipboard.writeText(text);
    } catch {
      return; // not focused, or no clipboard outside a secure page
    }
    this.onCopied();
  }

  dispose(): void {
    for (const type of INPUT_EVENTS) this.host.removeEventListener(type, this.recordInput, true);
  }
}

import { afterEach, expect, it } from "vitest";
import { userEvent } from "vitest/browser";
import { ClipboardAddon } from "@xterm/addon-clipboard";
import { Terminal } from "@xterm/xterm";
import { ProgramClipboard } from "./program-clipboard";

// OSC 52 as programs send it, through the real terminal and add-on.
const copy = (text: string) => `\x1b]52;c;${btoa(text)}\x07`;
const ASK = "\x1b]52;c;?\x07";
const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
let end = () => {};
afterEach(() => end());

function open() {
  const host = document.createElement("div");
  host.style.cssText = "width:400px;height:200px";
  const elsewhere = document.createElement("button");
  elsewhere.textContent = "elsewhere";
  document.body.append(elsewhere, host);
  const written: string[] = [];
  const sent: string[] = [];
  let notices = 0;
  const provider = new ProgramClipboard(
    host,
    { writeText: async (text) => void written.push(text) },
    () => (notices += 1),
  );
  const terminal = new Terminal();
  terminal.loadAddon(new ClipboardAddon(undefined, provider));
  terminal.onData((data) => sent.push(data));
  terminal.open(host);
  end = () => {
    provider.dispose();
    terminal.dispose();
    host.remove();
    elsewhere.remove();
  };
  const print = async (data: string) => {
    await new Promise<void>((resolve) => terminal.write(data, resolve));
    await settle();
  };
  return { host, elsewhere, print, written, sent, notices: () => notices };
}

it("lets output copy only right after the user did something in this terminal, and says so", async () => {
  const t = open();
  await t.print(copy("by itself"));
  expect([t.written, t.notices()]).toEqual([[], 0]);
  await userEvent.click(t.host);
  await t.print(copy("after a click"));
  expect([t.written, t.notices()]).toEqual([["after a click"], 1]);
  await new Promise((resolve) => setTimeout(resolve, 2100));
  await t.print(copy("too late"));
  await userEvent.click(t.elsewhere);
  await t.print(copy("after a click elsewhere"));
  expect([t.written, t.notices()]).toEqual([["after a click"], 1]);
});

it("never tells a program what is on the clipboard", async () => {
  const t = open();
  await userEvent.click(t.host);
  await t.print(ASK);
  expect(["", "\x1b]52;c;\x07", "\x1b]52;c;\x1b\\"]).toContain(t.sent.join(""));
});

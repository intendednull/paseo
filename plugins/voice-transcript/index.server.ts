import type { PluginServerContext } from "@getpaseo/plugin/server";
import path from "node:path";
import { conversationsRoot, JournalFollower } from "./server/journal.js";
import { voiceTranscriptWatch } from "./shared/transcript.js";

const POLL_MS = 500;

export default function contribute(server: PluginServerContext) {
  // Streams one session agent's voice conversation while its Voice tab is open.
  server.handle(voiceTranscriptWatch, async (input, { push, signal }) => {
    const follower = new JournalFollower(path.join(conversationsRoot(), input.agentId));
    const first = await follower.snapshot();
    await push({ type: "snapshot", entries: first.entries, live: first.live });
    while (!signal.aborted) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      if (signal.aborted) break;
      const next = await follower.poll();
      if (next.entries.length) await push({ type: "append", entries: next.entries });
      if (next.live !== undefined) await push({ type: "live", live: next.live });
    }
  });
  return () => {};
}

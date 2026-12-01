import { defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

/** One line of the daemon's voice conversation journal (session/voice/conversation-journal.ts). */
export const TranscriptEntrySchema = z
  .object({
    kind: z.string(),
    at: z.string(),
    seq: z.number(),
    text: z.string().optional(),
    fromPartials: z.boolean().optional(),
    when: z.string().optional(),
    event: z.string().optional(),
    ids: z.array(z.number()).optional(),
    headline: z.string().optional(),
    waitedMs: z.number().optional(),
    reason: z.string().optional(),
    title: z.string().optional(),
    markdown: z.string().optional(),
    via: z.string().optional(),
    session: z.object({ agentId: z.string(), title: z.string().optional() }).optional(),
  })
  .passthrough();

export type TranscriptEntry = z.infer<typeof TranscriptEntrySchema>;

export const LiveSchema = z.object({ text: z.string().nullable(), at: z.string() });

/** The voice conversation of one session agent: recent entries, then each new one as it lands. */
export const voiceTranscriptWatch = defineSubscription({
  name: "voice.transcript.watch",
  input: z.object({ agentId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) }),
  event: z.discriminatedUnion("type", [
    z.object({
      type: z.literal("snapshot"),
      entries: z.array(TranscriptEntrySchema),
      live: LiveSchema.nullable(),
    }),
    z.object({ type: z.literal("append"), entries: z.array(TranscriptEntrySchema) }),
    z.object({ type: z.literal("live"), live: LiveSchema.nullable() }),
  ]),
});

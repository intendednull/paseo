import { z } from "zod";

/**
 * Where a message on the user's turn came from when it was not the user's app. `kind` is
 * "local-process" (the paseo command line, a script) or "plugin". It stays an open string so a
 * kind an older app does not know still shows the message.
 */
export const MessageOriginSchema = z.object({
  kind: z.string(),
  pluginId: z.string().optional(),
});

export type MessageOrigin = z.infer<typeof MessageOriginSchema>;

/** The speaker's name in a text rendering of a conversation. */
export function userMessageSpeaker(origin: MessageOrigin | undefined): string {
  switch (origin?.kind) {
    case undefined:
      return "User";
    case "plugin":
      return origin?.pluginId ? `Plugin ${origin.pluginId}` : "Plugin";
    case "local-process":
      return "Local process";
    default:
      return "Not from the app";
  }
}

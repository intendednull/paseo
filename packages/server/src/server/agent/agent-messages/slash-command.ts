import { formatAgentMessage, parseAgentMessage } from "./envelope.js";

export interface SlashCommand {
  commandName: string;
  /** The arguments as the sender typed them, without the sender's marker. */
  args?: string;
  /** The whole command as the sender typed it, without the marker. */
  text: string;
  /** The marker on its own, when someone other than the user's app sent the command. */
  senderMarker?: string;
  /** Marks text derived from the command, for a model to read who sent it. */
  withSender(text: string): string;
}

const LONE_MARKER = /^<paseo-message [^<>]*\/>$/;

/**
 * Reads a leading `/command`. A sender's marker follows the text it marks, so it would otherwise
 * read as the command's last argument.
 */
export function parseSlashCommand(prompt: string): SlashCommand | null {
  const command = readLeadingCommand(prompt);
  // A path such as /etc/hosts opens ordinary text.
  return command?.commandName.includes("/") ? null : command;
}

function readLeadingCommand(prompt: string): SlashCommand | null {
  const message = parseAgentMessage(prompt);
  const sent = message?.source ? message : null;
  const text = (sent ? sent.text : prompt).trim();
  const command = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text);
  if (!command) return null;
  const [, commandName, args] = command;
  return {
    commandName,
    ...(args ? { args } : {}),
    text,
    ...(sent
      ? {
          senderMarker: formatAgentMessage({ ...sent, text })
            .slice(text.length)
            .trim(),
        }
      : {}),
    withSender: (derived) =>
      sent ? formatAgentMessage({ ...sent, text: derived }).trimStart() : derived,
  };
}

/**
 * The prompt for a harness that reads commands from the prompt text itself. A command it lists
 * gets the arguments the sender typed: the harness may split them, or run them in a shell. A
 * skill's arguments are read by the model alone, so they keep the marker, as does any text that
 * names no listed command.
 */
export function promptForCommandHarness(
  prompt: string,
  commands: ReadonlyArray<{ name: string; kind?: "command" | "skill" }>,
): string {
  const command = readLeadingCommand(prompt);
  if (!command?.senderMarker) return prompt;
  const listed = commands.find((candidate) => candidate.name === command.commandName);
  if (!listed) return prompt;
  if (listed.kind !== "skill") return command.text;
  // Some harnesses end the command's name at the first space only.
  return command.withSender(command.args ? command.text : `${command.text} `);
}

/**
 * Joins the text blocks of a replayed prompt. Claude Code runs a command only from the last block,
 * so its sender's marker went ahead of it; put it back behind the text it marks.
 */
export function joinReplayedBlocks(blocks: readonly string[]): string {
  const [first, ...rest] = blocks;
  return first !== undefined && isLoneSenderMarker(first) && rest[0]?.startsWith("/")
    ? [...rest, first].join("\n\n")
    : blocks.join("\n\n");
}

export function isLoneSenderMarker(text: string): boolean {
  return LONE_MARKER.test(text);
}

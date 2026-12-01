/** The parts of the voice context a call request reads and drives. */
export interface VoiceCallRequestTarget {
  isVoiceMode: boolean;
  activeServerId: string | null;
  activeAgentId: string | null;
  startVoice(serverId: string, agentId: string): Promise<void>;
  moveVoice(serverId: string, agentId: string): Promise<void>;
}

/** Whether a call is running with a session other than this one. */
export function isVoiceCallElsewhere(
  voice: Pick<VoiceCallRequestTarget, "isVoiceMode" | "activeServerId" | "activeAgentId">,
  serverId: string,
  agentId: string,
): boolean {
  return (
    voice.isVoiceMode &&
    voice.activeAgentId !== null &&
    (voice.activeServerId !== serverId || voice.activeAgentId !== agentId)
  );
}

/**
 * The user asked for voice on this session. With a call running elsewhere, the call moves only
 * once they confirm: a stray touch on another session's voice button must not take the call.
 */
export async function requestVoiceCall(input: {
  voice: VoiceCallRequestTarget;
  serverId: string;
  agentId: string;
  confirmMove: () => Promise<boolean>;
}): Promise<void> {
  const { voice, serverId, agentId } = input;
  if (!isVoiceCallElsewhere(voice, serverId, agentId)) {
    await voice.startVoice(serverId, agentId);
    return;
  }
  if (!(await input.confirmMove())) return;
  await voice.moveVoice(serverId, agentId);
}

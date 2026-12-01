/** What a speak call queued: speech plays in order and the call never waits for playback. */
export interface VoiceSpeakReceipt {
  utteranceId: string;
  /** Utterances queued or playing ahead of this one. */
  queuedAhead: number;
}

export type VoiceSpeakHandler = (params: {
  text: string;
  /** How to say it (tone), for the whole reply. */
  style?: string;
  callerAgentId: string;
  signal?: AbortSignal;
}) => Promise<VoiceSpeakReceipt>;

export type VoiceAgentTellBehavior = "queue" | "steer" | "interrupt";

export interface VoiceAgentPermissionAnswer {
  requestId: string;
  decision: "allow" | "deny";
  /** Answers to a question request, keyed by question header or text. */
  answers?: Record<string, string>;
  /** Told to the session agent with a denial. */
  message?: string;
}

/**
 * The session-facing operations a voice agent's tools reach. The voice session that owns the
 * voice agent implements it; the tools never see the agent manager.
 */
export interface VoiceAgentToolBridge {
  /** `notifyWhenDone`: the user asked to hear the result the moment it lands. */
  tellSession(
    message: string,
    when: VoiceAgentTellBehavior,
    notifyWhenDone?: boolean,
  ): Promise<{ guidance: string }>;
  /** Put something in the user's Voice tab: links, paths, snippets, a result they'd rather read. */
  sendToOperator(card: { title?: string; markdown: string }): Promise<{ sent: boolean }>;
  /** Mark session results in the inbox as told (no ids: all). */
  inboxRead(ids?: number[]): Promise<{ read: number; left: number }>;
  /** Say nothing this turn: no speech, no caption; a "silent" line in the Voice tab. */
  staySilent(reason?: string): Promise<{ silent: boolean }>;
  getSessionStatus(): Promise<Record<string, unknown>>;
  getSessionActivity(limit?: number): Promise<string>;
  answerPermission(answer: VoiceAgentPermissionAnswer): Promise<{ ok: boolean; message: string }>;
  stopSession(): Promise<{ stopped: boolean; message: string }>;
  showOnScreen(card: { title?: string; content: string }): Promise<{ shown: boolean }>;
  /** The voice agent's own notes directory (preferences, memory); text files only. */
  homeList(
    path?: string,
  ): Promise<{ entries: Array<{ path: string; bytes: number; dir: boolean }> }>;
  homeRead(path: string): Promise<{ content: string }>;
  homeWrite(path: string, content: string): Promise<{ bytes: number }>;
  homeDelete(path: string): Promise<{ deleted: boolean }>;
}

export interface VoiceCallerContext {
  childAgentDefaultLabels?: Record<string, string>;
  lockedCwd?: string;
  allowCustomCwd?: boolean;
  enableVoiceTools?: boolean;
  /** Set for a voice agent: its catalog is speak plus the session tools, nothing else. */
  voiceAgent?: VoiceAgentToolBridge;
}

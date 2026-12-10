import { randomUUID } from "node:crypto";
import {
  OPERATOR_NOTIFICATION_BODY_MAX,
  OPERATOR_NOTIFICATION_TITLE_MAX,
  type OperatorNotificationPriority,
  type OperatorOnCall,
} from "@getpaseo/protocol/messages";

// Fork feature: "notify the operator". An agent (MCP notify_operator) or a plugin
// (operator.notify RPC) sends a short message for the person running this daemon. The
// WebSocket server delivers it to subscribed clients; the Android "stay connected" mode
// turns it into a phone notification.

/** Per sender: at most this many notifications in any rate window. Urgent counts too. */
export const OPERATOR_NOTIFY_RATE_LIMIT = 6;
export const OPERATOR_NOTIFY_RATE_WINDOW_MS = 10 * 60_000;

export interface OperatorNotificationSource {
  kind: "agent" | "plugin" | "client";
  id: string;
}

export interface OperatorNotifyInput {
  title: string;
  body: string;
  priority?: OperatorNotificationPriority;
  /** The agent a tap opens. Defaults to the sending agent. */
  agentId?: string;
  source: OperatorNotificationSource;
}

export interface OperatorNotification {
  id: string;
  title: string;
  body: string;
  priority: OperatorNotificationPriority;
  timestamp: string;
  source: OperatorNotificationSource;
  agentId?: string;
}

export type OperatorNotifyResult =
  | { ok: true; id: string }
  | { ok: false; error: string; retryAfterMs?: number };

export interface OperatorOnCallInput {
  active: boolean;
  reason?: string;
}

interface OperatorNotificationServiceOptions {
  deliver: (notification: OperatorNotification) => void;
  onOnCallChange?: (onCall: OperatorOnCall) => void;
  now?: () => number;
}

function clip(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1)}…`;
}

export class OperatorNotificationService {
  private readonly sentAtBySender = new Map<string, number[]>();
  private onCall: OperatorOnCall = { active: false };
  private readonly now: () => number;

  constructor(private readonly options: OperatorNotificationServiceOptions) {
    this.now = options.now ?? Date.now;
  }

  notify(input: OperatorNotifyInput): OperatorNotifyResult {
    const title = clip(input.title, OPERATOR_NOTIFICATION_TITLE_MAX);
    if (!title) return { ok: false, error: "title must not be empty" };

    const nowMs = this.now();
    const senderKey = `${input.source.kind}:${input.source.id}`;
    const windowStart = nowMs - OPERATOR_NOTIFY_RATE_WINDOW_MS;
    const recent = (this.sentAtBySender.get(senderKey) ?? []).filter((at) => at > windowStart);
    if (recent.length >= OPERATOR_NOTIFY_RATE_LIMIT) {
      this.sentAtBySender.set(senderKey, recent);
      const retryAfterMs = recent[0]! + OPERATOR_NOTIFY_RATE_WINDOW_MS - nowMs;
      return {
        ok: false,
        error: `notify_operator rate limit: ${OPERATOR_NOTIFY_RATE_LIMIT} per ${OPERATOR_NOTIFY_RATE_WINDOW_MS / 60_000} minutes per sender`,
        retryAfterMs,
      };
    }
    recent.push(nowMs);
    this.sentAtBySender.set(senderKey, recent);

    const agentId = input.agentId ?? (input.source.kind === "agent" ? input.source.id : undefined);
    const notification: OperatorNotification = {
      id: randomUUID(),
      title,
      body: clip(input.body, OPERATOR_NOTIFICATION_BODY_MAX),
      priority: input.priority ?? "normal",
      timestamp: new Date(nowMs).toISOString(),
      source: input.source,
      ...(agentId ? { agentId } : {}),
    };
    this.options.deliver(notification);
    return { ok: true, id: notification.id };
  }

  getOnCall(): OperatorOnCall {
    return this.onCall;
  }

  setOnCall(input: OperatorOnCallInput): OperatorOnCall {
    const reason = input.reason?.trim() || undefined;
    if (input.active === this.onCall.active && reason === this.onCall.reason) {
      return this.onCall;
    }
    const changed = input.active !== this.onCall.active;
    this.onCall = {
      active: input.active,
      since: changed || !this.onCall.since ? new Date(this.now()).toISOString() : this.onCall.since,
      ...(reason ? { reason } : {}),
    };
    this.options.onOnCallChange?.(this.onCall);
    return this.onCall;
  }
}

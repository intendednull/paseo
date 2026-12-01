import { useSubscription, type PluginAgentPanelProps } from "@getpaseo/plugin/client";
import { copyText, Markdown, ScrollView } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { voiceTranscriptWatch, type TranscriptEntry } from "../shared/transcript.js";

type Live = { text: string | null; at: string } | null;
type Styles = ReturnType<typeof useStyles>;
type Navigation = PluginAgentPanelProps["navigation"];

const MAX_ENTRIES = 600;

/** The voice conversation of this session: what was said, sent and sent back, as it happens. */
export function VoicePanel({ params, theme, layout, navigation }: PluginAgentPanelProps) {
  const styles = useStyles(theme, layout.compact);
  const [entries, setEntries] = useState<TranscriptEntry[] | null>(null);
  const [live, setLive] = useState<Live>(null);
  const subscription = useSubscription(
    voiceTranscriptWatch,
    { agentId: params.agentId },
    (event) => {
      if (event.type === "snapshot") {
        setEntries(event.entries);
        setLive(event.live);
      } else if (event.type === "append") {
        setEntries((prev) => [...(prev ?? []), ...event.entries].slice(-MAX_ENTRIES));
      } else {
        setLive(event.live);
      }
    },
  );
  const scroll = useRef<{ scrollToEnd?: (options?: { animated?: boolean }) => void } | null>(null);
  useEffect(() => {
    scroll.current?.scrollToEnd?.({ animated: true });
  }, [entries, live]);

  if (subscription.status === "error")
    return <Text style={styles.muted}>{subscription.error.message}</Text>;
  return (
    <ScrollView ref={scroll as never} style={styles.screen} contentContainerStyle={styles.content}>
      {entries === null ? <Text style={styles.muted}>Reading the conversation…</Text> : null}
      {entries?.length === 0 ? (
        <Text style={styles.muted}>
          No voice conversation yet. Turn on voice mode to start one.
        </Text>
      ) : null}
      {entries?.map((entry) => (
        <EntryRow
          key={`${entry.at}-${entry.seq}`}
          entry={entry}
          styles={styles}
          navigation={navigation}
        />
      ))}
      {live?.text ? (
        <View style={styles.row}>
          <Text style={styles.time}> </Text>
          <Text style={styles.who}>You</Text>
          <Text style={styles.live}>{live.text}…</Text>
        </View>
      ) : null}
    </ScrollView>
  );
}

function clock(at: string): string {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleTimeString([], { hour12: false });
}

function EntryRow({
  entry,
  styles,
  navigation,
}: {
  entry: TranscriptEntry;
  styles: Styles;
  navigation: Navigation;
}) {
  const time = <Time at={entry.at} styles={styles} />;
  switch (entry.kind) {
    case "you":
      return (
        <View style={styles.row}>
          {time}
          <Text style={styles.who}>You</Text>
          <Text style={styles.text}>
            {entry.text}
            {entry.fromPartials ? <Text style={styles.muted}> (heard so far)</Text> : null}
          </Text>
        </View>
      );
    case "voice":
      return (
        <View style={styles.row}>
          {time}
          <Text style={styles.whoVoice}>Voice</Text>
          <Text style={styles.text}>{entry.text}</Text>
        </View>
      );
    case "to-session":
      return (
        <View style={styles.row}>
          {time}
          <Text style={styles.whoSession}>→ Session</Text>
          <Text style={styles.text}>
            {entry.text}
            {entry.when && entry.when !== "queue" ? (
              <Text style={styles.muted}> ({entry.when})</Text>
            ) : null}
          </Text>
        </View>
      );
    case "inbox":
      return <InboxRow entry={entry} styles={styles} />;
    case "noise":
      return (
        <Text style={styles.divider}>
          {clock(entry.at)} noise ignored{entry.text ? ` ("${entry.text}")` : ""}
        </Text>
      );
    case "silent":
      return (
        <Text style={styles.divider}>
          {clock(entry.at)} voice stayed silent{entry.reason ? ` (${entry.reason})` : ""}
        </Text>
      );
    case "card":
      return <CardRow entry={entry} styles={styles} navigation={navigation} />;
    case "voice-mode":
      return (
        <Text style={styles.divider}>
          {clock(entry.at)} voice mode {entry.event === "on" ? "on" : "off"}
        </Text>
      );
    default:
      return null;
  }
}

function Time({ at, styles }: { at: string; styles: Styles }) {
  return <Text style={styles.time}>{clock(at)}</Text>;
}

function InboxRow({ entry, styles }: { entry: TranscriptEntry; styles: Styles }) {
  const [open, setOpen] = useState(false);
  const toggle = useCallback(() => setOpen((value) => !value), []);
  if (entry.event === "queued") {
    return (
      <View style={styles.block}>
        <View style={styles.row}>
          <Time at={entry.at} styles={styles} />
          <Text style={styles.whoSession}>← Session</Text>
          <Pressable style={styles.grow} onPress={toggle}>
            <Text style={styles.text}>
              {entry.headline ?? "A result"}
              <Text style={styles.muted}> {open ? "▾" : "▸"}</Text>
            </Text>
          </Pressable>
        </View>
        {open && entry.text ? <Markdown>{entry.text}</Markdown> : null}
      </View>
    );
  }
  if (entry.event === "auto-read") {
    return (
      <Text style={styles.divider}>
        {clock(entry.at)} ← Session: {entry.headline ?? "a result"} (nothing new
        {entry.reason ? `: ${entry.reason}` : ""}, not said)
      </Text>
    );
  }
  const waited =
    typeof entry.waitedMs === "number" ? ` after ${Math.round(entry.waitedMs / 1000)} s` : "";
  return (
    <Text style={styles.divider}>
      {clock(entry.at)} {entry.event === "read" ? `told you${waited}` : `heads-up given${waited}`}
    </Text>
  );
}

function CardRow({
  entry,
  styles,
  navigation,
}: {
  entry: TranscriptEntry;
  styles: Styles;
  navigation: Navigation;
}) {
  const session = entry.session;
  const openSession = navigation?.openAgent;
  const markdown = entry.markdown ?? "";
  const copy = useCallback(() => void copyText(markdown), [markdown]);
  const agentId = session?.agentId;
  const open = useCallback(() => {
    if (agentId) openSession?.({ agentId });
  }, [agentId, openSession]);
  return (
    <View style={styles.card}>
      <View style={styles.row}>
        <Time at={entry.at} styles={styles} />
        <Text style={styles.whoVoice}>For you</Text>
        <Text style={styles.cardTitle}>{entry.title ?? "From the voice agent"}</Text>
        <Pressable onPress={copy}>
          <Text style={styles.action}>Copy</Text>
        </Pressable>
      </View>
      <Markdown>{markdown}</Markdown>
      {session ? (
        <Pressable disabled={!openSession} onPress={open}>
          <Text style={styles.source}>From session {session.title ?? session.agentId}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function useStyles(theme: PluginAgentPanelProps["theme"], compact: boolean) {
  return useMemo(
    () =>
      StyleSheet.create({
        screen: { flex: 1, backgroundColor: theme.colors.surface0 },
        content: { padding: compact ? 12 : 20, gap: 10 },
        row: { flexDirection: "row", gap: 8, alignItems: "flex-start" },
        block: { gap: 6 },
        grow: { flex: 1 },
        time: { color: theme.colors.foregroundMuted, width: 64, fontVariant: ["tabular-nums"] },
        who: { color: theme.colors.foreground, fontWeight: "600", width: 88 },
        whoVoice: { color: theme.colors.foreground, fontWeight: "600", width: 88 },
        whoSession: { color: theme.colors.foregroundMuted, fontWeight: "600", width: 88 },
        text: { color: theme.colors.foreground, flex: 1 },
        live: { color: theme.colors.foregroundMuted, flex: 1, fontStyle: "italic" },
        muted: { color: theme.colors.foregroundMuted },
        divider: { color: theme.colors.foregroundMuted, fontSize: 12, textAlign: "center" },
        card: {
          gap: 8,
          padding: 12,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        cardTitle: { color: theme.colors.foreground, fontWeight: "600", flex: 1 },
        action: { color: theme.colors.foregroundMuted, textDecorationLine: "underline" },
        source: { color: theme.colors.foregroundMuted, fontSize: 12 },
      }),
    [theme, compact],
  );
}

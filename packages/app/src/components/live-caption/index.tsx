import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { tailCaption } from "./tail";

interface LiveCaptionProps {
  /** Words the recognizer will keep. */
  stable: string;
  /** The tail it may still revise, shown dim and italic. */
  unstable: string;
  testID?: string;
}

/**
 * Live words from a streaming STT, in a box above the dictation or voice pill: left-aligned,
 * at most four lines, always the latest words (see `tailCaption`), never clipped mid-line.
 */
export function LiveCaption({ stable, unstable, testID }: LiveCaptionProps) {
  const shown = tailCaption(stable, unstable);
  if (!shown.stable && !shown.unstable) return null;
  return (
    <View style={styles.box}>
      <Text style={styles.text} numberOfLines={4} accessibilityLiveRegion="polite" testID={testID}>
        {shown.clipped ? "…" : ""}
        {shown.stable}
        {shown.unstable ? (
          <Text style={styles.unstable}>
            {shown.stable ? " " : ""}
            {shown.unstable}
          </Text>
        ) : null}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  box: {
    alignSelf: "stretch",
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[2],
    borderRadius: theme.borderRadius.xl,
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
  },
  text: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    lineHeight: 22,
    textAlign: "left",
  },
  unstable: {
    fontStyle: "italic",
    opacity: 0.6,
  },
}));

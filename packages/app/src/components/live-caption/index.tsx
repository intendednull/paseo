import { useCallback, useMemo, useRef, useState } from "react";
import { type LayoutChangeEvent, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { FONT_SIZE } from "@/styles/theme";
import { createCaptionFit } from "./fit";
import { CAPTION_ELLIPSIS, tailCaption } from "./tail";

// Until the first layout reports a width, assume a narrow phone.
const FALLBACK_WIDTH = 280;

interface LiveCaptionProps {
  /** Words the recognizer will keep. */
  stable: string;
  /** The tail it may still revise, shown dim and italic. */
  unstable: string;
  testID?: string;
}

/**
 * Live words from a streaming STT, in a box above the dictation or voice pill: one left-aligned
 * line of fixed height, so it never pushes the UI around, always showing the latest words that
 * fit its width (see `tailCaption`).
 */
export function LiveCaption({ stable, unstable, testID }: LiveCaptionProps) {
  const textRef = useRef<Text>(null);
  const [width, setWidth] = useState(0);
  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    setWidth(Math.floor(event.nativeEvent.layout.width));
  }, []);
  const fits = useMemo(
    () => createCaptionFit(textRef.current, width || FALLBACK_WIDTH, FONT_SIZE.base),
    [width],
  );
  const shown = tailCaption(stable, unstable, fits);
  if (!shown.stable && !shown.unstable) return null;
  return (
    <View style={styles.box}>
      <Text
        ref={textRef}
        onLayout={handleLayout}
        style={styles.text}
        numberOfLines={1}
        ellipsizeMode="head"
        accessibilityLiveRegion="polite"
        testID={testID}
      >
        {shown.clipped ? CAPTION_ELLIPSIS : ""}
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

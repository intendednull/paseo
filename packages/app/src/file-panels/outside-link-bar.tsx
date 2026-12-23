import { useCallback } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { AppearanceText as Text } from "@/appearance/text";
import { Button } from "@/components/ui/button";
import { useToast } from "@/contexts/toast-api-context";
import { copyToClipboard } from "@/utils/copy-to-clipboard";

/** The address of a web link clicked inside a preview, to copy: a preview opens nothing itself. */
export function OutsideLinkBar({ url, onClose }: { url: string; onClose: () => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const copy = useCallback(() => {
    void copyToClipboard(url).then(
      () => toast.copied(t("workspace.linkActions.linkCopiedLabel")),
      () => toast.error(t("outsideLinks.copyFailed")),
    );
  }, [t, toast, url]);
  return (
    <View style={styles.bar} testID="outside-link-bar">
      <View style={styles.words}>
        <Text style={styles.hint}>{t("outsideLinks.previewHint")}</Text>
        <Text selectable style={styles.address} testID="outside-link-address">
          {url}
        </Text>
      </View>
      <Button size="sm" variant="default" onPress={copy} testID="outside-link-copy">
        {t("workspace.linkActions.copyLink")}
      </Button>
      <Button size="sm" variant="ghost" onPress={onClose} testID="outside-link-close">
        {t("outsideLinks.close")}
      </Button>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  bar: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    padding: theme.spacing[3],
    maxHeight: "40%",
    overflow: "hidden",
    borderTopWidth: theme.borderWidth[1],
    borderTopColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
  },
  words: { flex: 1, minWidth: 0, gap: theme.spacing[1] },
  hint: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  address: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    overflowWrap: "anywhere",
  },
}));

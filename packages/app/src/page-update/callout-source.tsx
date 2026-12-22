import { useEffect, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { getIsElectron, isWeb } from "@/constants/platform";
import { useSidebarCallouts } from "@/contexts/sidebar-callout-context";
import { useToast } from "@/contexts/toast-api-context";
import { useVoiceOptional } from "@/contexts/voice-context";
import { useIsDictationActive } from "@/dictation/activity";
import { useStableEvent } from "@/hooks/use-stable-event";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { flushDraftPersistStorage } from "@/stores/draft-store";
import { fetchServedBuild, PageUpdateMonitor, readPageBuild } from "./monitor";
import { startPageUpdateChecks } from "./triggers";

const CALLOUT_PRIORITY = 200;

function createMonitor(): PageUpdateMonitor | null {
  if (!isWeb || getIsElectron() || typeof window === "undefined") return null;
  const build = readPageBuild(window);
  return build === null ? null : new PageUpdateMonitor(build, fetchServedBuild);
}

// Outside React, so a remount keeps a dismissal.
const pageUpdateMonitor = createMonitor();

/** Offers a reload once the server that serves this page has a newer build. */
export function PageUpdateCalloutSource() {
  return pageUpdateMonitor ? <PageUpdateCallout monitor={pageUpdateMonitor} /> : null;
}

export function PageUpdateCallout({
  monitor,
  reloadPage = reloadWindow,
}: {
  monitor: PageUpdateMonitor;
  reloadPage?: () => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const callouts = useSidebarCallouts();
  const offer = useSyncExternalStore(monitor.subscribe, monitor.getOffer, monitor.getOffer);
  const isDictating = useIsDictationActive();
  const voice = useVoiceOptional();
  const isSpeaking = isDictating || voice?.isVoiceMode === true || voice?.isVoiceSwitching === true;

  useEffect(
    () =>
      startPageUpdateChecks({
        hosts: getHostRuntimeStore(),
        check: () => void monitor.check(),
      }),
    [monitor],
  );

  const reload = useStableEvent(async () => {
    if (!(await flushDraftPersistStorage())) {
      toast.error(t("pageUpdate.saveFailed"));
      return;
    }
    reloadPage();
  });

  useEffect(() => {
    if (offer === null || isSpeaking) return;
    return callouts.show({
      id: "page-update",
      priority: CALLOUT_PRIORITY,
      title: t("pageUpdate.title"),
      description: t("pageUpdate.description"),
      actions: [
        { label: t("pageUpdate.reload"), onPress: () => void reload(), variant: "primary" },
      ],
      // Not a dismissal key: those are remembered for good, and this one ends with the page.
      onDismiss: monitor.dismiss,
      testID: "page-update-callout",
    });
  }, [callouts, isSpeaking, monitor, offer, reload, t]);

  return null;
}

function reloadWindow(): void {
  window.location.reload();
}

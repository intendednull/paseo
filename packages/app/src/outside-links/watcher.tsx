import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { isWeb } from "@/constants/platform";
import { useToast } from "@/contexts/toast-api-context";
import { useStableEvent } from "@/hooks/use-stable-event";
import { openExternalUrl } from "@/utils/open-external-url";
import { outsideLinkOpener, watchOutsideLinks } from "./page";

const isNeeded = isWeb && outsideLinkOpener() !== null;

/** Mounted once: lets links leave a window that reaches only its host. */
export function OutsideLinkWatcher() {
  return isNeeded ? <Watcher /> : null;
}

function Watcher() {
  const { t } = useTranslation();
  const toast = useToast();
  const open = useStableEvent((url: string) => {
    void openExternalUrl(url).catch((error) => {
      console.warn("[OutsideLinks] Failed to open a link", error);
      toast.error(t("workspace.linkActions.openFailed"));
    });
  });
  useEffect(() => watchOutsideLinks(open), [open]);
  return null;
}

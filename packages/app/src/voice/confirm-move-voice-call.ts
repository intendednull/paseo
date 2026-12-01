import { i18n } from "@/i18n/i18next";
import { confirmDialog } from "@/utils/confirm-dialog";

/** Asks before a call with one session moves to another. */
export function confirmMoveVoiceCall(): Promise<boolean> {
  return confirmDialog({
    title: i18n.t("composer.voice.call.moveTitle"),
    message: i18n.t("composer.voice.call.moveMessage"),
    confirmLabel: i18n.t("composer.voice.call.moveConfirm"),
    cancelLabel: i18n.t("composer.voice.call.moveCancel"),
  });
}

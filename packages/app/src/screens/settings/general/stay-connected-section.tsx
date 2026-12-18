import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { SettingsCard, SettingsSection, SettingsSelect } from "@/components/settings";
import {
  requestAlertPermission,
  startStayConnected,
  STAY_CONNECTED_MODES,
  type StayConnectedMode,
} from "@/stay-connected";
import { getStayConnectedNative } from "@/stay-connected/native";

/** Fork: Android's "stay connected" mode. Renders nothing where the service does not exist. */
export function StayConnectedSection() {
  const native = getStayConnectedNative();
  if (!native) return null;
  return <StayConnectedSettings />;
}

function StayConnectedSettings() {
  const { t } = useTranslation();
  const controller = startStayConnected();
  const [mode, setMode] = useState<StayConnectedMode>(() => controller.getMode());
  const [permissionDenied, setPermissionDenied] = useState(false);
  const options = useMemo(
    () =>
      STAY_CONNECTED_MODES.map((value) => ({
        value,
        label: t(`settings.stayConnected.options.${value}`),
      })),
    [t],
  );
  const change = useCallback(
    (next: StayConnectedMode) => {
      setMode(next);
      controller.setMode(next);
      if (next === "off") {
        setPermissionDenied(false);
        return;
      }
      void requestAlertPermission().then((granted) => setPermissionDenied(!granted));
    },
    [controller],
  );
  return (
    <SettingsSection title={t("settings.stayConnected.title")}>
      <SettingsCard>
        <SettingsSelect
          label={t("settings.stayConnected.label")}
          hint={
            permissionDenied
              ? t("settings.stayConnected.permissionDenied")
              : t(`settings.stayConnected.descriptions.${mode}`)
          }
          value={mode}
          options={options}
          onValueChange={change}
        />
      </SettingsCard>
    </SettingsSection>
  );
}

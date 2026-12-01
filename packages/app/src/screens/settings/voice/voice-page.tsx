import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { StyleSheet } from "react-native-unistyles";
import type {
  SpeechSettings,
  SpeechSettingsPatch,
  VoiceTtsModel,
} from "@getpaseo/protocol/speech/rpc-schemas";
import {
  SettingsCard,
  SettingsDetailRow,
  SettingsRow,
  SettingsSection,
} from "@/components/settings";
import { Alert } from "@/components/ui/alert";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { DropdownTrigger } from "@/components/ui/dropdown-trigger";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/contexts/toast-api-context";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { SpeechProviderSheet } from "./speech-provider-sheet";
import { useLocalSpeechModels } from "./use-local-speech-models";
import { useVoiceCapabilities } from "./use-voice-capabilities";
import {
  buildBargeInPatch,
  buildReplyStylePatch,
  buildTtsModelOptions,
  buildTtsModelPatch,
  buildVoiceTogglePatch,
  getSpeechSite,
  getVoiceBehaviourRows,
  patchChangesVoiceProviders,
  resolveOpenAiModel,
  resolveVoiceBehaviour,
  summarizeSpeechSite,
  voiceBehaviourFieldPath,
  VOICE_BARGE_IN_MODES,
  VOICE_REPLY_STYLES,
  VOICE_TOGGLES,
  type SpeechSiteId,
  type SpeechSiteSummary,
  type TtsModelOption,
  type VoiceBargeIn,
  type VoiceBehaviourRows,
  type VoiceReplyStyle,
  type VoiceToggleId,
} from "./voice-settings";

type SavePatch = (patch: SpeechSettingsPatch) => Promise<unknown>;
const EMPTY_ENV_OVERRIDES: Record<string, string> = {};

// The sheet mounts fresh for every open (docs/forms.md); `openCount` keys each mount.
interface OpenSheet {
  siteId: SpeechSiteId;
  visible: boolean;
  openCount: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function HostVoicePage({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const toast = useToast();
  const isConnected = useHostRuntimeIsConnected(serverId);
  const supported = useHostFeature(serverId, "speechSettings");
  const { config, patchConfig } = useDaemonConfig(serverId);
  const localModels = useLocalSpeechModels(serverId);
  const { refresh: refreshModels } = localModels;
  const voiceCapabilities = useVoiceCapabilities(serverId);
  const { refresh: refreshCapabilities } = voiceCapabilities;
  const [sheet, setSheet] = useState<OpenSheet | null>(null);

  // Selecting a model changes which models are in use, so the catalog is re-read after a save.
  const save = useCallback<SavePatch>(
    async (patch) => {
      await patchConfig({ features: patch });
      refreshModels();
      if (patchChangesVoiceProviders(patch)) refreshCapabilities();
    },
    [patchConfig, refreshModels, refreshCapabilities],
  );
  const saveSwitch = useCallback(
    (patch: SpeechSettingsPatch) => {
      save(patch).catch((error: unknown) => {
        toast.error(`${t("settings.voice.saveError")}: ${errorMessage(error)}`);
      });
    },
    [save, t, toast],
  );
  const setDictationEnabled = useCallback(
    (enabled: boolean) => saveSwitch({ dictation: { enabled } }),
    [saveSwitch],
  );
  const setVoiceModeEnabled = useCallback(
    (enabled: boolean) => saveSwitch({ voiceMode: { enabled } }),
    [saveSwitch],
  );
  const openSheet = useCallback((siteId: SpeechSiteId) => {
    setSheet((current) => ({
      siteId,
      visible: true,
      openCount: (current?.openCount ?? 0) + 1,
    }));
  }, []);
  const closeSheet = useCallback(() => {
    setSheet((current) => (current ? { ...current, visible: false } : null));
  }, []);
  const dismissSheet = useCallback(() => setSheet(null), []);

  if (!isConnected) {
    return <Alert size="md" variant="warning" title={t("settings.voice.offline")} />;
  }
  if (!supported) {
    return <Alert size="md" variant="warning" title={t("settings.voice.updateHost")} />;
  }
  const features = config?.features;
  if (!features) {
    return (
      <View style={styles.loading}>
        <LoadingSpinner size="large" color={styles.spinnerColor.color} />
      </View>
    );
  }
  const envOverrides = config?.envOverrides ?? EMPTY_ENV_OVERRIDES;
  const siteRow = (siteId: SpeechSiteId, label: string) => (
    <SpeechSiteRow
      siteId={siteId}
      label={label}
      summary={summarizeSpeechSite({
        siteId,
        site: getSpeechSite(features, siteId),
        envOverrides,
        localModels: localModels.models,
      })}
      onOpen={openSheet}
    />
  );
  const sheetSite = sheet ? getSpeechSite(features, sheet.siteId) : null;
  const capabilitiesState = voiceCapabilities.state;
  const capabilities =
    capabilitiesState.status === "loaded" ? capabilitiesState.capabilities : null;
  const behaviourRows = getVoiceBehaviourRows({ voiceMode: features.voiceMode, capabilities });

  return (
    <View testID="voice-settings">
      <SettingsSection title={t("settings.voice.dictation.title")} testID="voice-dictation">
        <SettingsCard>
          <FeatureSwitchRow
            label={t("settings.voice.dictation.enabled")}
            hint={t("settings.voice.dictation.enabledHint")}
            envVar={envOverrides["features.dictation.enabled"]}
            value={features.dictation.enabled}
            onChange={setDictationEnabled}
          />
          {siteRow("dictation.stt", t("settings.voice.sites.dictationStt"))}
        </SettingsCard>
      </SettingsSection>
      <SettingsSection
        title={t("settings.voice.voiceMode.title")}
        info={t("settings.voice.voiceMode.info")}
        testID="voice-voice-mode"
      >
        <SettingsCard>
          <FeatureSwitchRow
            label={t("settings.voice.voiceMode.enabled")}
            hint={t("settings.voice.voiceMode.enabledHint")}
            envVar={envOverrides["features.voiceMode.enabled"]}
            value={features.voiceMode.enabled}
            onChange={setVoiceModeEnabled}
          />
          {siteRow("voiceMode.stt", t("settings.voice.sites.voiceModeStt"))}
          {siteRow("voiceMode.tts", t("settings.voice.sites.voiceModeTts"))}
          {behaviourRows.ttsModel ? (
            <TtsModelRow
              voiceMode={features.voiceMode}
              models={capabilities?.tts?.models ?? []}
              onSave={saveSwitch}
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>
      {capabilitiesState.status === "unsupported" ? null : (
        <VoiceBehaviourSection
          voiceMode={features.voiceMode}
          rows={behaviourRows}
          capabilitiesError={capabilitiesState.status === "error"}
          envOverrides={envOverrides}
          onSave={saveSwitch}
        />
      )}
      {sheet && sheetSite && sheetSite.provider !== "unknown" ? (
        <SpeechProviderSheet
          key={sheet.openCount}
          title={siteLabel(t, sheet.siteId)}
          siteId={sheet.siteId}
          site={sheetSite}
          envOverrides={envOverrides}
          localModels={localModels}
          visible={sheet.visible}
          onClose={closeSheet}
          onDismiss={dismissSheet}
          save={save}
        />
      ) : null}
    </View>
  );
}

function siteLabel(t: TFunction, siteId: SpeechSiteId): string {
  switch (siteId) {
    case "dictation.stt":
      return t("settings.voice.sites.dictationStt");
    case "voiceMode.stt":
      return t("settings.voice.sites.voiceModeStt");
    case "voiceMode.tts":
      return t("settings.voice.sites.voiceModeTts");
  }
}

function FeatureSwitchRow({
  label,
  hint,
  envVar,
  value,
  onChange,
}: {
  label: string;
  hint: string;
  envVar: string | undefined;
  value: boolean;
  onChange: (value: boolean) => void;
}) {
  const { t } = useTranslation();
  return (
    <SettingsRow label={label} hint={envVar ? t("settings.voice.setBy", { name: envVar }) : hint}>
      <Switch
        value={value}
        onValueChange={onChange}
        disabled={Boolean(envVar)}
        accessibilityLabel={label}
      />
    </SettingsRow>
  );
}

function TtsModelRow({
  voiceMode,
  models,
  onSave,
}: {
  voiceMode: SpeechSettings["voiceMode"];
  models: readonly VoiceTtsModel[];
  onSave: (patch: SpeechSettingsPatch) => void;
}) {
  const { t } = useTranslation();
  const savedModel = typeof voiceMode.tts.model === "string" ? voiceMode.tts.model : undefined;
  const selected = resolveOpenAiModel("tts", savedModel);
  const options = buildTtsModelOptions(models, selected);
  const label = t("settings.voice.voice");
  const choose = useCallback(
    (id: string) => {
      const model = models.find((entry) => entry.id === id);
      if (model && id !== selected) onSave(buildTtsModelPatch(model));
    },
    [models, onSave, selected],
  );
  return (
    <SettingsRow label={label} testID="voice-tts-model">
      <DropdownMenu>
        <DropdownTrigger accessibilityLabel={`${label}: ${selected}`}>{selected}</DropdownTrigger>
        <DropdownMenuContent
          side="bottom"
          align="end"
          minWidth={220}
          maxWidth={360}
          testID="voice-tts-model-menu"
        >
          {options.map((option) => (
            <TtsModelItem
              key={option.value}
              option={option}
              selected={option.value === selected}
              onSelect={choose}
            />
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </SettingsRow>
  );
}

function TtsModelItem({
  option,
  selected,
  onSelect,
}: {
  option: TtsModelOption;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  const select = useCallback(() => onSelect(option.value), [onSelect, option.value]);
  return (
    <DropdownMenuItem
      selected={selected}
      description={option.description}
      onSelect={select}
      testID={`voice-tts-model-${option.value}`}
    >
      {option.label}
    </DropdownMenuItem>
  );
}

function VoiceBehaviourSection({
  voiceMode,
  rows,
  capabilitiesError,
  envOverrides,
  onSave,
}: {
  voiceMode: SpeechSettings["voiceMode"];
  rows: VoiceBehaviourRows;
  capabilitiesError: boolean;
  envOverrides: Record<string, string>;
  onSave: (patch: SpeechSettingsPatch) => void;
}) {
  const { t } = useTranslation();
  const behaviour = resolveVoiceBehaviour(voiceMode);
  const saveBargeIn = useCallback(
    (bargeIn: VoiceBargeIn) => onSave(buildBargeInPatch(bargeIn)),
    [onSave],
  );
  const saveReplyStyle = useCallback(
    (replyStyle: VoiceReplyStyle) => onSave(buildReplyStylePatch(replyStyle)),
    [onSave],
  );
  const bargeInEnv = envOverrides[voiceBehaviourFieldPath("bargeIn")];
  const replyStyleEnv = envOverrides[voiceBehaviourFieldPath("replyStyle")];
  return (
    <SettingsSection title={t("settings.voice.behaviour.title")} testID="voice-behaviour">
      <SettingsCard>
        {VOICE_TOGGLES.filter((id) => rows.toggles[id]).map((id) => (
          <VoiceToggleRow
            key={id}
            id={id}
            value={behaviour.toggles[id]}
            envVar={envOverrides[voiceBehaviourFieldPath(id)]}
            onSave={onSave}
          />
        ))}
        {rows.bargeIn ? (
          <SettingsRow
            label={t("settings.voice.behaviour.bargeIn")}
            hint={
              bargeInEnv
                ? t("settings.voice.setBy", { name: bargeInEnv })
                : bargeInHint(t, behaviour.bargeIn)
            }
            testID="voice-behaviour-bargeIn"
          >
            <SegmentedControl<VoiceBargeIn>
              value={behaviour.bargeIn}
              onValueChange={saveBargeIn}
              options={VOICE_BARGE_IN_MODES.map((mode) => ({
                value: mode,
                label: bargeInLabel(t, mode),
                disabled: Boolean(bargeInEnv),
                testID: `voice-behaviour-bargeIn-${mode}`,
              }))}
            />
          </SettingsRow>
        ) : null}
        {rows.replyStyle ? (
          <SettingsRow
            label={t("settings.voice.behaviour.replyStyle")}
            hint={replyStyleEnv ? t("settings.voice.setBy", { name: replyStyleEnv }) : undefined}
            testID="voice-behaviour-replyStyle"
          >
            <SegmentedControl<VoiceReplyStyle>
              value={behaviour.replyStyle}
              onValueChange={saveReplyStyle}
              options={VOICE_REPLY_STYLES.map((style) => ({
                value: style,
                label: replyStyleLabel(t, style),
                disabled: Boolean(replyStyleEnv),
                testID: `voice-behaviour-replyStyle-${style}`,
              }))}
            />
          </SettingsRow>
        ) : null}
      </SettingsCard>
      {capabilitiesError ? (
        <Text style={styles.note}>{t("settings.voice.behaviour.capabilitiesError")}</Text>
      ) : null}
    </SettingsSection>
  );
}

function VoiceToggleRow({
  id,
  value,
  envVar,
  onSave,
}: {
  id: VoiceToggleId;
  value: boolean;
  envVar: string | undefined;
  onSave: (patch: SpeechSettingsPatch) => void;
}) {
  const { t } = useTranslation();
  const change = useCallback(
    (enabled: boolean) => onSave(buildVoiceTogglePatch(id, enabled)),
    [id, onSave],
  );
  const copy = toggleCopy(t, id);
  return (
    <FeatureSwitchRow
      label={copy.label}
      hint={copy.hint}
      envVar={envVar}
      value={value}
      onChange={change}
    />
  );
}

function toggleCopy(t: TFunction, id: VoiceToggleId): { label: string; hint: string } {
  switch (id) {
    case "voiceLock":
      return {
        label: t("settings.voice.behaviour.voiceLock"),
        hint: t("settings.voice.behaviour.voiceLockHint"),
      };
    case "turnDecider":
      return {
        label: t("settings.voice.behaviour.turnDecider"),
        hint: t("settings.voice.behaviour.turnDeciderHint"),
      };
    case "operatorTone":
      return {
        label: t("settings.voice.behaviour.operatorTone"),
        hint: t("settings.voice.behaviour.operatorToneHint"),
      };
    case "shortSpeech":
      return {
        label: t("settings.voice.behaviour.shortSpeech"),
        hint: t("settings.voice.behaviour.shortSpeechHint"),
      };
  }
}

function bargeInLabel(t: TFunction, mode: VoiceBargeIn): string {
  return mode === "soft"
    ? t("settings.voice.behaviour.bargeInSoft")
    : t("settings.voice.behaviour.bargeInHard");
}

function bargeInHint(t: TFunction, mode: VoiceBargeIn): string {
  return mode === "soft"
    ? t("settings.voice.behaviour.bargeInSoftHint")
    : t("settings.voice.behaviour.bargeInHardHint");
}

function replyStyleLabel(t: TFunction, style: VoiceReplyStyle): string {
  switch (style) {
    case "brief":
      return t("settings.voice.behaviour.replyBrief");
    case "normal":
      return t("settings.voice.behaviour.replyNormal");
    case "detailed":
      return t("settings.voice.behaviour.replyDetailed");
  }
}

function SpeechSiteRow({
  siteId,
  label,
  summary,
  onOpen,
}: {
  siteId: SpeechSiteId;
  label: string;
  summary: SpeechSiteSummary;
  onOpen: (siteId: SpeechSiteId) => void;
}) {
  const { t } = useTranslation();
  const open = useCallback(() => onOpen(siteId), [onOpen, siteId]);
  return (
    <SettingsDetailRow
      label={label}
      summary={summaryLabel(t, summary)}
      onPress={open}
      disabled={summary.kind === "unknown"}
      testID={`voice-site-${siteId}`}
    />
  );
}

function summaryLabel(t: TFunction, summary: SpeechSiteSummary): string {
  switch (summary.kind) {
    case "local":
      return summary.model
        ? `${t("settings.voice.providers.local")} · ${summary.model}`
        : t("settings.voice.providers.local");
    case "openai":
      return `${t("settings.voice.providers.openai")} · ${
        summary.missingKey ? t("settings.voice.openai.missingKey") : summary.model
      }`;
    case "unknown":
      return t("settings.voice.unknownProvider", { provider: summary.provider });
  }
}

const styles = StyleSheet.create((theme) => ({
  loading: {
    paddingVertical: theme.spacing[8],
    alignItems: "center",
  },
  spinnerColor: {
    color: theme.colors.foregroundMuted,
  },
  note: {
    marginLeft: theme.spacing[1],
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
}));

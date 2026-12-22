import ChevronRight from "lucide-react-native/icons/chevron-right";
import TriangleAlert from "lucide-react-native/icons/triangle-alert";
import { useCallback, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { PressHighlight } from "@/components/ui/press-highlight";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { extraMutedIconColorMapping } from "@/components/ui/icon-button-chrome";
import {
  breakdownSegments,
  formatEndLabel,
  rowsForMeasure,
  type UsageBreakdownItem,
} from "./breakdown";
import { UsageDatapointLine } from "./datapoint-line";
import { formatAgo } from "./format";
import type { UsageBreakdown } from "./types";
import { useRelativeTimeTick } from "./use-relative-time-tick";

type Alert = NonNullable<UsageBreakdown["alerts"]>[number];
type Measure = UsageBreakdown["measures"][number];

const ThemedChevron = withUnistyles(ChevronRight);
const ThemedAlertIcon = withUnistyles(TriangleAlert);
const alertIconMapping = {
  warning: (theme: { colors: { statusWarning: string } }) => ({
    color: theme.colors.statusWarning,
  }),
  danger: (theme: { colors: { statusDanger: string } }) => ({ color: theme.colors.statusDanger }),
};

/**
 * What an amount is made of: anything that needs a look, the totals, then rows that add up to the
 * measure picked in the switch. A row that is made of others opens to show them.
 */
export function UsageBreakdownView({
  breakdown,
  stale,
  successfulAt,
  renderTotal,
}: {
  breakdown: UsageBreakdown;
  /** They could not be refreshed: these figures are from `successfulAt`. */
  stale: boolean;
  successfulAt: string | null;
  /** Wraps a total whose balance the user can pin. */
  renderTotal: (measure: Measure, children: ReactNode) => ReactNode;
}) {
  const { t } = useTranslation();
  const now = useRelativeTimeTick({ enabled: true });
  const { measures, rows, alerts, notes } = breakdown;
  const [picked, setPicked] = useState<string | null>(null);
  const measure = measures.find((candidate) => candidate.id === picked) ?? measures[0];
  const [toggled, setToggled] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const toggle = useCallback(
    (path: string, open: boolean) => setToggled((current) => new Map(current).set(path, open)),
    [],
  );
  const options = useMemo(
    () =>
      measures.map(({ id, shortLabel }) => ({
        value: id,
        label: shortLabel,
        testID: `usage-breakdown-measure-${id}`,
      })),
    [measures],
  );
  const segments = useMemo(() => breakdownSegments(rows, measure.id), [measure.id, rows]);
  const shown = useMemo(() => rowsForMeasure(rows, measure.id), [measure.id, rows]);
  const colorOf = useMemo(
    () => new Map(segments.map((segment) => [segment.id, segment.colorIndex])),
    [segments],
  );
  const age = stale ? formatAgo(successfulAt, now, t) : null;

  return (
    <View style={styles.container} testID="usage-breakdown">
      {age ? (
        <Text style={styles.stale} testID="usage-breakdown-stale">
          {t("providerUsage.breakdown.lastKnown", { relativeTime: age })}
        </Text>
      ) : null}
      {alerts?.map((alert) => (
        <BreakdownAlert key={alert.id} alert={alert} now={now} readAt={successfulAt} />
      ))}
      <View style={styles.totals}>
        {measures.map((candidate) => (
          <View key={candidate.id} style={styles.total}>
            {renderTotal(candidate, <BreakdownTotal measure={candidate} stale={stale} />)}
          </View>
        ))}
      </View>
      {measures.length > 1 ? (
        <View role="group" aria-label={t("providerUsage.breakdown.showBy")} style={styles.switch}>
          <SegmentedControl
            options={options}
            value={measure.id}
            onValueChange={setPicked}
            size="sm"
            touchLine
            testID="usage-breakdown-switch"
          />
        </View>
      ) : null}
      {segments.length > 1 ? (
        <View
          style={styles.strip}
          aria-hidden
          importantForAccessibility="no-hide-descendants"
          accessibilityElementsHidden
          testID="usage-breakdown-strip"
        >
          {segments.map((segment) => (
            <StripSegment key={segment.id} share={segment.share} colorIndex={segment.colorIndex} />
          ))}
        </View>
      ) : null}
      <View>
        {shown.map((row) => (
          <BreakdownRow
            key={row.id}
            row={row}
            measure={measure}
            colorIndex={segments.length > 1 ? colorOf.get(row.id) : undefined}
            toggled={toggled}
            onToggle={toggle}
            now={now}
            readAt={successfulAt}
          />
        ))}
      </View>
      {measure.about?.length ? <BreakdownAbout key={measure.id} notes={measure.about} /> : null}
      {notes?.length ? (
        <View style={styles.notes}>
          {notes.map((note) => (
            <Text key={note} style={styles.note}>
              {note}
            </Text>
          ))}
        </View>
      ) : null}
    </View>
  );
}

// The line is as low as the notes around it; a finger gets more.
const ABOUT_HIT_SLOP = { top: 10, bottom: 10 };

function BreakdownAbout({ notes }: { notes: readonly string[] }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const toggle = useCallback(() => setOpen((current) => !current), []);
  const accessibilityState = useMemo(() => ({ expanded: open }), [open]);
  return (
    <View>
      <PressHighlight
        onPress={toggle}
        accessibilityRole="button"
        accessibilityState={accessibilityState}
        aria-expanded={open}
        style={styles.aboutPress}
        hitSlop={ABOUT_HIT_SLOP}
        testID="usage-breakdown-about"
      >
        <DisclosureChevron open={open} />
        <Text style={styles.note}>{t("providerUsage.breakdown.about")}</Text>
      </PressHighlight>
      {open ? (
        <View style={styles.aboutNotes}>
          {notes.map((note) => (
            <Text key={note} style={styles.note}>
              {note}
            </Text>
          ))}
        </View>
      ) : null}
    </View>
  );
}

function DisclosureChevron({ open }: { open: boolean }) {
  const style = useMemo(() => [styles.lead, open && styles.chevronOpen], [open]);
  return (
    <View style={style} aria-hidden>
      <ThemedChevron size={14} uniProps={extraMutedIconColorMapping} />
    </View>
  );
}

function BreakdownAlert({
  alert,
  now,
  readAt,
}: {
  alert: Alert;
  now: number;
  readAt: string | null;
}) {
  const { t } = useTranslation();
  const danger = alert.tone === "danger";
  const detail = [alert.detail, formatEndLabel(alert.endsAt, now, t, readAt)]
    .filter(Boolean)
    .join(" · ");
  const boxStyle = useMemo(
    () => [styles.alert, danger ? styles.alertDanger : styles.alertWarning],
    [danger],
  );
  return (
    <View style={boxStyle} testID={`usage-breakdown-alert-${alert.id}`}>
      <View style={styles.alertIcon} aria-hidden>
        <ThemedAlertIcon
          size={14}
          uniProps={danger ? alertIconMapping.danger : alertIconMapping.warning}
        />
      </View>
      <View style={styles.alertText}>
        <Text style={styles.alertTitle}>{alert.title}</Text>
        {detail ? <Text style={styles.alertDetail}>{detail}</Text> : null}
      </View>
    </View>
  );
}

function BreakdownTotal({ measure, stale }: { measure: Measure; stale: boolean }) {
  const amountStyle = useMemo(
    () => [styles.totalAmount, stale && styles.totalAmountRetained],
    [stale],
  );
  return (
    <>
      <Text style={styles.totalLabel}>{measure.label}</Text>
      <Text testID={`usage-breakdown-total-${measure.id}`}>
        <Text style={amountStyle}>{measure.total}</Text>
        {measure.suffix ? <Text style={styles.totalSuffix}>{` ${measure.suffix}`}</Text> : null}
      </Text>
      {measure.note ? <Text style={styles.note}>{measure.note}</Text> : null}
    </>
  );
}

function BreakdownRow({
  row,
  measure,
  colorIndex,
  toggled,
  onToggle,
  now,
  readAt,
  level = 0,
  parent = "",
}: {
  row: UsageBreakdownItem;
  measure: Measure;
  /** Undefined where there is no strip, or the row has no part in it. */
  colorIndex?: number | null;
  /** Rows the user opened or closed, by path: an inner row may share an outer one's ID. */
  toggled: ReadonlyMap<string, boolean>;
  onToggle: (path: string, open: boolean) => void;
  now: number;
  readAt: string | null;
  level?: number;
  parent?: string;
}) {
  const path = `${parent}/${row.id}`;
  const open = toggled.get(path) ?? row.open ?? false;
  const children = useMemo(() => rowsForMeasure(row.rows, measure.id), [measure.id, row.rows]);
  const press = useCallback(() => onToggle(path, !open), [onToggle, open, path]);
  const accessibilityState = useMemo(() => ({ expanded: open }), [open]);
  const outer = level === 0;
  const line = (
    <RowLine
      row={row}
      measure={measure}
      colorIndex={colorIndex}
      now={now}
      readAt={readAt}
      strong={outer}
    />
  );
  if (children.length === 0) {
    return (
      <View style={outer ? styles.row : styles.innerRow} testID={`usage-breakdown-row-${row.id}`}>
        <View style={styles.lead} />
        {line}
      </View>
    );
  }
  return (
    <View style={outer ? styles.rowGroup : null}>
      <PressHighlight
        onPress={press}
        accessibilityRole="button"
        accessibilityState={accessibilityState}
        aria-expanded={open}
        style={outer ? styles.rowPress : styles.innerRow}
        testID={`usage-breakdown-row-${row.id}`}
      >
        <DisclosureChevron open={open} />
        {line}
      </PressHighlight>
      {open ? (
        <View
          style={outer ? styles.children : styles.innerChildren}
          testID={`usage-breakdown-rows-${row.id}`}
        >
          {row.note ? <Text style={styles.rowNote}>{row.note}</Text> : null}
          {children.map((child) => (
            <BreakdownRow
              key={child.id}
              row={child}
              measure={measure}
              toggled={toggled}
              onToggle={onToggle}
              now={now}
              readAt={readAt}
              level={level + 1}
              parent={path}
            />
          ))}
        </View>
      ) : null}
    </View>
  );
}

function RowLine({
  row,
  measure,
  colorIndex,
  now,
  readAt,
  strong = false,
}: {
  row: UsageBreakdownItem;
  measure: Measure;
  colorIndex?: number | null;
  now: number;
  readAt: string | null;
  strong?: boolean;
}) {
  const { t } = useTranslation();
  const value = row.values[measure.id];
  const labelStyle = useMemo(
    () => [
      styles.label,
      strong && styles.labelStrong,
      row.tone === "danger" && styles.labelDanger,
      row.tone === "warning" && styles.labelWarning,
    ],
    [row.tone, strong],
  );
  return (
    <View style={styles.line}>
      <View style={styles.lineTop}>
        {colorIndex === undefined ? null : <ColorDot colorIndex={colorIndex} />}
        <Text style={labelStyle}>{row.label}</Text>
        <Text style={styles.value}>{value?.text}</Text>
      </View>
      <UsageDatapointLine
        datapoints={[
          row.detail ?? null,
          formatEndLabel(row.endsAt, now, t, readAt),
          value?.detail ?? null,
        ]}
      />
    </View>
  );
}

function StripSegment({ share, colorIndex }: { share: number; colorIndex: number | null }) {
  const style = useMemo(
    () => [styles.segment, segmentColor(colorIndex), { flexGrow: share }],
    [colorIndex, share],
  );
  return <View style={style} />;
}

function ColorDot({ colorIndex }: { colorIndex: number | null }) {
  const style = useMemo(() => [styles.dot, segmentColor(colorIndex)], [colorIndex]);
  return <View style={style} aria-hidden />;
}

function segmentColor(colorIndex: number | null) {
  switch (colorIndex) {
    case 0:
      return styles.color0;
    case 1:
      return styles.color1;
    case 2:
      return styles.color2;
    case 3:
      return styles.color3;
    case 4:
      return styles.color4;
    default:
      return styles.colorOther;
  }
}

// Five hues stepped for each scheme and checked as neighbours for colour-vision deficiency. The
// row beside each dot names it, so no meaning rests on the colour alone.
const STRIP_COLORS = {
  light: ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac"],
  dark: ["#338ced", "#e76624", "#00a888", "#d28e05", "#e24d8b"],
} as const;

function stripColor(index: 0 | 1 | 2 | 3 | 4, colorScheme: "light" | "dark"): string {
  // As identityForeground does: Unistyles first reads a sheet with a theme that names no scheme.
  return colorScheme === "light" ? STRIP_COLORS.light[index] : STRIP_COLORS.dark[index];
}

const styles = StyleSheet.create((theme) => ({
  container: { gap: theme.spacing[3] },
  stale: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    lineHeight: theme.fontSize.sm * 1.4,
  },
  alert: {
    flexDirection: "row",
    gap: theme.spacing[2],
    padding: theme.spacing[3],
    borderRadius: theme.borderRadius.md,
  },
  alertWarning: { backgroundColor: theme.colors.statusWarningTint },
  alertDanger: { backgroundColor: theme.colors.statusDangerTint },
  alertIcon: { paddingTop: 2 },
  alertText: { flex: 1, gap: 2 },
  alertTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  alertDetail: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: theme.fontSize.sm * 1.4,
  },
  // Side by side where both fit, one under the other on a phone.
  totals: {
    flexDirection: "row",
    flexWrap: "wrap",
    columnGap: theme.spacing[6],
    rowGap: theme.spacing[2],
  },
  total: { flexGrow: 1, flexBasis: 200, minWidth: 0 },
  totalLabel: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  totalAmount: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.xl,
    fontWeight: theme.fontWeight.medium,
    fontVariant: ["tabular-nums"],
  },
  totalAmountRetained: { color: theme.colors.foregroundMuted },
  totalSuffix: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  switch: { alignSelf: "flex-start" },
  strip: {
    flexDirection: "row",
    gap: 2,
    height: 6,
    borderRadius: 3,
    overflow: "hidden",
  },
  segment: { flexBasis: 0, minWidth: 2 },
  dot: { width: 8, height: 8, borderRadius: 4, flexShrink: 0, alignSelf: "center" },
  color0: { backgroundColor: stripColor(0, theme.colorScheme) },
  color1: { backgroundColor: stripColor(1, theme.colorScheme) },
  color2: { backgroundColor: stripColor(2, theme.colorScheme) },
  color3: { backgroundColor: stripColor(3, theme.colorScheme) },
  color4: { backgroundColor: stripColor(4, theme.colorScheme) },
  colorOther: { backgroundColor: theme.colors.foregroundExtraMuted },
  rowGroup: { borderTopWidth: 1, borderTopColor: theme.colors.border },
  row: {
    flexDirection: "row",
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
    paddingVertical: theme.spacing[2],
  },
  rowPress: { flexDirection: "row", paddingVertical: theme.spacing[2] },
  // The chevron's column: rows without one keep the same left edge.
  lead: { width: 18, height: 18, alignItems: "flex-start", justifyContent: "center" },
  chevronOpen: { transform: [{ rotate: "90deg" }], alignItems: "center" },
  aboutPress: { flexDirection: "row", paddingVertical: theme.spacing[1] },
  aboutNotes: { paddingLeft: 18, gap: theme.spacing[1] },
  // Inner rows carry the chevron's column themselves, so their text starts on the outer row's rail.
  children: { paddingBottom: theme.spacing[2] },
  innerChildren: { paddingLeft: 18 },
  innerRow: { flexDirection: "row", paddingVertical: theme.spacing[1] },
  rowNote: {
    paddingLeft: 18,
    paddingBottom: theme.spacing[1],
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  line: { flex: 1, minWidth: 0, gap: 1 },
  lineTop: { flexDirection: "row", gap: theme.spacing[2] },
  label: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
  },
  labelStrong: { fontWeight: theme.fontWeight.medium },
  labelWarning: { color: theme.colors.statusWarning },
  labelDanger: { color: theme.colors.statusDanger },
  // A long amount wraps rather than push the label out.
  value: {
    flexShrink: 0,
    maxWidth: "60%",
    textAlign: "right",
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontVariant: ["tabular-nums"],
  },
  notes: { gap: theme.spacing[1] },
  note: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: theme.fontSize.sm * 1.4,
  },
}));

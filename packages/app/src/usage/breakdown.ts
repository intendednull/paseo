import type { TFunction } from "i18next";
import { i18n } from "@/i18n/i18next";
import { formatTimeOfDay, localCalendarDaysBetween } from "@/utils/time";
import type { UsageBreakdown, UsageReportEntry } from "./types";

export type UsageBreakdownRow = UsageBreakdown["rows"][number];
/** A row at any level: only the outer ones start opened, only the innermost have no parts. */
export type UsageBreakdownItem = Omit<UsageBreakdownRow, "rows" | "open"> & {
  open?: boolean;
  rows?: UsageBreakdownItem[];
};

/**
 * Whether a report's figures are old: its last fetch failed, the refresh never reached the host, or the
 * host put it off.
 */
export function isReadingStale(
  entry: Pick<UsageReportEntry, "report" | "forecastStale" | "refreshDeferred">,
): boolean {
  return (
    entry.report.status !== "available" ||
    entry.forecastStale === true ||
    entry.refreshDeferred !== undefined
  );
}

/** How many rows get a colour of their own in the strip; the rest share a neutral one. */
export const BREAKDOWN_COLOR_COUNT = 5;

/**
 * The rows shown under a measure: those with a value for it, largest share first, then the ones
 * without a share in the order the source gave.
 */
export function rowsForMeasure<Row extends UsageBreakdownItem>(
  rows: readonly Row[] | undefined,
  measureId: string,
): Row[] {
  const shown = (rows ?? []).filter((row) => row.values[measureId] !== undefined);
  const share = (row: Row) => row.values[measureId]?.share ?? -1;
  return shown
    .map((row, index) => ({ row, index }))
    .sort((a, b) => share(b.row) - share(a.row) || a.index - b.index)
    .map(({ row }) => row);
}

export interface BreakdownSegment {
  id: string;
  share: number;
  /** The row's own colour, or null for the neutral one. */
  colorIndex: number | null;
}

/**
 * The strip's segments. A row keeps its colour and place under every measure, so switching
 * measures changes only the widths.
 */
export function breakdownSegments(
  rows: readonly UsageBreakdownRow[],
  measureId: string,
): BreakdownSegment[] {
  return rows.flatMap((row, index) => {
    const share = row.values[measureId]?.share ?? 0;
    if (!(share > 0)) return [];
    return [{ id: row.id, share, colorIndex: index < BREAKDOWN_COLOR_COUNT ? index : null }];
  });
}

/**
 * "ends 12:58 PM", "was due Mon 12:58 PM": the end time in the viewer's time zone. An end that came
 * after the reading (`readAt`) is only "due 12:58 PM": whether it ended is not known.
 */
export function formatEndLabel(
  iso: string | undefined,
  now = Date.now(),
  t: TFunction = i18n.t,
  readAt?: string | null,
): string | null {
  if (!iso) return null;
  const at = new Date(iso);
  if (!Number.isFinite(at.getTime())) return null;
  const clock = formatTimeOfDay(at);
  const days = Math.abs(localCalendarDaysBetween(new Date(now), at));
  const day =
    days === 0
      ? null
      : at.toLocaleDateString(
          i18n.resolvedLanguage,
          days <= 6 ? { weekday: "short" } : { weekday: "short", month: "short", day: "numeric" },
        );
  const time = day
    ? t("providerUsage.timing.resetsAtWeekday", { weekday: day, time: clock })
    : clock;
  if (at.getTime() > now) return t("providerUsage.breakdown.ends", { time });
  return readAt && at.getTime() > Date.parse(readAt)
    ? t("providerUsage.breakdown.due", { time })
    : t("providerUsage.breakdown.wasDue", { time });
}

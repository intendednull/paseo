import { IDLE_COMPACTION_INSTRUCTIONS_PATTERN } from "@getpaseo/protocol/messages";
import type { Logger } from "pino";
import { withTimeout } from "../../../utils/promise-timeout.js";

export interface IdleCompactionProviderSettings {
  enabled?: boolean;
  idleMinutes?: number;
  maxIdleMinutes?: number;
  minContextTokens?: number;
  instructions?: string;
}

export interface IdleCompactionSettings {
  enabled: boolean;
  minContextTokens: number;
  idleMinutes?: number;
  maxIdleMinutes?: number;
  instructions?: string;
  providers?: Record<string, IdleCompactionProviderSettings>;
}

export interface ResolvedProviderIdleCompactionPolicy {
  idleMinutes: number;
  maxIdleMinutes: number;
  minContextTokens: number;
  instructions?: string;
}

/**
 * Default focus instructions sent with automatic idle compaction on providers
 * that support compaction instructions (e.g. Claude `/compact <instructions>`).
 */
export const DEFAULT_IDLE_COMPACTION_INSTRUCTIONS =
  "Preserve everything needed to continue: your role and standing rules, current tasks and their state, any running workers/sessions with their ids and what they're doing, open decisions and questions, owed work, and next steps. Note the path of your handoff file if you keep one.";

/**
 * Default per-provider idle compaction settings.
 *
 * Only Claude is enabled by default (54 min trigger before the 60 min
 * prompt-cache window), paired with the operator's chosen 400k minimum
 * context floor in `DEFAULT_IDLE_COMPACTION_SETTINGS`. Other providers are
 * disabled by default and opt-in under `providers.<id>` so operators can
 * configure thresholds matching their backend's actual cache TTL.
 */
export const DEFAULT_IDLE_COMPACTION_PROVIDERS: Readonly<
  Record<
    string,
    Readonly<
      Required<Pick<IdleCompactionProviderSettings, "enabled" | "idleMinutes" | "maxIdleMinutes">>
    >
  >
> = Object.freeze({
  claude: Object.freeze({ enabled: true, idleMinutes: 54, maxIdleMinutes: 60 }),
});

/**
 * Operator's chosen default minimum context floor (400k tokens) and default
 * handoff focus instructions, paired with per-provider idle thresholds in
 * `DEFAULT_IDLE_COMPACTION_PROVIDERS`.
 */
export const DEFAULT_IDLE_COMPACTION_SETTINGS: Readonly<IdleCompactionSettings> = Object.freeze({
  enabled: true,
  minContextTokens: 400_000,
  instructions: DEFAULT_IDLE_COMPACTION_INSTRUCTIONS,
});

export interface IdleCompactionOutcome {
  agentId: string;
  provider: string;
  sessionId: string | null;
  contextTokensBefore: number | null;
  contextTokensAfter: number | null;
  contextWindowMaxTokens: number | null;
  /** The candidate's `lastActivityAt` after compaction; marks the idle window as handled. */
  lastActivityAtAfter: number;
}

/**
 * A captured live runtime capability. Its lifecycle owner revalidates before compacting.
 *
 * Only the session's own prompt cache matters: children run their own sessions, and background
 * tasks make no requests, so neither keeps this cache warm, and compaction keeps the runtime and
 * its background work alive. Neither vetoes idle compaction.
 */
export interface IdleCompactionCandidate {
  readonly identity: object;
  readonly agentId: string;
  readonly provider: string;
  readonly sessionId: string | null;
  /** When the provider last answered a request for this session, i.e. last warmed its cache. */
  readonly lastActivityAt: number;
  readonly contextWindowUsedTokens: number | undefined;
  isEligible(): boolean;
  supportsCompaction?(): Promise<boolean> | boolean;
  readonly supportsCompactionInstructions?: boolean;
  /** Provider veto: true only when a compaction turn can start now. Missing means no. */
  canCompactRuntime?(): Promise<boolean>;
  compactIfEligible(
    revalidate: () => boolean,
    options?: { instructions?: string },
  ): Promise<IdleCompactionOutcome | null>;
}

interface Options {
  settings: IdleCompactionSettings;
  runtimes(): readonly IdleCompactionCandidate[];
  /** True while messages wait for this agent: the turn they start warms the cache anyway. */
  isProtected?(agentId: string): boolean;
  logger: Pick<Logger, "debug" | "info" | "warn">;
  now?: () => number;
  schedule?: (tick: () => void, intervalMs: number) => () => void;
}

export interface IdleCompactionSweepResult {
  compacted: IdleCompactionOutcome[];
  failures: Array<{ agentId: string; error: unknown }>;
}

const SWEEP_INTERVAL_MS = 60_000;
const PROBE_TIMEOUT_MS = 10_000;

function positiveFinite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function normalizeInstructions(value: unknown): string | undefined {
  if (typeof value !== "string" || !IDLE_COMPACTION_INSTRUCTIONS_PATTERN.test(value)) {
    return undefined;
  }
  return value.trim();
}

function defaultMaxIdleMinutes(idleMinutes: number): number {
  return idleMinutes + Math.max(1, Math.ceil(idleMinutes / 9));
}

function normalizeProviderOverrides(
  providers: Record<string, IdleCompactionProviderSettings> | undefined,
): Record<string, IdleCompactionProviderSettings> | undefined {
  if (!providers) return undefined;
  const normalized: Record<string, IdleCompactionProviderSettings> = {};
  for (const [providerId, override] of Object.entries(providers)) {
    if (!providerId || !override || typeof override !== "object") continue;
    const entry: IdleCompactionProviderSettings = {};
    if (typeof override.enabled === "boolean") entry.enabled = override.enabled;
    const idleMinutes = positiveFinite(override.idleMinutes);
    if (idleMinutes !== undefined) entry.idleMinutes = idleMinutes;
    const maxIdleMinutes = positiveFinite(override.maxIdleMinutes);
    if (maxIdleMinutes !== undefined) entry.maxIdleMinutes = maxIdleMinutes;
    const minContextTokens = positiveInteger(override.minContextTokens);
    if (minContextTokens !== undefined) entry.minContextTokens = minContextTokens;
    const instructions = normalizeInstructions(override.instructions);
    if (instructions !== undefined) entry.instructions = instructions;
    if (Object.keys(entry).length > 0) {
      normalized[providerId] = entry;
    }
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export function normalizeIdleCompactionSettings(
  input: Partial<IdleCompactionSettings> | undefined,
): IdleCompactionSettings {
  const idleMinutes = positiveFinite(input?.idleMinutes);
  const maxIdleMinutes = positiveFinite(input?.maxIdleMinutes);
  const minContextTokens =
    positiveInteger(input?.minContextTokens) ?? DEFAULT_IDLE_COMPACTION_SETTINGS.minContextTokens;
  const instructions =
    normalizeInstructions(input?.instructions) ?? DEFAULT_IDLE_COMPACTION_INSTRUCTIONS;
  const providers = normalizeProviderOverrides(input?.providers);
  return {
    enabled: input?.enabled ?? DEFAULT_IDLE_COMPACTION_SETTINGS.enabled,
    minContextTokens,
    instructions,
    ...(idleMinutes !== undefined ? { idleMinutes } : {}),
    ...(maxIdleMinutes !== undefined ? { maxIdleMinutes } : {}),
    ...(providers !== undefined ? { providers } : {}),
  };
}

function resolveMaxIdleMinutes(
  idleMinutes: number,
  override: IdleCompactionProviderSettings | undefined,
  builtin: { maxIdleMinutes: number } | undefined,
  fallbackMax: number | undefined,
): number {
  if (override?.maxIdleMinutes !== undefined) return override.maxIdleMinutes;
  if (override?.idleMinutes === undefined && builtin !== undefined) return builtin.maxIdleMinutes;
  return fallbackMax ?? defaultMaxIdleMinutes(idleMinutes);
}

function resolveInstructions(
  override: IdleCompactionProviderSettings | undefined,
  settings: IdleCompactionSettings,
): string | undefined {
  const raw =
    normalizeInstructions(override?.instructions) ??
    normalizeInstructions(settings.instructions) ??
    DEFAULT_IDLE_COMPACTION_INSTRUCTIONS;
  return raw || undefined;
}

/**
 * Resolve the effective idle compaction policy for one provider.
 * Returns null when idle auto-compaction is disabled or misconfigured for this provider.
 */
export function resolveProviderIdleCompactionPolicy(
  settings: IdleCompactionSettings,
  provider: string,
): ResolvedProviderIdleCompactionPolicy | null {
  if (!settings.enabled) return null;
  const builtin = DEFAULT_IDLE_COMPACTION_PROVIDERS[provider];
  const override = settings.providers?.[provider];
  if (!(override?.enabled ?? builtin?.enabled ?? false)) return null;

  const idleMinutes = override?.idleMinutes ?? builtin?.idleMinutes ?? settings.idleMinutes;
  if (idleMinutes === undefined) return null;

  const maxIdleMinutes = resolveMaxIdleMinutes(
    idleMinutes,
    override,
    builtin,
    settings.maxIdleMinutes,
  );
  if (maxIdleMinutes <= idleMinutes) return null;

  const instructions = resolveInstructions(override, settings);

  return {
    idleMinutes,
    maxIdleMinutes,
    minContextTokens: override?.minContextTokens ?? settings.minContextTokens,
    ...(instructions !== undefined ? { instructions } : {}),
  };
}

export function formatIdleCompactionTimelineMessage(outcome: {
  contextTokensBefore: number | null;
  contextTokensAfter: number | null;
}): string {
  const { contextTokensBefore, contextTokensAfter } = outcome;
  if (contextTokensBefore !== null && contextTokensAfter !== null) {
    return `Auto-compacted idle session before prompt cache expiry (${contextTokensBefore.toLocaleString("en-US")} -> ${contextTokensAfter.toLocaleString("en-US")} tokens).`;
  }
  if (contextTokensBefore !== null) {
    return `Auto-compacted idle session before prompt cache expiry (${contextTokensBefore.toLocaleString("en-US")} tokens before compaction).`;
  }
  return "Auto-compacted idle session before prompt cache expiry.";
}

/** Why a candidate past its idle threshold was not compacted, as logged. */
type IdleCompactionSkipReason =
  | "cache_window_expired"
  | "compaction_unsupported"
  | "not_eligible"
  | "queued_messages"
  | "provider_busy"
  | "admission_refused";

/** Owns idle compaction clocks, safety checks, per-provider policies, and sweep lifetime. */
export function createIdleCompaction(options: Options) {
  const handledActivityAt = new WeakMap<object, number>();
  // One info log per candidate, idle window and reason: the sweep re-checks every minute.
  const loggedSkips = new WeakMap<object, string>();
  let activeSweep: Promise<IdleCompactionSweepResult> | null = null;
  let stopped = false;
  let settings = normalizeIdleCompactionSettings(options.settings);
  let generation = 0;
  const isProtected = options.isProtected ?? (() => false);
  const now = options.now ?? Date.now;

  function logSkip(
    runtime: IdleCompactionCandidate,
    policy: ResolvedProviderIdleCompactionPolicy,
    reason: IdleCompactionSkipReason,
  ): void {
    const key = `${runtime.lastActivityAt}:${reason}`;
    if (loggedSkips.get(runtime.identity) === key) return;
    loggedSkips.set(runtime.identity, key);
    options.logger.info(
      {
        agentId: runtime.agentId,
        provider: runtime.provider,
        sessionId: runtime.sessionId,
        reason,
        cacheAgeMs: now() - runtime.lastActivityAt,
        contextTokens: runtime.contextWindowUsedTokens,
        idleThresholdMinutes: policy.idleMinutes,
        maxIdleMinutes: policy.maxIdleMinutes,
      },
      "Idle compaction skipped",
    );
  }

  async function providerAllows(
    runtime: IdleCompactionCandidate,
    isCurrent: () => boolean,
  ): Promise<boolean> {
    // Fail closed: the target runtime must expose a safety probe.
    if (typeof runtime.canCompactRuntime !== "function") {
      return false;
    }
    const allowed = await withTimeout(
      runtime.canCompactRuntime(),
      PROBE_TIMEOUT_MS,
      `Runtime safety probe timed out for ${runtime.agentId}`,
    ).then(
      (safe) => safe === true,
      (error) => {
        options.logger.debug(
          { agentId: runtime.agentId, provider: runtime.provider, err: error },
          "Idle compaction safety probe failed; failing closed",
        );
        return false;
      },
    );
    return isCurrent() && allowed;
  }

  async function isSupported(
    runtime: IdleCompactionCandidate,
    isCurrent: () => boolean,
  ): Promise<boolean> {
    if (!runtime.supportsCompaction) return false;
    const supported = await withTimeout(
      Promise.resolve(runtime.supportsCompaction()),
      PROBE_TIMEOUT_MS,
      `Compaction capability probe timed out for ${runtime.agentId}`,
    );
    return isCurrent() && supported === true;
  }

  /** The cheap synchronous vetoes, in the order they are reported. */
  function baselineVeto(runtime: IdleCompactionCandidate): IdleCompactionSkipReason | null {
    if (!runtime.isEligible()) return "not_eligible";
    if (isProtected(runtime.agentId)) return "queued_messages";
    return null;
  }

  function recordCompaction(
    runtime: IdleCompactionCandidate,
    policy: ResolvedProviderIdleCompactionPolicy,
    usedInstructions: boolean,
    outcome: IdleCompactionOutcome,
    result: IdleCompactionSweepResult,
  ): void {
    handledActivityAt.set(runtime.identity, outcome.lastActivityAtAfter);
    result.compacted.push(outcome);
    options.logger.info(
      {
        agentId: outcome.agentId,
        provider: outcome.provider,
        sessionId: outcome.sessionId,
        cacheAgeMs: now() - runtime.lastActivityAt,
        idleThresholdMinutes: policy.idleMinutes,
        maxIdleMinutes: policy.maxIdleMinutes,
        usedInstructions,
        contextTokensBefore: outcome.contextTokensBefore,
        contextTokensAfter: outcome.contextTokensAfter,
        contextWindowMaxTokens: outcome.contextWindowMaxTokens,
      },
      "Auto-compacted idle agent before prompt cache expiry",
    );
  }

  async function evaluateCandidate(
    runtime: IdleCompactionCandidate,
    currentSettings: IdleCompactionSettings,
    isCurrent: () => boolean,
    result: IdleCompactionSweepResult,
  ): Promise<void> {
    const policy = resolveProviderIdleCompactionPolicy(currentSettings, runtime.provider);
    if (!policy || handledActivityAt.get(runtime.identity) === runtime.lastActivityAt) return;
    if (
      runtime.contextWindowUsedTokens === undefined ||
      runtime.contextWindowUsedTokens < policy.minContextTokens
    ) {
      return;
    }

    // Only the age of the session's own prompt cache decides: compact once it has been idle
    // for idleMinutes, and never once the cache has expired.
    const cacheAge = () => now() - runtime.lastActivityAt;
    const isWithinCacheWindow = () => cacheAge() < policy.maxIdleMinutes * 60_000;
    if (cacheAge() < policy.idleMinutes * 60_000) return;
    if (!isWithinCacheWindow()) {
      handledActivityAt.set(runtime.identity, runtime.lastActivityAt);
      logSkip(runtime, policy, "cache_window_expired");
      return;
    }

    try {
      if (!(await isSupported(runtime, isCurrent))) {
        if (isCurrent()) logSkip(runtime, policy, "compaction_unsupported");
        return;
      }

      const veto =
        baselineVeto(runtime) ??
        ((await providerAllows(runtime, isCurrent)) ? null : ("provider_busy" as const));
      if (!isCurrent()) return;
      if (veto) {
        // Retried on the next sweep while the cache window lasts.
        logSkip(runtime, policy, veto);
        return;
      }

      const revalidate = () =>
        isCurrent() && isWithinCacheWindow() && baselineVeto(runtime) === null;
      if (!revalidate()) return;

      const instructions =
        runtime.supportsCompactionInstructions === true ? policy.instructions : undefined;
      const outcome = await runtime.compactIfEligible(
        revalidate,
        instructions !== undefined ? { instructions } : undefined,
      );
      if (outcome) {
        recordCompaction(runtime, policy, instructions !== undefined, outcome, result);
      } else if (isCurrent()) {
        logSkip(runtime, policy, "admission_refused");
      }
    } catch (error) {
      if (!isCurrent()) return;
      handledActivityAt.set(runtime.identity, runtime.lastActivityAt);
      result.failures.push({ agentId: runtime.agentId, error });
      options.logger.warn(
        { agentId: runtime.agentId, provider: runtime.provider, err: error },
        "Idle auto-compaction failed",
      );
    }
  }

  async function runSweep(): Promise<IdleCompactionSweepResult> {
    const result: IdleCompactionSweepResult = { compacted: [], failures: [] };
    const sweepGeneration = generation;
    const currentSettings = settings;
    const isCurrent = () => currentSettings.enabled && !stopped && generation === sweepGeneration;
    if (!isCurrent()) return result;

    for (const runtime of options.runtimes()) {
      if (!isCurrent()) break;
      await evaluateCandidate(runtime, currentSettings, isCurrent, result);
    }
    return result;
  }

  function sweep(): Promise<IdleCompactionSweepResult> {
    if (activeSweep) return activeSweep;
    activeSweep = runSweep().finally(() => {
      activeSweep = null;
    });
    return activeSweep;
  }

  const schedule =
    options.schedule ??
    ((tick, intervalMs) => {
      const timer = setInterval(tick, intervalMs);
      timer.unref();
      return () => clearInterval(timer);
    });

  const cancel = schedule(() => {
    void sweep().catch((error) =>
      options.logger.warn({ err: error }, "Idle compaction sweep failed"),
    );
  }, SWEEP_INTERVAL_MS);

  function stop() {
    if (stopped) return;
    stopped = true;
    generation++;
    cancel();
  }

  return {
    sweep,
    stop,
    getSettings(): IdleCompactionSettings {
      return {
        ...settings,
        ...(settings.providers !== undefined
          ? {
              providers: Object.fromEntries(
                Object.entries(settings.providers).map(([key, value]) => [key, { ...value }]),
              ),
            }
          : {}),
      };
    },
    updateSettings(next: Partial<IdleCompactionSettings> | undefined) {
      const normalized = normalizeIdleCompactionSettings(next);
      if (JSON.stringify(settings) === JSON.stringify(normalized)) return;
      settings = normalized;
      generation++;
    },
    async close() {
      stop();
      await activeSweep;
    },
  };
}

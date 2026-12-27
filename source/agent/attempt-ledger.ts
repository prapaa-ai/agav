import { randomUUID } from "node:crypto";
import type { EffortLevel } from "../config/config.js";
import type { OptimizationMode } from "./optimization.js";

/** Explicit purpose of a provider stream attempt (F03 / evaluation protocol). */
export const ATTEMPT_PHASES = [
  "planning",
  "execution",
  "summary",
  "delegation",
  "verification",
  "retry",
] as const;

export type AttemptPhase = typeof ATTEMPT_PHASES[number];

export const TERMINAL_ATTEMPT_OUTCOMES = [
  "ok",
  "retry",
  "error",
  "abort",
  "timeout",
] as const;

export type TerminalAttemptOutcome = typeof TERMINAL_ATTEMPT_OUTCOMES[number];
export type AttemptOutcome = "in_progress" | TerminalAttemptOutcome;

export type UsageSource = "provider" | "none";
export type AttemptCostStatus = "priced" | "missing_price" | "missing_usage";
export type LedgerCostStatus = "empty" | "complete" | "partial" | "unknown";

/** Default maximum number of finalized attempt records retained in memory. */
export const DEFAULT_MAX_ATTEMPT_LEDGER_ENTRIES = 500;

/** Raw token delta emitted by a provider `usage` stream event. */
export interface RawUsageDelta {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

/** Provider-normalized token usage for one reconciled attempt (or aggregate). */
export interface NormalizedTokenUsage {
  /** Non-cached input tokens billed at the standard input rate. */
  readonly freshInputTokens: number;
  /** Input tokens served from prompt cache. */
  readonly cacheReadTokens: number;
  /** Input tokens written into prompt cache. */
  readonly cacheWriteTokens: number;
  /** Total input tokens seen by the model for this request. */
  readonly totalInputTokens: number;
  /** Output tokens (including thinking tokens when billed as output). */
  readonly outputTokens: number;
}

/** Request-level pricing tier for a model (USD per 1,000,000 tokens). */
export interface ModelPriceTier {
  /** Upper bound (inclusive) on `totalInputTokens` for this tier; omit for the fallback tier. */
  readonly maxInputTokens?: number;
  readonly inputPerMillionUsd: number;
  readonly outputPerMillionUsd: number;
  /** Required when an attempt reports `cacheReadTokens > 0`. */
  readonly cacheReadPerMillionUsd?: number;
  /** Required when an attempt reports `cacheWriteTokens > 0`. */
  readonly cacheWritePerMillionUsd?: number;
}

/** Versioned price sheet entry for a provider/model pair. */
export interface ModelPricing {
  readonly priceVersion: string;
  readonly tiers: readonly ModelPriceTier[];
}

export type PriceLookup = (provider: string, model: string) => ModelPricing | undefined;

/** Identity & default phase attached to a ledger or child scope. */
export interface AttemptScope {
  readonly agentId?: string;
  readonly parentId?: string;
  readonly defaultPhase?: AttemptPhase;
}

export interface AttemptLedgerOptions {
  /** Maximum finalized entries kept in `getEntries()`. Running totals still include evicted entries. */
  maxEntries?: number;
  /** Optional price lookup for request-level USD cost calculation. */
  priceLookup?: PriceLookup;
  /** Optional clock for deterministic timestamps/elapsed time (defaults to `Date.now`). */
  now?: () => number;
  /** Optional unique ID generator (defaults to `crypto.randomUUID`). */
  idGenerator?: () => string;
  /** Default scope for attempts started directly on this ledger. */
  scope?: AttemptScope;
}

export interface StartAttemptInput {
  /** Optional caller-supplied unique request/attempt ID; generated when omitted. */
  attemptId?: string;
  phase: AttemptPhase;
  /** For retry attempts, the phase of the attempt being retried. */
  originPhase?: AttemptPhase;
  /** 1-based retry index for retry attempts. */
  retryNumber?: number;
  provider: string;
  model: string;
  effort?: EffortLevel;
  /**
   * True when the provider reports cached input apart from `inputTokens`
   * (Anthropic / Vertex Claude), false when `inputTokens` already includes cached input.
   */
  cachedInputReportedSeparately?: boolean;
  agentId?: string;
  parentId?: string;
  optimizationMode?: OptimizationMode;
  policyVersion?: number;
}

/**
 * Metadata-only record of a single `provider.stream` attempt.
 * Never holds raw prompts, messages, tool payloads, paths, credentials, or error text.
 */
export interface AttemptRecord {
  readonly attemptId: string;
  readonly agentId?: string;
  readonly parentId?: string;
  readonly phase: AttemptPhase;
  readonly originPhase?: AttemptPhase;
  readonly retryNumber?: number;
  readonly provider: string;
  readonly model: string;
  readonly effort?: EffortLevel;
  readonly optimizationMode?: OptimizationMode;
  readonly policyVersion?: number;
  readonly outcome: TerminalAttemptOutcome;
  readonly startedAtMs: number;
  readonly finishedAtMs: number;
  readonly elapsedMs: number;
  readonly usageSource: UsageSource;
  readonly usageEventCount: number;
  readonly usage: NormalizedTokenUsage;
  readonly costStatus: AttemptCostStatus;
  /** Finite USD cost when `costStatus === "priced"`; strictly `undefined` when unpriced or missing usage. */
  readonly costUsd?: number;
  readonly priceVersion?: string;
}

export interface AttemptHandle {
  readonly attemptId: string;
  recordUsage(delta: RawUsageDelta): void;
  finish(outcome: TerminalAttemptOutcome): AttemptRecord | undefined;
  isFinished(): boolean;
}

export interface AttemptSummaryFilter {
  readonly agentId?: string;
  readonly parentId?: string;
  readonly phase?: AttemptPhase;
}

export interface PhaseTotals {
  readonly attempts: number;
  readonly usage: NormalizedTokenUsage;
  readonly pricedAttempts: number;
  readonly unpricedAttempts: number;
  readonly knownCostUsd?: number;
  readonly totalCostUsd?: number;
  readonly costStatus: LedgerCostStatus;
}

export interface AttemptLedgerSummary {
  readonly totalAttempts: number;
  readonly retainedEntries: number;
  readonly evictedEntries: number;
  readonly inProgressAttempts: number;
  readonly outcomes: Record<TerminalAttemptOutcome, number>;
  readonly byPhase: Record<AttemptPhase, PhaseTotals>;
  readonly usage: NormalizedTokenUsage;
  readonly pricedAttempts: number;
  readonly unpricedAttempts: number;
  readonly missingPriceAttempts: number;
  readonly missingUsageAttempts: number;
  readonly costCoverage: number;
  readonly costStatus: LedgerCostStatus;
  readonly costComplete: boolean;
  /** Sum of priced attempts' USD cost; `undefined` when no attempts were priced. */
  readonly knownCostUsd?: number;
  /** Total USD cost ONLY when `costComplete === true`; strictly `undefined` otherwise. */
  readonly totalCostUsd?: number;
  readonly elapsedMs: number;
  /** True when a filtered summary could not include older evicted entries. */
  readonly truncated: boolean;
}

/** Shared interface implemented by both root `AttemptLedger` and scoped child views. */
export interface AttemptLedgerRecorder {
  readonly scope: AttemptScope;
  startAttempt(input: StartAttemptInput): AttemptHandle;
  createScope(scope: AttemptScope): AttemptLedgerRecorder;
  getEntries(filter?: AttemptSummaryFilter): readonly AttemptRecord[];
  getSummary(filter?: AttemptSummaryFilter): AttemptLedgerSummary;
}

function sanitizeTokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function isValidRate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function emptyNormalizedUsage(): NormalizedTokenUsage {
  return {
    freshInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalInputTokens: 0,
    outputTokens: 0,
  };
}

/**
 * Normalize accumulated raw token counts for a single attempt once, applying
 * provider-specific cached-input semantics.
 */
export function normalizeAttemptUsage(
  raw: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number },
  cachedInputReportedSeparately: boolean,
): NormalizedTokenUsage {
  const input = sanitizeTokenCount(raw.inputTokens);
  const output = sanitizeTokenCount(raw.outputTokens);
  const cacheRead = sanitizeTokenCount(raw.cacheReadTokens);
  const cacheWrite = sanitizeTokenCount(raw.cacheWriteTokens);

  if (cachedInputReportedSeparately) {
    const freshInput = input;
    return {
      freshInputTokens: freshInput,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      totalInputTokens: freshInput + cacheRead + cacheWrite,
      outputTokens: output,
    };
  }

  const freshInput = Math.max(0, input - cacheRead - cacheWrite);
  const totalInput = Math.max(input, freshInput + cacheRead + cacheWrite);
  return {
    freshInputTokens: freshInput,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    totalInputTokens: totalInput,
    outputTokens: output,
  };
}

/**
 * Compute USD cost for one normalized attempt.
 * Missing usage or missing/incomplete pricing NEVER becomes `0` — returns `costUsd: undefined`.
 */
export function priceAttempt(
  usage: NormalizedTokenUsage,
  usageSource: UsageSource,
  pricing: ModelPricing | undefined,
): { costStatus: AttemptCostStatus; costUsd?: number; priceVersion?: string } {
  if (usageSource === "none") {
    return { costStatus: "missing_usage", priceVersion: pricing?.priceVersion };
  }
  if (!pricing || pricing.tiers.length === 0) {
    return { costStatus: "missing_price" };
  }

  const tier = pricing.tiers.find(
    (candidate) => candidate.maxInputTokens === undefined || usage.totalInputTokens <= candidate.maxInputTokens,
  );
  if (!tier) {
    return { costStatus: "missing_price", priceVersion: pricing.priceVersion };
  }
  if (!isValidRate(tier.inputPerMillionUsd) || !isValidRate(tier.outputPerMillionUsd)) {
    return { costStatus: "missing_price", priceVersion: pricing.priceVersion };
  }
  if (usage.cacheReadTokens > 0 && !isValidRate(tier.cacheReadPerMillionUsd)) {
    return { costStatus: "missing_price", priceVersion: pricing.priceVersion };
  }
  if (usage.cacheWriteTokens > 0 && !isValidRate(tier.cacheWritePerMillionUsd)) {
    return { costStatus: "missing_price", priceVersion: pricing.priceVersion };
  }

  const costUsd = (
    usage.freshInputTokens * tier.inputPerMillionUsd
    + usage.outputTokens * tier.outputPerMillionUsd
    + usage.cacheReadTokens * (tier.cacheReadPerMillionUsd ?? 0)
    + usage.cacheWriteTokens * (tier.cacheWritePerMillionUsd ?? 0)
  ) / 1_000_000;

  if (!Number.isFinite(costUsd) || costUsd < 0) {
    return { costStatus: "missing_price", priceVersion: pricing.priceVersion };
  }

  return {
    costStatus: "priced",
    costUsd,
    priceVersion: pricing.priceVersion,
  };
}

interface MutableUsage {
  freshInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalInputTokens: number;
  outputTokens: number;
}

interface MutablePhaseAccumulator {
  attempts: number;
  usage: MutableUsage;
  pricedAttempts: number;
  unpricedAttempts: number;
  knownCostSum: number;
}

interface MutableTotals {
  totalAttempts: number;
  outcomes: Record<TerminalAttemptOutcome, number>;
  byPhase: Record<AttemptPhase, MutablePhaseAccumulator>;
  usage: MutableUsage;
  pricedAttempts: number;
  unpricedAttempts: number;
  missingPriceAttempts: number;
  missingUsageAttempts: number;
  knownCostSum: number;
  elapsedMs: number;
}

function createMutableUsage(): MutableUsage {
  return {
    freshInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalInputTokens: 0,
    outputTokens: 0,
  };
}

function addUsage(target: MutableUsage, delta: NormalizedTokenUsage): void {
  target.freshInputTokens += delta.freshInputTokens;
  target.cacheReadTokens += delta.cacheReadTokens;
  target.cacheWriteTokens += delta.cacheWriteTokens;
  target.totalInputTokens += delta.totalInputTokens;
  target.outputTokens += delta.outputTokens;
}

function createMutableTotals(): MutableTotals {
  const outcomes = Object.fromEntries(
    TERMINAL_ATTEMPT_OUTCOMES.map((outcome) => [outcome, 0]),
  ) as Record<TerminalAttemptOutcome, number>;

  const byPhase = Object.fromEntries(
    ATTEMPT_PHASES.map((phase) => [
      phase,
      {
        attempts: 0,
        usage: createMutableUsage(),
        pricedAttempts: 0,
        unpricedAttempts: 0,
        knownCostSum: 0,
      },
    ]),
  ) as Record<AttemptPhase, MutablePhaseAccumulator>;

  return {
    totalAttempts: 0,
    outcomes,
    byPhase,
    usage: createMutableUsage(),
    pricedAttempts: 0,
    unpricedAttempts: 0,
    missingPriceAttempts: 0,
    missingUsageAttempts: 0,
    knownCostSum: 0,
    elapsedMs: 0,
  };
}

function accumulateRecord(totals: MutableTotals, record: AttemptRecord): void {
  totals.totalAttempts += 1;
  totals.outcomes[record.outcome] += 1;
  addUsage(totals.usage, record.usage);
  totals.elapsedMs += record.elapsedMs;

  const phaseAcc = totals.byPhase[record.phase];
  phaseAcc.attempts += 1;
  addUsage(phaseAcc.usage, record.usage);

  if (record.costStatus === "priced" && record.costUsd !== undefined) {
    totals.pricedAttempts += 1;
    totals.knownCostSum += record.costUsd;
    phaseAcc.pricedAttempts += 1;
    phaseAcc.knownCostSum += record.costUsd;
  } else {
    totals.unpricedAttempts += 1;
    phaseAcc.unpricedAttempts += 1;
    if (record.costStatus === "missing_price") totals.missingPriceAttempts += 1;
    else totals.missingUsageAttempts += 1;
  }
}

function deriveCostStatus(totalAttempts: number, pricedAttempts: number, unpricedAttempts: number): LedgerCostStatus {
  if (totalAttempts === 0) return "empty";
  if (unpricedAttempts === 0) return "complete";
  if (pricedAttempts > 0) return "partial";
  return "unknown";
}

function materializeSummary(
  totals: MutableTotals,
  meta: { retainedEntries: number; evictedEntries: number; inProgressAttempts: number; truncated: boolean },
): AttemptLedgerSummary {
  const costStatus = deriveCostStatus(totals.totalAttempts, totals.pricedAttempts, totals.unpricedAttempts);
  const costComplete = costStatus === "complete";
  const knownCostUsd = totals.pricedAttempts > 0 ? totals.knownCostSum : undefined;
  const totalCostUsd = costComplete ? totals.knownCostSum : undefined;

  const byPhase = Object.fromEntries(
    ATTEMPT_PHASES.map((phase) => {
      const acc = totals.byPhase[phase];
      const phaseCostStatus = deriveCostStatus(acc.attempts, acc.pricedAttempts, acc.unpricedAttempts);
      const phaseKnown = acc.pricedAttempts > 0 ? acc.knownCostSum : undefined;
      const phaseTotal = phaseCostStatus === "complete" ? acc.knownCostSum : undefined;
      return [
        phase,
        {
          attempts: acc.attempts,
          usage: { ...acc.usage },
          pricedAttempts: acc.pricedAttempts,
          unpricedAttempts: acc.unpricedAttempts,
          ...(phaseKnown !== undefined ? { knownCostUsd: phaseKnown } : {}),
          ...(phaseTotal !== undefined ? { totalCostUsd: phaseTotal } : {}),
          costStatus: phaseCostStatus,
        } satisfies PhaseTotals,
      ];
    }),
  ) as Record<AttemptPhase, PhaseTotals>;

  return {
    totalAttempts: totals.totalAttempts,
    retainedEntries: meta.retainedEntries,
    evictedEntries: meta.evictedEntries,
    inProgressAttempts: meta.inProgressAttempts,
    outcomes: { ...totals.outcomes },
    byPhase,
    usage: { ...totals.usage },
    pricedAttempts: totals.pricedAttempts,
    unpricedAttempts: totals.unpricedAttempts,
    missingPriceAttempts: totals.missingPriceAttempts,
    missingUsageAttempts: totals.missingUsageAttempts,
    costCoverage: totals.totalAttempts > 0 ? totals.pricedAttempts / totals.totalAttempts : 0,
    costStatus,
    costComplete,
    ...(knownCostUsd !== undefined ? { knownCostUsd } : {}),
    ...(totalCostUsd !== undefined ? { totalCostUsd } : {}),
    elapsedMs: totals.elapsedMs,
    truncated: meta.truncated,
  };
}

function matchesFilter(record: AttemptRecord, filter?: AttemptSummaryFilter): boolean {
  if (!filter) return true;
  if (filter.agentId !== undefined && record.agentId !== filter.agentId) return false;
  if (filter.parentId !== undefined && record.parentId !== filter.parentId) return false;
  if (filter.phase !== undefined && record.phase !== filter.phase) return false;
  return true;
}

/**
 * Bounded, metadata-only per-attempt ledger (F03).
 *
 * Each actual `provider.stream` attempt is started via `startAttempt()`, receives
 * zero or more split `recordUsage()` deltas, and is reconciled once on `finish()`.
 * Delegated children share the same underlying ledger via `createScope()` so child
 * attempts are recorded once at the child's stream call and never double-counted
 * through parent aggregate usage.
 */
export class AttemptLedger implements AttemptLedgerRecorder {
  readonly scope: AttemptScope;
  private readonly maxEntries: number;
  private readonly maxSeenIds: number;
  private readonly priceLookup?: PriceLookup;
  private readonly now: () => number;
  private readonly idGenerator: () => string;

  private readonly entries: AttemptRecord[] = [];
  private readonly seenAttemptIds = new Set<string>();
  private readonly totals: MutableTotals = createMutableTotals();
  private evictedEntries = 0;
  private inProgressAttempts = 0;

  constructor(options: AttemptLedgerOptions = {}) {
    const requestedMax = options.maxEntries;
    this.maxEntries =
      typeof requestedMax === "number" && Number.isFinite(requestedMax) && requestedMax >= 0
        ? Math.floor(requestedMax)
        : DEFAULT_MAX_ATTEMPT_LEDGER_ENTRIES;
    this.maxSeenIds = Math.max(this.maxEntries * 4, 2_000);
    this.priceLookup = options.priceLookup;
    this.now = options.now ?? (() => Date.now());
    this.idGenerator = options.idGenerator ?? (() => randomUUID());
    this.scope = Object.freeze({ ...options.scope });
  }

  createScope(scope: AttemptScope): AttemptLedgerRecorder {
    const merged: AttemptScope = Object.freeze({
      agentId: scope.agentId ?? this.scope.agentId,
      parentId: scope.parentId ?? this.scope.parentId,
      defaultPhase: scope.defaultPhase ?? this.scope.defaultPhase,
    });
    return new ScopedAttemptLedger(this, merged);
  }

  startAttempt(input: StartAttemptInput): AttemptHandle {
    const attemptId = input.attemptId ?? this.idGenerator();
    const agentId = input.agentId ?? this.scope.agentId;
    const parentId = input.parentId ?? this.scope.parentId;
    const startedAtMs = this.now();
    const cachedInputReportedSeparately = input.cachedInputReportedSeparately === true;

    let rawInput = 0;
    let rawOutput = 0;
    let rawCacheRead = 0;
    let rawCacheWrite = 0;
    let usageEventCount = 0;
    let finished = false;
    let finalizedRecord: AttemptRecord | undefined;

    this.inProgressAttempts += 1;

    return {
      attemptId,
      recordUsage: (delta: RawUsageDelta) => {
        if (finished) return;
        rawInput += sanitizeTokenCount(delta.inputTokens);
        rawOutput += sanitizeTokenCount(delta.outputTokens);
        rawCacheRead += sanitizeTokenCount(delta.cacheReadTokens);
        rawCacheWrite += sanitizeTokenCount(delta.cacheWriteTokens);
        usageEventCount += 1;
      },
      finish: (outcome: TerminalAttemptOutcome): AttemptRecord | undefined => {
        if (finished) return finalizedRecord;
        finished = true;
        this.inProgressAttempts = Math.max(0, this.inProgressAttempts - 1);

        // Deduplicate by attemptId so a single attempt can never be reconciled twice.
        if (this.seenAttemptIds.has(attemptId)) {
          return undefined;
        }
        this.trackAttemptId(attemptId);

        const finishedAtMs = this.now();
        const elapsedMs = Math.max(0, finishedAtMs - startedAtMs);
        const usageSource: UsageSource = usageEventCount > 0 ? "provider" : "none";
        const usage = normalizeAttemptUsage(
          {
            inputTokens: rawInput,
            outputTokens: rawOutput,
            cacheReadTokens: rawCacheRead,
            cacheWriteTokens: rawCacheWrite,
          },
          cachedInputReportedSeparately,
        );
        const pricing = this.priceLookup?.(input.provider, input.model);
        const priced = priceAttempt(usage, usageSource, pricing);

        const record: AttemptRecord = Object.freeze({
          attemptId,
          ...(agentId !== undefined ? { agentId } : {}),
          ...(parentId !== undefined ? { parentId } : {}),
          phase: input.phase,
          ...(input.originPhase !== undefined ? { originPhase: input.originPhase } : {}),
          ...(input.retryNumber !== undefined ? { retryNumber: input.retryNumber } : {}),
          provider: input.provider,
          model: input.model,
          ...(input.effort !== undefined ? { effort: input.effort } : {}),
          ...(input.optimizationMode !== undefined ? { optimizationMode: input.optimizationMode } : {}),
          ...(input.policyVersion !== undefined ? { policyVersion: input.policyVersion } : {}),
          outcome,
          startedAtMs,
          finishedAtMs,
          elapsedMs,
          usageSource,
          usageEventCount,
          usage: Object.freeze(usage),
          costStatus: priced.costStatus,
          ...(priced.costUsd !== undefined ? { costUsd: priced.costUsd } : {}),
          ...(priced.priceVersion !== undefined ? { priceVersion: priced.priceVersion } : {}),
        });

        accumulateRecord(this.totals, record);
        if (this.maxEntries > 0) {
          if (this.entries.length >= this.maxEntries) {
            this.entries.shift();
            this.evictedEntries += 1;
          }
          this.entries.push(record);
        } else {
          this.evictedEntries += 1;
        }

        finalizedRecord = record;
        return record;
      },
      isFinished: () => finished,
    };
  }

  getEntries(filter?: AttemptSummaryFilter): readonly AttemptRecord[] {
    if (!filter) return [...this.entries];
    return this.entries.filter((record) => matchesFilter(record, filter));
  }

  getSummary(filter?: AttemptSummaryFilter): AttemptLedgerSummary {
    if (!filter) {
      return materializeSummary(this.totals, {
        retainedEntries: this.entries.length,
        evictedEntries: this.evictedEntries,
        inProgressAttempts: this.inProgressAttempts,
        truncated: false,
      });
    }

    const filteredTotals = createMutableTotals();
    let matchedCount = 0;
    for (const record of this.entries) {
      if (!matchesFilter(record, filter)) continue;
      accumulateRecord(filteredTotals, record);
      matchedCount += 1;
    }
    return materializeSummary(filteredTotals, {
      retainedEntries: matchedCount,
      evictedEntries: 0,
      inProgressAttempts: 0,
      truncated: this.evictedEntries > 0,
    });
  }

  private trackAttemptId(attemptId: string): void {
    this.seenAttemptIds.add(attemptId);
    if (this.seenAttemptIds.size > this.maxSeenIds) {
      const oldest = this.seenAttemptIds.values().next().value;
      if (oldest !== undefined) this.seenAttemptIds.delete(oldest);
    }
  }
}

class ScopedAttemptLedger implements AttemptLedgerRecorder {
  constructor(
    private readonly root: AttemptLedger,
    readonly scope: AttemptScope,
  ) {}

  startAttempt(input: StartAttemptInput): AttemptHandle {
    return this.root.startAttempt({
      ...input,
      agentId: input.agentId ?? this.scope.agentId,
      parentId: input.parentId ?? this.scope.parentId,
    });
  }

  createScope(scope: AttemptScope): AttemptLedgerRecorder {
    return this.root.createScope({
      agentId: scope.agentId ?? this.scope.agentId,
      parentId: scope.parentId ?? this.scope.parentId,
      defaultPhase: scope.defaultPhase ?? this.scope.defaultPhase,
    });
  }

  getEntries(filter?: AttemptSummaryFilter): readonly AttemptRecord[] {
    return this.root.getEntries(filter);
  }

  getSummary(filter?: AttemptSummaryFilter): AttemptLedgerSummary {
    return this.root.getSummary(filter);
  }
}

import type { FactorDataset } from "./factor-data.ts";
import { factorMetrics, hasReplayHistory, FACTOR_WARMUP_BARS } from "./factor-evaluation.ts";
import { MINUTE_MS, type FactorMetrics } from "./factor-policy.ts";
import type { FeatureVector } from "./features.ts";
import type { StrategyDefinition } from "./strategy-definition.ts";
import type { LibraryOfflineStats, LibraryStrategyEntry } from "./strategy-library.ts";
import { replayStrategies, type ReplayTrade } from "./strategy-replay.ts";

export type StrategyGateStatus = "active" | "sleeping" | "faulted" | "pinned_on" | "pinned_off";

export interface StrategyGateConfig {
  enabled: boolean;
  lookbackHours: number;
  refreshMinutes: number;
  maxActivePerSide: number;
  activateMinTrades: number;
  activateWinRate: number;
  activateProfitFactor: number;
  activateWilsonLow: number;
  activateAvgNetPercent: number;
  deactivateMinTrades: number;
  deactivateWinRate: number;
  deactivateProfitFactor: number;
  maxSignalOverlap: number;
  minSwitchCooldownMinutes: number;
}

export const DEFAULT_STRATEGY_GATE_CONFIG: StrategyGateConfig = {
  enabled: true,
  lookbackHours: 36,
  refreshMinutes: 30,
  maxActivePerSide: 3,
  activateMinTrades: 6,
  activateWinRate: 65,
  activateProfitFactor: 1.25,
  activateWilsonLow: 45,
  activateAvgNetPercent: 0.15,
  deactivateMinTrades: 4,
  deactivateWinRate: 55,
  deactivateProfitFactor: 1.05,
  maxSignalOverlap: 0.5,
  minSwitchCooldownMinutes: 60,
};

export interface StrategyGateEntryState {
  id: string;
  side: "LONG" | "SHORT";
  label: string;
  origin?: StrategyDefinition["origin"];
  regimeTag?: string;
  status: StrategyGateStatus;
  pinned?: "on" | "off";
  recent?: FactorMetrics;
  lastSwitchedAt?: number;
  reason: string;
  offlineStats?: LibraryOfflineStats;
}

export interface StrategyGateState {
  updatedAt: number;
  lookbackHours: number;
  entries: Record<string, StrategyGateEntryState>;
}

export interface StrategyGateEvaluation {
  state: StrategyGateState;
  activatedIds: string[];
  deactivatedIds: string[];
  activeDefinitions: StrategyDefinition[];
}

export interface RecentReplayOutcome {
  metrics: FactorMetrics;
  trades: ReplayTrade[];
}

function tradeKeySet(trades: ReplayTrade[]): Set<string> {
  // Bucket entryTime by 5 minutes so near-simultaneous triggers on same symbol count as overlap
  return new Set(trades.map(t => `${t.symbol}:${Math.floor(t.entryTime / (5 * MINUTE_MS))}`));
}

function overlapRatio(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const k of a) if (b.has(k)) inter++;
  return inter / Math.min(a.size, b.size);
}

export function replayLibraryRecent(
  entries: LibraryStrategyEntry[],
  data: FactorDataset,
  now: number,
  lookbackHours: number,
  costs: { takerFeeBps: number; slippageBps: number },
): Map<string, RecentReplayOutcome> {
  const end = Math.min(data.dataAsOf, Math.floor(now / MINUTE_MS) * MINUTE_MS);
  const start = end - lookbackHours * 60 * MINUTE_MS;
  const fvCache = new Map<string, FeatureVector | null>();
  const bigBullCache = new Map<string, number>();
  const barStartCache = new Map<string, number>();
  const availability = new Map<string, boolean>();
  const outcomes = new Map<string, RecentReplayOutcome>();

  for (const entry of entries) {
    const def: StrategyDefinition = { ...entry.definition, enabled: true };
    const hold = def.exit.holdMinutes;
    const warmup = Math.max(FACTOR_WARMUP_BARS, def.minBars);
    const replay = replayStrategies(data.candles, data.indices, data.times, data.boards, [def], { start, end }, {
      costs,
      fvCache,
      bigBullCache,
      barStartCache,
      leverage: def.exit.leverage ?? 3,
      maxPositions: 1,
      entryAllowed: (symbol, time) => {
        if (time >= end - (hold + 1) * MINUTE_MS) return false;
        const key = `${symbol}:${time}:${hold}:${warmup}`;
        if (!availability.has(key)) availability.set(key, hasReplayHistory(data, symbol, time, hold, warmup));
        return availability.get(key)!;
      },
    });
    outcomes.set(entry.id, { metrics: factorMetrics(replay.trades), trades: replay.trades });
  }
  return outcomes;
}

export function meetsActivateGate(m: FactorMetrics, cfg: StrategyGateConfig): boolean {
  const pf = m.profitFactor ?? (m.grossProfit > 0 ? Infinity : 0);
  return m.trades >= cfg.activateMinTrades &&
    m.winRate >= cfg.activateWinRate &&
    pf >= cfg.activateProfitFactor &&
    m.wilsonLow >= cfg.activateWilsonLow &&
    m.avgNetPercent >= cfg.activateAvgNetPercent &&
    m.netPercent > 0;
}

export function triggersDeactivateGate(m: FactorMetrics, cfg: StrategyGateConfig): boolean {
  if (m.trades < cfg.deactivateMinTrades) return false;
  const pf = m.profitFactor ?? (m.grossProfit > 0 ? Infinity : 0);
  return m.winRate < cfg.deactivateWinRate || pf < cfg.deactivateProfitFactor || m.netPercent < 0;
}

/**
 * Pure state-transition evaluator for periodic strategy rotation.
 * Applies hysteresis thresholds, fault awareness, per-side concurrency caps, and overlap suppression.
 */
export function evaluateStrategyGateFromOutcomes(
  entries: LibraryStrategyEntry[],
  outcomes: Map<string, RecentReplayOutcome>,
  prevState: StrategyGateState | undefined,
  options: {
    now: number;
    config?: Partial<StrategyGateConfig>;
    faultedIds?: Set<string>;
    pins?: Record<string, "on" | "off">;
  },
): StrategyGateEvaluation {
  const cfg: StrategyGateConfig = { ...DEFAULT_STRATEGY_GATE_CONFIG, ...options.config };
  const now = options.now;
  const faultedIds = options.faultedIds ?? new Set<string>();
  const pins = options.pins ?? {};
  const switchCooldownMs = cfg.minSwitchCooldownMinutes * MINUTE_MS;

  const nextEntries: Record<string, StrategyGateEntryState> = {};
  const eligibleBySide: Record<"LONG" | "SHORT", Array<{ entry: LibraryStrategyEntry; score: number; keys: Set<string>; wasActive: boolean; metrics: FactorMetrics }>> = {
    LONG: [],
    SHORT: [],
  };

  for (const entry of entries) {
    const prev = prevState?.entries[entry.id];
    const pin = pins[entry.id] ?? prev?.pinned;
    const outcome = outcomes.get(entry.id);
    const metrics = outcome?.metrics ?? {
      trades: 0, wins: 0, winRate: 0, wilsonLow: 0, grossProfit: 0, grossLoss: 0,
      profitFactor: 0, netPercent: 0, avgNetPercent: 0,
    };
    const wasActive = prev?.status === "active" || prev?.status === "pinned_on";
    const inCooldown = prev?.lastSwitchedAt !== undefined && (now - prev.lastSwitchedAt) < switchCooldownMs;

    if (pin === "on") {
      nextEntries[entry.id] = {
        id: entry.id, side: entry.definition.side, label: entry.definition.label,
        origin: entry.definition.origin, regimeTag: entry.definition.regimeTag,
        status: "pinned_on", pinned: "on", recent: metrics,
        lastSwitchedAt: prev?.status === "pinned_on" ? prev.lastSwitchedAt : now,
        reason: "人工锁定启用", offlineStats: entry.offlineStats,
      };
      continue;
    }
    if (pin === "off") {
      nextEntries[entry.id] = {
        id: entry.id, side: entry.definition.side, label: entry.definition.label,
        origin: entry.definition.origin, regimeTag: entry.definition.regimeTag,
        status: "pinned_off", pinned: "off", recent: metrics,
        lastSwitchedAt: prev?.status === "pinned_off" ? prev.lastSwitchedAt : now,
        reason: "人工锁定停用", offlineStats: entry.offlineStats,
      };
      continue;
    }
    if (faultedIds.has(entry.id)) {
      nextEntries[entry.id] = {
        id: entry.id, side: entry.definition.side, label: entry.definition.label,
        origin: entry.definition.origin, regimeTag: entry.definition.regimeTag,
        status: "faulted", recent: metrics,
        lastSwitchedAt: prev?.status === "faulted" ? prev.lastSwitchedAt : now,
        reason: "实盘触发连亏熔断，冷却中", offlineStats: entry.offlineStats,
      };
      continue;
    }

    const canStayActive = wasActive && !triggersDeactivateGate(metrics, cfg);
    const canActivate = !wasActive && !inCooldown && meetsActivateGate(metrics, cfg);
    const stayByCooldown = wasActive && inCooldown;

    if (canStayActive || canActivate || stayByCooldown) {
      const score = metrics.wilsonLow + Math.max(-5, Math.min(10, metrics.avgNetPercent * 3)) + (wasActive ? 2 : 0);
      eligibleBySide[entry.definition.side].push({
        entry,
        score,
        keys: tradeKeySet(outcome?.trades ?? []),
        wasActive,
        metrics,
      });
    } else {
      const reason = wasActive
        ? `近期胜率滑落至 ${metrics.winRate.toFixed(1)}% (${metrics.trades}笔, 净${metrics.netPercent.toFixed(2)}%)，转入休眠`
        : inCooldown
          ? `状态切换冷却中，保持休眠`
          : `近期样本/胜率未达激活门槛 (${metrics.trades}笔, 胜率${metrics.winRate.toFixed(1)}%)`;
      nextEntries[entry.id] = {
        id: entry.id, side: entry.definition.side, label: entry.definition.label,
        origin: entry.definition.origin, regimeTag: entry.definition.regimeTag,
        status: "sleeping", recent: metrics,
        lastSwitchedAt: wasActive ? now : prev?.lastSwitchedAt,
        reason, offlineStats: entry.offlineStats,
      };
    }
  }

  // Per-side ranking, overlap suppression, and concurrency cap
  for (const side of ["LONG", "SHORT"] as const) {
    const pinnedOnCount = Object.values(nextEntries).filter(e => e.side === side && e.status === "pinned_on").length;
    const slots = Math.max(0, cfg.maxActivePerSide - pinnedOnCount);
    const list = eligibleBySide[side].sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id));
    const chosenKeys: Set<string>[] = [];
    let chosenCount = 0;

    for (const item of list) {
      const prev = prevState?.entries[item.entry.id];
      const overlapped = chosenKeys.some(k => overlapRatio(k, item.keys) > cfg.maxSignalOverlap);
      if (chosenCount < slots && !overlapped) {
        chosenCount++;
        chosenKeys.push(item.keys);
        nextEntries[item.entry.id] = {
          id: item.entry.id, side, label: item.entry.definition.label,
          origin: item.entry.definition.origin, regimeTag: item.entry.definition.regimeTag,
          status: "active", recent: item.metrics,
          lastSwitchedAt: item.wasActive ? prev?.lastSwitchedAt : now,
          reason: item.wasActive
            ? `近期表现稳健 (${item.metrics.trades}笔, 胜率${item.metrics.winRate.toFixed(1)}%)，保持启用`
            : `形态回归达标 (${item.metrics.trades}笔, 胜率${item.metrics.winRate.toFixed(1)}%, Wilson ${item.metrics.wilsonLow.toFixed(1)}%)，自动激活`,
          offlineStats: item.entry.offlineStats,
        };
      } else {
        nextEntries[item.entry.id] = {
          id: item.entry.id, side, label: item.entry.definition.label,
          origin: item.entry.definition.origin, regimeTag: item.entry.definition.regimeTag,
          status: "sleeping", recent: item.metrics,
          lastSwitchedAt: item.wasActive ? now : prev?.lastSwitchedAt,
          reason: overlapped
            ? "与更高排名激活策略信号高度重叠，暂休眠"
            : `超过单方向同时启用上限 (${cfg.maxActivePerSide})，作为替补休眠`,
          offlineStats: item.entry.offlineStats,
        };
      }
    }
  }

  const activatedIds: string[] = [];
  const deactivatedIds: string[] = [];
  const activeDefinitions: StrategyDefinition[] = [];

  for (const entry of entries) {
    const cur = nextEntries[entry.id];
    const prev = prevState?.entries[entry.id];
    const wasOn = prev?.status === "active" || prev?.status === "pinned_on";
    const isOn = cur.status === "active" || cur.status === "pinned_on";
    if (!wasOn && isOn) activatedIds.push(entry.id);
    if (wasOn && !isOn) deactivatedIds.push(entry.id);
    if (isOn) {
      activeDefinitions.push({
        ...entry.definition,
        enabled: true,
        winRate: cur.recent && cur.recent.trades >= 4 ? Math.round(cur.recent.winRate * 10) / 10 : entry.offlineStats.winRate,
      });
    }
  }

  return {
    state: { updatedAt: now, lookbackHours: cfg.lookbackHours, entries: nextEntries },
    activatedIds,
    deactivatedIds,
    activeDefinitions,
  };
}

export function evaluateStrategyGate(
  entries: LibraryStrategyEntry[],
  data: FactorDataset,
  prevState: StrategyGateState | undefined,
  options: {
    now: number;
    costs: { takerFeeBps: number; slippageBps: number };
    config?: Partial<StrategyGateConfig>;
    faultedIds?: Set<string>;
    pins?: Record<string, "on" | "off">;
  },
): StrategyGateEvaluation {
  const cfg = { ...DEFAULT_STRATEGY_GATE_CONFIG, ...options.config };
  const outcomes = replayLibraryRecent(entries, data, options.now, cfg.lookbackHours, options.costs);
  return evaluateStrategyGateFromOutcomes(entries, outcomes, prevState, options);
}

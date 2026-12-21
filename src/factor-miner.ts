import { factorRanges, factorWindows, type FactorWindows } from "./factor-settings.ts";
import { FEATURE_VERSION } from "./features.ts";
import { type ReplayStrategy } from "./strategy-replay.ts";
import type { FactorDataset } from "./factor-data.ts";
import type { StrategyDefinition } from "./strategy-definition.ts";
import { createFactorEvaluator, factorCoverage } from "./factor-evaluation.ts";
import { selectFactorCandidates, type SelectionRow } from "./factor-selection.ts";
import { expandedFactorCandidates } from "./factor-search-space.ts";
import { STREAK_LIVE_DEFAULT_CONFIG, HOURLY_SUPPRESSION_LIVE_DEFAULT_CONFIG, DEEP_REBOUND_LIVE_DEFAULT_CONFIG, PEAK_REBOUND_LIVE_DEFAULT_CONFIG, W_BOTTOM_DIVERGENCE_DEFAULT_CONFIG } from "./strategy-legacy-config.ts";
import {
  streakPreset, hourlyPreset, deepReboundPreset, reboundPreset, wBottomPreset,
} from "./strategy-presets.ts";
import {
  FACTOR_GATES,
  FACTOR_POLICY_VERSION,
  type FactorCandidate, type FactorMiningResult, type FactorSide,
} from "./factor-policy.ts";

export interface PresetCandidateItem {
  strategyId: string;
  config: Record<string, any>;
  definition: StrategyDefinition;
}

export function presetStrategyCandidates(): Record<string, PresetCandidateItem[]> {
  const groups: Record<string, PresetCandidateItem[]> = {
    streak: [
      { minHighChange24h: 20, ampDivisor: 8, minStreakCount: 2, holdMinutes: 15, exitX: 50, exitN: 1.5, exitM: 3.0 },
      { minHighChange24h: 20, ampDivisor: 10, minStreakCount: 2, holdMinutes: 15, exitX: 50, exitN: 1.5, exitM: 3.0 },
      { minHighChange24h: 20, ampDivisor: 12, minStreakCount: 2, holdMinutes: 15, exitX: 50, exitN: 1.5, exitM: 3.0 },
      { minHighChange24h: 20, ampDivisor: 10, minStreakCount: 1, holdMinutes: 15, exitX: 50, exitN: 1.5, exitM: 3.0 },
      { minHighChange24h: 20, ampDivisor: 10, minStreakCount: 3, holdMinutes: 15, exitX: 50, exitN: 1.5, exitM: 3.0 },
      { minHighChange24h: 20, ampDivisor: 10, minStreakCount: 2, holdMinutes: 10, exitX: 40, exitN: 1.2, exitM: 2.5 },
      { minHighChange24h: 20, ampDivisor: 10, minStreakCount: 2, holdMinutes: 20, exitX: 60, exitN: 1.8, exitM: 3.5 },
    ].map(c => ({ strategyId: "streak", config: c, definition: streakPreset(c) })),

    hourly_suppression: [
      // 对齐实盘默认：补齐 minDropFrom24h: 20 和 requireMa60GtMa10GtMa20: true
      { minHighChange24h: 20, ampDivisor: 10, nGreenBars: 4, holdMinutes: 30, exitX: 50, minDropFrom24h: 20, requireMa60GtMa10GtMa20: true },
      { minHighChange24h: 20, ampDivisor: 8,  nGreenBars: 3, holdMinutes: 20, exitX: 40, minDropFrom24h: 20, requireMa60GtMa10GtMa20: true },
      { minHighChange24h: 20, ampDivisor: 12, nGreenBars: 5, holdMinutes: 45, exitX: 60, minDropFrom24h: 20, requireMa60GtMa10GtMa20: true },
      { minHighChange24h: 20, ampDivisor: 10, nGreenBars: 3, holdMinutes: 30, exitX: 50, minDropFrom24h: 20, requireMa60GtMa10GtMa20: true },
      { minHighChange24h: 20, ampDivisor: 8,  nGreenBars: 4, holdMinutes: 15, exitX: 40, minDropFrom24h: 20, requireMa60GtMa10GtMa20: true },
    ].map(c => ({ strategyId: "hourly_suppression", config: c, definition: hourlyPreset(c) })),

    deep_rebound: [
      // 对齐实盘默认：补齐 requireMaSlopeDown: true
      { pullbackX: 20, reboundY: 5, holdMinutes: 30, requireMaSlopeDown: true },
      { pullbackX: 15, reboundY: 3, holdMinutes: 20, requireMaSlopeDown: true },
      { pullbackX: 25, reboundY: 7, holdMinutes: 30, requireMaSlopeDown: true },
      { pullbackX: 20, reboundY: 3, holdMinutes: 20, requireMaSlopeDown: true },
    ].map(c => ({ strategyId: "deep_rebound", config: c, definition: deepReboundPreset(c) })),

    rebound: [
      { pullbackX: 10, reboundY: 3, holdMinutes: 30 },
      { pullbackX: 8, reboundY: 2, holdMinutes: 20 },
      { pullbackX: 12, reboundY: 4, holdMinutes: 30 },
    ].map(c => ({ strategyId: "rebound", config: c, definition: reboundPreset(c) })),

    w_bottom_divergence: [
      // 宽松档（对齐实盘默认，确保训练集有足够触发样本）
      { minDropPercent: 4, minNecklineBounce: 1.5, holdMinutes: 30 },
      { minDropPercent: 5, minNecklineBounce: 2.0, holdMinutes: 20 },
      // 中等档
      { minDropPercent: 6, minNecklineBounce: 2.5, holdMinutes: 30 },
      { minDropPercent: 8, minNecklineBounce: 3.0, holdMinutes: 20 },
      // 严格档
      { minDropPercent: 10, minNecklineBounce: 5.0, holdMinutes: 30 },
    ].map(c => ({ strategyId: "w_bottom_divergence", config: c, definition: wBottomPreset(c) })),
  };
  // Neighbourhoods identified in remine-20261122; share them with offline runs.
  for (const pullbackX of [8, 10, 12]) for (const reboundY of [2, 3, 4])
    for (const holdMinutes of [20, 30]) for (const minGreenRatio20 of [0.55, 0.65]) {
      const config = { pullbackX, reboundY, holdMinutes, minGreenRatio20, tp1Percent: 3.5,
        tp2Percent: 8, stopLossPercent: 7, stopLoss2Percent: 7, moveSlToEntryAfterTp1: true };
      groups.rebound.push({ strategyId: "rebound", config, definition: reboundPreset(config) });
    }
  for (const pullbackX of [15, 20, 25]) for (const reboundY of [3, 5])
    for (const holdMinutes of [20, 30]) for (const minGreenRatio20 of [0.55, 0.65]) {
      const config = { pullbackX, reboundY, holdMinutes, minGreenRatio20, tp1Percent: 3.5,
        tp2Percent: 8, stopLossPercent: 7, stopLoss2Percent: 7, moveSlToEntryAfterTp1: true };
      groups.deep_rebound.push({ strategyId: "deep_rebound", config, definition: deepReboundPreset(config) });
    }
  const defaults: Record<string, object> = { streak: STREAK_LIVE_DEFAULT_CONFIG,
    hourly_suppression: HOURLY_SUPPRESSION_LIVE_DEFAULT_CONFIG, deep_rebound: DEEP_REBOUND_LIVE_DEFAULT_CONFIG,
    rebound: PEAK_REBOUND_LIVE_DEFAULT_CONFIG, w_bottom_divergence: W_BOTTOM_DIVERGENCE_DEFAULT_CONFIG };
  for (const [id, items] of Object.entries(groups)) for (const item of items) {
    // Persist the full evaluated config, so previous live overrides cannot survive.
    item.config = { ...defaults[id], ...item.config, leverage: 3 };
    item.definition = { ...item.definition, exit: { ...item.definition.exit, leverage: 3 } };
  }
  return groups;
}

export { factorMetrics } from "./factor-evaluation.ts";

/** Keep the previous catalogue available for like-for-like regression runs. */
export function legacyFactorCandidates(): ReplayStrategy[] {
  const candidates: ReplayStrategy[] = [];
  
  // 1. 做空高胜率候选网格 (覆盖历史验证最佳的 5m/10m 冲高诱多、MA破位/受阻、绿柱比例与大波段止盈止损)
  // 核心约束：24h最高涨幅不到 20% 的做空失败概率极大，加入 24h 最高涨幅区间网格 [20%+] 与 [20%~100%]
  const shortHighRanges: ReadonlyArray<{ minHighChange24h: number; maxHighChange24h?: number }> = [
    { minHighChange24h: 20 },
    { minHighChange24h: 20, maxHighChange24h: 100 },
  ] as const;

  for (const intervalWindow of [5, 10, 15]) {
    for (const ampDivisor of [8, 10]) {
      const shortMas = ["MA10_BREAKDOWN", "MA20_RESIST", "MA60_RESIST", "MA20_BREAKDOWN"] as const;
      const shortMacds = ["GREEN_RATIO_30_80", "HIST_WEAKENING", "DIF_HIGH_LEVEL"] as const;
      const shortCandles = ["UPPER_SHADOW_PINBAR", "BEARISH_BAR", "NONE"] as const;
      for (const maRequirement of shortMas) {
        for (const macdRequirement of shortMacds) {
          for (const candleRequirement of shortCandles) {
            for (const holdMinutes of [30, 45]) {
              for (const range of shortHighRanges) {
                const rangeTag = range.maxHighChange24h ? `HC${range.minHighChange24h}_${range.maxHighChange24h}` : `HC${range.minHighChange24h}`;
                candidates.push({
                  id: `SHORT:${intervalWindow}:${ampDivisor}:${maRequirement}:${macdRequirement}:${candleRequirement}:${holdMinutes}:${rangeTag}`,
                  side: "SHORT",
                  intervalWindow,
                  ampDivisor,
                  maRequirement,
                  macdRequirement,
                  candleRequirement,
                  holdMinutes,
                  topN: 10,
                  minHighChange24h: range.minHighChange24h,
                  maxHighChange24h: range.maxHighChange24h,
                  tp1Percent: 3.0,
                  tp2Percent: 7.0,
                  stopLossPercent: 3.0,
                  stopLoss2Percent: 5.0,
                  cooldownMinutes: holdMinutes,
                  moveSlToEntryAfterTp1: true,
                  leverage: 3,
                });
              }
            }
          }
        }
      }
    }
  }

  // 2. 做多高胜率候选网格 (顺势冲高回踩 MA20/MA10 支撑、多头排列与健康绿柱)
  for (const intervalWindow of [5, 10, 15]) {
    for (const ampDivisor of [8, 10]) {
      const longMas = ["MA10_SUPPORT", "MA20_SUPPORT", "MA_BULLISH_STACK", "MA_FRESH_BULL"] as const;
      const longMacds = ["GREEN_RATIO_15_70", "GOLDEN_CROSS_RECENT", "HIST_EXPANDING"] as const;
      const longCandles = ["LOWER_SHADOW_HAMMER", "BULLISH_BAR", "NONE"] as const;
      for (const maRequirement of longMas) {
        for (const macdRequirement of longMacds) {
          for (const candleRequirement of longCandles) {
            for (const holdMinutes of [20, 30]) {
              candidates.push({
                id: `LONG:${intervalWindow}:${ampDivisor}:${maRequirement}:${macdRequirement}:${candleRequirement}:${holdMinutes}`,
                side: "LONG",
                intervalWindow,
                ampDivisor,
                maRequirement,
                macdRequirement,
                candleRequirement,
                holdMinutes,
                topN: 10,
                minDayChange: 10,
                tp1Percent: 2.5,
                tp2Percent: 5.5,
                stopLossPercent: 2.5,
                stopLoss2Percent: 4.5,
                cooldownMinutes: holdMinutes,
                moveSlToEntryAfterTp1: true,
                leverage: 3,
              });
            }
          }
        }
      }
    }
  }

  // Exact watchlist configuration plus a small predeclared neighbourhood.
  for (const intervalWindow of [5, 10, 15]) for (const ampDivisor of [8, 10, 12])
    for (const holdMinutes of [30, 45]) for (const stopLossPercent of [3, 5]) {
      candidates.push({ id: `SHORT:ma60-watch:${intervalWindow}:${ampDivisor}:${holdMinutes}:${stopLossPercent}`,
        side: "SHORT", intervalWindow, ampDivisor, holdMinutes, maRequirement: "MA60_RESIST",
        macdRequirement: "HIST_WEAKENING", candleRequirement: "NONE", topN: 10,
        minDayChange: 10, minHighChange24h: 20, tp1Percent: 3, tp2Percent: 7,
        stopLossPercent, stopLoss2Percent: 5, cooldownMinutes: 20, moveSlToEntryAfterTp1: true, leverage: 3 });
    }
  return candidates;
}

/** Search both existing patterns and explicit impulse / exit-size variants. */
export function factorCandidates(): ReplayStrategy[] {
  return [...legacyFactorCandidates(), ...expandedFactorCandidates()];
}

/** Identical staged selection for quant directions and named presets. */
export function mineFactors(
  data: FactorDataset,
  costs: FactorMiningResult["costs"],
  candidates = factorCandidates(),
  windows?: Partial<FactorWindows>,
  targetStrategyId?: string,
  onEvaluated?: (family: string, row: SelectionRow<ReplayStrategy | PresetCandidateItem>) => void,
  holdoutMinTrades: number = FACTOR_GATES.holdoutTrades,
): FactorMiningResult {
  const ranges = factorRanges(data.dataAsOf, windows);
  const evaluate = createFactorEvaluator(data, costs);
  const groups: Record<string, Array<ReplayStrategy | PresetCandidateItem>> = {
    kline_stats_long: candidates.filter(c => c.side === "LONG"),
    kline_stats_short: candidates.filter(c => c.side === "SHORT"),
    ...presetStrategyCandidates(),
  };
  if (targetStrategyId && !groups[targetStrategyId]) throw new Error(`未知挖掘策略: ${targetStrategyId}`);
  const result: FactorMiningResult = {
    windows: factorWindows(windows), policyVersion: FACTOR_POLICY_VERSION, featureVersion: FEATURE_VERSION,
    dataAsOf: data.dataAsOf, datasetHash: data.datasetHash, trials: 0, costs, targetStrategyId,
    sides: { LONG: { reason: "非本轮目标策略" }, SHORT: { reason: "非本轮目标策略" } },
    strategies: {}, diagnostics: {}, coverage: {},
  };
  const hasValidation = ranges.validation.end > ranges.validation.start;
  const entries = Object.entries(groups).filter(([id]) => !targetStrategyId || id === targetStrategyId);
  const maxHold = Math.max(0, ...entries.flatMap(([, items]) => items.map(c => "definition" in c ? c.definition.exit.holdMinutes : c.holdMinutes)));
  for (const stage of ["train", "validation", "holdout"] as const) {
    if (stage !== "validation" || hasValidation) result.coverage![stage] = factorCoverage(data, ranges[stage], maxHold);
  }
  const dataOK = Object.values(result.coverage!).every(c => c.passed);
  for (const [family, items] of entries) {
    const selection = selectFactorCandidates(items,
      (c, stage) => evaluate("definition" in c ? c.definition : c, ranges[stage]).metrics,
      c => "definition" in c ? `${family}:${items.indexOf(c)}` : c.id,
      hasValidation, row => onEvaluated?.(family, row), dataOK, holdoutMinTrades);
    result.trials += selection.diagnostics.trials;
    result.diagnostics![family] = selection.diagnostics;
    const selected = selection.selected;
    if (family.startsWith("kline_stats_")) {
      const side: FactorSide = family.endsWith("long") ? "LONG" : "SHORT";
      result.sides[side] = { reason: selection.reason };
      if (selected) {
        const { id, side: _, ...config } = selected.item as ReplayStrategy;
        result.sides[side].candidate = { id, config: config as FactorCandidate["config"],
          train: selected.train, validation: selected.validation, holdout: selected.holdout! };
      }
    } else {
      result.strategies![family] = { reason: selection.reason };
      if (selected) result.strategies![family].candidate = { strategyId: family,
        config: (selected.item as PresetCandidateItem).config, train: selected.train,
        validation: selected.validation, holdout: selected.holdout! };
    }
  }
  return result;
}

import type { ReplayStrategy } from "./strategy-replay.ts";

/** Versioned, predeclared entry × exit search. No thresholds fitted to holdout. */
export const FACTOR_SEARCH_VERSION = "impulse-exits-v2";
export const DEFAULT_FACTOR_SEARCH_VERSION = `legacy-plus-${FACTOR_SEARCH_VERSION}`;
export function expandedFactorCandidates(): ReplayStrategy[] {
  const result: ReplayStrategy[] = [];
  const exits: Array<Pick<ReplayStrategy, "holdMinutes" | "tp1Percent" | "tp2Percent" | "stopLossPercent" | "stopLoss2Percent" | "moveSlToEntryAfterTp1">> = [];
  for (const holdMinutes of [15, 30, 60]) for (const tp1Percent of [0.75, 1.5, 3]) for (const stopLossPercent of [3, 5]) {
    exits.push({ holdMinutes, tp1Percent, tp2Percent: tp1Percent * 2,
      stopLossPercent, stopLoss2Percent: stopLossPercent * 1.5, moveSlToEntryAfterTp1: true });
  }
  for (const holdMinutes of [30, 60]) exits.push({ holdMinutes, tp1Percent: 1.5, tp2Percent: 3,
    stopLossPercent: 5, stopLoss2Percent: 7.5, moveSlToEntryAfterTp1: false });
  for (const side of ["LONG", "SHORT"] as const) {
    const modes = side === "LONG" ? ["surge", "consolidation"] as const : ["surge"] as const;
    const mas = side === "LONG" ? ["MA10_SUPPORT", "MA20_SUPPORT", "MA20_BREAKOUT"] : ["MA10_BREAKDOWN", "MA20_RESIST", "MA60_RESIST"];
    const macds = side === "LONG" ? ["GREEN_RATIO_15_70", "HIST_EXPANDING"] : ["GREEN_RATIO_30_80", "HIST_WEAKENING"];
    const windows = side === "LONG" ? [5, 10] : [5, 10, 15];
    for (const impulseMode of modes) for (const intervalWindow of windows) for (const ampDivisor of [8, 10])
      for (const maRequirement of mas) for (const macdRequirement of macds) for (const [i, exit] of exits.entries()) {
        result.push({ id: `${side}:v2:${impulseMode}:${intervalWindow}:${ampDivisor}:${maRequirement}:${macdRequirement}:exit${i}`,
          side, impulseMode, intervalWindow, ampDivisor, maRequirement, macdRequirement,
          candleRequirement: "NONE", topN: 10, minDayChange: 10,
          ...(side === "SHORT" ? { minHighChange24h: 20 } : {}),
          ...exit, cooldownMinutes: 20, leverage: 3 });
      }
  }
  // Symmetric short post-surge consolidation / rollover search with explicit non-BE exits
  // (avoids TP1+BE half-win distortion on wide-SL short candidates).
  const shortConsolidationExits: Array<Pick<ReplayStrategy, "holdMinutes" | "tp1Percent" | "tp2Percent" | "stopLossPercent" | "stopLoss2Percent" | "moveSlToEntryAfterTp1">> = [
    { holdMinutes: 30, tp1Percent: 1.0, tp2Percent: 2.0, stopLossPercent: 3, stopLoss2Percent: 4.5, moveSlToEntryAfterTp1: false },
    { holdMinutes: 30, tp1Percent: 1.5, tp2Percent: 3.0, stopLossPercent: 3, stopLoss2Percent: 4.5, moveSlToEntryAfterTp1: false },
    { holdMinutes: 45, tp1Percent: 1.5, tp2Percent: 3.0, stopLossPercent: 3, stopLoss2Percent: 4.5, moveSlToEntryAfterTp1: false },
    { holdMinutes: 30, tp1Percent: 1.5, tp2Percent: 3.0, stopLossPercent: 5, stopLoss2Percent: 7.5, moveSlToEntryAfterTp1: false },
    { holdMinutes: 45, tp1Percent: 1.5, tp2Percent: 3.0, stopLossPercent: 5, stopLoss2Percent: 7.5, moveSlToEntryAfterTp1: false },
    { holdMinutes: 60, tp1Percent: 1.5, tp2Percent: 3.0, stopLossPercent: 5, stopLoss2Percent: 7.5, moveSlToEntryAfterTp1: false },
    { holdMinutes: 60, tp1Percent: 2.0, tp2Percent: 4.0, stopLossPercent: 5, stopLoss2Percent: 7.5, moveSlToEntryAfterTp1: false },
  ];
  const shortConsolidationMas = ["MA10_BREAKDOWN", "MA20_BREAKDOWN", "MA20_RESIST", "MA30_RESIST", "MA60_RESIST", "MA_FRESH_BEAR"] as const;
  const shortConsolidationMacds = ["HIST_WEAKENING", "DEATH_CROSS_RECENT", "DIF_CROSS_ZERO_DOWN"] as const;
  for (const intervalWindow of [5, 10]) for (const ampDivisor of [8, 10])
    for (const maRequirement of shortConsolidationMas) for (const macdRequirement of shortConsolidationMacds)
      for (const [i, exit] of shortConsolidationExits.entries()) {
        result.push({
          id: `SHORT:v3:consolidation:${intervalWindow}:${ampDivisor}:${maRequirement}:${macdRequirement}:exit${i}`,
          side: "SHORT", impulseMode: "consolidation", intervalWindow, ampDivisor,
          maRequirement, macdRequirement, candleRequirement: "NONE",
          topN: 10, minDayChange: 10, minHighChange24h: 20,
          ...exit, cooldownMinutes: 20, leverage: 3,
        });
      }
  return result;
}

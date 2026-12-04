import type { FactorDataset } from "./factor-data.ts";
import { MINUTE_MS as M, type FactorCoverage, type FactorMetrics } from "./factor-policy.ts";
import { replayStrategies, type ReplayStrategy, type ReplayTrade } from "./strategy-replay.ts";
import type { StrategyDefinition } from "./strategy-definition.ts";
import type { FeatureVector } from "./features.ts";

export const FACTOR_WARMUP_BARS = 300;
export const MIN_FACTOR_COVERAGE = 0.8;

export function factorMetrics(trades: ReplayTrade[]): FactorMetrics {
  const wins = trades.filter(t => t.isWin).length;
  const n = trades.length;
  const p = n ? wins / n : 0;
  const z2 = 1.96 ** 2;
  const wilsonLow = n ? (p + z2 / (2 * n) - 1.96 * Math.sqrt(p * (1 - p) / n + z2 / (4 * n * n))) / (1 + z2 / n) * 100 : 0;
  const grossProfit = trades.reduce((s, t) => s + Math.max(0, t.netPercent), 0);
  const grossLoss = trades.reduce((s, t) => s + Math.max(0, -t.netPercent), 0);
  const netPercent = grossProfit - grossLoss;
  return { trades: n, wins, winRate: p * 100, wilsonLow, grossProfit, grossLoss,
    profitFactor: grossLoss ? grossProfit / grossLoss : grossProfit ? null : 0,
    netPercent, avgNetPercent: n ? netPercent / n : 0 };
}

/** Timestamp availability only; future price values never affect eligibility. */
export function hasReplayHistory(data: FactorDataset, symbol: string, time: number, hold: number, warmup = FACTOR_WARMUP_BARS): boolean {
  const bars = data.candles.get(symbol), i = data.indices.get(symbol)?.get(time);
  if (!bars || i === undefined || i < warmup || i + hold >= bars.length) return false;
  // Loaders enforce unique sorted minute timestamps. Endpoints then prove continuity.
  return bars[i - warmup].time === time - warmup * M && bars[i + hold].time === time + hold * M;
}

export function factorCoverage(data: FactorDataset, range: { start: number; end: number }, hold: number): FactorCoverage {
  let minutes = 0, boardMinutes = 0, expected = 0, covered = 0;
  // The final hold+1 minutes are an explicit entry embargo, not missing data.
  for (let t = range.start; t < range.end - (hold + 1) * M; t += M) {
    minutes++;
    const board = [...(data.boards.get(t) ?? [])].filter(([, b]) => b.rank <= 10);
    if (board.length) boardMinutes++;
    expected += board.length;
    for (const [symbol] of board) if (hasReplayHistory(data, symbol, t, hold)) covered++;
  }
  const boardRatio = minutes ? boardMinutes / minutes : 0;
  const replayRatio = expected ? covered / expected : 0;
  return { minutes, boardMinutes, expected, covered, boardRatio, replayRatio,
    passed: boardRatio >= MIN_FACTOR_COVERAGE && replayRatio >= MIN_FACTOR_COVERAGE };
}

export function createFactorEvaluator(data: FactorDataset, costs: { takerFeeBps: number; slippageBps: number }) {
  const fvCache = new Map<string, FeatureVector | null>();
  const bigBullCache = new Map<string, number>();
  const barStartCache = new Map<string, number>();
  const availability = new Map<string, boolean>();
  return (strategy: ReplayStrategy | StrategyDefinition, range: { start: number; end: number }) => {
    const hold = "entry" in strategy ? strategy.exit.holdMinutes : strategy.holdMinutes;
    const warmup = "entry" in strategy ? Math.max(FACTOR_WARMUP_BARS, strategy.minBars) : FACTOR_WARMUP_BARS;
    const replay = replayStrategies(data.candles, data.indices, data.times, data.boards, [strategy], range, {
      costs, fvCache, bigBullCache, barStartCache, leverage: 3, maxPositions: 1,
      entryAllowed: (symbol, time) => {
        if (time >= range.end - (hold + 1) * M) return false;
        const key = `${symbol}:${time}:${hold}:${warmup}`;
        if (!availability.has(key)) availability.set(key, hasReplayHistory(data, symbol, time, hold, warmup));
        return availability.get(key)!;
      },
    });
    if (replay.trades.some(t => t.reason === "END_OF_PERIOD")) throw new Error("不完整交易越过分区边界");
    return { metrics: factorMetrics(replay.trades), replay };
  };
}

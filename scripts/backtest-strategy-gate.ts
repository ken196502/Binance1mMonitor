/**
 * Causal walk-forward comparison:
 *   Group A: Existing manual presets only
 *   Group B: Discovered strategy library statically enabled
 *   Group C: Discovered strategy library + StrategyGate (recent-performance dynamic rotation)
 */
import path from "node:path";
import { loadHistoricalFactorDataset } from "../research/factor-dataset.ts";
import { DEFAULT_STRATEGY_LIBRARY_PATH, loadStrategyLibrary } from "../src/strategy-library.ts";
import { evaluateStrategyGate, type StrategyGateState } from "../src/strategy-gate.ts";
import { replayStrategies, type ReplayTrade } from "../src/strategy-replay.ts";
import { factorMetrics, hasReplayHistory, FACTOR_WARMUP_BARS } from "../src/factor-evaluation.ts";
import { streakPreset, hourlyPreset, reboundPreset, deepReboundPreset, wBottomPreset } from "../src/strategy-presets.ts";
import {
  STREAK_LIVE_DEFAULT_CONFIG,
  HOURLY_SUPPRESSION_LIVE_DEFAULT_CONFIG,
  PEAK_REBOUND_LIVE_DEFAULT_CONFIG,
  DEEP_REBOUND_LIVE_DEFAULT_CONFIG,
  W_BOTTOM_DIVERGENCE_DEFAULT_CONFIG,
} from "../src/strategy-legacy-config.ts";
import type { FeatureVector } from "../src/features.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

function summarize(name: string, trades: ReplayTrade[]) {
  const m = factorMetrics(trades);
  const pf = m.profitFactor ?? (m.grossProfit > 0 ? Infinity : 0);
  // Compute equity drawdown on 100u base (20% margin * 3x leverage = 60 notional)
  let eq = 100, peak = 100, maxDd = 0;
  for (const t of [...trades].sort((a, b) => a.exitTime - b.exitTime)) {
    eq += t.totalNetPnlUsdt;
    peak = Math.max(peak, eq);
    maxDd = Math.max(maxDd, (peak - eq) / peak * 100);
  }
  console.log(
    `  ${name.padEnd(28)} | 交易=${String(m.trades).padStart(4)} | 胜率=${m.winRate.toFixed(1).padStart(5)}% | Wilson=${m.wilsonLow.toFixed(1).padStart(5)}% | PF=${(Number.isFinite(pf) ? pf.toFixed(2) : "Inf").padStart(5)} | 净收益=${m.netPercent.toFixed(2).padStart(7)}% | 最大回撤=${maxDd.toFixed(2).padStart(5)}%`,
  );
}

async function main() {
  const args = process.argv.slice(2);
  const getArg = (flag: string, def: string) => {
    const i = args.indexOf(flag);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
  };
  const libraryPath = path.resolve(getArg("--library", DEFAULT_STRATEGY_LIBRARY_PATH));
  const lookbackHours = Number(getArg("--lookback", "24"));
  const stepHours = Number(getArg("--step", "4"));

  const lib = await loadStrategyLibrary(libraryPath);
  if (!lib.entries.length) {
    console.error(`策略库为空: ${libraryPath}，请先运行 npm run discover:strategies`);
    process.exit(1);
  }
  const hist = await loadHistoricalFactorDataset();
  const data = hist.data;
  const costs = { takerFeeBps: 5, slippageBps: 5 };

  // Reserve initial lookbackHours + warmup as history, evaluate strictly causally after that
  const evalStart = data.times[0] + (FACTOR_WARMUP_BARS + lookbackHours * 60) * MINUTE_MS;
  const evalEnd = data.dataAsOf;
  if (evalEnd - evalStart < 6 * HOUR_MS) {
    console.error("样本外评估窗口不足 6 小时，请减小 --lookback 或使用更长历史数据集");
    process.exit(1);
  }

  console.log(`[backtest-gate] 数据源: ${hist.source}`);
  console.log(`[backtest-gate] 策略库: ${lib.entries.length} 个策略 | 因果评估区间: ${new Date(evalStart).toISOString()} ~ ${new Date(evalEnd).toISOString()} (${((evalEnd - evalStart) / HOUR_MS).toFixed(1)}h)`);

  const fvCache = new Map<string, FeatureVector | null>();
  const bigBullCache = new Map<string, number>();
  const barStartCache = new Map<string, number>();
  const availability = new Map<string, boolean>();
  const entryAllowed = (hold: number) => (symbol: string, time: number) => {
    if (time >= evalEnd - (hold + 1) * MINUTE_MS) return false;
    const key = `${symbol}:${time}:${hold}:${FACTOR_WARMUP_BARS}`;
    if (!availability.has(key)) availability.set(key, hasReplayHistory(data, symbol, time, hold, FACTOR_WARMUP_BARS));
    return availability.get(key)!;
  };

  // Group A: Existing manual presets
  const presets = [
    streakPreset(STREAK_LIVE_DEFAULT_CONFIG),
    hourlyPreset(HOURLY_SUPPRESSION_LIVE_DEFAULT_CONFIG),
    reboundPreset(PEAK_REBOUND_LIVE_DEFAULT_CONFIG),
    deepReboundPreset(DEEP_REBOUND_LIVE_DEFAULT_CONFIG),
    wBottomPreset(W_BOTTOM_DIVERGENCE_DEFAULT_CONFIG),
  ].map(s => ({ ...s, enabled: true }));
  const resA = replayStrategies(data.candles, data.indices, data.times, data.boards, presets, { start: evalStart, end: evalEnd }, {
    costs, fvCache, bigBullCache, barStartCache, leverage: 3, maxPositions: 5,
    entryAllowed: (sym, t, strat) => entryAllowed(strat.exit.holdMinutes)(sym, t),
  });

  // Group B: Library statically enabled
  const allLibDefs = lib.entries.map(e => ({ ...e.definition, enabled: true }));
  const resB = replayStrategies(data.candles, data.indices, data.times, data.boards, allLibDefs, { start: evalStart, end: evalEnd }, {
    costs, fvCache, bigBullCache, barStartCache, leverage: 3, maxPositions: 5,
    entryAllowed: (sym, t, strat) => entryAllowed(strat.exit.holdMinutes)(sym, t),
  });

  // Group C: Strictly causal dynamic StrategyGate rotation every stepHours
  let gateState: StrategyGateState | undefined;
  const tradesC: ReplayTrade[] = [];
  let totalRotations = 0;
  for (let t = evalStart; t < evalEnd; t += stepHours * HOUR_MS) {
    const segEnd = Math.min(evalEnd, t + stepHours * HOUR_MS);
    const decision = evaluateStrategyGate(lib.entries, data, gateState, {
      now: t,
      costs,
      config: { lookbackHours, maxActivePerSide: 3, activateMinTrades: 4, activateWinRate: 62, activateWilsonLow: 38 },
    });
    gateState = decision.state;
    totalRotations += decision.activatedIds.length + decision.deactivatedIds.length;
    if (decision.activeDefinitions.length === 0) continue;
    const seg = replayStrategies(data.candles, data.indices, data.times, data.boards, decision.activeDefinitions, { start: t, end: segEnd }, {
      costs, fvCache, bigBullCache, barStartCache, leverage: 3, maxPositions: 5,
      entryAllowed: (sym, tm, strat) => tm < segEnd - (strat.exit.holdMinutes + 1) * MINUTE_MS && hasReplayHistory(data, sym, tm, strat.exit.holdMinutes, FACTOR_WARMUP_BARS),
    });
    tradesC.push(...seg.trades);
  }

  console.log("\n=== 样本外对比结果 (严格因果) ===");
  summarize("A. 现有手工预设 (静态)", resA.trades);
  summarize("B. 发现策略库 (全量静态)", resB.trades);
  summarize(`C. 策略库+近期门控轮动(${totalRotations}次)`, tradesC);
}

main().catch(err => {
  console.error("[backtest-gate] 失败:", err);
  process.exit(1);
});

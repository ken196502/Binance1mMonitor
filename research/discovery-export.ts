/**
 * Unified feature + forward-label exporter for offline strategy discovery.
 * Uses the exact same StrategyFeatureMonitor & calcTradeReturn as live/paper trading.
 */
import { mkdir, writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import { loadRangeDataset, DEFAULT_RESEARCH_ROOT, type FactorDataset } from "../src/factor-data.ts";
import { StrategyFeatureMonitor } from "../src/strategy-features.ts";
import { isFeatureField } from "../src/strategy-rules.ts";
import { breakevenPrice, calcTradeReturn } from "../src/trading-core.ts";
import { loadHistoricalFactorDataset } from "./factor-dataset.ts";
import { loadDataset } from "./data.ts";
import { buildFrames } from "./backtest.ts";
import { loadAllMinutes } from "../scripts/mine-strategy.ts";
import type { Candle } from "../src/macd.ts";
import type { MinuteBoard } from "../src/strategy-replay.ts";
import type { FeatureVector } from "../src/features.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

export interface ExitTemplate {
  id: string;
  side: "LONG" | "SHORT";
  holdMinutes: number;
  tp1Percent: number;
  tp2Percent: number;
  stopLossPercent: number;
  stopLoss2Percent: number;
  moveSlToEntryAfterTp1: boolean;
  avoidBigBull1m: boolean;
}

export const DISCOVERY_EXIT_TEMPLATES: ExitTemplate[] = [
  { id: "SHORT_FAST", side: "SHORT", holdMinutes: 30, tp1Percent: 1.5, tp2Percent: 3.5, stopLossPercent: 3.0, stopLoss2Percent: 4.5, moveSlToEntryAfterTp1: false, avoidBigBull1m: true },
  { id: "SHORT_SWING", side: "SHORT", holdMinutes: 45, tp1Percent: 2.5, tp2Percent: 6.0, stopLossPercent: 3.5, stopLoss2Percent: 5.5, moveSlToEntryAfterTp1: true, avoidBigBull1m: true },
  { id: "SHORT_WIDE", side: "SHORT", holdMinutes: 60, tp1Percent: 2.0, tp2Percent: 4.5, stopLossPercent: 5.0, stopLoss2Percent: 7.5, moveSlToEntryAfterTp1: false, avoidBigBull1m: true },
  { id: "LONG_FAST", side: "LONG", holdMinutes: 20, tp1Percent: 1.5, tp2Percent: 3.5, stopLossPercent: 2.5, stopLoss2Percent: 4.0, moveSlToEntryAfterTp1: true, avoidBigBull1m: false },
  { id: "LONG_SWING", side: "LONG", holdMinutes: 35, tp1Percent: 2.5, tp2Percent: 5.5, stopLossPercent: 3.0, stopLoss2Percent: 5.0, moveSlToEntryAfterTp1: true, avoidBigBull1m: false },
  { id: "LONG_WIDE", side: "LONG", holdMinutes: 60, tp1Percent: 2.0, tp2Percent: 4.5, stopLossPercent: 4.5, stopLoss2Percent: 6.5, moveSlToEntryAfterTp1: false, avoidBigBull1m: false },
];

/** All exported feature fields are validated against isFeatureField for 100% live compatibility. */
export const DISCOVERY_FEATURE_FIELDS: string[] = [
  // Ranking & 24h context
  "rank", "dayChange", "highChange24h", "posIn24hRange", "dropFrom24hHigh",
  "dayChangeDelta.15", "maxBullishGain120", "hasBigBull120",
  // Price & candle micro-structure
  "body", "upperWick", "lowerWick", "upperShadowRatio", "upperRangeRatio",
  // Multi-window surge / drop / range / normalized ratios
  "surge.3", "surge.5", "surge.10", "surge.15", "surge.30", "surge.60",
  "surgeRatio.3", "surgeRatio.5", "surgeRatio.10", "surgeRatio.15", "surgeRatio.30",
  "drop.5", "drop.10", "drop.15", "drop.30", "drop.60",
  "dropRatio.5", "dropRatio.15", "dropRatio.30",
  "closeChange.3", "closeChange.5", "closeChange.10", "closeChange.15", "closeChange.30",
  "range.10", "range.30", "range.60",
  // Moving averages: bias, slope, support/resist/breakout/breakdown
  "ma.5.biasPct", "ma.10.biasPct", "ma.20.biasPct", "ma.30.biasPct", "ma.60.biasPct",
  "ma.10.biasRatio", "ma.20.biasRatio", "ma.30.biasRatio", "ma.60.biasRatio",
  "ma.10.slope2", "ma.20.slope2", "ma.30.slope2", "ma.60.slope3",
  "ma.10.support", "ma.10.resist", "ma.10.breakout", "ma.10.breakdown",
  "ma.20.support", "ma.20.resist", "ma.20.breakout", "ma.20.breakdown",
  "ma.60.resist", "ma.60.support",
  "aboveCount", "maStreak", "relativeBias30",
  // MACD & momentum
  "difPct", "deaPct", "histSlope", "deaSlope",
  "greenRatio.10", "greenRatio.15", "greenRatio.20", "greenRatio.30",
  "greenStreak", "redStreak",
  "goldenCrossAgo", "deathCrossAgo", "histPeakAgo", "deaPeakAgo",
  "topDivergence", "bottomDivergence",
  // Multi-timeframe 5m & 15m
  "tf5m.macdHist", "tf5m.macdHistSlope", "tf5m.closeVsMa20",
  "tf15m.macdHist", "tf15m.macdHistSlope", "tf15m.closeVsMa20",
  // Streaks & pivots
  "streak.0.count", "streak.0.up",
];

for (const f of DISCOVERY_FEATURE_FIELDS) {
  if (!isFeatureField(f)) throw new Error(`Invalid discovery feature field: ${f}`);
}

/** Exact two-stage TP/SL simulation matching strategy-replay.ts. */
export function simulateTemplateOutcome(
  bars: Candle[],
  entryIdx: number,
  tpl: ExitTemplate,
  costs = { takerFeeBps: 5, slippageBps: 5 },
): { win: number; netPercent: number } {
  const entryPrice = bars[entryIdx].close;
  const isLong = tpl.side === "LONG";
  const tp1 = isLong ? entryPrice * (1 + tpl.tp1Percent / 100) : entryPrice * (1 - tpl.tp1Percent / 100);
  const tp2 = isLong ? entryPrice * (1 + tpl.tp2Percent / 100) : entryPrice * (1 - tpl.tp2Percent / 100);
  let sl = isLong ? entryPrice * (1 - tpl.stopLossPercent / 100) : entryPrice * (1 + tpl.stopLossPercent / 100);
  const sl2 = isLong ? entryPrice * (1 - tpl.stopLoss2Percent / 100) : entryPrice * (1 + tpl.stopLoss2Percent / 100);

  let st1Done = false;
  let firstExitReason: "target" | "stop" | undefined;
  let netPercent = 0;
  const endIdx = Math.min(bars.length - 1, entryIdx + tpl.holdMinutes);

  const realize = (price: number, fraction: number) => {
    netPercent += calcTradeReturn(tpl.side, entryPrice, price, costs).netPercent * fraction;
  };

  for (let i = entryIdx + 1; i <= endIdx; i++) {
    const bar = bars[i];
    if (bar.time !== bars[i - 1].time + MINUTE_MS) {
      realize(bars[i - 1].close, st1Done ? 0.5 : 1);
      return { win: netPercent > 0.001 ? 1 : 0, netPercent };
    }
    const slHit = isLong ? bar.low <= sl : bar.high >= sl;
    const tp1Hit = isLong ? bar.high >= tp1 : bar.low <= tp1;
    const tp2Hit = isLong ? bar.high >= tp2 : bar.low <= tp2;
    const sl2Hit = isLong ? bar.low <= sl2 : bar.high >= sl2;

    if (!st1Done) {
      // Conservative intrabar: check SL before TP1 if both hit in same bar
      if (slHit) {
        if (sl2Hit && sl2 !== sl) {
          realize(sl, 0.5);
          realize(sl2, 0.5);
          return { win: netPercent > 0.001 ? 1 : 0, netPercent };
        }
        realize(sl, 0.5);
        st1Done = true;
        firstExitReason = "stop";
        sl = sl2;
        if (sl2Hit) {
          realize(sl2, 0.5);
          return { win: netPercent > 0.001 ? 1 : 0, netPercent };
        }
      } else if (tp1Hit) {
        realize(tp1, 0.5);
        st1Done = true;
        firstExitReason = "target";
        if (tpl.moveSlToEntryAfterTp1) {
          sl = breakevenPrice(tpl.side, entryPrice, costs);
        }
        if (tp2Hit) {
          realize(tp2, 0.5);
          return { win: netPercent > 0.001 ? 1 : 0, netPercent };
        }
      }
    } else {
      if (firstExitReason === "target") {
        const hitBeOrSl = isLong ? bar.low <= sl : bar.high >= sl;
        if (hitBeOrSl) {
          realize(sl, 0.5);
          return { win: netPercent > 0.001 ? 1 : 0, netPercent };
        }
        if (tp2Hit) {
          realize(tp2, 0.5);
          return { win: netPercent > 0.001 ? 1 : 0, netPercent };
        }
      } else {
        if (sl2Hit) {
          realize(sl2, 0.5);
          return { win: netPercent > 0.001 ? 1 : 0, netPercent };
        }
        if (tp1Hit) {
          realize(tp1, 0.5);
          return { win: netPercent > 0.001 ? 1 : 0, netPercent };
        }
      }
    }
  }
  realize(bars[endIdx].close, st1Done ? 0.5 : 1);
  return { win: netPercent > 0.001 ? 1 : 0, netPercent };
}

export async function loadCustomDiscoveryDirectory(dir: string): Promise<{ data: FactorDataset; source: string }> {
  const hourlyDir = path.join(dir, "hourly");
  const minuteDir = path.join(dir, "minutes");
  const hourly = await loadDataset(hourlyDir);
  const raw = await loadAllMinutes([minuteDir]);
  const start = hourly.manifest.start;
  const end = hourly.manifest.end;
  const candles = new Map<string, Candle[]>();
  for (const [symbol, bars] of raw.dataset.candles) {
    candles.set(symbol, bars.filter(b => b[0] >= start - 24 * HOUR_MS && b[0] < end).map(b => ({
      time: b[0], open: b[1], high: b[2], low: b[3], close: b[4], volume: b[5],
    })));
  }
  const indices = new Map([...candles].map(([s, bs]) => [s, new Map(bs.map((b, i) => [b.time, i]))]));
  const times = Array.from({ length: Math.floor((end - start) / MINUTE_MS) }, (_, i) => start + i * MINUTE_MS);
  const frames = buildFrames(hourly, 30, 1);
  const boards = new Map<number, MinuteBoard>();
  for (const frame of frames) {
    if (frame.time < start || frame.time >= end) continue;
    const board: MinuteBoard = new Map();
    for (const row of frame.boards.gainers) {
      const prior = hourly.candles.get(row.symbol)!.slice(Math.max(0, row.index - 23), row.index + 1);
      board.set(row.symbol, {
        rank: row.rank,
        dayChange: row.dayChange,
        high24h: Math.max(...prior.map(b => b[2])),
        low24h: Math.min(...prior.map(b => b[3])),
      });
    }
    for (let t = frame.time; t < Math.min(frame.time + HOUR_MS, end); t += MINUTE_MS) boards.set(t, board);
  }
  for (const t of times) if (!boards.has(t)) boards.set(t, new Map());
  return {
    data: { candles, indices, times, boards, dataAsOf: end, datasetHash: `dir-${path.basename(dir)}` },
    source: `自定义历史目录 ${dir} (${new Date(start).toISOString()} ~ ${new Date(end).toISOString()})`,
  };
}

export interface ExportDiscoveryOptions {
  data: FactorDataset;
  outDir: string;
  sourceDesc: string;
  topN?: number;
  warmupBars?: number;
  costs?: { takerFeeBps: number; slippageBps: number };
}

export async function exportDiscoveryMatrix(opts: ExportDiscoveryOptions) {
  const { data, outDir, sourceDesc } = opts;
  const topN = opts.topN ?? 10;
  const warmupBars = opts.warmupBars ?? 120;
  const maxHold = Math.max(...DISCOVERY_EXIT_TEMPLATES.map(t => t.holdMinutes));
  const costs = opts.costs ?? { takerFeeBps: 5, slippageBps: 5 };

  const numFeatures = DISCOVERY_FEATURE_FIELDS.length;
  const numTemplates = DISCOVERY_EXIT_TEMPLATES.length;

  const symbolList = [...data.candles.keys()].sort();
  const symbolToId = new Map(symbolList.map((s, i) => [s, i]));

  const featureChunks: number[] = [];
  const winChunks: number[] = [];
  const netChunks: number[] = [];
  const timestamps: bigint[] = [];
  const symbolIds: number[] = [];
  const bigBullFlags: number[] = [];

  const fvCache = new Map<string, FeatureVector | null>();
  const bigBullCache = new Map<string, number>();
  const barStartCache = new Map<string, number>();

  for (const time of data.times) {
    const board = data.boards.get(time);
    if (!board || board.size === 0) continue;
    for (const [symbol, b] of board) {
      if (b.rank > topN) continue;
      const bars = data.candles.get(symbol);
      const idx = data.indices.get(symbol)?.get(time);
      if (!bars || idx === undefined || idx < warmupBars || idx + maxHold >= bars.length) continue;
      // Ensure contiguous history & forward window
      if (bars[idx - warmupBars].time !== time - warmupBars * MINUTE_MS) continue;
      if (bars[idx + maxHold].time !== time + maxHold * MINUTE_MS) continue;

      const ticker = {
        symbol,
        priceChangePercent: b.dayChange,
        lastPrice: bars[idx].close,
        highPrice: b.high24h,
        lowPrice: b.low24h,
        quoteVolume: 0,
      };
      const barKey = `${symbol}:${time}`;
      const monitor = new StrategyFeatureMonitor(bars, ticker, b.rank, idx, undefined, {
        fvCache, fvKey: `${symbol}:${time}:${b.rank}`, bigBullCache, barStartCache, barKey,
      });
      if (!monitor.vector) continue;

      const rowFeatures = new Array<number>(numFeatures);
      for (let f = 0; f < numFeatures; f++) {
        const val = monitor.read(DISCOVERY_FEATURE_FIELDS[f]);
        if (typeof val === "number") rowFeatures[f] = Number.isFinite(val) ? val : Number.NaN;
        else if (typeof val === "boolean") rowFeatures[f] = val ? 1 : 0;
        else rowFeatures[f] = Number.NaN;
      }

      for (let f = 0; f < numFeatures; f++) featureChunks.push(rowFeatures[f]);
      for (const tpl of DISCOVERY_EXIT_TEMPLATES) {
        const out = simulateTemplateOutcome(bars, idx, tpl, costs);
        winChunks.push(out.win);
        netChunks.push(out.netPercent);
      }
      timestamps.push(BigInt(time));
      symbolIds.push(symbolToId.get(symbol)!);
      bigBullFlags.push(monitor.hasBigBullishCandle(120, 5) ? 1 : 0);
    }
  }

  const nSamples = timestamps.length;
  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, "features.f32"), Buffer.from(Float32Array.from(featureChunks).buffer));
  await writeFile(path.join(outDir, "labels_win.u8"), Buffer.from(Uint8Array.from(winChunks).buffer));
  await writeFile(path.join(outDir, "labels_net.f32"), Buffer.from(Float32Array.from(netChunks).buffer));
  await writeFile(path.join(outDir, "timestamps.i64"), Buffer.from(BigInt64Array.from(timestamps).buffer));
  await writeFile(path.join(outDir, "symbol_ids.i32"), Buffer.from(Int32Array.from(symbolIds).buffer));
  await writeFile(path.join(outDir, "big_bull.u8"), Buffer.from(Uint8Array.from(bigBullFlags).buffer));

  const meta = {
    version: 1,
    sourceDesc,
    datasetHash: data.datasetHash,
    nSamples,
    nFeatures: numFeatures,
    nTemplates: numTemplates,
    featureFields: DISCOVERY_FEATURE_FIELDS,
    templates: DISCOVERY_EXIT_TEMPLATES,
    symbols: symbolList,
    costs,
    minTime: nSamples ? Number(timestamps[0]) : 0,
    maxTime: nSamples ? Number(timestamps[nSamples - 1]) : 0,
  };
  await writeFile(path.join(outDir, "meta.json"), JSON.stringify(meta, null, 2));
  return meta;
}

async function main() {
  const args = process.argv.slice(2);
  const getArg = (flag: string, def?: string) => {
    const i = args.indexOf(flag);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
  };
  const source = getArg("--source", "research")!;
  const outDir = path.resolve(getArg("--out", "data/discovery/latest")!);

  let data: FactorDataset;
  let sourceDesc: string;
  if (source === "research") {
    const hist = await loadHistoricalFactorDataset();
    data = hist.data;
    sourceDesc = hist.source;
  } else if (source === "archive") {
    const days = Number(getArg("--days", "14"));
    const now = Date.now();
    data = await loadRangeDataset(now - days * 24 * HOUR_MS, now, DEFAULT_RESEARCH_ROOT);
    sourceDesc = `live-1m + live-boards 过去 ${days} 天归档`;
  } else if (source === "dir") {
    const dir = path.resolve(getArg("--dir", "")!);
    if (!dir) throw new Error("--source dir 需要指定 --dir 路径");
    const loaded = await loadCustomDiscoveryDirectory(dir);
    data = loaded.data;
    sourceDesc = loaded.source;
  } else {
    throw new Error(`未知数据源: ${source}`);
  }

  console.log(`[discovery-export] 正在导出特征与标签矩阵 (${sourceDesc})...`);
  const t0 = Date.now();
  const meta = await exportDiscoveryMatrix({ data, outDir, sourceDesc });
  const sec = ((Date.now() - t0) / 1000).toFixed(2);
  console.log(`[discovery-export] 完成！样本数: ${meta.nSamples}, 特征维数: ${meta.nFeatures}, 模板数: ${meta.nTemplates}, 耗时: ${sec}s -> ${outDir}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(err => {
    console.error("[discovery-export] 失败:", err);
    process.exit(1);
  });
}

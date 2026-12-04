/** Explicit historical cohort: never mixes sparse live archives into the calendar split. */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { loadAllMinutes } from "../scripts/mine-strategy.ts";
import { loadDataset } from "./data.ts";
import { buildFrames } from "./backtest.ts";
import type { FactorDataset } from "../src/factor-data.ts";
import type { MinuteBoard } from "../src/strategy-replay.ts";
import type { Candle } from "../src/macd.ts";
const M = 60_000, H = 60 * M;
export async function loadHistoricalFactorDataset() {
  const plan = JSON.parse(await readFile("data/research/staged-1m-20261020-20261023/manifest.json", "utf8")).plan;
  const start = plan.start;
  const end = plan.end;
  const raw = await loadAllMinutes([
    path.resolve("data/research/peak-rebound-1m-168h"),
    path.resolve("data/research/staged-1m-20261020-20261023"),
  ]);
  const candles = new Map<string, Candle[]>();
  for (const [symbol, bars] of raw.dataset.candles) {
    candles.set(symbol, bars.filter(b => b[0] >= start - 24 * H && b[0] < end).map(b => ({
      time: b[0], open: b[1], high: b[2], low: b[3], close: b[4], volume: b[5],
    })));
  }
  const indices = new Map([...candles].map(([s, bs]) => [s, new Map(bs.map((b, i) => [b.time, i]))]));
  const times = Array.from({ length: (end - start + 24 * H) / M }, (_, i) => start - 24 * H + i * M);
  const hourly = await loadDataset("data/research/hourly-168h");
  const frames = buildFrames(hourly, 30, 1);
  const boards = new Map<number, MinuteBoard>();
  // Do not rerank a partially observed minute universe. Freeze each closed-hour
  // full-market board for at most one hour; report this historical approximation.
  for (const frame of frames) {
    if (frame.time < times[0] || frame.time >= end) continue;
    const board: MinuteBoard = new Map();
    for (const row of frame.boards.gainers) {
      const prior = hourly.candles.get(row.symbol)!.slice(row.index - 23, row.index + 1);
      board.set(row.symbol, { rank: row.rank, dayChange: row.dayChange,
        high24h: Math.max(...prior.map(b => b[2])), low24h: Math.min(...prior.map(b => b[3])) });
    }
    for (let t = frame.time; t < Math.min(frame.time + H, end); t += M) boards.set(t, board);
  }
  for (const t of times) if (!boards.has(t)) boards.set(t, new Map());
  const hash = createHash("sha256");
  for (const [symbol, bs] of candles) hash.update(JSON.stringify([symbol, bs]));
  for (const [time, board] of boards) hash.update(JSON.stringify([time, [...board]]));
  const data: FactorDataset = { candles, indices, times, boards, dataAsOf: end, datasetHash: hash.digest("hex").slice(0, 16) };
  const source = "2026-10-20～23 旧研究样本；全市场已收盘小时榜单（小时内冻结），不是实时分钟榜单";
  return { data, start, end, source };
}

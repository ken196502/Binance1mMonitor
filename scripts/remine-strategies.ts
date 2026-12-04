#!/usr/bin/env tsx
/** Offline re-mining. No server, Telegram, account writes or deployment. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadAllMinutes } from "./mine-strategy.ts";
import { loadDataset } from "../research/data.ts";
import { buildFrames } from "../research/backtest.ts";
import { loadFactorDataset, type FactorDataset } from "../src/factor-data.ts";
import { factorMetrics, presetStrategyCandidates } from "../src/factor-miner.ts";
import { replayStrategies, type MinuteBoard, type ReplayStrategy } from "../src/strategy-replay.ts";
import { quantPreset, reboundPreset, deepReboundPreset } from "../src/strategy-presets.ts";
import type { StrategyDefinition } from "../src/strategy-definition.ts";
import type { Candle } from "../src/macd.ts";
import { FEATURE_VERSION, type FeatureVector } from "../src/features.ts";

const M = 60_000;
const H = 60 * M;
const arg = (key: string) => {
  const i = process.argv.indexOf(key);
  if (i < 0) return undefined;
  if (!process.argv[i + 1] || process.argv[i + 1].startsWith("--")) throw new Error(`Missing ${key}`);
  return process.argv[i + 1];
};
const out = path.resolve(arg("--output") ?? "reports/research/remine-20261122");
const root = arg("--root");
const asOfArg = arg("--as-of");
const costs = { takerFeeBps: 5, slippageBps: 2 };
const maxHold = 45;
let data: FactorDataset;
let start: number;
let end: number;
let source: string;

if (root) {
  end = asOfArg ? Date.parse(asOfArg) : Math.floor(Date.now() / M) * M;
  assert(Number.isFinite(end) && end % M === 0 && end <= Date.now(), "Invalid --as-of");
  // Fixed chronological 24h/6h/6h evaluation, plus the loader's warmup.
  data = await loadFactorDataset(end, path.resolve(root), { trainingMinutes: 2160 });
  end = data.dataAsOf;
  start = end - 36 * H;
  source = "实际分钟榜单归档（下一分钟可用，超过两分钟作废）";
} else {
  assert(!asOfArg, "--as-of requires --root");
  const plan = JSON.parse(await readFile("data/research/staged-1m-20261020-20261023/manifest.json", "utf8")).plan;
  start = plan.start;
  end = plan.end;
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
  data = { candles, indices, times, boards, dataAsOf: end, datasetHash: "" };
  source = "2026-10-20～23 旧研究样本；全市场已收盘小时榜单（小时内冻结），不是实时分钟榜单";
}

// Purge unavailable observations rather than silently span gaps in indicator or
// execution history. Eligibility uses timestamps only, never future prices.
let expected = 0, covered = 0;
const coverageByHour = new Map<number, { expected: number; covered: number }>();
const filteredBoards = new Map<number, MinuteBoard>();
for (const t of data.times) {
  const board: MinuteBoard = new Map();
  for (const [symbol, info] of data.boards.get(t) ?? []) {
    const bars = data.candles.get(symbol);
    const i = data.indices.get(symbol)?.get(t);
    const ok = bars && i !== undefined && i >= 300 && i + maxHold < bars.length &&
      bars[i - 300].time === t - 300 * M && bars[i + maxHold].time === t + maxHold * M;
    if (t >= start && info.rank <= 10) {
      const hour = Math.floor(t / H) * H;
      const count = coverageByHour.get(hour) ?? { expected: 0, covered: 0 };
      count.expected++; expected++;
      if (ok) { count.covered++; covered++; }
      coverageByHour.set(hour, count);
    }
    if (ok) board.set(symbol, info);
  }
  filteredBoards.set(t, board);
}
data.boards = filteredBoards;
const hash = createHash("sha256");
for (const [s, bs] of [...data.candles].sort(([a], [b]) => a.localeCompare(b))) hash.update(JSON.stringify([s, bs]));
for (const [t, board] of data.boards) hash.update(JSON.stringify([t, [...board]]));
data.datasetHash = hash.digest("hex").slice(0, 16);
const duration = end - start;
const trainEnd = start + (root ? 24 * H : duration / 2);
const valEnd = trainEnd + (end - trainEnd) / 2;
const ranges = { train: { start, end: trainEnd }, validation: { start: trainEnd, end: valEnd }, holdout: { start: valEnd, end } };
const cache = new Map<string, FeatureVector | null>();
type Candidate = { id: string; family: string; definition: StrategyDefinition; fixed?: boolean };
const candidates: Candidate[] = [];
function add(family: string, definition: StrategyDefinition, fixed = false) {
  const id = `${family}:${candidates.length}`;
  candidates.push({ id, family, fixed, definition: { ...definition, id, factorManaged: false, enabled: true, exit: { ...definition.exit, leverage: 3 } } });
}
for (const [family, items] of Object.entries(presetStrategyCandidates())) {
  for (const item of items) add(family, item.definition);
}
for (const pullbackX of [8, 10, 12]) for (const reboundY of [2, 3, 4])
  for (const holdMinutes of [20, 30]) for (const minGreenRatio20 of [0.55, 0.65]) {
    add("rebound", reboundPreset({ pullbackX, reboundY, holdMinutes, minGreenRatio20,
      tp1Percent: 3.5, tp2Percent: 8, stopLossPercent: 7, stopLoss2Percent: 7, moveSlToEntryAfterTp1: true }));
  }
for (const pullbackX of [15, 20, 25]) for (const reboundY of [3, 5])
  for (const holdMinutes of [20, 30]) for (const minGreenRatio20 of [0.55, 0.65]) {
    add("deep_rebound", deepReboundPreset({ pullbackX, reboundY, holdMinutes, minGreenRatio20,
      tp1Percent: 3.5, tp2Percent: 8, stopLossPercent: 7, stopLoss2Percent: 7, moveSlToEntryAfterTp1: true }));
  }
for (const intervalWindow of [5, 10]) for (const ampDivisor of [8, 10])
  for (const maRequirement of ["MA10_BREAKDOWN", "MA20_RESIST", "MA60_RESIST"])
    for (const macdRequirement of ["GREEN_RATIO_30_80", "HIST_WEAKENING", "GREEN_STREAK_3"])
      for (const holdMinutes of [15, 30, 45]) {
        const s: ReplayStrategy = { id: "short", side: "SHORT", intervalWindow, ampDivisor,
          maRequirement, macdRequirement, holdMinutes, topN: 10, minDayChange: 10, minHighChange24h: 20,
          tp1Percent: 3, tp2Percent: 7, stopLossPercent: 5, stopLoss2Percent: 5,
          cooldownMinutes: 20, moveSlToEntryAfterTp1: true };
        add("quant_short", quantPreset("SHORT", s));
      }
for (const intervalWindow of [5, 10]) for (const ampDivisor of [8, 10])
  for (const maRequirement of ["MA10_SUPPORT", "MA20_SUPPORT"])
    for (const macdRequirement of ["GREEN_RATIO_15_70", "HIST_EXPANDING"])
      for (const holdMinutes of [20, 30]) {
        const s: ReplayStrategy = { id: "long", side: "LONG", intervalWindow, ampDivisor,
          maRequirement, macdRequirement, holdMinutes, topN: 10, minDayChange: 10,
          tp1Percent: 2.5, tp2Percent: 5.5, stopLossPercent: 3.5, stopLoss2Percent: 4.5,
          cooldownMinutes: 20, moveSlToEntryAfterTp1: true };
        add("quant_long", quantPreset("LONG", s));
      }
let online: any;
const onlinePath = arg("--online-snapshot");
if (onlinePath) {
  online = JSON.parse(await readFile(onlinePath, "utf8"));
  for (const s of online.config.strategies as StrategyDefinition[]) add(`online_${s.id}`, s, true);
}

const boardCache = new Map<string, Map<number, MinuteBoard>>();
function evaluate(c: Candidate, range: { start: number; end: number }, stress = false) {
  const key = `${range.end}:${c.definition.exit.holdMinutes}`;
  let boards = boardCache.get(key);
  if (!boards) {
    // Entry embargo: all positions must reach their natural exits within a split.
    const cutoff = range.end - (c.definition.exit.holdMinutes + 1) * M;
    boards = new Map([...data.boards].map(([t, b]) => [t, t >= cutoff ? new Map() : b]));
    boardCache.set(key, boards);
  }
  const r = replayStrategies(data.candles, data.indices, data.times, boards, [c.definition], range,
    { costs: stress ? { takerFeeBps: 5, slippageBps: 5 } : costs, fvCache: cache, leverage: 3, maxPositions: 1 });
  assert(!r.trades.some(t => t.reason === "END_OF_PERIOD"), "Incomplete trade escaped embargo");
  return { ...factorMetrics(r.trades), roiPct: r.roiPct, maxDrawdownPct: r.maxDrawdownPct,
    symbols: [...new Set(r.trades.map(t => t.symbol))], tradesDetail: r.trades };
}
type Evaluation = ReturnType<typeof evaluate>;
// Research gates are fixed before the scan. Sample size remains visible.
const eligible = (m: Evaluation, n: number) => m.trades >= n && m.winRate >= 60 &&
  m.avgNetPercent >= 0.15 && m.grossProfit >= 1.25 * m.grossLoss && m.netPercent > 0;
const rows: Array<Candidate & { train: Evaluation; validation?: Evaluation }> = [];
console.log(JSON.stringify({ source, datasetHash: data.datasetHash, coverage: covered / expected,
  trials: candidates.length, ranges }, null, 2));
for (const [i, c] of candidates.entries()) {
  const train = evaluate(c, ranges.train);
  const validation = c.fixed || eligible(train, 8) ? evaluate(c, ranges.validation) : undefined;
  rows.push({ ...c, train, validation });
  if ((i + 1) % 10 === 0) console.log(`Scanned ${i + 1}/${candidates.length}; train-qualified ${rows.filter(r => eligible(r.train, 8)).length}`);
}
await mkdir(out, { recursive: true });
// Freeze selections before inspecting any holdout. Never substitute a runner-up.
const selected = [...new Set(rows.filter(r => !r.fixed).map(r => r.family))].flatMap(family => {
  const sorted = rows.filter(r => r.family === family && eligible(r.train, 8) && r.validation && eligible(r.validation, 3))
    .sort((a, b) => b.validation!.wilsonLow - a.validation!.wilsonLow || b.validation!.avgNetPercent - a.validation!.avgNetPercent || a.id.localeCompare(b.id));
  return sorted.length ? [sorted[0]] : [];
});
await writeFile(path.join(out, "selection.json"), JSON.stringify({ source, datasetHash: data.datasetHash, ranges,
  selected: selected.map(c => c.id), rows }, null, 2));
const finalists = [...selected, ...rows.filter(r => r.fixed)].map(c => {
  const holdout = evaluate(c, ranges.holdout);
  const stress = evaluate(c, ranges.holdout, true);
  return { ...c, holdout, stress, researchPass: eligible(c.train, 8) && !!c.validation && eligible(c.validation, 3) && eligible(holdout, 5) };
});
const familyDiagnostics = [...new Set(rows.filter(r => !r.fixed).map(r => r.family))].map(family => {
  const rs = rows.filter(r => r.family === family);
  return { family, trials: rs.length, maxTrainTrades: Math.max(...rs.map(r => r.train.trades)),
    trainPass: rs.filter(r => eligible(r.train, 8)).length,
    validationPass: rs.filter(r => eligible(r.train, 8) && r.validation && eligible(r.validation, 3)).length };
});
// Positive validation expectancy can be a research lead without passing the
// predeclared gate. Do not inspect its holdout or export it as an active factor.
const watchlist = rows.filter(r => !r.fixed && r.validation && eligible(r.train, 8) &&
  !eligible(r.validation, 3) && r.validation.trades >= 3 && r.validation.avgNetPercent >= 0.15 &&
  r.validation.grossProfit >= r.validation.grossLoss * 1.25).map(r => ({
    ...r, definition: { ...r.definition, enabled: false }, status: "观察候选，验证未过，未查看留出", deploymentEligible: false,
  }));
const onlineStats = online ? [...new Set<string>(online.closedPositions.map((p: any) => p.signalType))].map(strategy => {
  const ps = online.closedPositions.filter((p: any) => p.signalType === strategy);
  const wins = ps.filter((p: any) => p.totalNetPnlUsdt > 0).length;
  const profit = ps.reduce((a: number, p: any) => a + Math.max(0, p.totalNetPnlUsdt), 0);
  const loss = ps.reduce((a: number, p: any) => a + Math.max(0, -p.totalNetPnlUsdt), 0);
  return { strategy, trades: ps.length, wins, winRate: wins / ps.length * 100, netUsdt: profit - loss, pf: loss ? profit / loss : null };
}) : [];
const result = { createdAt: new Date().toISOString(), featureVersion: FEATURE_VERSION, source,
  currentDeploymentEligible: false, datasetHash: data.datasetHash, trials: candidates.length,
  costs, ranges, coverage: { expected, covered, ratio: covered / expected,
    byHour: [...coverageByHour].map(([time, c]) => ({ time, ...c })) },
  gates: { trainTrades: 8, validationTrades: 3, holdoutTrades: 5, winRate: 60, pf: 1.25, avgNetPercent: 0.15 },
  onlineUpdatedAt: online?.updatedAt, onlineStats, onlineFaults: online?.strategyFaults,
  familyDiagnostics, finalists, watchlist, liveConfigChanged: false };
await writeFile(path.join(out, "results.json"), JSON.stringify(result, null, 2));
const fmt = (m?: Evaluation) => m ? `${m.trades} / ${m.winRate.toFixed(1)}% / ${m.profitFactor === null ? "∞" : m.profitFactor.toFixed(2)} / ${m.avgNetPercent.toFixed(2)}%` : "训练未达门槛";
const report = [
  "# 策略重新挖掘记录", "", `生成：${result.createdAt}。数据：${source}。哈希：${data.datasetHash}。`, "",
  "本报告只保存研究结果，不改线上策略或账户。历史样本已经参与过旧实验，不能视为全新样本外证据；候选不得直接恢复交易。", "",
  `共扫描 ${candidates.length} 组。Top 10 币种×分钟可回放覆盖率 ${(covered / expected * 100).toFixed(1)}%；要求连续 300 分钟预热和 45 分钟后续执行数据，仅按时间戳排除缺口。历史小时榜单与线上分钟榜单不同。`, "",
  ...Object.entries(ranges).map(([k, r]) => `- ${k}: ${new Date(r.start).toISOString()} → ${new Date(r.end).toISOString()}`), "",
  "按训练至少 8 笔、验证至少 3 笔筛选；净胜率 ≥60%、PF ≥1.25、平均净收益 ≥0.15%。每类冻结第一名后检查一次留出，至少 5 笔；失败不换第二名。固定线上配置仅作对照。", "",
  "每边手续费 5 bps、滑点 2 bps；压力测试每边滑点 5 bps。共享回放、下一根开盘进场、保守止损撮合、跨窗口开仓隔离。固定 3 倍杠杆、20% 保证金、每策略最多一仓。均笔收益按名义本金计，账户 ROI 和回撤另列。", "",
  "## 筛选结果", "",
  `训练通过 ${familyDiagnostics.reduce((n, f) => n + f.trainPass, 0)} 组，验证通过 ${selected.length} 组。固定对照不参与候选排名。`, "",
  "| 策略族 | 扫描组数 | 最大训练笔数 | 训练通过 | 验证通过 |", "|---|---|---|---|---|",
  ...familyDiagnostics.map(f => `| ${f.family} | ${f.trials} | ${f.maxTrainTrades} | ${f.trainPass} | ${f.validationPass} |`), "",
  "## 仅供继续研究的线索", "",
  ...watchlist.flatMap(c => [`- ${c.id}：训练 ${fmt(c.train)}；验证 ${fmt(c.validation)}。验证胜率未达 60%，没有检查留出，导出配置为关闭状态。`,
    `  条件：\`${JSON.stringify(c.definition.entry)}\`；退出：\`${JSON.stringify(c.definition.exit)}\`。`]), "",
  "## 候选与固定对照", "", "各分区：笔数 / 净胜率 / PF / 均笔净收益。", "",
  "| ID | 训练 | 验证 | 留出 | 留出账户 ROI / 回撤 | 高滑点留出均笔 | 研究门槛 |",
  "|---|---|---|---|---|---|---|",
  ...finalists.map(c => `| ${c.id}${c.fixed ? "（固定对照）" : ""} | ${fmt(c.train)} | ${fmt(c.validation)} | ${fmt(c.holdout)} | ${c.holdout.roiPct.toFixed(2)}% / ${c.holdout.maxDrawdownPct.toFixed(2)}% | ${c.stress.avgNetPercent.toFixed(2)}% | ${c.researchPass ? "通过，但非近期准入" : "未通过"} |`), "",
  "## 线上已平仓记录", "", `快照：${online?.updatedAt ?? "未提供"}，实际杠杆与配置可能在期间变化，不等同于固定策略回测。`, "",
  "| 策略 | 笔数 | 胜率 | 净盈亏 USDT | PF |", "|---|---|---|---|---|",
  ...onlineStats.map(s => `| ${s.strategy} | ${s.trades} | ${s.winRate.toFixed(1)}% | ${s.netUsdt.toFixed(2)} | ${s.pf?.toFixed(2) ?? "∞"} |`), "",
  "详细参数、逐笔交易和覆盖率见 results.json；训练/验证全表及预先冻结的名单见 selection.json。", "",
].join("\n");
await writeFile(path.join(out, "report.md"), report);
console.log(report);

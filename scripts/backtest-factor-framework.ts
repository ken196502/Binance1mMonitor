#!/usr/bin/env tsx
/** Research-only: calls the production miner, never the account or notifier. */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { expandedFactorCandidates, FACTOR_SEARCH_VERSION, DEFAULT_FACTOR_SEARCH_VERSION } from "../src/factor-search-space.ts";
import { loadHistoricalFactorDataset } from "../research/factor-dataset.ts";
import { loadFactorDataset } from "../src/factor-data.ts";
import { factorCandidates, legacyFactorCandidates, presetStrategyCandidates, mineFactors, type PresetCandidateItem } from "../src/factor-miner.ts";
import { factorRanges, type FactorWindows } from "../src/factor-settings.ts";
import { FACTOR_GATES, FACTOR_POLICY_VERSION, passesFactorMetrics } from "../src/factor-policy.ts";
import { FEATURE_VERSION } from "../src/features.ts";
import { createFactorEvaluator } from "../src/factor-evaluation.ts";
import type { SelectionRow } from "../src/factor-selection.ts";
import type { ReplayStrategy } from "../src/strategy-replay.ts";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  if (i < 0) return undefined;
  if (!process.argv[i + 1] || process.argv[i + 1].startsWith("--")) throw new Error(`缺少 ${name}`);
  return process.argv[i + 1];
};
const out = path.resolve(arg("--output") ?? `reports/research/framework-${new Date().toISOString().replace(/[:.]/g, "-")}`);
const root = arg("--root"), asOf = arg("--as-of");
const costs = { takerFeeBps: 5, slippageBps: 2 };
const expanded = process.argv.includes("--expanded");
const catalog = arg("--catalog") ?? (expanded ? "expanded" : "combined");
if (!["legacy", "expanded", "combined"].includes(catalog) || expanded && catalog !== "expanded") {
  throw new Error("--catalog 必须为 legacy、expanded 或 combined；--expanded 仅为 expanded 的别名");
}
const candidates = catalog === "expanded" ? expandedFactorCandidates() : catalog === "legacy" ? legacyFactorCandidates() : factorCandidates();
const searchVersion = catalog === "expanded" ? FACTOR_SEARCH_VERSION : catalog === "legacy" ? "legacy-grid" : DEFAULT_FACTOR_SEARCH_VERSION;
let windows: FactorWindows;
let loaded;
if (root) {
  const end = asOf ? Date.parse(asOf) : Math.floor(Date.now() / 60_000) * 60_000;
  if (!Number.isFinite(end) || end % 60_000 || end > Date.now()) throw new Error("--as-of 必须是已结束的完整分钟");
  windows = { trainingMinutes: 1440, validationMinutes: 360, holdoutMinutes: 360 };
  loaded = { data: await loadFactorDataset(end, path.resolve(root), windows), source: "实际分钟榜单和分钟行情归档" };
} else {
  if (asOf) throw new Error("--as-of 需要 --root");
  loaded = await loadHistoricalFactorDataset();
  // Same 36h/18h/18h boundaries as the reference experiment for comparison.
  windows = { trainingMinutes: 2160, validationMinutes: 1080, holdoutMinutes: 1080 };
}
const { data, source } = loaded;
const ranges = factorRanges(data.dataAsOf, windows);
await mkdir(out, { recursive: true });
await writeFile(path.join(out, "protocol.json"), JSON.stringify({ source, datasetHash: data.datasetHash,
  searchVersion, catalog, policyVersion: FACTOR_POLICY_VERSION, featureVersion: FEATURE_VERSION, candidateCount: candidates.length,
  candidateHash: createHash("sha256").update(JSON.stringify(candidates)).digest("hex"),
  presetCount: Object.values(presetStrategyCandidates()).flat().length,
  presetHash: createHash("sha256").update(JSON.stringify(presetStrategyCandidates())).digest("hex"),
  windows, ranges, gates: FACTOR_GATES, costs, leverage: 3, marginPercent: 20,
  selection: "每族按训练/验证最小 Wilson 下界 min(train.wilsonLow, validation.wilsonLow)、验证 Wilson 下界、验证均笔收益、ID 排序；冻结第一名后仅检查其留出；失败不补选",
  caveat: "历史样本已重复使用，仅为框架回归与研究诊断，不是新的样本外证据" }, null, 2));
const rows = new Map<string, SelectionRow<ReplayStrategy | PresetCandidateItem> & { family: string }>();
let count = 0;
const started = Date.now();
const result = mineFactors(data, costs, candidates, windows, undefined, (family, row) => {
  if (!rows.has(row.id)) count++;
  rows.set(row.id, { ...row, family });
  if (count % 50 === 0) console.log(`Evaluated ${count} candidates (${((Date.now() - started) / 1000).toFixed(1)}s)`);
});
// Only already frozen finalists receive execution detail and cost stress.
const evaluate = createFactorEvaluator(data, costs);
const stress = createFactorEvaluator(data, { ...costs, slippageBps: 5 });
const finalists = [...rows.values()].filter(r => r.holdout).map(r => {
  const strategy = "definition" in r.item ? r.item.definition : r.item;
  const stressed = stress(strategy, ranges.holdout);
  return { ...r, replay: evaluate(strategy, ranges.holdout).replay,
    stress: stressed, qualified: passesFactorMetrics(r.holdout!, FACTOR_GATES.holdoutTrades),
    stressPassed: passesFactorMetrics(stressed.metrics, FACTOR_GATES.holdoutTrades), enabled: false, deploymentEligible: false };
});
// The known MA60 lead is diagnostic only. Preserve its unopened holdout.
const watch = legacyFactorCandidates().find(c => c.id === "SHORT:ma60-watch:10:10:45:5")!;
const watchlist = { strategy: watch, train: evaluate(watch, ranges.train), validation: evaluate(watch, ranges.validation),
  holdoutInspected: rows.get(watch.id)?.holdout !== undefined, enabled: false, deploymentEligible: false };
const reportData = { source, result, elapsedSeconds: (Date.now() - started) / 1000, finalists, watchlist };
await writeFile(path.join(out, "selection.json"), JSON.stringify([...rows.values()], null, 2));
await writeFile(path.join(out, "results.json"), JSON.stringify(reportData, null, 2));
const fmt = (m: typeof watchlist.train.metrics) => `${m.trades} / ${m.winRate.toFixed(1)}% / ${m.profitFactor === null ? "∞" : m.profitFactor.toFixed(2)} / ${m.avgNetPercent.toFixed(3)}%`;
const report = ["# 策略挖掘框架回测", "", source, "",
  "历史样本已参与旧实验；本轮仅验证框架与候选行为，不能当作近期盈利证明。未部署或恢复线上策略。", "",
  ...Object.entries(ranges).filter(([k]) => k !== "earliestStart").map(([k, r]) => `${k}: ${new Date((r as {start:number}).start).toISOString()} → ${new Date((r as {end:number}).end).toISOString()}`), "",
  "统一门槛：训练/验证/留出 10/8/5 笔，净胜率 ≥65%，PF ≥1.25，均笔净收益 ≥0.15%，验证 Wilson 下界 ≥48%。", "",
  "共享回放；3x、20% 保证金、每策略一仓；每边手续费 5 bps、滑点 2 bps。压力滑点 5 bps。连续 300 根预热，完整执行窗口，尾部禁止新仓。", "",
  "## 数据覆盖", "", "| 分区 | 榜单分钟覆盖 | Top 10 可回放覆盖 | 通过 |", "|---|---:|---:|---|",
  ...Object.entries(result.coverage!).map(([k,c]) => `| ${k} | ${(c.boardRatio*100).toFixed(1)}% | ${(c.replayRatio*100).toFixed(1)}% | ${c.passed} |`), "",
  "## 筛选", "", "| 策略族 | 评估 | 训练通过 | 验证通过 | 留出检查 | 淘汰阶段 |", "|---|---:|---:|---:|---:|---|",
  ...Object.entries(result.diagnostics!).map(([id,d]) => `| ${id} | ${d.trials} | ${d.trainPassed} | ${d.validationPassed} | ${d.holdoutChecked} | ${d.rejectionStage ?? "通过"} |`), "",
  `共 ${result.trials} 组；留出通过 ${Object.values(result.sides).filter(s=>s.candidate).length + Object.values(result.strategies!).filter(s=>s.candidate).length} 组。`, "",
  "## 原 MA60 观察线索", "", "笔数 / 净胜率 / PF / 均笔扣费收益：", "",
  `- 训练：${fmt(watchlist.train.metrics)}`, `- 验证：${fmt(watchlist.validation.metrics)}`,
  `- 验证账户 ROI ${watchlist.validation.replay.roiPct.toFixed(2)}%，最大回撤 ${watchlist.validation.replay.maxDrawdownPct.toFixed(2)}%。`,
  `- 留出${watchlist.holdoutInspected ? "已作为冻结候选检查" : "未检查"}；导出配置关闭，不授予交易资格。`, "",
  "## 冻结候选的留出与成本压力", "",
  ...finalists.map(r => `- ${r.id}：${fmt(r.holdout!)}；账户 ROI ${r.replay.roiPct.toFixed(2)}%，回撤 ${r.replay.maxDrawdownPct.toFixed(2)}%；压力均笔 ${r.stress.metrics.avgNetPercent.toFixed(3)}%。`),
  ...(finalists.length ? [] : ["无候选通过验证，未开启候选留出集。"]), "",
  `耗时 ${reportData.elapsedSeconds.toFixed(1)} 秒。参数与选择轨迹见 selection.json，逐笔交易与结果见 results.json。`, "",
];
await writeFile(path.join(out, "report.md"), report.join("\n"));
console.log(JSON.stringify({ output: out, trials: result.trials, diagnostics: result.diagnostics, seconds: reportData.elapsedSeconds }, null, 2));

#!/usr/bin/env tsx
/** Replay only previously frozen finalists; never search or replace a winner. */
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadHistoricalFactorDataset } from "../research/factor-dataset.ts";
import { loadFactorDataset } from "../src/factor-data.ts";
import { createFactorEvaluator, factorMetrics } from "../src/factor-evaluation.ts";
import { FACTOR_POLICY_VERSION, passesFactorEvidence, type FactorMiningResult } from "../src/factor-policy.ts";
import { FEATURE_VERSION } from "../src/features.ts";
import { quantPreset } from "../src/strategy-presets.ts";
import type { PresetCandidateItem } from "../src/factor-miner.ts";
import type { SelectionRow } from "../src/factor-selection.ts";
import type { ReplayStrategy, ReplayTrade } from "../src/strategy-replay.ts";
import { factorRanges } from "../src/factor-settings.ts";

const directory = process.argv[2];
if (!directory) throw new Error("用法: npx tsx scripts/audit-factor-framework.ts 报告目录 [实际归档根目录]");
const out = path.resolve(directory);
const saved = JSON.parse(await readFile(path.join(out, "results.json"), "utf8")) as {
  result: FactorMiningResult;
  finalists: Array<SelectionRow<ReplayStrategy | PresetCandidateItem>>;
};
assert.equal(saved.result.policyVersion, FACTOR_POLICY_VERSION, "执行版本变化后应重新挖掘，不能直接复用审批");
assert.equal(saved.result.featureVersion, FEATURE_VERSION, "特征版本与原实验不同");
const data = process.argv[3]
  ? await loadFactorDataset(saved.result.dataAsOf, path.resolve(process.argv[3]), saved.result.windows)
  : (await loadHistoricalFactorDataset()).data;
assert.equal(data.datasetHash, saved.result.datasetHash, "归档内容与原实验不同");
const ranges = factorRanges(data.dataAsOf, saved.result.windows);
const stages = ["train", "validation", "holdout"] as const;
const hasValidation = ranges.validation.end > ranges.validation.start;
const costs = [...new Set([saved.result.costs.slippageBps, 5, 10])];
const evaluators = costs.map(slippageBps => ({ slippageBps,
  evaluate: createFactorEvaluator(data, { ...saved.result.costs, slippageBps }) }));
function concentration(trades: ReplayTrade[]) {
  const groups = new Map<string, ReplayTrade[]>();
  for (const t of trades) groups.set(t.symbol, [...(groups.get(t.symbol) ?? []), t]);
  const bySymbol = [...groups].map(([symbol, ts]) => ({ symbol, metrics: factorMetrics(ts),
    pnlUsdt: ts.reduce((sum, t) => sum + t.totalNetPnlUsdt, 0) })).sort((a,b) => b.pnlUsdt - a.pnlUsdt);
  return { bySymbol, excludingLargestContributor: bySymbol[0] && {
    symbol: bySymbol[0].symbol, metrics: factorMetrics(trades.filter(t => t.symbol !== bySymbol[0].symbol)),
    note: "仅删除既有交易的贡献，不重新排仓，不用于选择策略" } };
}
const audited = saved.finalists.map(row => {
  assert.ok(row.holdout, "只能复核已有留出记录的冻结候选");
  const strategy = "definition" in row.item ? row.item.definition : row.item;
  const scenarios = evaluators.map(({ slippageBps, evaluate }) => {
    const replayed = Object.fromEntries(stages.map(stage => {
      const evaluated = evaluate(strategy, ranges[stage]);
      if (slippageBps === saved.result.costs.slippageBps && (stage !== "validation" || hasValidation)) {
        assert.deepEqual(evaluated.metrics, row[stage]);
      }
      const { replay, metrics } = evaluated;
      assert.ok(replay.trades.every((t,i,ts) => t.entryTime >= ranges[stage].start && t.exitTime < ranges[stage].end &&
        t.reason !== "END_OF_PERIOD" && (i === 0 || t.entryTime >= ts[i-1].exitTime)));
      assert.ok(Math.abs(replay.trades.reduce((sum,t)=>sum+t.totalNetPnlUsdt,0) - replay.netPnlUsdt) < 1e-8);
      return [stage, { metrics, roiPct: replay.roiPct, maxDrawdownPct: replay.maxDrawdownPct,
        trades: replay.trades, concentration: concentration(replay.trades) }];
    })) as Record<typeof stages[number], {
      metrics: ReturnType<typeof factorMetrics>; roiPct: number; maxDrawdownPct: number;
      trades: ReplayTrade[]; concentration: ReturnType<typeof concentration>;
    }>;
    return { slippageBps, qualified: passesFactorEvidence({ train: replayed.train.metrics,
      validation: hasValidation ? replayed.validation.metrics : undefined,
      holdout: replayed.holdout.metrics }, hasValidation), stages: replayed };
  });
  return { id: row.id, item: row.item, scenarios };
});
await writeFile(path.join(out, "audit.json"), JSON.stringify({ datasetHash: data.datasetHash,
  policyVersion: FACTOR_POLICY_VERSION, costs: saved.result.costs, audited }, null, 2));
const qualified = audited.filter(r => r.scenarios[0].qualified).map(r => ({ id: r.id,
  historicalOnly: true, deploymentEligible: false,
  strategy: { ...("definition" in r.item ? r.item.definition : { ...quantPreset(r.item.side, r.item), id: r.id }), enabled: false },
  source: { dataAsOf: data.dataAsOf, datasetHash: data.datasetHash, policyVersion: FACTOR_POLICY_VERSION },
  evidence: r.scenarios.map(s => ({ slippageBps: s.slippageBps, qualified: s.qualified,
    stages: Object.fromEntries(stages.map(stage => [stage, { metrics: s.stages[stage].metrics,
      roiPct: s.stages[stage].roiPct, maxDrawdownPct: s.stages[stage].maxDrawdownPct }])) })) }));
await writeFile(path.join(out, "qualified-strategies.json"), JSON.stringify(qualified, null, 2));
console.log(JSON.stringify(audited.map(r => ({ id: r.id, scenarios: r.scenarios.map(s => ({ slippageBps: s.slippageBps,
  qualified: s.qualified, stages: Object.fromEntries(stages.map(stage => [stage, { ...s.stages[stage].metrics,
    roiPct: s.stages[stage].roiPct, maxDrawdownPct: s.stages[stage].maxDrawdownPct }])) })) })), null, 2));

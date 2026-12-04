import test from "node:test";
import assert from "node:assert/strict";
import { selectFactorCandidates } from "../../src/factor-selection.ts";
import { factorRanges, factorWindowKey } from "../../src/factor-settings.ts";
import { createFactorEvaluator, factorCoverage, hasReplayHistory } from "../../src/factor-evaluation.ts";
import { BASELINE_LONG_CONFIG, passesFactorCandidate, type FactorMetrics } from "../../src/factor-policy.ts";
import { factorCandidates, legacyFactorCandidates, presetStrategyCandidates, mineFactors } from "../../src/factor-miner.ts";
import type { FactorDataset } from "../../src/factor-data.ts";
import type { StrategyDefinition } from "../../src/strategy-definition.ts";
import { PaperTradingEngine } from "../../src/paper-trading.ts";
import { FACTOR_POLICY_VERSION } from "../../src/factor-policy.ts";
import { FEATURE_VERSION } from "../../src/features.ts";
import { compileFeatureSpec, evaluateRules } from "../../src/strategy-rules.ts";
import { validateStrategySpec } from "../../src/strategy-spec.ts";
import { expandedFactorCandidates } from "../../src/factor-search-space.ts";

const M = 60_000;
const good = (): FactorMetrics => ({ trades: 20, wins: 18, winRate: 90, wilsonLow: 69,
  grossProfit: 18, grossLoss: 2, profitFactor: 9, netPercent: 16, avgNetPercent: 0.8 });
const empty = (): FactorMetrics => ({ trades: 0, wins: 0, winRate: 0, wilsonLow: 0,
  grossProfit: 0, grossLoss: 0, profitFactor: 0, netPercent: 0, avgNetPercent: 0 });

test("long momentum and consolidation retain opposite, explicit impulse comparisons", () => {
  const fields: Record<string, unknown> = { rank: 1, dayChange: 20, "surgeRatio.5": 0.2 };
  const common = { intervalWindow: 5, ampDivisor: 10, maRequirement: "NONE", macdRequirement: "NONE" };
  assert.equal(evaluateRules(compileFeatureSpec("LONG", common), f=>fields[f]).pass, false);
  assert.equal(evaluateRules(compileFeatureSpec("LONG", { ...common, impulseMode: "surge" }), f=>fields[f]).pass, true);
  fields["surgeRatio.5"] = 0.05;
  assert.equal(evaluateRules(compileFeatureSpec("LONG", common), f=>fields[f]).pass, true);
  assert.equal(evaluateRules(compileFeatureSpec("LONG", { ...common, impulseMode: "surge" }), f=>fields[f]).pass, false);
  assert.throws(()=>validateStrategySpec({ ...common, impulseMode: "unknown" }), /impulseMode/);
});

test("expanded search is reproducible, unique and covers distinct exit sizes", () => {
  const candidates = expandedFactorCandidates();
  assert.equal(candidates.length, 2184);
  assert.equal(new Set(candidates.map(c=>c.id)).size, candidates.length);
  assert.deepEqual(candidates, expandedFactorCandidates());
  assert.ok(candidates.some(c=>c.side === "LONG" && c.impulseMode === "surge"));
  assert.ok(candidates.some(c=>c.side === "SHORT" && c.impulseMode === "consolidation" && c.maRequirement === "MA_FRESH_BEAR" && c.moveSlToEntryAfterTp1 === false));
  assert.ok(candidates.some(c=>c.tp1Percent === 0.75 && c.stopLoss2Percent! > c.stopLossPercent));
  candidates.forEach(validateStrategySpec);
  const combined = factorCandidates();
  assert.equal(combined.length, legacyFactorCandidates().length + candidates.length);
  assert.equal(new Set(combined.map(c => c.id)).size, combined.length);
  assert.deepEqual(combined.slice(-candidates.length), candidates);
});

test("minimax confidence selection prefers consistent train/validation over validation-only spikes", () => {
  const selection = selectFactorCandidates(["val_spike", "consistent"], (id, stage) => {
    if (stage === "holdout") return good();
    if (id === "val_spike") return { ...good(), wilsonLow: stage === "train" ? 51 : 68 };
    return { ...good(), wilsonLow: stage === "train" ? 66 : 60 };
  }, id => id);
  assert.equal(selection.diagnostics.selectedId, "consistent");
  assert.equal(selection.selected?.id, "consistent");
});

test("failed first holdout never opens the runner-up holdout, including presets", () => {
  const calls: string[] = [];
  const selection = selectFactorCandidates(["best", "second"], (id, stage) => {
    calls.push(`${id}:${stage}`);
    if (stage === "holdout") return empty();
    return { ...good(), wilsonLow: id === "best" ? 80 : 70 };
  }, id => id);
  assert.equal(selection.selected, undefined);
  assert.equal(selection.diagnostics.selectedId, "best");
  assert.equal(selection.diagnostics.holdoutChecked, 1);
  assert.deepEqual(calls.filter(c => c.includes("holdout")), ["best:holdout"]);
});

test("empty validation is rejection and cannot cause an unopened holdout to be inspected", () => {
  const stages: string[] = [];
  const s = selectFactorCandidates(["preset"], (_, stage) => {
    stages.push(stage); return stage === "train" ? good() : empty();
  }, id => id);
  assert.equal(s.diagnostics.rejectionStage, "validation");
  assert.deepEqual(stages, ["train", "validation"]);
  const candidate = { id: "test", config: BASELINE_LONG_CONFIG, train: good(), holdout: good() };
  assert.equal(passesFactorCandidate(candidate), false);
  assert.equal(passesFactorCandidate(candidate, false), true);
  assert.equal(passesFactorCandidate({ ...candidate, validation: empty() }, false), false);
});

test("24/6/6 windows are chronological and historical pool choices invalidate approvals", () => {
  const end = 10_000 * M;
  const r = factorRanges(end, { trainingMinutes: 1440, validationMinutes: 360, holdoutMinutes: 360 });
  assert.equal(r.train.start, end - 2160 * M);
  assert.equal(r.train.end, r.validation.start);
  assert.equal(r.validation.end, r.holdout.start);
  assert.equal(r.holdout.end, end);
  assert.throws(() => factorRanges(end, { holdoutPoolHours: [6, 2] }), /留出池/);
  const old = { trainingMinutes: 60, validationMinutes: 0, holdoutMinutes: 15, holdoutPoolHours: [2, 1.5] as [number, number] };
  assert.notEqual(factorWindowKey(old), factorWindowKey({ ...old, holdoutOffsetMinutes: 5 }));
  assert.ok(factorRanges(end, old).holdout.end <= factorRanges(end, old).train.start);
});

function flatData(): FactorDataset {
  const bars = Array.from({ length: 900 }, (_, i) => ({ time: i * M, open: 100, high: 100.1, low: 99.9, close: 100, volume: 1 }));
  const times = bars.map(b => b.time);
  return { candles: new Map([["A", bars]]), indices: new Map([["A", new Map(times.map((t,i)=>[t,i]))]]), times,
    boards: new Map(times.map(t=>[t,new Map([["A",{ rank: 1, dayChange: 20 }]])])), dataAsOf: 900*M, datasetHash: "flat" };
}

test("coverage counts missing board minutes and minute gaps independently of signals", () => {
  const data = flatData(), range = { start: 500 * M, end: 900 * M };
  assert.equal(factorCoverage(data, range, 30).passed, true);
  for (let i=500; i<800; i++) data.boards.delete(i*M);
  assert.equal(factorCoverage(data, range, 30).passed, false);
  const bars = data.candles.get("A")!;
  bars.splice(610, 1);
  data.indices.set("A", new Map(bars.map((b,i)=>[b.time,i])));
  assert.equal(hasReplayHistory(data, "A", 600*M, 30), false, "future execution gap");
  assert.equal(hasReplayHistory(data, "A", 650*M, 30), false, "warmup gap");
});

test("mining replay uses natural time exits and embargoes incomplete terminal trades", () => {
  const strategy: StrategyDefinition = { id: "entry", label: "Always", side: "LONG", enabled: true,
    minBars: 300, entry: { all: [{ field: "price.close", op: ">", value: 0 }] }, cooldownMinutes: 0,
    exit: { holdMinutes: 30, tp1Percent: 3, tp2Percent: 5, stopLossPercent: 3, leverage: 3 } };
  const e = createFactorEvaluator(flatData(), { takerFeeBps: 5, slippageBps: 2 });
  const r = e(strategy, { start: 500*M, end: 900*M });
  assert.ok(r.replay.trades.length > 0);
  assert.ok(r.replay.trades.every(t=>t.reason === "TIMEOUT" && t.exitTime < 900*M));
});

test("shared catalogue contains the MA60 lead and trials include preset searches", () => {
  const candidates = factorCandidates();
  const watch = candidates.find(c=>c.id === "SHORT:ma60-watch:10:10:45:5")!;
  assert.equal(watch.maRequirement, "MA60_RESIST");
  assert.equal(watch.stopLossPercent, 5);
  assert.equal(watch.cooldownMinutes, 20);
  const data = flatData();
  const r = mineFactors(data, { takerFeeBps: 5, slippageBps: 2 }, [], { trainingMinutes: 180, validationMinutes: 120, holdoutMinutes: 120 });
  assert.equal(r.trials, Object.values(presetStrategyCandidates()).flat().length);
  assert.equal(r.diagnostics?.streak.rejectionStage, "train");
  assert.equal(r.diagnostics?.streak.maxTrainTrades, 0);
});

test("preset evidence is validated atomically and old optional overrides are removed", () => {
  const e = new PaperTradingEngine({ storageFile: null });
  e.updateConfig({ reboundConfig: { maxFibRetracement: 0.1 } });
  const config = presetStrategyCandidates().rebound[0].config;
  const result = { policyVersion: FACTOR_POLICY_VERSION, featureVersion: FEATURE_VERSION,
    dataAsOf: Date.now(), datasetHash: "fixture", trials: 1, costs: { takerFeeBps: 5, slippageBps: 2 },
    sides: { LONG: { reason: "非目标" }, SHORT: { reason: "非目标" } }, strategies: {
      rebound: { reason: "通过", candidate: { strategyId: "rebound", config, train: good(), validation: good(), holdout: empty() } } } };
  const before = e.getConfig();
  assert.throws(()=>e.applyMinedFactors(result, result.dataAsOf, "rebound"), /验证门槛/);
  assert.deepEqual(e.getConfig(), before);
  result.strategies.rebound.candidate.holdout = good();
  e.applyMinedFactors(result, result.dataAsOf, "rebound");
  assert.equal(e.getConfig().reboundConfig?.maxFibRetracement, undefined);
});

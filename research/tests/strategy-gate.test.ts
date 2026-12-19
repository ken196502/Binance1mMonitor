import test from "node:test";
import assert from "node:assert/strict";
import { evaluateStrategyGateFromOutcomes, type RecentReplayOutcome, type StrategyGateState } from "../../src/strategy-gate.ts";
import type { LibraryStrategyEntry } from "../../src/strategy-library.ts";
import { rule } from "../../src/strategy-rules.ts";
import type { FactorMetrics } from "../../src/factor-policy.ts";

const M = 60_000;
const now = 1_700_000_000_000;

function makeEntry(id: string, side: "LONG" | "SHORT"): LibraryStrategyEntry {
  return {
    id,
    templateId: `${side}_FAST`,
    discoveredAt: now - 86_400_000,
    sourceDesc: "test",
    offlineStats: {
      trades: 30, wins: 22, winRate: 73.3, wilsonLow: 55, profitFactor: 2.1,
      netPercent: 18, avgNetPercent: 0.6, uniqueSymbols: 8, uniqueDays: 4, permPValue: 0.01, baselineAvgNet: 0.05,
    },
    definition: {
      id,
      label: `Strategy ${id}`,
      side,
      enabled: false,
      minBars: 60,
      entry: rule("rank", "<=", 10),
      exit: { holdMinutes: 30, tp1Percent: 1.5, tp2Percent: 3.5, stopLossPercent: 3, stopLoss2Percent: 4.5, leverage: 3 },
      cooldownMinutes: 30,
      origin: "discovered_rule",
      libraryId: id,
    },
  };
}

function makeMetrics(trades: number, winRate: number, pf: number, avgNet: number, wilsonLow = 50): FactorMetrics {
  const wins = Math.round(trades * winRate / 100);
  const netPercent = trades * avgNet;
  return {
    trades, wins, winRate, wilsonLow,
    grossProfit: Math.max(1, netPercent + 2),
    grossLoss: Math.max(0.1, (Math.max(1, netPercent + 2)) / Math.max(0.1, pf)),
    profitFactor: pf, netPercent, avgNetPercent: avgNet,
  };
}

function makeOutcome(m: FactorMetrics, symbols: string[], baseTime = now - 3_600_000): RecentReplayOutcome {
  return {
    metrics: m,
    trades: symbols.map((sym, i) => ({
      strategyId: "x", symbol: sym, side: "SHORT",
      entryTime: baseTime + i * 10 * M, exitTime: baseTime + (i * 10 + 15) * M,
      entryPrice: 100, exitPrice: 98, netPercent: 1, totalNetPnlUsdt: 1, isWin: true, reason: "TP1", st1Done: true,
    })),
  };
}

test("StrategyGate hysteresis: activates at >=65%, holds at 60%, deactivates at <55%", () => {
  const e1 = makeEntry("s1", "SHORT");
  // Step 1: strong recent performance -> activates
  const o1 = new Map([["s1", makeOutcome(makeMetrics(8, 75, 2.0, 0.8, 52), ["AAA", "BBB"])]]);
  const r1 = evaluateStrategyGateFromOutcomes([e1], o1, undefined, { now });
  assert.equal(r1.state.entries.s1.status, "active");
  assert.deepEqual(r1.activatedIds, ["s1"]);

  // Step 2: 2 hours later, winRate cools to 60% (in hysteresis band 55~65%) -> stays active!
  const o2 = new Map([["s1", makeOutcome(makeMetrics(8, 60, 1.3, 0.2, 40), ["AAA", "BBB"])]]);
  const r2 = evaluateStrategyGateFromOutcomes([e1], o2, r1.state, { now: now + 120 * M });
  assert.equal(r2.state.entries.s1.status, "active");
  assert.deepEqual(r2.deactivatedIds, []);

  // Step 3: 4 hours later, winRate drops to 45% -> deactivates to sleeping
  const o3 = new Map([["s1", makeOutcome(makeMetrics(6, 45, 0.8, -0.3, 20), ["AAA", "BBB"])]]);
  const r3 = evaluateStrategyGateFromOutcomes([e1], o3, r2.state, { now: now + 240 * M });
  assert.equal(r3.state.entries.s1.status, "sleeping");
  assert.deepEqual(r3.deactivatedIds, ["s1"]);
});

test("StrategyGate enforces per-side cap, overlap suppression, faults, and manual pins", () => {
  const entries = [makeEntry("s1", "SHORT"), makeEntry("s2", "SHORT"), makeEntry("s3", "SHORT"), makeEntry("s4", "SHORT")];
  const outcomes = new Map<string, RecentReplayOutcome>([
    ["s1", makeOutcome(makeMetrics(10, 80, 2.5, 1.0, 58), ["AAA", "BBB", "CCC"])],
    // s2 overlaps 100% with s1 -> should be suppressed even though strong
    ["s2", makeOutcome(makeMetrics(10, 75, 2.1, 0.8, 54), ["AAA", "BBB", "CCC"])],
    ["s3", makeOutcome(makeMetrics(10, 72, 1.9, 0.7, 51), ["DDD", "EEE", "FFF"])],
    ["s4", makeOutcome(makeMetrics(10, 70, 1.8, 0.6, 49), ["GGG", "HHH", "III"])],
  ]);

  const res = evaluateStrategyGateFromOutcomes(entries, outcomes, undefined, {
    now,
    config: { maxActivePerSide: 2 },
    faultedIds: new Set(["s3"]),
    pins: { s4: "on" },
  });

  assert.equal(res.state.entries.s4.status, "pinned_on");
  assert.equal(res.state.entries.s3.status, "faulted");
  // s4 took 1 of 2 slots; s1 takes the remaining slot; s2 is suppressed
  assert.equal(res.state.entries.s1.status, "active");
  assert.equal(res.state.entries.s2.status, "sleeping");
  assert.equal(res.activeDefinitions.length, 2);
});

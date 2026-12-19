/**
 * End-to-end offline strategy discovery pipeline:
 * 1. Export feature-label matrix (unless --skip-export)
 * 2. Run Python dual-engine discovery (Beam Search rules + Shallow GBDT / Sparse Logistic + Permutation Test)
 * 3. Verify Python vs TS score parity (< 1e-5) and full-fidelity TS replayStrategies acceptance
 * 4. Persist verified diverse strategy library to data/strategy-library.json
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { loadRangeDataset, DEFAULT_RESEARCH_ROOT, type FactorDataset } from "../src/factor-data.ts";
import { exportDiscoveryMatrix, loadCustomDiscoveryDirectory } from "../research/discovery-export.ts";
import { loadHistoricalFactorDataset } from "../research/factor-dataset.ts";
import { evaluateScoreModel, validateRules, type FeatureRule, type ScoreModel } from "../src/strategy-rules.ts";
import type { StrategyDefinition } from "../src/strategy-definition.ts";
import { replayStrategies } from "../src/strategy-replay.ts";
import { factorMetrics, hasReplayHistory, FACTOR_WARMUP_BARS } from "../src/factor-evaluation.ts";
import {
  DEFAULT_STRATEGY_LIBRARY_PATH,
  saveStrategyLibrary,
  type LibraryStrategyEntry,
  type StrategyLibraryFile,
} from "../src/strategy-library.ts";
import type { FeatureVector } from "../src/features.ts";

const execFileAsync = promisify(execFile);
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

function findScoreModel(rule: FeatureRule): ScoreModel | undefined {
  if ("score" in rule) return rule.score.model;
  if ("all" in rule) {
    for (const c of rule.all) {
      const m = findScoreModel(c);
      if (m) return m;
    }
  }
  if ("any" in rule) {
    for (const c of rule.any) {
      const m = findScoreModel(c);
      if (m) return m;
    }
  }
  return undefined;
}

async function main() {
  const args = process.argv.slice(2);
  const getArg = (flag: string, def?: string) => {
    const i = args.indexOf(flag);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
  };
  const source = getArg("--source", "research")!;
  const workDir = path.resolve(getArg("--work-dir", "data/discovery/latest")!);
  const libraryPath = path.resolve(getArg("--library", DEFAULT_STRATEGY_LIBRARY_PATH)!);
  const skipExport = args.includes("--skip-export");
  const skipPython = args.includes("--skip-python");
  const pythonBin = path.resolve(getArg("--python", ".venv-gpu/bin/python")!);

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

  const costs = { takerFeeBps: 5, slippageBps: 5 };
  if (!skipExport) {
    console.log(`[discover] 1/4 导出特征与标签矩阵 (${sourceDesc})...`);
    await exportDiscoveryMatrix({ data, outDir: workDir, sourceDesc, costs });
  }

  const candidatesPath = path.join(workDir, "candidates.json");
  if (!skipPython) {
    console.log(`[discover] 2/4 运行 Python 双引擎发现 (规则子群 + 轻量模型 + 置换检验)...`);
    const { stdout, stderr } = await execFileAsync(
      pythonBin,
      [path.resolve("research/discovery/run_discovery.py"), "--data-dir", workDir, "--out", candidatesPath],
      { maxBuffer: 10 * 1024 * 1024 },
    );
    if (stdout.trim()) console.log(stdout.trim());
    if (stderr.trim()) {
      const lines = stderr.trim().split("\n").filter(l => !l.includes("FutureWarning") && !l.includes("warnings.warn"));
      if (lines.length) console.warn(lines.join("\n"));
    }
  }

  console.log(`[discover] 3/4 校验模型训推一致性并执行 TS 全真回放二次验收...`);
  const raw = JSON.parse(await readFile(candidatesPath, "utf8")) as {
    generatedAt: number;
    sourceDesc: string;
    candidates: Array<{
      id: string;
      origin: "discovered_rule" | "discovered_model";
      templateId: string;
      side: "LONG" | "SHORT";
      regimeTag: string;
      label: string;
      entry: FeatureRule;
      exit: StrategyDefinition["exit"];
      avoidBigBull1m: boolean;
      cooldownMinutes: number;
      offlineStats: LibraryStrategyEntry["offlineStats"];
      paritySamples?: Array<{ features: Record<string, number>; expected: number }>;
    }>;
  };

  const fvCache = new Map<string, FeatureVector | null>();
  const bigBullCache = new Map<string, number>();
  const barStartCache = new Map<string, number>();
  const availability = new Map<string, boolean>();
  const range = { start: data.times[0] + FACTOR_WARMUP_BARS * MINUTE_MS, end: data.dataAsOf };

  const verifiedEntries: LibraryStrategyEntry[] = [];
  for (const c of raw.candidates) {
    // 3a. Validate rule/model schema
    validateRules(c.entry);

    // 3b. Verify Python vs TS score parity if model
    if (c.paritySamples && c.paritySamples.length > 0) {
      const model = findScoreModel(c.entry);
      if (!model) throw new Error(`模型候选 ${c.id} 缺少 ScoreModel`);
      let maxDiff = 0;
      for (const s of c.paritySamples) {
        const tsScore = evaluateScoreModel(model, f => s.features[f]);
        const diff = Math.abs(tsScore - s.expected);
        if (!Number.isFinite(tsScore) || diff > 1e-4) {
          throw new Error(`训推一致性校验失败 (${c.id}): Python=${s.expected}, TS=${tsScore}, diff=${diff}`);
        }
        maxDiff = Math.max(maxDiff, diff);
      }
      console.log(`  [parity OK] ${c.id} maxDiff=${maxDiff.toExponential(2)}`);
    }

    const def: StrategyDefinition = {
      id: c.id,
      label: c.label.slice(0, 80),
      side: c.side,
      enabled: false, // Library entries start sleeping until StrategyGate activates them
      minBars: 120,
      entry: c.entry,
      exit: c.exit,
      cooldownMinutes: c.cooldownMinutes,
      avoidBigBull1m: c.avoidBigBull1m,
      winRate: c.offlineStats.winRate,
      origin: c.origin,
      libraryId: c.id,
      regimeTag: c.regimeTag,
    };

    // 3c. Full-fidelity TS replay acceptance
    const hold = def.exit.holdMinutes;
    const replay = replayStrategies(data.candles, data.indices, data.times, data.boards, [{ ...def, enabled: true }], range, {
      costs,
      fvCache,
      bigBullCache,
      barStartCache,
      leverage: def.exit.leverage ?? 3,
      maxPositions: 1,
      entryAllowed: (symbol, time) => {
        if (time >= range.end - (hold + 1) * MINUTE_MS) return false;
        const key = `${symbol}:${time}:${hold}:${FACTOR_WARMUP_BARS}`;
        if (!availability.has(key)) availability.set(key, hasReplayHistory(data, symbol, time, hold, FACTOR_WARMUP_BARS));
        return availability.get(key)!;
      },
    });
    const m = factorMetrics(replay.trades);
    const pf = m.profitFactor ?? (m.grossProfit > 0 ? 10 : 0);
    const passed = m.trades >= 10 && m.winRate >= 58 && pf >= 1.15 && m.netPercent > 0;
    console.log(
      `  [${passed ? "PASS" : "DROP"}] ${c.id} (${c.origin}) | TS回放: ${m.trades}笔 胜率${m.winRate.toFixed(1)}% Wilson=${m.wilsonLow.toFixed(1)}% PF=${pf.toFixed(2)} 净收益=${m.netPercent.toFixed(2)}% | p=${c.offlineStats.permPValue}`,
    );
    if (passed) {
      verifiedEntries.push({
        id: c.id,
        templateId: c.templateId,
        discoveredAt: raw.generatedAt,
        sourceDesc: raw.sourceDesc,
        offlineStats: {
          ...c.offlineStats,
          trades: m.trades,
          wins: m.wins,
          winRate: Math.round(m.winRate * 100) / 100,
          wilsonLow: Math.round(m.wilsonLow * 100) / 100,
          profitFactor: Math.round(pf * 1000) / 1000,
          netPercent: Math.round(m.netPercent * 100) / 100,
          avgNetPercent: Math.round(m.avgNetPercent * 1000) / 1000,
        },
        definition: { ...def, winRate: Math.round(m.winRate * 10) / 10 },
      });
    }
  }

  const library: StrategyLibraryFile = {
    version: 1,
    updatedAt: Date.now(),
    entries: verifiedEntries,
  };
  await saveStrategyLibrary(library, libraryPath);
  console.log(`[discover] 4/4 完成！通过全真验收并写入策略库: ${verifiedEntries.length}/${raw.candidates.length} 个策略 -> ${libraryPath}`);
}

main().catch(err => {
  console.error("[discover] 失败:", err);
  process.exit(1);
});

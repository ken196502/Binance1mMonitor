import { FACTOR_GATES, passesFactorMetrics, type FactorMetrics, type FactorSelectionDiagnostics } from "./factor-policy.ts";

export type FactorStage = "train" | "validation" | "holdout";
export interface SelectionRow<T> {
  id: string;
  item: T;
  train: FactorMetrics;
  validation?: FactorMetrics;
  holdout?: FactorMetrics;
}

/** Minimax confidence lower bound across train and validation; resists validation-only spikes and small-N flukes. */
export function factorSelectionScore(row: Pick<SelectionRow<unknown>, "train" | "validation">): number {
  return row.validation ? Math.min(row.train.wilsonLow, row.validation.wilsonLow) : row.train.wilsonLow;
}

/** Select before opening the holdout. No second choice after a holdout failure. */
export function selectFactorCandidates<T>(
  items: T[], evaluate: (item: T, stage: FactorStage) => FactorMetrics,
  identify: (item: T) => string, hasValidation = true,
  onEvaluated?: (row: SelectionRow<T>) => void, dataOK = true,
  holdoutMinTrades: number = FACTOR_GATES.holdoutTrades,
) {
  const diagnostics: FactorSelectionDiagnostics = {
    trials: 0, trainPassed: 0, validationPassed: 0, holdoutChecked: 0, maxTrainTrades: 0,
  };
  let selected: SelectionRow<T> | undefined;
  if (!dataOK) {
    diagnostics.rejectionStage = "data";
    return { diagnostics, selected, reason: "数据覆盖不足，未执行候选搜索；等待完整分钟行情与榜单归档" };
  }
  let best: SelectionRow<T> | undefined;
  for (const item of items) {
    const row: SelectionRow<T> = { id: identify(item), item, train: evaluate(item, "train") };
    diagnostics.trials++;
    diagnostics.maxTrainTrades = Math.max(diagnostics.maxTrainTrades, row.train.trades);
    if (passesFactorMetrics(row.train, FACTOR_GATES.trainTrades)) {
      diagnostics.trainPassed++;
      if (hasValidation) row.validation = evaluate(item, "validation");
      if (!hasValidation || passesFactorMetrics(row.validation!, FACTOR_GATES.validationTrades, true)) {
        diagnostics.validationPassed++;
        const score = row.validation ?? row.train;
        const previous = best && (best.validation ?? best.train);
        const curRank = factorSelectionScore(row);
        const prevRank = best ? factorSelectionScore(best) : -Infinity;
        if (!previous || curRank > prevRank ||
            curRank === prevRank && (score.wilsonLow > previous.wilsonLow ||
              score.wilsonLow === previous.wilsonLow && (score.avgNetPercent > previous.avgNetPercent ||
                score.avgNetPercent === previous.avgNetPercent && row.id < best!.id))) best = row;
      }
    }
    onEvaluated?.({ ...row });
  }
  if (!best) {
    diagnostics.rejectionStage = diagnostics.trainPassed ? "validation" : "train";
    return { diagnostics, selected, reason: diagnostics.trainPassed
      ? "训练候选在验证集样本不足或未达到收益/置信度门槛"
      : `训练样本不足或收益未达标（最多 ${diagnostics.maxTrainTrades} 笔）` };
  }
  diagnostics.selectedId = best.id;
  diagnostics.holdoutChecked = 1;
  best = { ...best, holdout: evaluate(best.item, "holdout") };
  onEvaluated?.(best);
  if (!passesFactorMetrics(best.holdout!, holdoutMinTrades)) {
    diagnostics.rejectionStage = "holdout";
    return { diagnostics, selected, reason: `候选在留出检验未达标（${best.holdout!.trades} 笔，胜率 ${best.holdout!.winRate.toFixed(1)}%）；不补选` };
  }
  selected = best;
  return { diagnostics, selected, reason: "训练、验证与一次留出检验通过" };
}

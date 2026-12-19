/** Serializable rules, shared by monitoring, research, API validation and the editor. */
export type FeatureValue = number | string | boolean;
export type FeatureOperand = FeatureValue | FeatureValue[] | { field: string; scale?: number };
export interface FeatureCondition {
  field: string;
  op: ">=" | "<=" | "==" | "!=" | ">" | "<" | "in" | "contains";
  value: FeatureOperand;
}
export interface LinearScoreTerm {
  field: string;
  weight: number;
  mean?: number;
  std?: number;
  clipMin?: number;
  clipMax?: number;
  defaultValue?: number;
}
export interface LinearScoreModel {
  type: "linear";
  bias: number;
  sigmoid?: boolean;
  terms: LinearScoreTerm[];
}
export interface TreeNode {
  leaf?: number;
  field?: string;
  threshold?: number;
  left?: number;
  right?: number;
  missing?: "left" | "right";
}
export interface GbdtScoreModel {
  type: "gbdt";
  baseScore: number;
  sigmoid?: boolean;
  trees: TreeNode[][];
}
export type ScoreModel = LinearScoreModel | GbdtScoreModel;
export interface ScoreRule {
  score: {
    model: ScoreModel;
    op: ">=" | "<=" | ">" | "<";
    threshold: number;
  };
}
export type FeatureRule = FeatureCondition | ScoreRule | { all: FeatureRule[] } | { any: FeatureRule[] };
export const ref = (field: string, scale?: number): { field: string; scale?: number } => ({ field, ...(scale === undefined ? {} : { scale }) });
export const rule = (field: string, op: FeatureCondition["op"], value: FeatureOperand): FeatureCondition => ({ field, op, value });
export const all = (...rules: FeatureRule[]): FeatureRule => ({ all: rules });
export const any = (...rules: FeatureRule[]): FeatureRule => ({ any: rules });

const readNumericFeature = (read: (field: string) => unknown, field: string): number => {
  const v = read(field);
  if (typeof v === "number") return Number.isFinite(v) ? v : Number.NaN;
  if (typeof v === "boolean") return v ? 1 : 0;
  return Number.NaN;
};

const applySigmoid = (raw: number): number => {
  const clamped = Math.max(-60, Math.min(60, raw));
  return 1 / (1 + Math.exp(-clamped));
};

export function evaluateScoreModel(model: ScoreModel, read: (field: string) => unknown): number {
  let raw = 0;
  if (model.type === "linear") {
    raw = model.bias;
    for (const term of model.terms) {
      let x = readNumericFeature(read, term.field);
      if (!Number.isFinite(x)) {
        if (term.defaultValue !== undefined) x = term.defaultValue;
        else return Number.NaN;
      }
      if (term.clipMin !== undefined && x < term.clipMin) x = term.clipMin;
      if (term.clipMax !== undefined && x > term.clipMax) x = term.clipMax;
      if (term.mean !== undefined) x -= term.mean;
      if (term.std !== undefined && term.std > 0) x /= term.std;
      raw += x * term.weight;
    }
  } else {
    raw = model.baseScore;
    for (const tree of model.trees) {
      let idx = 0;
      let steps = 0;
      while (steps < 16) {
        const node = tree[idx];
        if (!node) return Number.NaN;
        if (node.leaf !== undefined) {
          raw += node.leaf;
          break;
        }
        const x = readNumericFeature(read, node.field!);
        if (!Number.isFinite(x)) {
          idx = node.missing === "right" ? node.right! : node.left!;
        } else {
          idx = x <= node.threshold! ? node.left! : node.right!;
        }
        steps++;
      }
    }
  }
  return model.sigmoid === false ? raw : applySigmoid(raw);
}

export interface RuleResult { pass: boolean; failedReason?: string }
export function evaluateRules(rules: FeatureRule, read: (field: string) => unknown): RuleResult {
  if ("all" in rules) {
    for (const child of rules.all) { const result = evaluateRules(child, read); if (!result.pass) return result; }
    return { pass: true };
  }
  if ("any" in rules) {
    const results = rules.any.map(child => evaluateRules(child, read));
    return results.some(result => result.pass) ? { pass: true } : { pass: false, failedReason: results.map(r => r.failedReason).join(" 或 ") };
  }
  if ("score" in rules) {
    const { model, op, threshold } = rules.score;
    const score = evaluateScoreModel(model, read);
    let pass = false;
    if (Number.isFinite(score)) {
      switch (op) {
        case ">=": pass = score >= threshold; break;
        case "<=": pass = score <= threshold; break;
        case ">": pass = score > threshold; break;
        case "<": pass = score < threshold; break;
      }
    }
    return pass ? { pass } : { pass, failedReason: `模型打分 ${Number.isFinite(score) ? score.toFixed(4) : "NaN"} ${op} ${threshold} 未满足` };
  }
  const actual = read(rules.field);
  let expected: unknown = rules.value;
  if (expected && typeof expected === "object" && !Array.isArray(expected)) {
    const operand = expected as { field: string; scale?: number };
    expected = read(operand.field);
    if (operand.scale !== undefined) expected = typeof expected === "number" ? expected * operand.scale : undefined;
  }
  // Missing or non-finite data never satisfies a condition, including !=.
  const valid = (v: unknown) => v !== undefined && v !== null && (typeof v !== "number" || Number.isFinite(v));
  let pass = false;
  if (valid(actual) && valid(expected)) {
    switch (rules.op) {
      case "==": pass = actual === expected; break;
      case "!=": pass = actual !== expected; break;
      case ">=": pass = typeof actual === "number" && typeof expected === "number" && actual >= expected; break;
      case "<=": pass = typeof actual === "number" && typeof expected === "number" && actual <= expected; break;
      case ">": pass = typeof actual === "number" && typeof expected === "number" && actual > expected; break;
      case "<": pass = typeof actual === "number" && typeof expected === "number" && actual < expected; break;
      case "in": pass = Array.isArray(expected) && expected.includes(actual); break;
      case "contains": pass = Array.isArray(actual) ? actual.includes(expected) : typeof actual === "string" && typeof expected === "string" && actual.includes(expected); break;
    }
  }
  return pass ? { pass } : { pass, failedReason: `${rules.field} ${rules.op} ${JSON.stringify(rules.value)} 未满足 (${String(actual)})` };
}

export function readFeaturePath(value: unknown, field: string): unknown {
  let current = value;
  for (const key of field.split(".")) {
    if (!current || typeof current !== "object" || !Object.hasOwn(current, key)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

// Parameterized features use decimal path segments: ma.15.slope2, pivotLow.8.25.dif.
export const FEATURE_FIELDS = [
  "rank", "dayChange", "highChange24h", "hasBigBull120", "maxBullishGain120", "close", "price.open", "price.high", "price.low", "price.close", "price.previousHigh",
  "new24hHigh", "dropFrom24hHigh", "body", "upperWick", "lowerWick", "upperShadowRatio", "upperRangeRatio",
  "surge.5", "surgeRatio.5", "drop.30", "range.30", "closeChange.5", "dayChangeDelta.15", "posIn24hRange",
  "ma.5.value", "ma.10.value", "ma.15.value", "ma.20.value", "ma.30.value", "ma.60.value",
  "ma.10.support", "ma.10.resist", "ma.10.breakout", "ma.10.breakdown", "ma.30.slope2", "ma.60.slope3",
  "support.3", "support.7", "support.15", "stack", "stack3Bars", "maStreak", "aboveCount", "relativeBias30",
  "dif", "dea", "hist", "difPct", "deaPct", "histSlope", "deaSlope", "greenRatio.20", "greenStreak", "redStreak",
  "goldenCrossAgo", "deathCrossAgo", "histPeakAgo", "deaPeakAgo", "topDivergence", "bottomDivergence",
  "difLevel", "diff1mLevel",
  "tf5m.macdHist", "tf5m.macdHistSlope", "tf5m.stack", "tf5m.closeVsMa20",
  "tf15m.macdHist", "tf15m.macdHistSlope", "tf15m.stack", "tf15m.closeVsMa20",
  "deaPeak.30.ago", "deaPeak.30.value", "streak.0.up", "streak.1.up", "streak.0.count",
  "pivotHigh.10.20.price", "pivotHigh.10.20.hist", "pivotHigh.10.20.dif", "pivotHigh.10.20.time",
  "pivotLow.8.25.price", "pivotLow.8.25.hist", "pivotLow.8.25.dif", "pivotLow.8.25.bounce", "pivotLow.8.25.ratio", "pivotLow.8.25.midMinRatio", "pivotLow.8.25.hasLowerBottoms",
  "watch.ready", "watch.state", "watch.pullback", "watch.rebound", "watch.fib", "watch.upCandles", "watch.peakPrice", "watch.troughPrice",
] as const;
export function isFeatureField(field: string): boolean {
  if ((FEATURE_FIELDS as readonly string[]).includes(field)) return true;
  const patterns = [
    /^(surge|surgeRatio|drop|dropRatio|range|closeChange|greenRatio)\.(\d+)$/,
    /^(hasBigBull|maxBullishGain)\.(\d+)(\.(\d+))?$/,
    /^ma\.(\d+)\.(value|slope2|slope3|support|resist|breakout|breakdown|biasPct|biasRatio|emaValue|close_below|close_above)$/,
    /^support\.(\d+)$/, /^streak\.(\d+)\.(up|count)$/,
    /^deaPeak\.(\d+)\.(ago|value)$/,
    /^pivot(High|Low)\.(\d+)\.(\d+)\.(price|hist|dif|time|bounce|ratio|midMinRatio|hasLowerBottoms)$/,
  ];
  if (!patterns.some(p => p.test(field))) return false;
  const numbers = field.split(".").filter(p => /^\d+$/.test(p)).map(Number);
  return numbers.every(n => n >= (field.startsWith("streak.") ? 0 : 1) && n <= 500) &&
    (!field.startsWith("pivot") || numbers[0] <= numbers[1]);
}
export function validateRules(value: unknown, depth = 0): asserts value is FeatureRule {
  if (!value || typeof value !== "object" || Array.isArray(value) || depth > 8) throw new Error("特征规则格式错误或嵌套过深");
  const r = value as Record<string, unknown>;
  if ("all" in r || "any" in r) {
    const key = "all" in r ? "all" : "any";
    if (Object.keys(r).length !== 1 || !Array.isArray(r[key]) || r[key].length === 0 || r[key].length > 100) throw new Error("条件组合需要 1~100 条规则");
    r[key].forEach(v => validateRules(v, depth + 1));
    return;
  }
  if ("score" in r) {
    if (Object.keys(r).length !== 1 || !r.score || typeof r.score !== "object" || Array.isArray(r.score)) throw new Error("模型打分规则格式错误");
    const sc = r.score as Record<string, unknown>;
    if (![">=", "<=", ">", "<"].includes(String(sc.op))) throw new Error(`模型打分不支持的操作符: ${sc.op}`);
    if (typeof sc.threshold !== "number" || !Number.isFinite(sc.threshold)) throw new Error("模型打分阈值无效");
    const m = sc.model as Record<string, unknown>;
    if (!m || typeof m !== "object" || Array.isArray(m)) throw new Error("缺少模型定义");
    if (m.sigmoid !== undefined && typeof m.sigmoid !== "boolean") throw new Error("模型 sigmoid 开关无效");
    if (m.type === "linear") {
      if (typeof m.bias !== "number" || !Number.isFinite(m.bias)) throw new Error("线性模型 bias 无效");
      if (!Array.isArray(m.terms) || m.terms.length === 0 || m.terms.length > 64) throw new Error("线性模型需要 1~64 项特征");
      for (const term of m.terms as Record<string, unknown>[]) {
        if (!term || typeof term !== "object" || typeof term.field !== "string" || !isFeatureField(term.field)) throw new Error(`线性模型特征无效: ${term?.field}`);
        if (typeof term.weight !== "number" || !Number.isFinite(term.weight)) throw new Error("线性模型权重无效");
        for (const k of ["mean", "std", "clipMin", "clipMax", "defaultValue"] as const) {
          if (term[k] !== undefined && (typeof term[k] !== "number" || !Number.isFinite(term[k] as number))) throw new Error(`线性模型参数 ${k} 无效`);
        }
        if (term.std !== undefined && (term.std as number) <= 0) throw new Error("线性模型 std 必须大于 0");
      }
      return;
    }
    if (m.type === "gbdt") {
      if (typeof m.baseScore !== "number" || !Number.isFinite(m.baseScore)) throw new Error("GBDT 模型 baseScore 无效");
      if (!Array.isArray(m.trees) || m.trees.length === 0 || m.trees.length > 40) throw new Error("GBDT 模型需要 1~40 棵树");
      for (const tree of m.trees as Record<string, unknown>[][]) {
        if (!Array.isArray(tree) || tree.length === 0 || tree.length > 63) throw new Error("单棵决策树节点数须在 1~63 之间");
        for (let idx = 0; idx < tree.length; idx++) {
          const node = tree[idx];
          if (!node || typeof node !== "object") throw new Error("树节点格式错误");
          if (node.leaf !== undefined) {
            if (typeof node.leaf !== "number" || !Number.isFinite(node.leaf)) throw new Error("叶子值无效");
          } else {
            if (typeof node.field !== "string" || !isFeatureField(node.field)) throw new Error(`树节点特征无效: ${node.field}`);
            if (typeof node.threshold !== "number" || !Number.isFinite(node.threshold)) throw new Error("树节点阈值无效");
            if (typeof node.left !== "number" || !Number.isInteger(node.left) || node.left <= idx || node.left >= tree.length) throw new Error("树左子节点下标越界或存在环");
            if (typeof node.right !== "number" || !Number.isInteger(node.right) || node.right <= idx || node.right >= tree.length) throw new Error("树右子节点下标越界或存在环");
            if (node.missing !== undefined && !["left", "right"].includes(String(node.missing))) throw new Error("树节点 missing 方向无效");
          }
        }
      }
      return;
    }
    throw new Error(`不支持的模型类型: ${String(m.type)}`);
  }
  if (Object.keys(r).some(k => !["field", "op", "value", "dimension"].includes(k)) || typeof r.field !== "string" || !isFeatureField(r.field)) throw new Error(`未知特征: ${r.field}`);
  if (![">=", "<=", "==", "!=", ">", "<", "in", "contains"].includes(String(r.op))) throw new Error(`不支持的操作符: ${r.op}`);
  const scalar = (v: unknown) => typeof v === "boolean" || typeof v === "string" || typeof v === "number" && Number.isFinite(v);
  const v = r.value;
  if (Array.isArray(v)) { if (r.op !== "in" || !v.length || !v.every(scalar)) throw new Error("in 需要非空值列表"); }
  else if (v && typeof v === "object") {
    const operand = v as Record<string, unknown>;
    if (Object.keys(operand).some(k => !["field", "scale"].includes(k)) || typeof operand.field !== "string" || !isFeatureField(operand.field) || operand.scale !== undefined && (typeof operand.scale !== "number" || !Number.isFinite(operand.scale))) throw new Error("特征比较引用无效");
  } else if (!scalar(v) || r.op === "in") throw new Error("规则比较值无效");
  if ([">", "<", ">=", "<="].includes(String(r.op)) && !(typeof v === "number" || v && typeof v === "object" && !Array.isArray(v))) throw new Error("数值比较需要数字或特征引用");
}

/** Compile the old quant shorthand into exactly the same rule tree as every other preset. */
export function compileFeatureSpec(side: "LONG" | "SHORT", spec: {
  impulseMode?: "surge" | "consolidation";
  topN?: number; minDayChange?: number; maxDayChange?: number;
  minHighChange24h?: number; maxHighChange24h?: number;
  intervalWindow?: number; ampDivisor?: number;
  maRequirement?: string; macdRequirement?: string; candleRequirement?: string; rules?: FeatureCondition[];
}): FeatureRule {
  const rules: FeatureRule[] = [rule("rank", "<=", spec.topN ?? 10)];
  if (spec.minDayChange !== undefined) {
    rules.push(rule("dayChange", ">=", spec.minDayChange));
  } else if (spec.minHighChange24h === undefined) {
    rules.push(rule("dayChange", ">=", 10));
  }
  if (spec.maxDayChange !== undefined) {
    rules.push(rule("dayChange", "<=", spec.maxDayChange));
  }
  if (spec.minHighChange24h !== undefined) {
    rules.push(rule("highChange24h", ">=", spec.minHighChange24h));
  }
  if (spec.maxHighChange24h !== undefined) {
    rules.push(rule("highChange24h", "<=", spec.maxHighChange24h));
  }
  const impulseMode = spec.impulseMode ?? (side === "SHORT" ? "surge" : "consolidation");
  rules.push(rule(`surgeRatio.${spec.intervalWindow ?? 5}`, impulseMode === "surge" ? ">=" : "<=", 1 / (spec.ampDivisor ?? 8)));
  const ma = spec.maRequirement ?? "NONE";
  const match = /^MA(10|20|30|60)_(SUPPORT|RESIST|BREAKOUT|BREAKDOWN|CLOSE_BELOW|CLOSE_ABOVE)$/.exec(ma);
  if (match) rules.push(rule(`ma.${match[1]}.${match[2].toLowerCase()}`, "==", true));
  else if (ma === "MA_BULLISH_STACK" || ma === "MA_BEARISH_STACK") rules.push(rule("stack", "in", ma === "MA_BULLISH_STACK" ? ["bull_full", "bull_short"] : ["bear_full", "bear_short"]));
  else if (/^MA_(FRESH|SUSTAINED)_(BULL|BEAR)$/.test(ma)) rules.push(rule("stack3Bars", "==", ma.slice(3).toLowerCase()));
  else if (ma === "BIAS_RATIO_HIGH") rules.push(rule("relativeBias30", ">=", 0.2));
  else if (ma !== "NONE") rules.push(rule("invalid", "==", true));
  const macd = spec.macdRequirement ?? "NONE";
  const ratio = /^GREEN_RATIO_(15|20|30)_(50|70|80)$/.exec(macd);
  if (ratio) {
    rules.push(rule(`greenRatio.${ratio[1]}`, ">=", Number(ratio[2]) / 100));
    if (ratio[1] === "15") rules.push(rule("dif", ">=", ref("dea")));
  } else {
    const requirements: Record<string, FeatureRule> = {
      GREEN_STREAK_3: rule("greenStreak", ">=", 3), HIST_WEAKENING: any(rule("histSlope", "<", 0), rule("hist", "<=", 0)),
      HIST_EXPANDING: all(rule("histSlope", ">", 0), rule("hist", ">", 0)), DEATH_CROSS_RECENT: rule("deathCrossAgo", "<=", 3),
      GOLDEN_CROSS_RECENT: rule("goldenCrossAgo", "<=", 3), TOP_DIVERGENCE: rule("topDivergence", "==", true), BOTTOM_DIVERGENCE: rule("bottomDivergence", "==", true),
      TF5M_CONFIRM: any(rule("tf5m.macdHistSlope", side === "SHORT" ? "<" : ">", 0), rule("tf5m.macdHist", side === "SHORT" ? "<" : ">", 0)),
      DIF_HIGH_LEVEL: rule("difLevel", "==", "high"),
      DIF_LOW_LEVEL: rule("difLevel", "==", "low"),
      DIF_CROSS_ZERO_DOWN: rule("dif", "<", 0),
      DIF_CROSS_ZERO_UP: rule("dif", ">", 0),
    };
    if (macd !== "NONE") rules.push(requirements[macd] ?? rule("invalid", "==", true));
  }
  const candle = spec.candleRequirement ?? "NONE";
  if (candle === "UPPER_SHADOW_PINBAR") {
    rules.push(any(rule("upperRangeRatio", ">=", 0.35), rule("upperWick", ">=", 0.35), rule("upperShadowRatio", ">=", 1.2)));
  } else if (candle === "BEARISH_BAR") {
    rules.push(rule("price.close", "<", ref("price.open")));
  } else if (candle === "LOWER_SHADOW_HAMMER") {
    rules.push(any(rule("lowerWick", ">=", 0.3), rule("lowerWick", ">=", ref("body"))));
  } else if (candle === "BULLISH_BAR") {
    rules.push(rule("price.close", ">", ref("price.open")));
  } else if (candle !== "NONE") {
    rules.push(rule("invalid", "==", true));
  }
  if (spec.rules) rules.push(...spec.rules);
  return all(...rules);
}

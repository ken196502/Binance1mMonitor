import test from "node:test";
import assert from "node:assert/strict";
import {
  all,
  evaluateRules,
  evaluateScoreModel,
  rule,
  validateRules,
  type FeatureRule,
  type GbdtScoreModel,
  type LinearScoreModel,
} from "../../src/strategy-rules.ts";

test("LinearScoreModel evaluates standardized terms and sigmoid accurately", () => {
  const model: LinearScoreModel = {
    type: "linear",
    bias: -0.5,
    sigmoid: true,
    terms: [
      { field: "surge.5", weight: 1.2, mean: 2.0, std: 2.0, clipMin: -2, clipMax: 10 },
      { field: "greenRatio.20", weight: -0.8, mean: 0.5, std: 0.25 },
      { field: "topDivergence", weight: 0.6 },
    ],
  };
  const features: Record<string, unknown> = {
    "surge.5": 4.0,
    "greenRatio.20": 0.25,
    topDivergence: true,
  };
  const score = evaluateScoreModel(model, f => features[f]);
  // raw = -0.5 + 1.2*(4-2)/2 + (-0.8)*(0.25-0.5)/0.25 + 0.6*1 = -0.5 + 1.2 + 0.8 + 0.6 = 2.1
  const expected = 1 / (1 + Math.exp(-2.1));
  assert.ok(Math.abs(score - expected) < 1e-12);

  const scoreRule: FeatureRule = all(
    rule("rank", "<=", 10),
    { score: { model, op: ">=", threshold: 0.85 } },
  );
  validateRules(scoreRule);
  assert.equal(evaluateRules(scoreRule, f => ({ rank: 3, ...features }[f])).pass, true);
  assert.equal(evaluateRules(scoreRule, f => ({ rank: 3, ...features, "surge.5": -1 }[f])).pass, false);
});

test("LinearScoreModel fails safely on missing feature without defaultValue", () => {
  const model: LinearScoreModel = {
    type: "linear",
    bias: 0,
    terms: [{ field: "surge.5", weight: 1 }],
  };
  const res = evaluateRules({ score: { model, op: ">=", threshold: 0.5 } }, () => undefined);
  assert.equal(res.pass, false);
  assert.match(res.failedReason ?? "", /NaN/);
});

test("GbdtScoreModel traverses trees with missing direction and sigmoid", () => {
  const model: GbdtScoreModel = {
    type: "gbdt",
    baseScore: -0.2,
    sigmoid: true,
    trees: [
      [
        { field: "surge.5", threshold: 3.0, left: 1, right: 2, missing: "left" },
        { leaf: -0.4 },
        { field: "posIn24hRange", threshold: 0.8, left: 3, right: 4, missing: "right" },
        { leaf: 0.1 },
        { leaf: 0.9 },
      ],
      [
        { field: "histSlope", threshold: 0, left: 1, right: 2 },
        { leaf: 0.5 },
        { leaf: -0.3 },
      ],
    ],
  };
  const r: FeatureRule = { score: { model, op: ">=", threshold: 0.7 } };
  validateRules(r);

  // surge.5=5 (>3) -> posIn24hRange=0.9 (>0.8) -> leaf 0.9; histSlope=-0.1 (<=0) -> leaf 0.5
  // raw = -0.2 + 0.9 + 0.5 = 1.2 -> sigmoid(1.2) = 0.7685...
  const score = evaluateScoreModel(model, f => ({ "surge.5": 5, posIn24hRange: 0.9, histSlope: -0.1 }[f]));
  assert.ok(Math.abs(score - 1 / (1 + Math.exp(-1.2))) < 1e-12);
  assert.equal(evaluateRules(r, f => ({ "surge.5": 5, posIn24hRange: 0.9, histSlope: -0.1 }[f])).pass, true);

  // Missing posIn24hRange follows missing="right" -> leaf 0.9
  const scoreMissing = evaluateScoreModel(model, f => ({ "surge.5": 5, histSlope: -0.1 }[f]));
  assert.ok(Math.abs(scoreMissing - score) < 1e-12);
});

test("validateRules rejects invalid score models (unknown field, cyclic tree, out-of-bounds)", () => {
  assert.throws(() => validateRules({
    score: {
      op: ">=",
      threshold: 0.5,
      model: { type: "linear", bias: 0, terms: [{ field: "not_a_real_field", weight: 1 }] },
    },
  }), /线性模型特征无效/);

  assert.throws(() => validateRules({
    score: {
      op: ">=",
      threshold: 0.5,
      model: {
        type: "gbdt",
        baseScore: 0,
        trees: [[{ field: "surge.5", threshold: 1, left: 0, right: 1 }, { leaf: 0.1 }]],
      },
    },
  }), /越界或存在环/);
});

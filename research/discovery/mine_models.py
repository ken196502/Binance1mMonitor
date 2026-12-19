"""Engine B: Lightweight model discovery (Shallow GBDT + Sparse L1 Logistic) exporting ScoreRule JSON."""
from __future__ import annotations

import math
from typing import Any

import numpy as np
from sklearn.ensemble import GradientBoostingClassifier
from sklearn.linear_model import LogisticRegression

from common import (
    DiscoveryDataset,
    circular_shift_permutation_p,
    eval_indices,
    make_purged_folds,
)


def _prepare_matrix(X: np.ndarray, fit_idx: np.ndarray, feature_indices: list[int]):
    """Median impute + 1%/99% winsorize + standardize using fit_idx only."""
    sub_fit = X[fit_idx][:, feature_indices].astype(np.float64)
    medians = np.nanmedian(sub_fit, axis=0)
    medians = np.where(np.isfinite(medians), medians, 0.0)

    def transform(mat: np.ndarray, clip_lo: np.ndarray, clip_hi: np.ndarray,
                  means: np.ndarray, stds: np.ndarray) -> np.ndarray:
        out = mat[:, feature_indices].astype(np.float64).copy()
        for j in range(out.shape[1]):
            bad = ~np.isfinite(out[:, j])
            if bad.any():
                out[bad, j] = medians[j]
            out[:, j] = np.clip(out[:, j], clip_lo[j], clip_hi[j])
        return (out - means) / stds

    filled_fit = sub_fit.copy()
    for j in range(filled_fit.shape[1]):
        bad = ~np.isfinite(filled_fit[:, j])
        if bad.any():
            filled_fit[bad, j] = medians[j]
    clip_lo = np.quantile(filled_fit, 0.01, axis=0)
    clip_hi = np.quantile(filled_fit, 0.99, axis=0)
    clipped_fit = np.clip(filled_fit, clip_lo, clip_hi)
    means = clipped_fit.mean(axis=0)
    stds = clipped_fit.std(axis=0)
    stds = np.where(stds > 1e-8, stds, 1.0)
    return medians, clip_lo, clip_hi, means, stds, transform


def _export_sklearn_gbdt(
    clf: GradientBoostingClassifier,
    feature_names: list[str],
) -> dict[str, Any]:
    """Serialize sklearn GradientBoostingClassifier into TS GbdtScoreModel JSON."""
    # Initial log-odds prior from init_ estimator
    p0 = float(clf.init_.class_prior_[1])
    p0 = min(max(p0, 1e-6), 1.0 - 1e-6)
    base_score = math.log(p0 / (1.0 - p0))
    lr = float(clf.learning_rate)

    trees_json: list[list[dict[str, Any]]] = []
    for est_arr in clf.estimators_:
        tree = est_arr[0].tree_
        n_nodes = int(tree.node_count)
        # Re-index in preorder so left/right > idx holds strictly
        old_to_new: dict[int, int] = {}
        order: list[int] = []

        def dfs(u: int) -> None:
            old_to_new[u] = len(order)
            order.append(u)
            left = int(tree.children_left[u])
            right = int(tree.children_right[u])
            if left != -1:
                dfs(left)
                dfs(right)

        dfs(0)
        nodes: list[dict[str, Any]] = []
        for u in order:
            left = int(tree.children_left[u])
            right = int(tree.children_right[u])
            if left == -1:
                leaf_val = float(tree.value[u][0][0]) * lr
                nodes.append({"leaf": round(leaf_val, 6)})
            else:
                fi = int(tree.feature[u])
                thr = float(tree.threshold[u])
                nodes.append({
                    "field": feature_names[fi],
                    "threshold": round(thr, 6),
                    "left": old_to_new[left],
                    "right": old_to_new[right],
                    "missing": "left",
                })
        trees_json.append(nodes)

    return {
        "type": "gbdt",
        "baseScore": round(base_score, 6),
        "sigmoid": True,
        "trees": trees_json,
    }


def _find_best_oof_threshold(
    oof_scores: np.ndarray,
    oof_valid: np.ndarray,
    y_win: np.ndarray,
    y_net: np.ndarray,
    timestamps: np.ndarray,
    symbol_ids: np.ndarray,
    cooldown_ms: int,
    min_trades: int = 18,
) -> tuple[float | None, dict[str, Any] | None]:
    valid_scores = oof_scores[oof_valid]
    if len(valid_scores) < 200:
        return None, None
    best_thr: float | None = None
    best_stats: dict[str, Any] | None = None
    best_obj = -1e9
    for q in (0.80, 0.85, 0.90, 0.93, 0.95, 0.97):
        thr = float(np.quantile(valid_scores, q))
        mask = oof_valid & (oof_scores >= thr)
        st = eval_indices(np.where(mask)[0], y_win, y_net, timestamps, symbol_ids, cooldown_ms)
        if st["trades"] < min_trades or st["uniqueSymbols"] < 3:
            continue
        if st["winRate"] < 62.0 or st["profitFactor"] < 1.25 or st["avgNetPercent"] < 0.15:
            continue
        if st["maxSymbolShare"] > 0.45:
            continue
        obj = st["wilsonLow"] + st["avgNetPercent"] * 5.0
        if obj > best_obj:
            best_obj = obj
            best_thr = round(thr, 4)
            best_stats = st
    return best_thr, best_stats


def mine_models_for_template(
    ds: DiscoveryDataset,
    tpl_idx: int,
    min_trades: int = 18,
) -> list[dict[str, Any]]:
    tpl = ds.templates[tpl_idx]
    side = tpl["side"]
    cooldown_ms = int(tpl["holdMinutes"]) * 60_000
    y_win = ds.y_win[:, tpl_idx]
    y_net = ds.y_net[:, tpl_idx]

    eligible = np.ones(len(ds.timestamps), dtype=bool)
    if tpl.get("avoidBigBull1m"):
        eligible &= (ds.big_bull == 0)
    hc_idx = ds.feature_fields.index("highChange24h")
    dc_idx = ds.feature_fields.index("dayChange")
    if side == "SHORT":
        eligible &= np.isfinite(ds.X[:, hc_idx]) & (ds.X[:, hc_idx] >= 20.0)
    else:
        eligible &= np.isfinite(ds.X[:, dc_idx]) & (ds.X[:, dc_idx] >= 10.0)

    if int(eligible.sum()) < 500:
        return []

    folds = make_purged_folds(ds.timestamps)
    if len(folds) < 2:
        return []

    # Exclude rank / hasBigBull120 (already enforced as hard pre-filters)
    feat_indices = [i for i, f in enumerate(ds.feature_fields) if f not in ("rank", "hasBigBull120")]
    feat_names = [ds.feature_fields[i] for i in feat_indices]

    base_rules: list[dict[str, Any]] = [{"field": "rank", "op": "<=", "value": 10}]
    if side == "SHORT":
        base_rules.append({"field": "highChange24h", "op": ">=", "value": 20})
    else:
        base_rules.append({"field": "dayChange", "op": ">=", "value": 10})

    results: list[dict[str, Any]] = []

    # --- 1. Sparse L1 Logistic Regression ---
    oof_lr = np.full(len(ds.timestamps), np.nan, dtype=np.float64)
    oof_lr_valid = np.zeros(len(ds.timestamps), dtype=bool)
    for tr_idx, va_idx in folds:
        tr = tr_idx[eligible[tr_idx]]
        va = va_idx[eligible[va_idx]]
        if len(tr) < 200 or len(va) < 50 or len(np.unique(y_win[tr])) < 2:
            continue
        medians, clo, chi, means, stds, tf = _prepare_matrix(ds.X, tr, feat_indices)
        X_tr = tf(ds.X[tr], clo, chi, means, stds)
        X_va = tf(ds.X[va], clo, chi, means, stds)
        lr = LogisticRegression(l1_ratio=1.0, solver="liblinear", C=0.08, max_iter=300, random_state=42)
        lr.fit(X_tr, y_win[tr])
        oof_lr[va] = lr.predict_proba(X_va)[:, 1]
        oof_lr_valid[va] = True

    thr_lr, st_lr = _find_best_oof_threshold(
        oof_lr, oof_lr_valid, y_win, y_net, ds.timestamps, ds.symbol_ids, cooldown_ms, min_trades
    )
    if thr_lr is not None and st_lr is not None:
        sig_mask = oof_lr_valid & (oof_lr >= thr_lr)
        p_val, base_net = circular_shift_permutation_p(
            sig_mask, oof_lr_valid, y_win, y_net, ds.timestamps, ds.symbol_ids, cooldown_ms, n_perm=120
        )
        if p_val <= 0.05:
            # Fit final sparse model on all eligible rows
            all_elig = np.where(eligible)[0]
            medians, clo, chi, means, stds, tf = _prepare_matrix(ds.X, all_elig, feat_indices)
            X_all = tf(ds.X[all_elig], clo, chi, means, stds)
            lr_final = LogisticRegression(l1_ratio=1.0, solver="liblinear", C=0.08, max_iter=300, random_state=42)
            lr_final.fit(X_all, y_win[all_elig])
            coefs = lr_final.coef_[0]
            # Keep top 12 non-zero features by magnitude
            nz = [j for j in range(len(coefs)) if abs(coefs[j]) > 1e-4]
            nz.sort(key=lambda j: abs(coefs[j]), reverse=True)
            nz = nz[:12]
            if nz:
                terms = [{
                    "field": feat_names[j],
                    "weight": round(float(coefs[j]), 6),
                    "mean": round(float(means[j]), 6),
                    "std": round(float(stds[j]), 6),
                    "clipMin": round(float(clo[j]), 6),
                    "clipMax": round(float(chi[j]), 6),
                    "defaultValue": round(float(medians[j]), 6),
                } for j in nz]
                model_json = {
                    "type": "linear",
                    "bias": round(float(lr_final.intercept_[0]), 6),
                    "sigmoid": True,
                    "terms": terms,
                }
                # Sample parity check vectors
                sample_idx = all_elig[:5]
                sample_preds = lr_final.predict_proba(X_all[:5])[:, 1]
                # Re-evaluate using only top-12 truncated terms for exact parity
                parity_samples = []
                for k_i, r_i in enumerate(sample_idx):
                    row_dict = {feat_names[j]: float(ds.X[r_i, feat_indices[j]]) for j in nz if np.isfinite(ds.X[r_i, feat_indices[j]])}
                    raw = model_json["bias"]
                    for t in terms:
                        xv = row_dict.get(t["field"], t["defaultValue"])
                        xv = min(max(xv, t["clipMin"]), t["clipMax"])
                        raw += ((xv - t["mean"]) / t["std"]) * t["weight"]
                    parity_samples.append({"features": row_dict, "expected": 1.0 / (1.0 + math.exp(-raw))})

                results.append({
                    "origin": "discovered_model",
                    "templateId": tpl["id"],
                    "side": side,
                    "regimeTag": f"linear_{tpl['id'].lower()}",
                    "label": f"发现线性模型({side}/{tpl['id']}, {len(terms)}维)",
                    "entry": {"all": [*base_rules, {"score": {"model": model_json, "op": ">=", "threshold": thr_lr}}]},
                    "exit": {
                        "holdMinutes": tpl["holdMinutes"],
                        "tp1Percent": tpl["tp1Percent"],
                        "tp2Percent": tpl["tp2Percent"],
                        "stopLossPercent": tpl["stopLossPercent"],
                        "stopLoss2Percent": tpl["stopLoss2Percent"],
                        "moveSlToEntryAfterTp1": tpl["moveSlToEntryAfterTp1"],
                        "leverage": 3,
                    },
                    "avoidBigBull1m": bool(tpl.get("avoidBigBull1m", side == "SHORT")),
                    "cooldownMinutes": tpl["holdMinutes"],
                    "offlineStats": {
                        "trades": st_lr["trades"],
                        "wins": st_lr["wins"],
                        "winRate": round(st_lr["winRate"], 2),
                        "wilsonLow": round(st_lr["wilsonLow"], 2),
                        "profitFactor": round(st_lr["profitFactor"], 3),
                        "netPercent": round(st_lr["netPercent"], 2),
                        "avgNetPercent": round(st_lr["avgNetPercent"], 3),
                        "uniqueSymbols": st_lr["uniqueSymbols"],
                        "uniqueDays": st_lr["uniqueDays"],
                        "permPValue": round(p_val, 4),
                        "baselineAvgNet": round(base_net, 3),
                    },
                    "paritySamples": parity_samples,
                    "triggerIndices": st_lr["keptIndices"].tolist(),
                })

    # --- 2. Shallow GBDT ---
    oof_gb = np.full(len(ds.timestamps), np.nan, dtype=np.float64)
    oof_gb_valid = np.zeros(len(ds.timestamps), dtype=bool)
    for tr_idx, va_idx in folds:
        tr = tr_idx[eligible[tr_idx]]
        va = va_idx[eligible[va_idx]]
        if len(tr) < 200 or len(va) < 50 or len(np.unique(y_win[tr])) < 2:
            continue
        X_tr_raw = ds.X[tr][:, feat_indices].astype(np.float64)
        X_va_raw = ds.X[va][:, feat_indices].astype(np.float64)
        med = np.nanmedian(X_tr_raw, axis=0)
        med = np.where(np.isfinite(med), med, 0.0)
        X_tr = np.where(np.isfinite(X_tr_raw), X_tr_raw, med)
        X_va = np.where(np.isfinite(X_va_raw), X_va_raw, med)
        gb = GradientBoostingClassifier(
            n_estimators=18, max_depth=2, learning_rate=0.08,
            min_samples_leaf=60, subsample=0.8, random_state=42,
        )
        gb.fit(X_tr, y_win[tr])
        oof_gb[va] = gb.predict_proba(X_va)[:, 1]
        oof_gb_valid[va] = True

    thr_gb, st_gb = _find_best_oof_threshold(
        oof_gb, oof_gb_valid, y_win, y_net, ds.timestamps, ds.symbol_ids, cooldown_ms, min_trades
    )
    if thr_gb is not None and st_gb is not None:
        sig_mask = oof_gb_valid & (oof_gb >= thr_gb)
        p_val, base_net = circular_shift_permutation_p(
            sig_mask, oof_gb_valid, y_win, y_net, ds.timestamps, ds.symbol_ids, cooldown_ms, n_perm=120
        )
        if p_val <= 0.05:
            all_elig = np.where(eligible)[0]
            X_all_raw = ds.X[all_elig][:, feat_indices].astype(np.float64)
            med = np.nanmedian(X_all_raw, axis=0)
            med = np.where(np.isfinite(med), med, 0.0)
            X_all = np.where(np.isfinite(X_all_raw), X_all_raw, med)
            gb_final = GradientBoostingClassifier(
                n_estimators=18, max_depth=2, learning_rate=0.08,
                min_samples_leaf=60, subsample=0.8, random_state=42,
            )
            gb_final.fit(X_all, y_win[all_elig])
            gb_json = _export_sklearn_gbdt(gb_final, feat_names)
            # Parity samples (use rows without NaN so missing-branch default doesn't differ from median)
            clean_rows = [i for i in range(min(50, len(all_elig))) if np.isfinite(X_all_raw[i]).all()][:5]
            parity_samples = []
            for ci in clean_rows:
                r_i = all_elig[ci]
                row_dict = {feat_names[j]: float(ds.X[r_i, feat_indices[j]]) for j in range(len(feat_names))}
                pred = float(gb_final.predict_proba(X_all[ci:ci + 1])[0, 1])
                parity_samples.append({"features": row_dict, "expected": pred})

            results.append({
                "origin": "discovered_model",
                "templateId": tpl["id"],
                "side": side,
                "regimeTag": f"gbdt_{tpl['id'].lower()}",
                "label": f"发现GBDT模型({side}/{tpl['id']}, 18树)",
                "entry": {"all": [*base_rules, {"score": {"model": gb_json, "op": ">=", "threshold": thr_gb}}]},
                "exit": {
                    "holdMinutes": tpl["holdMinutes"],
                    "tp1Percent": tpl["tp1Percent"],
                    "tp2Percent": tpl["tp2Percent"],
                    "stopLossPercent": tpl["stopLossPercent"],
                    "stopLoss2Percent": tpl["stopLoss2Percent"],
                    "moveSlToEntryAfterTp1": tpl["moveSlToEntryAfterTp1"],
                    "leverage": 3,
                },
                "avoidBigBull1m": bool(tpl.get("avoidBigBull1m", side == "SHORT")),
                "cooldownMinutes": tpl["holdMinutes"],
                "offlineStats": {
                    "trades": st_gb["trades"],
                    "wins": st_gb["wins"],
                    "winRate": round(st_gb["winRate"], 2),
                    "wilsonLow": round(st_gb["wilsonLow"], 2),
                    "profitFactor": round(st_gb["profitFactor"], 3),
                    "netPercent": round(st_gb["netPercent"], 2),
                    "avgNetPercent": round(st_gb["avgNetPercent"], 3),
                    "uniqueSymbols": st_gb["uniqueSymbols"],
                    "uniqueDays": st_gb["uniqueDays"],
                    "permPValue": round(p_val, 4),
                    "baselineAvgNet": round(base_net, 3),
                },
                "paritySamples": parity_samples,
                "triggerIndices": st_gb["keptIndices"].tolist(),
            })

    return results

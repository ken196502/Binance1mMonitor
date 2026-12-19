"""Engine A: Subgroup Discovery / Beam Search rule induction producing FeatureRule JSON."""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import numpy as np

from common import (
    DiscoveryDataset,
    circular_shift_permutation_p,
    eval_indices,
    jaccard_overlap,
    make_purged_folds,
)


@dataclass
class Atom:
    field_idx: int
    field: str
    op: str          # ">=" | "<=" | "=="
    threshold: float | bool
    mask: np.ndarray  # boolean mask over all N rows

    def to_rule(self) -> dict[str, Any]:
        return {"field": self.field, "op": self.op, "value": self.threshold}

    def key(self) -> str:
        return f"{self.field}:{self.op}:{self.threshold}"


def generate_atoms(
    X: np.ndarray,
    feature_fields: list[str],
    eligible_mask: np.ndarray,
    quantiles: tuple[float, ...] = (0.15, 0.30, 0.50, 0.70, 0.85),
    min_support: int = 80,
) -> list[Atom]:
    atoms: list[Atom] = []
    elig_X = X[eligible_mask]
    for fi, field in enumerate(feature_fields):
        if field in ("rank", "hasBigBull120"):
            continue
        col = X[:, fi]
        valid = np.isfinite(col)
        elig_col = elig_X[:, fi]
        elig_valid = elig_col[np.isfinite(elig_col)]
        if len(elig_valid) < min_support:
            continue
        uniq = np.unique(elig_valid)
        if len(uniq) <= 2 and set(uniq.tolist()).issubset({0.0, 1.0}):
            for bval in (True, False):
                m = valid & (col == (1.0 if bval else 0.0))
                if int((m & eligible_mask).sum()) >= min_support:
                    atoms.append(Atom(fi, field, "==", bval, m))
            continue
        seen_vals: set[float] = set()
        for q in quantiles:
            val = float(np.quantile(elig_valid, q))
            val = round(val, 4)
            if val in seen_vals:
                continue
            seen_vals.add(val)
            m_ge = valid & (col >= val)
            if int((m_ge & eligible_mask).sum()) >= min_support:
                atoms.append(Atom(fi, field, ">=", val, m_ge))
            m_le = valid & (col <= val)
            if int((m_le & eligible_mask).sum()) >= min_support:
                atoms.append(Atom(fi, field, "<=", val, m_le))
    return atoms


def mine_rules_for_template(
    ds: DiscoveryDataset,
    tpl_idx: int,
    beam_width: int = 18,
    max_depth: int = 3,
    min_trades: int = 15,
) -> list[dict[str, Any]]:
    tpl = ds.templates[tpl_idx]
    side = tpl["side"]
    cooldown_ms = int(tpl["holdMinutes"]) * 60_000
    y_win = ds.y_win[:, tpl_idx]
    y_net = ds.y_net[:, tpl_idx]

    # Eligibility matches live engine constraints
    eligible = np.ones(len(ds.timestamps), dtype=bool)
    if tpl.get("avoidBigBull1m"):
        eligible &= (ds.big_bull == 0)
    # Short strategies require meaningful 24h rally to avoid low-volatility noise
    hc_idx = ds.feature_fields.index("highChange24h")
    dc_idx = ds.feature_fields.index("dayChange")
    if side == "SHORT":
        eligible &= np.isfinite(ds.X[:, hc_idx]) & (ds.X[:, hc_idx] >= 20.0)
    else:
        eligible &= np.isfinite(ds.X[:, dc_idx]) & (ds.X[:, dc_idx] >= 10.0)

    if int(eligible.sum()) < 300:
        return []

    folds = make_purged_folds(ds.timestamps)
    if not folds:
        return []
    # Use the first (n-1) folds' union as discovery split, last fold as strict holdout check
    # Plus compute per-fold stability across all folds.
    atoms = generate_atoms(ds.X, ds.feature_fields, eligible)
    if not atoms:
        return []

    # Pre-score single atoms across folds to keep informative building blocks
    scored_atoms: list[tuple[float, Atom]] = []
    for atom in atoms:
        m = eligible & atom.mask
        stats = eval_indices(np.where(m)[0], y_win, y_net, ds.timestamps, ds.symbol_ids, cooldown_ms)
        if stats["trades"] < min_trades:
            continue
        score = stats["wilsonLow"] + max(-5.0, min(5.0, stats["avgNetPercent"] * 4.0))
        scored_atoms.append((score, atom))
    scored_atoms.sort(key=lambda x: x[0], reverse=True)
    top_atoms = [a for _, a in scored_atoms[:60]]

    # Beam search: depth 1 -> max_depth
    # Each beam item: (atoms_list, mask, score)
    beam: list[tuple[list[Atom], np.ndarray, float]] = []
    for atom in top_atoms[:beam_width]:
        m = eligible & atom.mask
        st = eval_indices(np.where(m)[0], y_win, y_net, ds.timestamps, ds.symbol_ids, cooldown_ms)
        beam.append(([atom], m, st["wilsonLow"] + st["avgNetPercent"] * 3.0))

    discovered: list[tuple[list[Atom], np.ndarray, float]] = []
    seen_keys: set[str] = set()

    for _depth in range(2, max_depth + 1):
        next_candidates: list[tuple[list[Atom], np.ndarray, float]] = []
        for cur_atoms, cur_mask, _ in beam:
            used_fields = {a.field for a in cur_atoms}
            for atom in top_atoms:
                if atom.field in used_fields:
                    continue
                new_atoms = cur_atoms + [atom]
                key = "|".join(sorted(a.key() for a in new_atoms))
                if key in seen_keys:
                    continue
                seen_keys.add(key)
                new_mask = cur_mask & atom.mask
                idx = np.where(new_mask)[0]
                if len(idx) < min_trades:
                    continue
                st = eval_indices(idx, y_win, y_net, ds.timestamps, ds.symbol_ids, cooldown_ms)
                if st["trades"] < min_trades or st["uniqueSymbols"] < 3:
                    continue
                if st["winRate"] < 60.0 or st["profitFactor"] < 1.2 or st["avgNetPercent"] < 0.15:
                    continue
                # Fold consistency score: minimum fold win rate / net check
                fold_nets = []
                fold_trades = 0
                for _, val_idx in folds:
                    vm = new_mask[val_idx]
                    if vm.sum() == 0:
                        continue
                    vst = eval_indices(val_idx[vm], y_win, y_net, ds.timestamps, ds.symbol_ids, cooldown_ms)
                    if vst["trades"] > 0:
                        fold_nets.append(vst["avgNetPercent"])
                        fold_trades += vst["trades"]
                pos_folds = sum(1 for fn in fold_nets if fn > 0)
                if len(fold_nets) < 2 or pos_folds / len(fold_nets) < 0.6:
                    continue
                score = st["wilsonLow"] + st["avgNetPercent"] * 4.0 + (pos_folds / len(fold_nets)) * 10.0
                next_candidates.append((new_atoms, new_mask, score))
                discovered.append((new_atoms, new_mask, score))
        next_candidates.sort(key=lambda x: x[2], reverse=True)
        # Keep diverse beam
        new_beam: list[tuple[list[Atom], np.ndarray, float]] = []
        for cand in next_candidates:
            if len(new_beam) >= beam_width:
                break
            c_idx = np.where(cand[1])[0]
            if all(jaccard_overlap(c_idx, np.where(b[1])[0]) < 0.75 for b in new_beam):
                new_beam.append(cand)
        beam = new_beam
        if not beam:
            break

    # Final validation: permutation test + deduplication
    discovered.sort(key=lambda x: x[2], reverse=True)
    results: list[dict[str, Any]] = []
    kept_masks: list[np.ndarray] = []

    for rule_atoms, mask, _score in discovered[:40]:
        if len(results) >= 4:
            break
        st = eval_indices(np.where(mask)[0], y_win, y_net, ds.timestamps, ds.symbol_ids, cooldown_ms)
        if st["maxSymbolShare"] > 0.45:
            continue
        kept_idx = st["keptIndices"]
        if any(jaccard_overlap(kept_idx, km) > 0.55 for km in kept_masks):
            continue

        p_val, base_net = circular_shift_permutation_p(
            mask, eligible, y_win, y_net, ds.timestamps, ds.symbol_ids, cooldown_ms, n_perm=120
        )
        if p_val > 0.05:
            continue

        kept_masks.append(kept_idx)
        base_rules: list[dict[str, Any]] = [{"field": "rank", "op": "<=", "value": 10}]
        if side == "SHORT":
            base_rules.append({"field": "highChange24h", "op": ">=", "value": 20})
        else:
            base_rules.append({"field": "dayChange", "op": ">=", "value": 10})
        for a in rule_atoms:
            base_rules.append(a.to_rule())

        tag = "_".join(a.field.replace(".", "") for a in rule_atoms[:2])
        results.append({
            "origin": "discovered_rule",
            "templateId": tpl["id"],
            "side": side,
            "regimeTag": f"rule_{tag}",
            "label": f"发现规则({side}): " + " & ".join(f"{a.field}{a.op}{a.threshold}" for a in rule_atoms),
            "entry": {"all": base_rules},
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
                "trades": st["trades"],
                "wins": st["wins"],
                "winRate": round(st["winRate"], 2),
                "wilsonLow": round(st["wilsonLow"], 2),
                "profitFactor": round(st["profitFactor"], 3),
                "netPercent": round(st["netPercent"], 2),
                "avgNetPercent": round(st["avgNetPercent"], 3),
                "uniqueSymbols": st["uniqueSymbols"],
                "uniqueDays": st["uniqueDays"],
                "permPValue": round(p_val, 4),
                "baselineAvgNet": round(base_net, 3),
            },
            "triggerIndices": kept_idx.tolist(),
        })
    return results

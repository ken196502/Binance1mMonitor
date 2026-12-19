"""Shared data loading, cooldown deduplication, Walk-Forward splitting, and permutation testing."""
from __future__ import annotations

import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np


@dataclass
class DiscoveryDataset:
    X: np.ndarray            # (N, F) float32
    y_win: np.ndarray        # (N, T) uint8
    y_net: np.ndarray        # (N, T) float32
    timestamps: np.ndarray   # (N,) int64 (ms)
    symbol_ids: np.ndarray   # (N,) int32
    big_bull: np.ndarray     # (N,) uint8
    meta: dict[str, Any]

    @property
    def feature_fields(self) -> list[str]:
        return self.meta["featureFields"]

    @property
    def templates(self) -> list[dict[str, Any]]:
        return self.meta["templates"]


def load_dataset(data_dir: str | Path) -> DiscoveryDataset:
    root = Path(data_dir)
    meta = json.loads((root / "meta.json").read_text(encoding="utf-8"))
    n = int(meta["nSamples"])
    f = int(meta["nFeatures"])
    t = int(meta["nTemplates"])
    X = np.fromfile(root / "features.f32", dtype=np.float32).reshape(n, f)
    y_win = np.fromfile(root / "labels_win.u8", dtype=np.uint8).reshape(n, t)
    y_net = np.fromfile(root / "labels_net.f32", dtype=np.float32).reshape(n, t)
    timestamps = np.fromfile(root / "timestamps.i64", dtype=np.int64)
    symbol_ids = np.fromfile(root / "symbol_ids.i32", dtype=np.int32)
    big_bull = np.fromfile(root / "big_bull.u8", dtype=np.uint8)
    return DiscoveryDataset(X=X, y_win=y_win, y_net=y_net, timestamps=timestamps,
                            symbol_ids=symbol_ids, big_bull=big_bull, meta=meta)


def wilson_low(wins: int, n: int, z: float = 1.96) -> float:
    if n <= 0:
        return 0.0
    p = wins / n
    z2 = z * z
    denom = 1.0 + z2 / n
    center = p + z2 / (2.0 * n)
    margin = z * math.sqrt(p * (1.0 - p) / n + z2 / (4.0 * n * n))
    return max(0.0, (center - margin) / denom * 100.0)


def dedupe_by_cooldown(
    indices: np.ndarray,
    timestamps: np.ndarray,
    symbol_ids: np.ndarray,
    cooldown_ms: int,
) -> np.ndarray:
    """Keep at most one trigger per symbol within cooldown_ms (timestamps assumed non-decreasing)."""
    if len(indices) == 0:
        return indices
    last_seen: dict[int, int] = {}
    kept: list[int] = []
    for idx in indices:
        sym = int(symbol_ids[idx])
        ts = int(timestamps[idx])
        prev = last_seen.get(sym, -10**18)
        if ts - prev >= cooldown_ms:
            last_seen[sym] = ts
            kept.append(int(idx))
    return np.array(kept, dtype=np.int64)


def eval_indices(
    indices: np.ndarray,
    y_win: np.ndarray,
    y_net: np.ndarray,
    timestamps: np.ndarray,
    symbol_ids: np.ndarray,
    cooldown_ms: int,
) -> dict[str, Any]:
    kept = dedupe_by_cooldown(indices, timestamps, symbol_ids, cooldown_ms)
    n = int(len(kept))
    if n == 0:
        return {
            "trades": 0, "wins": 0, "winRate": 0.0, "wilsonLow": 0.0,
            "profitFactor": 0.0, "netPercent": 0.0, "avgNetPercent": 0.0,
            "uniqueSymbols": 0, "uniqueDays": 0, "maxSymbolShare": 1.0,
            "keptIndices": kept,
        }
    wins_arr = y_win[kept]
    nets = y_net[kept].astype(np.float64)
    wins = int(wins_arr.sum())
    gp = float(np.maximum(0.0, nets).sum())
    gl = float(np.maximum(0.0, -nets).sum())
    pf = gp / gl if gl > 1e-9 else (10.0 if gp > 0 else 0.0)
    net_sum = float(nets.sum())
    syms = symbol_ids[kept]
    uniq_syms, sym_counts = np.unique(syms, return_counts=True)
    days = (timestamps[kept] // 86_400_000)
    uniq_days = int(len(np.unique(days)))
    return {
        "trades": n,
        "wins": wins,
        "winRate": wins / n * 100.0,
        "wilsonLow": wilson_low(wins, n),
        "profitFactor": pf,
        "netPercent": net_sum,
        "avgNetPercent": net_sum / n,
        "uniqueSymbols": int(len(uniq_syms)),
        "uniqueDays": uniq_days,
        "maxSymbolShare": float(sym_counts.max() / n),
        "keptIndices": kept,
    }


def make_purged_folds(
    timestamps: np.ndarray,
    embargo_ms: int = 60 * 60_000,
    min_folds: int = 3,
    max_folds: int = 8,
) -> list[tuple[np.ndarray, np.ndarray]]:
    """Create time-ordered purged Walk-Forward folds with embargo gaps."""
    if len(timestamps) == 0:
        return []
    t_min = int(timestamps[0])
    t_max = int(timestamps[-1])
    span_hours = max(1.0, (t_max - t_min) / 3_600_000.0)
    # Roughly 1 validation fold per 18~24h, clamped to [min_folds, max_folds]
    n_folds = max(min_folds, min(max_folds, int(round(span_hours / 18.0))))
    edges = np.linspace(t_min, t_max + 1, n_folds + 1, dtype=np.int64)
    folds: list[tuple[np.ndarray, np.ndarray]] = []
    for k in range(n_folds):
        val_start, val_end = int(edges[k]), int(edges[k + 1])
        val_mask = (timestamps >= val_start) & (timestamps < val_end)
        # Purged CV: exclude embargo around validation boundaries
        train_mask = (timestamps < val_start - embargo_ms) | (timestamps >= val_end + embargo_ms)
        if val_mask.sum() >= 50 and train_mask.sum() >= 200:
            folds.append((np.where(train_mask)[0], np.where(val_mask)[0]))
    return folds


def circular_shift_permutation_p(
    signal_mask: np.ndarray,
    eligible_mask: np.ndarray,
    y_win: np.ndarray,
    y_net: np.ndarray,
    timestamps: np.ndarray,
    symbol_ids: np.ndarray,
    cooldown_ms: int,
    n_perm: int = 150,
    seed: int = 42,
) -> tuple[float, float]:
    """
    Circularly shift the signal mask over eligible rows to preserve autocorrelation
    while destroying alignment with future returns. Returns (p_value, baseline_avg_net).
    """
    elig_idx = np.where(eligible_mask)[0]
    m = len(elig_idx)
    if m < 200:
        return 1.0, 0.0
    sig_in_elig = signal_mask[elig_idx]
    obs_indices = elig_idx[sig_in_elig]
    obs = eval_indices(obs_indices, y_win, y_net, timestamps, symbol_ids, cooldown_ms)
    if obs["trades"] < 5:
        return 1.0, 0.0
    obs_score = obs["avgNetPercent"] * math.sqrt(obs["trades"])

    rng = np.random.default_rng(seed)
    # Avoid trivial small shifts (< 5% of dataset)
    min_shift = max(50, m // 20)
    shifts = rng.integers(min_shift, m - min_shift, size=n_perm)
    exceed = 0
    perm_nets: list[float] = []
    for s in shifts:
        shifted = np.roll(sig_in_elig, int(s))
        p_idx = elig_idx[shifted]
        pm = eval_indices(p_idx, y_win, y_net, timestamps, symbol_ids, cooldown_ms)
        perm_nets.append(pm["avgNetPercent"])
        p_score = pm["avgNetPercent"] * math.sqrt(pm["trades"]) if pm["trades"] > 0 else -1e9
        if p_score >= obs_score:
            exceed += 1
    p_val = (exceed + 1) / (n_perm + 1)
    return float(p_val), float(np.mean(perm_nets)) if perm_nets else 0.0


def jaccard_overlap(idx_a: np.ndarray, idx_b: np.ndarray) -> float:
    if len(idx_a) == 0 and len(idx_b) == 0:
        return 1.0
    set_a = set(idx_a.tolist())
    set_b = set(idx_b.tolist())
    union = len(set_a | set_b)
    return len(set_a & set_b) / union if union > 0 else 0.0

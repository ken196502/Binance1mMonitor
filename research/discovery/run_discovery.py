"""Run both discovery engines (rules + models), deduplicate for diversity, and emit candidates.json."""
from __future__ import annotations

import argparse
import json
import time
from pathlib import Path
from typing import Any

import numpy as np

from common import jaccard_overlap, load_dataset
from mine_models import mine_models_for_template
from mine_rules import mine_rules_for_template


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--data-dir", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--max-per-side", type=int, default=12)
    args = parser.parse_args()

    t0 = time.time()
    ds = load_dataset(args.data_dir)
    print(f"[discovery] Loaded {ds.X.shape[0]} samples x {ds.X.shape[1]} features x {len(ds.templates)} templates")

    all_candidates: list[dict[str, Any]] = []
    for ti, tpl in enumerate(ds.templates):
        print(f"[discovery] Mining template {tpl['id']} ({tpl['side']})...")
        rules = mine_rules_for_template(ds, ti)
        models = mine_models_for_template(ds, ti)
        print(f"  -> rules passed: {len(rules)}, models passed: {len(models)}")
        all_candidates.extend(rules)
        all_candidates.extend(models)

    # Diversify per side: rank by WilsonLow + avgNetPercent*4, filter out Jaccard > 0.55
    selected: list[dict[str, Any]] = []
    for side in ("SHORT", "LONG"):
        side_cands = [c for c in all_candidates if c["side"] == side]
        side_cands.sort(
            key=lambda c: c["offlineStats"]["wilsonLow"] + c["offlineStats"]["avgNetPercent"] * 4.0,
            reverse=True,
        )
        kept_side: list[dict[str, Any]] = []
        for c in side_cands:
            if len(kept_side) >= args.max_per_side:
                break
            idx_c = np.array(c["triggerIndices"], dtype=np.int64)
            if all(jaccard_overlap(idx_c, np.array(k["triggerIndices"], dtype=np.int64)) < 0.55 for k in kept_side):
                kept_side.append(c)
        for rank, c in enumerate(kept_side, 1):
            c["id"] = f"disc_{side.lower()}_{c['origin'].split('_')[1]}_{rank:02d}_{c['templateId'].lower()}"
            # Drop heavy triggerIndices before persisting JSON
            c.pop("triggerIndices", None)
            selected.append(c)

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "version": 1,
        "generatedAt": int(time.time() * 1000),
        "sourceDesc": ds.meta["sourceDesc"],
        "datasetHash": ds.meta["datasetHash"],
        "elapsedSec": round(time.time() - t0, 2),
        "candidates": selected,
    }
    out_path.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"[discovery] Done in {payload['elapsedSec']}s! Selected {len(selected)} diverse candidates -> {out_path}")


if __name__ == "__main__":
    main()

"""Train the amount reader on generated amounts; report accuracy on real crops.

    python -m training.train --data data/training/synth_200k.npz --out data/training/runs/base
           [--real data/training/real/shot1 data/training/real/shot2] [--epochs 12]
           [--init previous.pt] [--finetune-real DIR ...]

Real crops are only measured, never trained on, unless given with --finetune-real.
The score that matters is "value right": the reading, turned into cedis by the app's
own rules (system_a.amounts.parse_amount), equals the true amount.
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import random
import sys
import time
from pathlib import Path

import cv2
import numpy as np
import torch
from torch import nn

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from system_a.amounts import parse_amount  # noqa: E402
from training.model import AmountReader, greedy_decode  # noqa: E402
from training.synth import ALPHABET, H, MAX_W, to_input  # noqa: E402


def encode(label: str) -> list[int]:
    return [ALPHABET.index(c) + 1 for c in label]


def to_tensor(x: np.ndarray) -> torch.Tensor:
    return (torch.from_numpy(x).float().unsqueeze(1) / 127.5) - 1.0


def load_real(dirs: list[Path]) -> tuple[np.ndarray, list[int], list[str]]:
    xs, vals, ocr = [], [], []
    for d in dirs:
        for r in csv.DictReader((d / "labels.csv").open(encoding="utf-8")):
            img = cv2.imread(str(d / r["file"]))
            if img is None:
                continue
            xs.append(to_input(img))
            vals.append(int(r["value"]))
            ocr.append(r["ocr_text"])
    return np.stack(xs) if xs else np.zeros((0, H, MAX_W), np.uint8), vals, ocr


def value_of(text: str) -> int | None:
    r = parse_amount(text)
    return r.best.value if r.best else None


@torch.no_grad()
def predict(model: nn.Module, x: np.ndarray, bs: int = 256) -> list[tuple[str, float]]:
    model.eval()
    out = []
    for i in range(0, len(x), bs):
        out += greedy_decode(model(to_tensor(x[i:i + bs])))
    return out


def real_report(model, rx, rvals, rocr) -> dict:
    preds = predict(model, rx)
    ours = sum(value_of(t) == v for (t, _), v in zip(preds, rvals))
    theirs = sum(value_of(o) == v for o, v in zip(rocr, rvals))
    return {"n": len(rvals), "value_right": ours, "general_reader_right": theirs,
            "examples": [(t, v) for (t, _), v in zip(preds[:12], rvals[:12])]}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--real", type=Path, nargs="*", default=[])
    ap.add_argument("--finetune-real", type=Path, nargs="*", default=[])
    ap.add_argument("--epochs", type=int, default=12)
    ap.add_argument("--bs", type=int, default=128)
    ap.add_argument("--lr", type=float, default=2e-3)
    ap.add_argument("--init", type=Path)
    ap.add_argument("--threads", type=int, default=4)
    a = ap.parse_args()
    torch.set_num_threads(a.threads)
    torch.manual_seed(0)
    random.seed(0)
    a.out.mkdir(parents=True, exist_ok=True)

    d = np.load(a.data)
    x, y = d["x"], [str(s) for s in d["y"]]
    n_val = min(5000, len(y) // 20)
    vx, vy = x[:n_val], y[:n_val]
    tx, ty = x[n_val:], y[n_val:]
    rx, rvals, rocr = load_real(a.real)
    if a.finetune_real:
        fx, fvals, _ = load_real(a.finetune_real)
        # real crops carry only the value: train on its usual written form "N.00"
        tx = np.concatenate([tx] + [fx] * 30)
        ty = ty + [f"{v}.00" for v in fvals] * 30
    print(f"train {len(ty)}  synthetic val {len(vy)}  real {len(rvals)}", flush=True)

    model = AmountReader()
    if a.init:
        model.load_state_dict(torch.load(a.init, map_location="cpu"))
    print("weights:", sum(p.numel() for p in model.parameters()), flush=True)
    opt = torch.optim.AdamW(model.parameters(), lr=a.lr, weight_decay=1e-4)
    steps = a.epochs * math.ceil(len(ty) / a.bs)
    sched = torch.optim.lr_scheduler.OneCycleLR(opt, max_lr=a.lr, total_steps=steps, pct_start=0.15)
    ctc = nn.CTCLoss(blank=0, zero_infinity=True)
    T = MAX_W // 4
    best = -1.0
    history = []
    for ep in range(a.epochs):
        model.train()
        order = np.random.permutation(len(ty))
        t0, tot, nb = time.time(), 0.0, 0
        for i in range(0, len(order), a.bs):
            idx = order[i:i + a.bs]
            xb = x_aug(tx[idx])
            labels = [encode(ty[j]) for j in idx]
            targets = torch.tensor([c for l in labels for c in l], dtype=torch.long)
            tlens = torch.tensor([len(l) for l in labels], dtype=torch.long)
            logp = model(to_tensor(xb)).transpose(0, 1)          # T x N x C
            loss = ctc(logp, targets, torch.full((len(idx),), T, dtype=torch.long), tlens)
            opt.zero_grad()
            loss.backward()
            nn.utils.clip_grad_norm_(model.parameters(), 5.0)
            opt.step()
            sched.step()
            tot += loss.item()
            nb += 1
        preds = predict(model, vx)
        exact = sum(p == t for (p, _), t in zip(preds, vy)) / len(vy)
        rep = real_report(model, rx, rvals, rocr) if rvals else {}
        line = {"epoch": ep + 1, "loss": round(tot / nb, 4), "synthetic_exact": round(exact, 4),
                "real_value_right": rep.get("value_right"), "real_n": rep.get("n"),
                "general_reader_right": rep.get("general_reader_right"), "minutes": round((time.time() - t0) / 60, 1)}
        history.append(line)
        print(json.dumps(line), flush=True)
        if exact > best:                                  # chosen on generated data only
            best = exact
            torch.save(model.state_dict(), a.out / "best.pt")
    torch.save(model.state_dict(), a.out / "last.pt")
    (a.out / "history.json").write_text(json.dumps(history, indent=1))
    if rvals:
        model.load_state_dict(torch.load(a.out / "best.pt"))
        rep = real_report(model, rx, rvals, rocr)
        print("real crops with best model:", json.dumps(rep), flush=True)


def x_aug(xb: np.ndarray) -> np.ndarray:
    """Light extra variety at train time: contrast, brightness, small shifts."""
    out = xb.astype(np.float32)
    n = len(out)
    c = np.random.uniform(0.6, 1.3, (n, 1, 1))
    b = np.random.uniform(-30, 30, (n, 1, 1))
    m = out.mean(axis=(1, 2), keepdims=True)
    out = (out - m) * c + m + b
    if random.random() < 0.5:
        out = np.roll(out, random.randint(-2, 2), axis=1)
    return np.clip(out, 0, 255).astype(np.uint8)


if __name__ == "__main__":
    main()

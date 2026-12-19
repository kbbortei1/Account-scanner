"""Turn a trained amount reader (best.pt) into an ONNX file the app can run.

    python -m training.export_onnx data/training/runs/base1/best.pt web/models/amount.onnx

Checks that ONNX and PyTorch give the same answer before finishing.
"""
from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np
import torch

from .model import AmountReader
from .synth import H, MAX_W


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("ckpt", type=Path)
    ap.add_argument("out", type=Path)
    a = ap.parse_args()
    m = AmountReader()
    sd = torch.load(a.ckpt, map_location="cpu")
    m.load_state_dict(sd.get("model", sd))
    m.eval()
    x = torch.randn(3, 1, H, MAX_W)
    a.out.parent.mkdir(parents=True, exist_ok=True)
    torch.onnx.export(m, x, str(a.out), input_names=["x"], output_names=["logp"],
                      dynamic_axes={"x": {0: "n"}, "logp": {0: "n"}}, opset_version=17, dynamo=False)
    import onnxruntime as ort
    s = ort.InferenceSession(str(a.out), providers=["CPUExecutionProvider"])
    got = s.run(None, {"x": x.numpy()})[0]
    with torch.no_grad():
        want = m(x).numpy()
    err = float(np.abs(got - want).max())
    print(f"{a.out}  {a.out.stat().st_size/1e6:.2f} MB  max difference {err:.2e}")
    assert err < 1e-3


if __name__ == "__main__":
    main()

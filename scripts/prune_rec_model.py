"""Shrink the recognition model to the characters a sales book uses.

PP-OCRv6's recogniser scores 18,710 characters (mostly Chinese) at every step. A
sales book needs digits, English letters and a little punctuation, so we keep
only those columns of the final layer. In the browser this makes reading much
faster, and the model can no longer answer with a Chinese character.

    python scripts/prune_rec_model.py SRC.onnx OUT.onnx OUT_keys.json
"""
from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

import numpy as np

KEEP = [chr(c) for c in range(0x21, 0x7F)] + ["×", "·", "—", "–"]
FINAL_W, FINAL_B = "linear_8.w_0", "linear_8.b_0"


def load_model_proto():
    try:
        from onnx import onnx_ml_pb2  # type: ignore
        return onnx_ml_pb2.ModelProto
    except Exception:
        spec_path = None
        for p in sys.path:
            cand = Path(p) / "onnx" / "onnx_ml_pb2.py"
            if cand.exists():
                spec_path = cand
                break
        if spec_path is None:
            raise SystemExit("needs the onnx package (pip install onnx)")
        spec = importlib.util.spec_from_file_location("onnx_ml_pb2", spec_path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod.ModelProto


def main() -> None:
    src, out, keys_out = map(Path, sys.argv[1:4])
    ModelProto = load_model_proto()
    m = ModelProto()
    m.ParseFromString(src.read_bytes())

    meta = {p.key: p for p in m.metadata_props}
    chars = meta["character"].value.splitlines()
    full = ["blank"] + chars + [" "]               # model output order (as RapidOCR builds it)
    keep_idx = [0] + [i for i, c in enumerate(full) if c in KEEP] + [len(full) - 1]

    inits = {i.name: i for i in m.graph.initializer}
    w, b = inits[FINAL_W], inits[FINAL_B]
    W = np.frombuffer(w.raw_data, dtype=np.float32).reshape(tuple(w.dims))
    B = np.frombuffer(b.raw_data, dtype=np.float32).reshape(tuple(b.dims))
    assert W.shape[1] == len(full) == B.shape[0], (W.shape, len(full))
    W2, B2 = np.ascontiguousarray(W[:, keep_idx]), np.ascontiguousarray(B[keep_idx])
    w.raw_data, b.raw_data = W2.tobytes(), B2.tobytes()
    w.dims[1] = len(keep_idx)
    b.dims[0] = len(keep_idx)

    kept = [full[i] for i in keep_idx]
    meta["character"].value = "\n".join(kept[1:-1])   # RapidOCR adds blank + space itself
    for o in list(m.graph.output) + list(m.graph.value_info):   # last dim is now smaller
        dims = o.type.tensor_type.shape.dim
        if dims and dims[-1].dim_value == len(full):
            dims[-1].ClearField("dim_param")
            dims[-1].dim_value = len(keep_idx)
    out.write_bytes(m.SerializeToString())
    keys_out.write_text(json.dumps(kept, ensure_ascii=False), encoding="utf-8")
    print(f"kept {len(keep_idx)} of {len(full)} classes; {src.stat().st_size/1e6:.1f} MB -> {out.stat().st_size/1e6:.1f} MB")


if __name__ == "__main__":
    main()

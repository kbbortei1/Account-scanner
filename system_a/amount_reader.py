"""Second reading of amounts with our own amount reader (training/), if its model is present.

The general text reader sometimes misreads handwritten money (a hooked 7 as 1,
an open 4 as 11). The amount reader was trained only on handwritten amounts, so
it is used as a second opinion: two readers that agree are trusted, two that
differ are shown to the user.

Model file, first found wins:
  data/models/amount_personal.onnx   (trained on your own pages; private, never published)
  web/models/amount-N.onnx           (general model, trained on generated handwriting; same file the phone app uses)
"""
from __future__ import annotations

from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
ALPHABET = "0123456789.-"
H, MAX_W = 32, 192
MODEL_PATHS = [ROOT / "data" / "models" / "amount_personal.onnx", ROOT / "web" / "models" / "amount-1.onnx"]


def straighten(img: np.ndarray, quad, pad: float = 0.12) -> np.ndarray:
    """Cut a (possibly tilted) box out of the photo and make it level, a little bigger."""
    q = np.array(quad, dtype=np.float32)
    w = int(max(np.linalg.norm(q[0] - q[1]), np.linalg.norm(q[3] - q[2])))
    h = int(max(np.linalg.norm(q[0] - q[3]), np.linalg.norm(q[1] - q[2])))
    w, h = max(w, 2), max(h, 2)
    p = pad * h
    dst = np.array([[p, p], [p + w, p], [p + w, p + h], [p, p + h]], dtype=np.float32)
    m = cv2.getPerspectiveTransform(q, dst)
    return cv2.warpPerspective(img, m, (int(w + 2 * p), int(h + 2 * p)), flags=cv2.INTER_CUBIC,
                               borderMode=cv2.BORDER_REPLICATE)


def to_input(img: np.ndarray) -> np.ndarray:
    """Any crop -> grey H x MAX_W uint8, height-normalised and right-padded (same as training)."""
    g = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY) if img.ndim == 3 else img
    h, w = g.shape
    nw = max(1, min(MAX_W, int(round(w * H / h))))
    g = cv2.resize(g, (nw, H), interpolation=cv2.INTER_AREA if h > H else cv2.INTER_CUBIC)
    out = np.full((H, MAX_W), int(np.median(g[:, -3:])) if nw > 3 else 255, np.uint8)
    out[:, :nw] = g
    return out


def amount_input(grey: np.ndarray, quad) -> np.ndarray:
    """The reader's input for one amount, made exactly as the phone app makes it
    (web/ocr.js fillAmountInput): the amount straightened with a 12% margin, each of the
    32 x N output pixels the average of k x k bilinear samples, right-padded to 192.
    grey: the photo as float32 grey (0.299 R + 0.587 G + 0.114 B)."""
    q = np.array(quad, dtype=np.float64)
    qw = max(int(max(np.linalg.norm(q[0] - q[1]), np.linalg.norm(q[3] - q[2]))), 2)
    qh = max(int(max(np.linalg.norm(q[0] - q[3]), np.linalg.norm(q[1] - q[2]))), 2)
    p = 0.12 * qh
    cw, ch = int(qw + 2 * p), int(qh + 2 * p)
    rect = np.array([[p, p], [p + qw, p], [p + qw, p + qh], [p, p + qh]], np.float32)
    m = cv2.getPerspectiveTransform(rect, q.astype(np.float32)).astype(np.float64)   # crop -> photo
    nw = max(1, min(MAX_W, round(cw * H / ch)))
    sx, sy = cw / nw, ch / H
    kx, ky = max(1, int(np.ceil(sx))), max(1, int(np.ceil(sy)))
    u = np.clip((np.arange(nw)[:, None] + (np.arange(kx)[None, :] + 0.5) / kx) * sx - 0.5, 0, cw - 1).ravel()
    v = np.clip((np.arange(H)[:, None] + (np.arange(ky)[None, :] + 0.5) / ky) * sy - 0.5, 0, ch - 1).ravel()
    U, V = np.meshgrid(u, v)                                  # (H*ky) x (nw*kx) sample positions
    den = m[2, 0] * U + m[2, 1] * V + 1
    X = np.clip((m[0, 0] * U + m[0, 1] * V + m[0, 2]) / den, 0, grey.shape[1] - 1)
    Y = np.clip((m[1, 0] * U + m[1, 1] * V + m[1, 2]) / den, 0, grey.shape[0] - 1)
    x0, y0 = np.floor(X).astype(int), np.floor(Y).astype(int)
    x1, y1 = np.minimum(x0 + 1, grey.shape[1] - 1), np.minimum(y0 + 1, grey.shape[0] - 1)
    fx, fy = X - x0, Y - y0
    top = grey[y0, x0] * (1 - fx) + grey[y0, x1] * fx
    bot = grey[y1, x0] * (1 - fx) + grey[y1, x1] * fx
    s = (top * (1 - fy) + bot * fy).reshape(H, ky, nw, kx).mean(axis=(1, 3))
    g = np.floor(s + 0.5)                                     # Math.round
    fill = float(int(np.median(g[:, -3:]))) if nw > 3 else 255.0
    out = np.full((H, MAX_W), fill, np.float32)
    out[:, :nw] = g
    return out


def decode(logp: np.ndarray) -> list[tuple[str, float]]:
    """Best path through the CTC output: (text, confidence of the least sure kept character)."""
    out = []
    for seq in logp:
        best = seq.argmax(-1)
        probs = np.exp(seq.max(-1))
        text, conf, prev = [], [], 0
        for k, p in zip(best.tolist(), probs.tolist()):
            if k != 0 and k != prev:
                text.append(ALPHABET[k - 1])
                conf.append(p)
            prev = k
        out.append(("".join(text), float(min(conf)) if conf else 0.0))
    return out


class AmountReader:
    def __init__(self, path: Path | None = None) -> None:
        import onnxruntime as ort
        path = path or next((p for p in MODEL_PATHS if p.exists()), None)
        if path is None:
            raise FileNotFoundError("no amount reader model")
        self.path = path
        self.session = ort.InferenceSession(str(path), providers=["CPUExecutionProvider"])

    def read(self, img: np.ndarray, quads: list) -> list[tuple[str, float]]:
        if not quads:
            return []
        b, g, r = (img[..., i].astype(np.float32) for i in range(3))
        grey = 0.299 * r + 0.587 * g + 0.114 * b
        x = np.stack([amount_input(grey, q) for q in quads])[:, None] / 127.5 - 1.0
        out = []
        for i in range(0, len(x), 16):
            out += decode(self.session.run(None, {"x": x[i:i + 16].astype(np.float32)})[0])
        return out


_reader: AmountReader | None | bool = None


def get_reader() -> AmountReader | None:
    """The shared reader, or None when no model file is present (the app then works as before)."""
    global _reader
    if _reader is None:
        try:
            _reader = AmountReader()
        except Exception:
            _reader = False
    return _reader or None

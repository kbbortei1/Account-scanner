"""Text detection + recognition (RapidOCR with PP-OCR ONNX models, CPU only)."""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from functools import lru_cache

import numpy as np


@dataclass
class Token:
    """One line-fragment of text found on the page."""
    text: str
    score: float
    quad: list[list[float]]  # 4 corner points (x, y), clockwise from top-left
    alt: str | None = field(default=None, compare=False)   # the text read a second time (a slightly larger crop)

    @property
    def x0(self) -> float: return min(p[0] for p in self.quad)
    @property
    def x1(self) -> float: return max(p[0] for p in self.quad)
    @property
    def y0(self) -> float: return min(p[1] for p in self.quad)
    @property
    def y1(self) -> float: return max(p[1] for p in self.quad)
    @property
    def cx(self) -> float: return sum(p[0] for p in self.quad) / 4
    @property
    def cy(self) -> float: return sum(p[1] for p in self.quad) / 4

    @property
    def height(self) -> float:
        (a, b, c, d) = self.quad
        return (math.dist(a, d) + math.dist(b, c)) / 2

    @property
    def width(self) -> float:
        (a, b, c, d) = self.quad
        return (math.dist(a, b) + math.dist(d, c)) / 2

    @property
    def angle(self) -> float:
        """Slope angle (radians) of the text baseline."""
        (a, b, c, d) = self.quad
        return math.atan2(((b[1] - a[1]) + (c[1] - d[1])) / 2, ((b[0] - a[0]) + (c[0] - d[0])) / 2)

    def to_dict(self) -> dict:
        d = {"text": self.text, "score": round(self.score, 3), "quad": [[round(x, 1), round(y, 1)] for x, y in self.quad]}
        if self.alt is not None:
            d["alt"] = self.alt
        return d

    @classmethod
    def from_dict(cls, d: dict) -> "Token":
        return cls(d["text"], d["score"], d["quad"], d.get("alt"))


@lru_cache(maxsize=1)
def _engine():
    from rapidocr import RapidOCR
    # Text-line orientation classifier off: pages are upright, and it flips
    # handwritten amounts like "10.00" into "00.01".
    # Lower detection thresholds: faint ballpoint lines (e.g. the first lines of a
    # page) are otherwise missed entirely.
    return RapidOCR(params={
        "Global.use_cls": False,
        "Global.log_level": "warning",
        "Det.box_thresh": 0.3,
        "Det.thresh": 0.2,
    })


def read_tokens(img_bgr: np.ndarray) -> list[Token]:
    out = _engine()(img_bgr)
    if out.boxes is None:
        return []
    return [
        Token(str(t), float(s), [[float(x), float(y)] for x, y in box])
        for box, t, s in zip(out.boxes, out.txts, out.scores)
    ]

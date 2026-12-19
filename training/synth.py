"""Generate training images of handwritten money amounts, the way a shop's sales book
writes them: "7·00" with a raised dot, "4800" with no dot, "12-00", "-200", "00" as loops,
on ruled paper, in blue or black ink, with bits of the lines above and below in view.

Each sample is (grey image H=32, label) where the label is what is written, using only
the characters 0-9 . -  (every kind of decimal mark is labelled ".").

    python -m training.synth OUT.npz N [--seed S]
"""
from __future__ import annotations

import argparse
import math
import random
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[1]
ASSETS = ROOT / "data" / "training" / "assets"
H = 32                 # model input height
MAX_W = 192            # model input width (padded)
ALPHABET = "0123456789.-"


# ------------------------------------------------------------------ glyph sources

def load_mnist() -> dict[int, np.ndarray]:
    """MNIST digits by class, as ink masks (0..1, ink = 1)."""
    imgs = np.fromfile(ASSETS / "mnist" / "train-images-idx3-ubyte", dtype=np.uint8, offset=16).reshape(-1, 28, 28)
    labs = np.fromfile(ASSETS / "mnist" / "train-labels-idx1-ubyte", dtype=np.uint8, offset=8)
    return {d: imgs[labs == d] for d in range(10)}


class Glyphs:
    def __init__(self, rng: random.Random):
        self.rng = rng
        self.fonts = sorted(str(p) for p in (ASSETS / "fonts").glob("*.ttf"))
        if not self.fonts:
            raise SystemExit("no fonts: run python scripts/fetch_training_assets.py")
        self.mnist = load_mnist()
        self._font_cache: dict[tuple[str, int], ImageFont.FreeTypeFont] = {}

    def font(self, path: str, size: int) -> ImageFont.FreeTypeFont:
        key = (path, size)
        if key not in self._font_cache:
            self._font_cache[key] = ImageFont.truetype(path, size)
        return self._font_cache[key]

    def from_font(self, ch: str, path: str, size: int) -> np.ndarray:
        f = self.font(path, size)
        x0, y0, x1, y1 = f.getbbox(ch)
        w, h = max(1, x1 - x0 + 4), max(1, size * 2)
        im = Image.new("L", (w, h), 0)
        ImageDraw.Draw(im).text((2 - x0, size // 2), ch, font=f, fill=255)
        a = np.asarray(im, dtype=np.float32) / 255.0
        return a

    def from_mnist(self, d: int, size: int) -> np.ndarray:
        arr = self.mnist[d]
        g = arr[self.rng.randrange(len(arr))].astype(np.float32) / 255.0
        ys, xs = np.nonzero(g > 0.2)
        g = g[ys.min():ys.max() + 1, xs.min():xs.max() + 1]
        h = size
        w = max(2, int(g.shape[1] * h / g.shape[0] * self.rng.uniform(0.8, 1.15)))
        g = cv2.resize(g, (w, h), interpolation=cv2.INTER_AREA)
        # place on a canvas the same height as font glyphs (glyph sits on the baseline)
        canvas = np.zeros((size * 2, w + 4), np.float32)
        top = size // 2 + self.rng.randint(-2, 2)
        canvas[top:top + h, 2:2 + w] = g
        return canvas


def loops_00(rng: random.Random, size: int, thick: int) -> np.ndarray:
    """A hand-drawn "00": two loops, round or squashed, joined or not (like oo / ω / uu)."""
    w = int(size * rng.uniform(1.1, 1.7))
    h = int(size * rng.uniform(0.45, 0.85))
    canvas = np.zeros((size * 2, w + 8), np.uint8)
    base = size // 2 + size - h - rng.randint(0, max(1, size // 6))
    style = rng.choice(["oo", "oo", "w", "u"])
    for k in range(2):
        cx = int(4 + (k + 0.5) * w / 2 + rng.uniform(-2, 2))
        cy = int(base + h / 2)
        ax, ay = int(w / 4 * rng.uniform(0.7, 1.0)), int(h / 2 * rng.uniform(0.8, 1.0))
        if style == "oo":
            cv2.ellipse(canvas, (cx, cy), (max(1, ax), max(1, ay)), rng.uniform(-25, 25), 0, 360, 255, thick, cv2.LINE_AA)
        elif style == "w":
            cv2.ellipse(canvas, (cx, cy), (max(1, ax), max(1, ay)), 0, 0, 180, 255, thick, cv2.LINE_AA)
        else:
            cv2.ellipse(canvas, (cx, cy), (max(1, ax), max(1, ay)), rng.uniform(-15, 15), -10, 200, 255, thick, cv2.LINE_AA)
    return canvas.astype(np.float32) / 255.0


# ------------------------------------------------------------------ what gets written

def random_amount(rng: random.Random) -> tuple[list[tuple[str, str]], str]:
    """Pieces to draw [(kind, text)] and the label."""
    r = rng.random()
    v = rng.randint(1, 20) if r < 0.55 else rng.randint(20, 100) if r < 0.85 else rng.randint(100, 2000)
    digits = str(v)
    f = rng.random()
    if f < 0.07:                                   # "-200": whole cedis after a dash
        return [("dash", "-"), ("digits", digits)], "-" + digits
    if f < 0.12:                                   # a bare number
        return [("digits", digits)], digits
    mark = rng.choices(["dot", "mid", "high", "tick", "dash", "none", "colon"], [3, 4, 2, 5, 1.5, 2.5, 0.5])[0]
    pieces = [("digits", digits)]
    label = digits
    if mark != "none":
        pieces.append((mark, "."))
        label += "."
    cents = "00" if rng.random() < 0.93 else rng.choice(["50", "20", "10"])
    pieces.append(("cents", cents))
    return pieces, label + cents


# ------------------------------------------------------------------ rendering

def ink_strip(rng: random.Random, g: Glyphs, pieces) -> np.ndarray:
    """Draw the pieces left to right into one ink mask (float 0..1)."""
    size = rng.randint(26, 44)
    source = rng.choices(["font", "mnist", "mix"], [5, 3, 2])[0]
    font = rng.choice(g.fonts)
    thick = max(1, int(size / rng.uniform(9, 16)))
    parts: list[tuple[np.ndarray, int]] = []     # (mask, gap before)

    def digit(ch: str) -> np.ndarray:
        use_mnist = source == "mnist" or (source == "mix" and rng.random() < 0.5)
        return g.from_mnist(int(ch), size) if use_mnist else g.from_font(ch, font, size)

    for kind, text in pieces:
        if kind in ("digits",):
            for i, ch in enumerate(text):
                parts.append((digit(ch), rng.randint(-3, 4) if i else rng.randint(0, 6)))
        elif kind == "cents":
            if text == "00" and rng.random() < 0.45:
                parts.append((loops_00(rng, size, thick), rng.randint(0, 6)))
            else:
                for i, ch in enumerate(text):
                    m = digit(ch)
                    if rng.random() < 0.5:   # pesewas often written smaller
                        m = cv2.resize(m, (max(1, int(m.shape[1] * 0.8)), m.shape[0]))
                    parts.append((m, rng.randint(-3, 3) if i else rng.randint(1, 7)))
        else:
            canvas = np.zeros((size * 2, max(6, size // 3)), np.float32)
            cx = canvas.shape[1] // 2
            r = max(1, int(thick * rng.uniform(0.8, 1.5)))
            base = size // 2 + size                  # baseline
            if kind == "dot":
                cv2.circle(canvas, (cx, base - r - rng.randint(0, 2)), r, 1.0, -1, cv2.LINE_AA)
            elif kind == "mid":
                cv2.circle(canvas, (cx, base - size // 2 + rng.randint(-3, 3)), r, 1.0, -1, cv2.LINE_AA)
            elif kind == "high":
                cv2.circle(canvas, (cx, base - int(size * 0.75)), r, 1.0, -1, cv2.LINE_AA)
            elif kind == "colon":
                cv2.circle(canvas, (cx, base - r), r, 1.0, -1, cv2.LINE_AA)
                cv2.circle(canvas, (cx, base - size // 2), r, 1.0, -1, cv2.LINE_AA)
            elif kind == "tick":
                # a short raised stroke, upright or slanted: the mark most often used for the point
                ln = max(3, int(size * rng.uniform(0.12, 0.32)))
                yc = base - int(size * rng.uniform(0.35, 0.8))
                dx = rng.randint(-ln // 2, ln // 2)
                cv2.line(canvas, (cx - dx // 2, yc + ln // 2), (cx + dx // 2, yc - ln // 2), 1.0, thick, cv2.LINE_AA)
            elif kind == "dash":
                y = base - size // 2 + rng.randint(-3, 3)
                cv2.line(canvas, (1, y), (canvas.shape[1] - 2, y + rng.randint(-2, 2)), 1.0, thick, cv2.LINE_AA)
            parts.append((canvas, rng.randint(-1, 3)))
    hgt = max(p.shape[0] for p, _ in parts)
    width = sum(p.shape[1] + gap for p, gap in parts) + 8
    strip = np.zeros((hgt, max(width, 8)), np.float32)
    x = 4
    for p, gap in parts:
        x = max(0, x + gap)
        dy = rng.randint(-2, 2)
        y0 = max(0, min(hgt - p.shape[0], dy))
        w = min(p.shape[1], strip.shape[1] - x)
        if w <= 0:
            break
        strip[y0:y0 + p.shape[0], x:x + w] = np.maximum(strip[y0:y0 + p.shape[0], x:x + w], p[:, :w])
        x += p.shape[1]
    # stroke thickness for MNIST/fonts alike, then trim
    if rng.random() < 0.4:
        k = np.ones((2, 2), np.uint8)
        strip = cv2.dilate(strip, k) if rng.random() < 0.7 else cv2.erode(strip, k)
    ys, xs = np.nonzero(strip > 0.15)
    if len(ys) == 0:
        return strip
    return strip[max(0, ys.min() - 2):ys.max() + 3, max(0, xs.min() - 2):xs.max() + 3]


def paper(rng: random.Random, h: int, w: int) -> np.ndarray:
    base = np.array([rng.uniform(140, 200) if rng.random() < 0.7 else rng.uniform(170, 240)] * 3, np.float32) + np.array([rng.uniform(-8, 8), rng.uniform(-8, 8), rng.uniform(-12, 6)])
    img = np.ones((h, w, 3), np.float32) * base
    gx = np.linspace(0, 1, w)[None, :, None] * rng.uniform(-30, 30)
    gy = np.linspace(0, 1, h)[:, None, None] * rng.uniform(-30, 30)
    img += gx + gy + np.random.default_rng(rng.randrange(1 << 30)).normal(0, rng.uniform(1, 6), (h, w, 1))
    return img


def render(rng: random.Random, g: Glyphs, pieces) -> np.ndarray:
    ink = ink_strip(rng, g, pieces)
    if rng.random() < 0.65 and ink.shape[0] >= 24:
        ink = cv2.erode(ink, np.ones((2, 2), np.uint8), iterations=rng.choice([1, 1, 2]))   # thin ballpoint lines
    ih, iw = ink.shape
    pad_y, pad_x = int(ih * rng.uniform(0.15, 0.6)), int(ih * rng.uniform(0.1, 0.5))
    sides = [s for s, p in (("left", 0.5), ("right", 0.25)) if rng.random() < p]
    if sides:
        pad_x = max(pad_x, int(ih * rng.uniform(0.3, 0.6)))
    h, w = ih + 2 * pad_y, iw + 2 * pad_x
    img = paper(rng, h, w)
    for side in sides:
        size = max(8, int(ih * rng.uniform(0.4, 0.6)))
        kind = rng.random()
        if kind < 0.4:
            m = g.from_font(rng.choice(")(]|"), rng.choice(g.fonts), size)
        elif kind < 0.75:
            m = g.from_font(rng.choice("abcdeghkmnorstuwyl"), rng.choice(g.fonts), size)
        else:
            m = np.zeros((size * 2, max(3, size // 4)), np.float32)
            cv2.line(m, (m.shape[1] // 2, int(size * rng.uniform(0.3, 0.8))), (m.shape[1] // 2 + rng.randint(-2, 2), int(size * rng.uniform(1.4, 1.9))), 1.0, max(1, size // 10))
        ys, xs = np.nonzero(m > 0.2)
        if not len(xs):
            continue
        m = m[ys.min():ys.max() + 1, xs.min():xs.max() + 1]
        keep = max(1, int(m.shape[1] * rng.uniform(0.3, 1.0)))       # partly cut off by the crop
        m = m[:, -keep:] if side == "left" else m[:, :keep]
        mh, mw = min(m.shape[0], h), min(m.shape[1], pad_x)
        if mw < 1:
            continue
        m = m[:mh, -mw:] if side == "left" else m[:mh, :mw]
        y0 = rng.randint(max(0, pad_y + ih // 2 - mh), max(0, min(h - mh, pad_y + ih // 2)))
        x0 = rng.randint(0, max(0, pad_x - mw)) if side == "left" else w - pad_x + rng.randint(0, max(0, pad_x - mw))
        color = np.array([rng.uniform(110, 190), rng.uniform(30, 80), rng.uniform(10, 60)], np.float32)
        a = m[:, :, None] * rng.uniform(0.5, 1.0)
        img[y0:y0 + mh, x0:x0 + mw] = img[y0:y0 + mh, x0:x0 + mw] * (1 - a) + color * a
    # ruled lines (blue), maybe a margin line (red/blue) at the side
    if rng.random() < 0.85:
        y = int(pad_y + ih * rng.uniform(0.85, 1.25))
        for yy in (y, y - int(ih * rng.uniform(1.4, 1.9))):
            if 0 <= yy < h:
                cv2.line(img, (0, yy), (w, yy + rng.randint(-3, 3)), (rng.uniform(150, 210), rng.uniform(130, 180), rng.uniform(90, 140)), rng.randint(1, 2), cv2.LINE_AA)
    if rng.random() < 0.3:
        x = rng.choice([rng.randint(0, max(1, pad_x)), w - 1 - rng.randint(0, max(1, pad_x))])
        cv2.line(img, (x, 0), (x + rng.randint(-3, 3), h), (rng.uniform(80, 120), rng.uniform(80, 120), rng.uniform(150, 220)) if rng.random() < 0.5 else (90, 60, 50), rng.randint(1, 3), cv2.LINE_AA)
    # bits of the lines above and below
    for side in ("top", "bottom"):
        if rng.random() < 0.5:
            other, _ = random_amount(rng)
            o = ink_strip(rng, g, other)
            vis = max(1, min(int(o.shape[0] * rng.uniform(0.15, 0.45)), h - 1))
            part = o[-vis:] if side == "top" else o[:vis]
            ox = rng.randint(0, max(0, w - part.shape[1])) if part.shape[1] < w else 0
            pw = min(part.shape[1], w - ox)
            region = (slice(0, vis), slice(ox, ox + pw)) if side == "top" else (slice(h - vis, h), slice(ox, ox + pw))
            color = np.array([rng.uniform(100, 170), rng.uniform(30, 70), rng.uniform(10, 50)], np.float32)
            a = part[:, :pw, None] * rng.uniform(0.6, 1.0)
            img[region] = img[region] * (1 - a) + color * a
    # the amount itself, in blue (BGR) or black ink
    color = np.array([rng.uniform(110, 190), rng.uniform(30, 80), rng.uniform(10, 60)], np.float32) if rng.random() < 0.75 \
        else np.array([rng.uniform(15, 50)] * 3, np.float32)
    a = ink[:, :, None] * (rng.uniform(0.75, 1.0) if rng.random() < 0.5 else rng.uniform(0.45, 0.75))
    img[pad_y:pad_y + ih, pad_x:pad_x + iw] = img[pad_y:pad_y + ih, pad_x:pad_x + iw] * (1 - a) + color * a
    img = np.clip(img, 0, 255).astype(np.uint8)
    # camera: slight tilt/perspective, blur, low resolution, jpeg
    ang = rng.uniform(-4, 4)
    m = cv2.getRotationMatrix2D((w / 2, h / 2), ang, 1.0)
    m[0, 1] += rng.uniform(-0.15, 0.15)       # italic shear
    img = cv2.warpAffine(img, m, (w, h), borderMode=cv2.BORDER_REPLICATE)
    if rng.random() < 0.6:
        img = cv2.GaussianBlur(img, (0, 0), rng.uniform(0.3, 1.4))
    s = rng.uniform(0.35, 1.0)
    small = cv2.resize(img, (max(4, int(w * s)), max(4, int(h * s))), interpolation=cv2.INTER_AREA)
    ok, enc = cv2.imencode(".jpg", small, [cv2.IMWRITE_JPEG_QUALITY, rng.randint(35, 95)])
    img = cv2.imdecode(enc, cv2.IMREAD_COLOR)
    return img


def to_input(img_bgr: np.ndarray) -> np.ndarray:
    """Any crop -> grey H x MAX_W uint8, height-normalised and right-padded (shared with inference)."""
    g = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2GRAY) if img_bgr.ndim == 3 else img_bgr
    h, w = g.shape
    nw = max(1, min(MAX_W, int(round(w * H / h))))
    g = cv2.resize(g, (nw, H), interpolation=cv2.INTER_AREA if h > H else cv2.INTER_CUBIC)
    out = np.full((H, MAX_W), int(np.median(g[:, -3:])) if nw > 3 else 255, np.uint8)
    out[:, :nw] = g
    return out


def sample(rng: random.Random, g: Glyphs) -> tuple[np.ndarray, str]:
    pieces, label = random_amount(rng)
    return to_input(render(rng, g, pieces)), label


def _worker(args):
    seed, n = args
    rng = random.Random(seed)
    g = Glyphs(rng)
    xs = np.zeros((n, H, MAX_W), np.uint8)
    ys = []
    for i in range(n):
        xs[i], lab = sample(rng, g)
        ys.append(lab)
    return xs, ys


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("out", type=Path)
    ap.add_argument("n", type=int)
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--procs", type=int, default=6)
    a = ap.parse_args()
    from multiprocessing import Pool
    chunk = math.ceil(a.n / a.procs)
    with Pool(a.procs) as pool:
        res = pool.map(_worker, [(a.seed * 1000 + i, min(chunk, a.n - i * chunk)) for i in range(a.procs) if a.n - i * chunk > 0])
    xs = np.concatenate([r[0] for r in res])
    ys = [y for r in res for y in r[1]]
    a.out.parent.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(a.out, x=xs, y=np.array(ys))
    print(f"{len(ys)} samples -> {a.out}")


if __name__ == "__main__":
    main()

"""Load a phone photo (fix rotation, read the capture time) and check its quality."""
from __future__ import annotations

import io
from dataclasses import dataclass
from datetime import datetime

import cv2
import numpy as np
from PIL import Image, ImageOps

MAX_SIDE = 3000  # larger photos are scaled down; OCR works at ~2000 px anyway


@dataclass
class Photo:
    bgr: np.ndarray
    taken_at: datetime | None


@dataclass
class Warning_:
    code: str       # blur | dark | glare | small | no_date | facing_page | tilt
    message: str
    severity: str   # info | warn | error

    def to_dict(self) -> dict:
        return {"code": self.code, "message": self.message, "severity": self.severity}


def load_photo(data: bytes) -> Photo:
    try:
        import pillow_heif  # optional: iPhone HEIC photos
        pillow_heif.register_heif_opener()
    except ImportError:
        pass
    im = Image.open(io.BytesIO(data))
    taken = _exif_time(im)
    im = ImageOps.exif_transpose(im).convert("RGB")
    if max(im.size) > MAX_SIDE:
        im.thumbnail((MAX_SIDE, MAX_SIDE), Image.LANCZOS)
    return Photo(cv2.cvtColor(np.asarray(im), cv2.COLOR_RGB2BGR), taken)


def _exif_time(im: Image.Image) -> datetime | None:
    try:
        exif = im.getexif()
        raw = exif.get_ifd(0x8769).get(36867) or exif.get(306)  # DateTimeOriginal / DateTime
        return datetime.strptime(str(raw), "%Y:%m:%d %H:%M:%S") if raw else None
    except Exception:
        return None


def quality_warnings(bgr: np.ndarray) -> list[Warning_]:
    out: list[Warning_] = []
    h, w = bgr.shape[:2]
    if max(h, w) < 1600:
        out.append(Warning_("small", "The photo is small. Use the phone's camera at full resolution.", "warn"))
    gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
    # same measure as the phone's check (app.js): Laplacian variance at 512 px wide.
    # Sharp sample pages score 2000-3000, a visibly blurred copy ~120.
    scale = 512 / w
    small = cv2.resize(gray, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
    sharp = cv2.Laplacian(small.astype("float32"), cv2.CV_32F).var()
    if sharp < 300:
        out.append(Warning_("blur", "The photo looks blurry. Hold the phone still, or wipe the lens.", "warn"))
    mean = float(small.mean())
    if mean < 70:
        out.append(Warning_("dark", "The photo is dark. Move to better light.", "warn"))
    if (small > 250).mean() > 0.08:
        out.append(Warning_("glare", "There is glare on the page. Tilt the phone a little.", "info"))
    return out


def crop(bgr: np.ndarray, bbox: list[int], pad: int = 24, width: int = 640) -> bytes:
    """JPEG of one book line, for the correction screen."""
    x0, y0, x1, y1 = bbox
    h, w = bgr.shape[:2]
    x0, y0 = max(0, x0 - pad), max(0, y0 - pad)
    x1, y1 = min(w, x1 + pad), min(h, y1 + pad)
    part = bgr[y0:y1, x0:x1]
    if part.size == 0:
        part = bgr
    if part.shape[1] > width:
        part = cv2.resize(part, None, fx=width / part.shape[1], fy=width / part.shape[1], interpolation=cv2.INTER_AREA)
    ok, buf = cv2.imencode(".jpg", part, [cv2.IMWRITE_JPEG_QUALITY, 85])
    return buf.tobytes()

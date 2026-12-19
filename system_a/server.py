"""Local web server: the phone opens it over the shop Wi-Fi. Photos and results stay
in the data/ folder on this computer."""
from __future__ import annotations

import csv
import re
import io
import json
import secrets
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

import cv2
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import imaging
from .pipeline import scan_photo
from .pricebook import PriceBook

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "data"
SCANS = DATA / "scans"
STATIC = Path(__file__).parent / "static"
_lock = threading.Lock()
_worker = ThreadPoolExecutor(max_workers=1)  # OCR uses all CPU cores; one page at a time


def access_key() -> str:
    p = DATA / "access_key.txt"
    if not p.exists():
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(secrets.token_urlsafe(12), encoding="utf-8")
    return p.read_text(encoding="utf-8").strip()


def _scan_dir(scan_id: str) -> Path:
    if not scan_id.replace("-", "").isalnum():
        raise HTTPException(404)
    d = SCANS / scan_id
    if not d.exists():
        raise HTTPException(404, "scan not found")
    return d


def _load(scan_id: str) -> dict:
    return json.loads((_scan_dir(scan_id) / "scan.json").read_text(encoding="utf-8"))


def _save(scan: dict) -> None:
    d = SCANS / scan["id"]
    with _lock:
        tmp = d / "scan.json.tmp"
        tmp.write_text(json.dumps(scan, indent=1), encoding="utf-8")
        tmp.replace(d / "scan.json")


def _recount(scan: dict) -> None:
    r = scan["result"]
    live = [e for e in r["entries"] if e["status"] != "excluded" and e["amount"] is not None]
    r["total"] = sum(e["amount"] for e in live)
    r["stats"]["to_check"] = sum(e["status"] == "check" for e in r["entries"])
    r["stats"]["lines"] = len(r["entries"])


def _run(scan_id: str, data: bytes, client_time: datetime | None) -> None:
    scan = _load(scan_id)

    def progress(stage: str, p: float) -> None:
        scan.update(stage=stage, progress=p, status="running")
        _save(scan)

    try:
        book = PriceBook(DATA / "pricebook.json")
        result, bgr, tokens = scan_photo(data, book=book, progress=progress, client_time=client_time)
        cv2.imwrite(str(SCANS / scan_id / "page.jpg"), bgr, [cv2.IMWRITE_JPEG_QUALITY, 90])
        (SCANS / scan_id / "tokens.json").write_text(json.dumps([t.to_dict() for t in tokens]), encoding="utf-8")
        scan["result"] = result.to_dict()
        if not scan["result"]["date"]:
            ref = client_time or datetime.now()
            scan["result"]["date"] = {"value": ref.date().isoformat(), "source": "today", "raw": "", "alternatives": []}
        scan.update(status="done", stage="totals", progress=1.0)
    except Exception as exc:  # report the failure to the phone instead of hanging
        scan.update(status="error", error=f"{type(exc).__name__}: {exc}")
    _save(scan)


app = FastAPI(title="System A", docs_url=None, redoc_url=None)


@app.middleware("http")
async def require_key(request: Request, call_next):
    if request.url.path.startswith("/api/"):
        key = request.headers.get("x-key") or request.query_params.get("k")
        if not key or not secrets.compare_digest(key, access_key()):
            return JSONResponse({"detail": "Open System A from the QR code on the laptop."}, status_code=401)
    return await call_next(request)


@app.get("/", include_in_schema=False)
def index() -> FileResponse:
    return FileResponse(STATIC / "index.html", headers={"Cache-Control": "no-cache"})


@app.get("/connect", include_in_schema=False)
def connect(request: Request) -> HTMLResponse:
    """Shown on the laptop: a QR code the phone scans to open the app with its key."""
    if request.client and request.client.host not in ("127.0.0.1", "::1"):
        raise HTTPException(403, "Open this page on the laptop itself.")
    url = phone_url()
    svg = qr_svg(url)
    return HTMLResponse(f"""<!doctype html><meta charset=utf-8><title>System A: connect a phone</title>
<body style="font:18px system-ui;text-align:center;padding:24px">
<h1>Scan with the phone camera</h1><div style="width:320px;margin:auto">{svg}</div>
<p>Phone and laptop must be on the same Wi-Fi.</p><p style="color:#555">{url}</p></body>""")


@app.post("/api/scans")
async def create_scan(photo: UploadFile = File(...), client_time: str | None = Form(None),
                      day: str | None = Form(None)) -> dict:
    data = await photo.read()
    if len(data) < 10_000:
        raise HTTPException(400, "That file is too small to be a photo.")
    scan_id = datetime.now().strftime("%Y%m%d-%H%M%S-") + uuid.uuid4().hex[:6]
    d = SCANS / scan_id
    d.mkdir(parents=True)
    suffix = Path(photo.filename or "photo.jpg").suffix.lower() or ".jpg"
    (d / f"original{suffix}").write_bytes(data)
    ct = None
    if client_time:
        try:
            ct = datetime.fromisoformat(client_time.replace("Z", "+00:00")).astimezone().replace(tzinfo=None)
        except ValueError:
            pass
    scan = {"id": scan_id, "created": datetime.now().isoformat(timespec="seconds"), "status": "queued",
            "stage": "upload", "progress": 0.0, "day_hint": day, "confirmed": False, "result": None}
    _save(scan)
    _worker.submit(_run, scan_id, data, ct)
    return {"scan_id": scan_id}


@app.get("/api/scans/{scan_id}")
def get_scan(scan_id: str) -> dict:
    return _load(scan_id)


@app.get("/api/scans/{scan_id}/crops/{entry_id}.jpg")
def crop(scan_id: str, entry_id: str) -> Response:
    scan = _load(scan_id)
    entry = next((e for e in scan["result"]["entries"] + scan["result"]["specials"] if e["id"] == entry_id), None)
    if entry is None or not entry.get("bbox"):
        raise HTTPException(404)
    bgr = cv2.imread(str(_scan_dir(scan_id) / "page.jpg"))
    x0, y0, x1, y1 = entry["bbox"]
    # widen to the whole column so name, qty and amount are always in view,
    # even when the amount was not matched to this line
    same_col = [e["bbox"] for e in scan["result"]["entries"] if e.get("bbox") and e["column"] == entry["column"]]
    if same_col:
        x0 = min(x0, sorted(b[0] for b in same_col)[len(same_col) // 10])
        x1 = max(x1, sorted(b[2] for b in same_col)[-1 - len(same_col) // 10])
    return Response(imaging.crop(bgr, [x0, y0, x1, y1], pad=30, width=720), media_type="image/jpeg",
                    headers={"Cache-Control": "max-age=3600"})


@app.get("/api/scans/{scan_id}/page.jpg")
def page(scan_id: str) -> FileResponse:
    return FileResponse(_scan_dir(scan_id) / "page.jpg")


class EntryEdit(BaseModel):
    item: str | None = None
    qty: int | None = None
    amount: int | None = None
    status: str | None = None   # ok | corrected | excluded | check


@app.put("/api/scans/{scan_id}/entries/{entry_id}")
def edit_entry(scan_id: str, entry_id: str, edit: EntryEdit) -> dict:
    scan = _load(scan_id)
    entry = next((e for e in scan["result"]["entries"] if e["id"] == entry_id), None)
    if entry is None:
        raise HTTPException(404)
    for field in ("item", "qty", "amount"):
        v = getattr(edit, field)
        if v is not None:
            entry[field] = v
    if edit.status in ("ok", "corrected", "excluded", "check"):
        entry["status"] = edit.status
    _recount(scan)
    _save(scan)
    return scan


@app.post("/api/scans/{scan_id}/entries")
def add_entry(scan_id: str, edit: EntryEdit) -> dict:
    scan = _load(scan_id)
    n = sum(e["id"].startswith("added") for e in scan["result"]["entries"]) + 1
    scan["result"]["entries"].append({
        "id": f"added{n}", "column": 0, "row": n, "item": edit.item or "?", "qty": edit.qty,
        "raw_amount": None, "amount": edit.amount, "alternatives": [], "status": "added",
        "reasons": ["added by hand"], "confidence": 1.0, "bbox": None, "special": None})
    _recount(scan)
    _save(scan)
    return scan


class DateEdit(BaseModel):
    value: str


@app.put("/api/scans/{scan_id}/date")
def edit_date(scan_id: str, edit: DateEdit) -> dict:
    datetime.strptime(edit.value, "%Y-%m-%d")
    scan = _load(scan_id)
    scan["result"]["date"] = {**(scan["result"]["date"] or {}), "value": edit.value, "source": "user"}
    _save(scan)
    return scan


@app.post("/api/scans/{scan_id}/confirm")
def confirm(scan_id: str) -> dict:
    scan = _load(scan_id)
    book = PriceBook(DATA / "pricebook.json")
    if not scan["confirmed"]:   # learn prices once per page
        for e in scan["result"]["entries"]:
            if e["status"] in ("ok", "corrected", "added") and e["amount"] and e["item"] not in ("", "?"):
                book.add(e["item"], e["amount"] / (e["qty"] or 1))
        book.save()
    scan["confirmed"] = True
    scan["confirmed_at"] = datetime.now().isoformat(timespec="seconds")
    _save(scan)
    return scan


def _day_scans(day: str) -> list[dict]:
    out = []
    for f in sorted(SCANS.glob("*/scan.json")):
        s = json.loads(f.read_text(encoding="utf-8"))
        if s.get("status") == "done" and s["result"]["date"] and s["result"]["date"]["value"] == day:
            out.append(s)
    return out


@app.get("/api/days")
def days(limit: int = 7) -> list[dict]:
    by_day: dict[str, dict] = {}
    for f in sorted(SCANS.glob("*/scan.json")):
        s = json.loads(f.read_text(encoding="utf-8"))
        if s.get("status") != "done" or not s.get("confirmed"):
            continue
        d = s["result"]["date"]["value"]
        rec = by_day.setdefault(d, {"date": d, "total": 0, "pages": 0, "unchecked": 0, "scan_ids": []})
        rec["total"] += s["result"]["total"]
        rec["pages"] += 1
        rec["unchecked"] += s["result"]["stats"].get("to_check", 0)
        rec["scan_ids"].append(s["id"])
    return sorted(by_day.values(), key=lambda r: r["date"], reverse=True)[:limit]


def _csv_cell(v: object) -> object:
    """A cell starting with = + - @ would run as a formula in a spreadsheet: make it plain text."""
    if isinstance(v, str) and re.match(r"^[\s\x00-\x1f]*[=+\-@]", v):
        return "'" + v
    return v


@app.get("/api/days/{day}.csv")
def day_csv(day: str) -> Response:
    scans = _day_scans(day)
    if not scans:
        raise HTTPException(404, "nothing saved for that day")
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["date", "page", "column", "row", "item", "qty", "amount", "status", "ocr_reading", "flag_reason"])
    total = 0
    for page_no, s in enumerate(scans, 1):
        for e in s["result"]["entries"]:
            if e["status"] != "excluded" and e["amount"] is not None:
                total += e["amount"]
            w.writerow([_csv_cell(c) for c in (
                day, page_no, e["column"], e["row"], e["item"], e["qty"] or "",
                "" if e["amount"] is None else f"{e['amount']}.00", e["status"],
                e["raw_amount"] or "", "; ".join(e["reasons"]))])
    w.writerow([day, "", "", "", "TOTAL", "", f"{total}.00", "", "", ""])
    return Response("\ufeff" + buf.getvalue(), media_type="text/csv; charset=utf-8",
                    headers={"Content-Disposition": f'attachment; filename="system-a-{day}.csv"'})


app.mount("/static", StaticFiles(directory=STATIC), name="static")


# ---- helpers for start-up -------------------------------------------------
PORT = 8765


def lan_ip() -> str:
    import socket
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("10.255.255.255", 1))  # no packet is sent; this just picks the Wi-Fi interface
        return s.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        s.close()


def phone_url() -> str:
    return f"http://{lan_ip()}:{PORT}/?k={access_key()}"


def qr_svg(text: str) -> str:
    import qrcode
    import qrcode.image.svg
    img = qrcode.make(text, image_factory=qrcode.image.svg.SvgPathImage, box_size=12)
    return img.to_string(encoding="unicode")

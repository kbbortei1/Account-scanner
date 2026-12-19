# Account Scanner (System A)

Photograph a page of a handwritten sales book with your phone. Account Scanner reads the lines, works out the amounts, and gives you the day's total, ready to check and export.

**Open the app on your phone: https://kbbortei1.github.io/Account-scanner/**

It is built for real shop books: messy handwriting, missing decimal points (`4800` means `48.00`), `00` written as a squiggle, overwritten digits, a tilted photo, and the facing page showing at the edge.

- **Reads on your phone.** The text recognition runs inside the browser. Photos are never uploaded; saved days stay on the phone. No account.
- **Works offline after the first visit.** The reader (about 25 MB) downloads once and is kept on the phone.
- **Speed.** About 10–25 s per page on a laptop browser; phones vary (a recent mid‑range Android: roughly 15–30 s).
- **Never silently guesses money.** Doubtful lines are flagged with the photo of that line and one‑tap choices.

## How it works

1. **Capture.** The phone's own camera app takes a full‑resolution photo. The phone checks sharpness, light and glare before sending it.
2. **Read.** [RapidOCR](https://github.com/RapidAI/RapidOCR) with PP‑OCR ONNX models finds and reads every piece of text.
3. **Lay out.** Pieces are grouped into book lines (`item (qty) amount`) and columns, following the page's tilt. The facing page's edge is ignored.
4. **Interpret amounts.** Each amount gets several candidate readings, each with a reason:
   - a missing decimal point;
   - `w`/`uu` read as `00`;
   - a dash before a number means whole cedis (`- 200`);
   - easily confused digits (1↔7, 5↔6, 3↔8, 4↔9: the "B or 13?" problem).
5. **Use context.** A price book learned from your saved pages breaks ties ("Bigoo Cola (1) is always 4.00") and flags disagreements. It never overrides what is written.
6. **Check and save.** A "To check" list shows each doubtful line with its photo crop. You tap the right value, the total updates, and the day can be downloaded as CSV.

## Two ways to use it

**1. Phone only (recommended).** Open the link above, tap **Scan a page**. Add it to your home screen to use it like an app.

**2. Laptop + phone over Wi‑Fi.** The original Python version, faster on old phones because the laptop does the reading. Python 3.12 is recommended.

```bash
python -m venv .venv
.venv\Scripts\activate            # Windows   (macOS/Linux: source .venv/bin/activate)
pip install -r requirements.txt
python -m system_a
```

A page with a QR code opens on the computer. Scan it with the phone, which must be on the same Wi‑Fi.

- The first time, Windows may ask whether Python may use the network. Allow it on **private** networks.
- The OCR models (about 20 MB) download on the first scan.

## Your data

- **Phone version:** saved days, page photos and the learned price book are kept in the browser's storage on that phone only.
- **Laptop version:** everything is kept in `data/`, which is in `.gitignore`:

- photos and scan results (`data/scans/`)
- the learned price book
- the phone access key

Keep your book photos out of the repository.

## Project layout

- `web/`: the phone app published to GitHub Pages. `ocr.js` runs PP‑OCR in the browser with onnxruntime‑web (WebGPU when available, otherwise WASM); `engine.js` turns the text into book lines and amounts (a line‑for‑line port of the Python rules, checked by `web/test/parity.mjs`).
- `system_a/`: the Python version (laptop server, OCR, rules) and the reference for accuracy tests.
- `scripts/`: accuracy evaluation and the model‑trimming tool.

## Measuring accuracy

```bash
pip install -r requirements-dev.txt
pytest                                     # rule tests
node --test "web/test/*.test.mjs"          # JavaScript rule tests
python scripts/evaluate.py PHOTO TRUTH.csv -v
```

`TRUTH.csv` is a hand‑checked page (`column,row,item,qty,amount`). The script reports how many amounts are read correctly, how many wrong ones were flagged, and **silent errors**: wrong amounts that were not flagged. That last number is the one to drive to zero.

The first real test page has 89 lines. On it, about 83% of amounts are right with no help, 1–2 wrong amounts go unflagged, and the rest are caught for a tap to fix.

## Roadmap

- Re‑read flagged lines with the larger recognition model (slower, more accurate).
- Several photos of one day: detect lines that appear in two photos.
- Item categories (drinks, provisions…) and a weekly trend report.
- Optional live in‑browser camera over local HTTPS (see `docs/UI_RESEARCH.md`).
- Optional AI helper for summaries. It stays off unless you add your own API key.

## License

MIT

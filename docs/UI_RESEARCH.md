# System A: UI research and spec

Status: research spec for the prototype frontend (plain HTML/CSS/JS served by FastAPI on the laptop, opened from the phone over shop Wi‑Fi).
Date: 2026‑12‑19. Target: Android Chrome first, iOS Safari second, on a 360×640 px screen or larger.

---

## 1. Decisions

| # | Decision | Why |
|---|----------|-----|
| D1 | **Primary capture uses the phone's own camera app** through `<input type="file" accept="image/*" capture="environment">` over plain `http://<laptop-ip>:<port>`. | It works on a LAN IP without HTTPS, so there are no certificate warnings. The browser gives us the full‑resolution still (8–50 MP, with native autofocus, HDR and flash). It is supported on Chrome Android, Samsung Internet, Firefox Android and iOS Safari [S1]. It needs no live‑camera code. |
| D2 | **There is always a second button: "Choose a photo already taken"** (`<input type="file" accept="image/*">` with no `capture`). | This covers photos taken earlier, photos sent over WhatsApp, and the case where the camera intent fails. |
| D3 | **The live in‑page camera (getUserMedia) is an optional enhancement.** It is switched on only when `window.isSecureContext` is true. | getUserMedia needs a secure context, and a `http://192.168.x.x` origin is not one [S2][S3]. Self‑signed click‑through is unreliable: iOS Safari may reject the cert outright [S4], and Chrome may not keep the camera grant [S5]. The clean route is HTTPS with a **local CA from mkcert installed and trusted on the phone** (one‑time setup by the person who installs the tool). Not for week 1. |
| D4 | **Image quality checks run on the still photo after capture,** not live. JS runs them on the phone in under 100 ms: sharpness (Laplacian variance), brightness, resolution, and tilt/coverage if the server returns it. The Photo review screen shows the warnings and suggests a retake *before* the 10 s OCR. | With native capture we have no live preview, so a quality gate after capture is the guidance we can offer. Measured blur and brightness checks are cheap and catch the worst photos. |
| D5 | **OCR runs as an async job:** `POST /api/scans` returns `scan_id`, and the phone polls `GET /api/scans/{id}` every 1 s. `scan_id` is kept in `localStorage`. | If Android kills the tab while the camera app is open (a known low‑memory behaviour [S6]), or the screen locks during the 10 s wait, the phone reloads and picks the job up again. Polling is simpler and sturdier than SSE or WebSockets on flaky Wi‑Fi. |
| D6 | **The correction screen opens on the lines to check, not on all lines.** Each card shows a **photo crop of that line** next to the reading, plus **tap chips** for the alternatives (`48.00 | 4800.00 | ✎`). Tapping a chip confirms the line and moves to the next card. A **big sticky total** updates on every change. | This is the pattern used by receipt scanners (Expensify, Dext, Microsoft Lens). The user checks the 10–15 doubtful lines in about 30 s instead of reading 90. |
| D7 | **Amounts are entered and shown as whole cedis with a fixed `.00`.** The amount keypad takes `48`, displays `48.00`, and stores integer pesewas (4800). | Every amount in the book is a whole number of cedis. Taking digits only removes the "4800 vs 48.00" mistake from manual entry too. |
| D8 | **The phone opens the tool from a QR code** printed in the laptop console (and shown on a laptop page) when the server starts. The QR holds `http://<ip>:<port>/?k=<token>`. The token is stored in `localStorage`. | Nobody has to type an IP address, the address is right even when DHCP changes the laptop's IP, and other people on the shop Wi‑Fi cannot open the books without the token. |
| D9 | **Light theme only, high contrast, 18 px base text, tap targets of at least 48 px, no frameworks, under 100 KB of JS/CSS.** | The phone is used in a shop in sunlight, and may be a low‑end Android. |
| D10 | **Photos and data never leave the laptop.** Do not use public tunnels (ngrok, Cloudflare Tunnel) for the primary path. The UI footer says "Photos stay on this laptop". | The photos are private financial records, and a tunnel sends every photo through a third party. |

### What this means for the backend (requests to the main agent)
1. **Per entry:** add `id` and `bbox: [x, y, w, h]` (coordinates in the original, EXIF‑corrected image) so the UI can show the line crop. Even better, add `GET /api/scans/{id}/crops/{entry_id}.jpg`: a small server‑made JPEG about 600 px wide of the line with some margin. Cropping a 12 MP image in phone JS costs a lot of memory on low‑end devices.
2. **Per alternative:** `{amount, reason}`, e.g. `{amount: 4800, reason: "missing decimal point"}`. Amounts are in integer pesewas, or integer cedis; just be consistent.
3. **Per entry:** `status`, one of `ok | check | corrected | added | excluded`.
4. **Date:** `{value: "2026-12-18", source: "header" | "exif" | "user", raw: "18/12/26", alternatives: [...]}`.
5. **Job status:** `{status: "queued|running|done|error", stage: "straighten|lines|reading|totals", progress: 0..1, lines_read, lines_total}`.
6. **Quality fields in the result:** `warnings: [{code: "blur|dark|glare|tilt|cut_off|facing_page|no_date", message, severity}]`. Codes, so the UI can show its own wording and icon.
7. **Server must apply EXIF orientation** (`ImageOps.exif_transpose`). Optionally accept HEIC (`pillow-heif`) in case an iPhone sends it.
8. **`PUT /api/scans/{id}/entries/{entry_id}`** for corrections, **`POST /api/days/{date}/confirm`**, and **`GET /api/days/{date}.csv`** sent with `Content-Disposition: attachment`.
9. **`GET /api/days?limit=7`** for the history strip on the Start screen.

---

## 2. Screen‑by‑screen spec

Navigation is a single page (`index.html`) with screens switched by a `data-screen` attribute and `history.pushState`, so the Android back button goes back one screen. Current state (screen, scan_id, edits not yet saved) is written to `localStorage` on every change, so a tab reload restores it.

### 2.1 Start

```
┌──────────────────────────────┐
│ System A          [≡ History]│
│                              │
│   Today: Sat 19 Dec 2026     │
│                              │
│  ┌────────────────────────┐  │
│  │   📷  SCAN A PAGE       │  │  ← primary, full width, 64 px tall
│  └────────────────────────┘  │
│  ┌────────────────────────┐  │
│  │  🖼  Choose a photo     │  │  ← secondary (outline)
│  └────────────────────────┘  │
│                              │
│  Recent days                 │
│  18 Dec  GH₵ 1,234.00   ✓    │
│  17 Dec  GH₵   987.00   ✓    │
│  16 Dec  GH₵ 1,102.00   ! 3  │  ← saved with 3 unchecked
│                              │
│  🔒 Photos stay on this laptop│
└──────────────────────────────┘
```
- "Scan a page" is a `<label>` wrapping the hidden capture input, so one tap opens the camera with no JS in between. That is also what iOS needs to treat it as a user gesture.
- **First run only** (no `localStorage.seenIntro`): tapping "Scan a page" shows the Permission/explanation screen first.
- If the server can't be reached or the token is wrong: show a full‑screen "Can't reach the laptop. Is it on, and is this phone on the same Wi‑Fi?" with a Retry button.

### 2.2 Permission / explanation (first run, and after a failure)

```
┌──────────────────────────────┐
│  Before you start            │
│                              │
│  System A uses your camera   │
│  to photograph one page of   │
│  the sales book.             │
│                              │
│  • Your phone may ask:       │
│    "Allow Chrome to take     │
│     pictures?"  → tap ALLOW  │
│  • The photo goes only to    │
│    the laptop in this shop.  │
│                              │
│  Tips for a good photo       │
│  ☐ Whole page, date visible  │
│  ☐ Good light, no shadow     │
│  ☐ Hold the phone flat above │
│  ☐ Only one page in frame    │
│                              │
│  ┌────────────────────────┐  │
│  │  OK, OPEN CAMERA        │  │
│  └────────────────────────┘  │
└──────────────────────────────┘
```
- This is a "pre‑permission" screen: explain *before* the OS prompt, because a denial is hard to undo.
- In native‑capture mode there is no *site* permission. On Android, Chrome itself may need the OS camera permission the first time it opens the camera.
- **Denied / blocked** (detected because the input returns no file twice in a row, or getUserMedia throws `NotAllowedError` in enhanced mode): show a help sheet with steps for the browser in use (detected from the user agent):
  - **Android Chrome, OS level:** Settings → Apps → Chrome → Permissions → Camera → Allow.
  - **Android Chrome, site level** (enhanced mode only): ⋮ → Settings → Site settings → Camera → Blocked → pick the site → Allow [S7].
  - **iOS Safari, site level:** tap the page‑settings button in the address bar (`aA` on older iOS; the icon differs by version) → Website Settings → Camera → Allow. The global default is Settings → Apps → Safari → Camera [S8].
  - Always offer **"Choose a photo instead"**, which works even with the camera blocked.

### 2.3 Camera

**Native mode (default):** the phone's own camera app. We have no UI there. The guidance is the checklist on the explanation screen plus a one‑line reminder above the Scan button ("Fit the whole page, date at the top").

**Enhanced mode (only if `isSecureContext`):**
```
┌──────────────────────────────┐
│ ✕                     ⚡ Torch│
│ ┌──────────────────────────┐ │
│ │┌ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ┐│ │
│ │  page frame (dashed)     │ │
│ ││ date line ↑ here       ││ │
│ │                          │ │
│ │└ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ┘│ │
│ └──────────────────────────┘ │
│  Sharpness ▓▓▓▓▓▓░░  Light ✓ │
│  "Hold steady…"              │
│          ( ◯ )               │  ← shutter, 72 px
└──────────────────────────────┘
```
- Request `{video: {facingMode: {ideal: "environment"}, width: {ideal: 3840}, height: {ideal: 2160}}}`. Read back what you actually got with `track.getSettings()`.
- Take the still with `new ImageCapture(track).takePhoto()` where it exists (Chrome Android, Samsung Internet), because it can use the camera's full still resolution. Otherwise draw the video frame to a canvas (`canvas.toBlob('image/jpeg', 0.92)`), which is limited to video resolution [S9][S10].
- Show the torch toggle only if `track.getCapabilities().torch` is true. iOS support is patchy [S11].
- The sharpness meter runs at about 4 fps on a 320 px‑wide downscale (see §3.4). Turn the meter green above a calibrated threshold.
- **No auto‑capture in the prototype.** It is easy to add later (fire when sharpness stays above the threshold for 500 ms), but a false trigger wastes a 10 s OCR run.

### 2.4 Photo review (instant, before OCR)

```
┌──────────────────────────────┐
│ Check the photo              │
│ ┌──────────────────────────┐ │
│ │                          │ │
│ │   [thumbnail of photo,   │ │
│ │    fit to width, about   │ │
│ │    60% of screen]        │ │
│ │                          │ │
│ └──────────────────────────┘ │
│ ✓ Sharp                      │
│ ⚠ A bit dark – move to light │
│ ✓ Big enough (4000×3000)     │
│                              │
│ [ RETAKE ]   [ USE PHOTO → ] │
└──────────────────────────────┘
```
- The thumbnail comes from `createImageBitmap(file, {resizeWidth: 1024})` drawn to a canvas. **Never** put the full 12 MP image in an `<img>` on low‑end phones.
- Checks run on a 512 px‑wide grayscale copy: Laplacian variance (blur), mean and percentiles (dark, or blown‑out glare), and original pixel dimensions (too small if the long side is under 2000 px).
- A bad check makes RETAKE the highlighted button, but "Use anyway" is always allowed.
- **Upload starts in the background as soon as the file is chosen**, so tapping "Use photo" usually skips the upload wait. Send the original file (`FormData`), with no recompression on the phone.
- Server‑side checks that need the whole image (tilt, page cut off, facing page visible, no date found) arrive with the result and are shown as banners on the Results screen.

### 2.5 Reading / progress (about 10 s)

```
┌──────────────────────────────┐
│ Reading the page…            │
│ ┌──────────────────────────┐ │
│ │ [thumbnail]  ░░▒▒▓▓ scan │ │  ← a light band sweeps down the
│ │              line moves  │ │    thumbnail (CSS only)
│ └──────────────────────────┘ │
│ ✓ Uploaded                   │
│ ✓ Straightened page          │
│ ● Reading lines  34 / 89     │
│ ○ Adding up                  │
│                              │
│ ████████████░░░░░░  about 5 s│
│                  [ Cancel ]  │
└──────────────────────────────┘
```
- The steps and the bar come from the job's `stage`, `progress` and `lines_read`. If the server sends no progress, fake an easing bar to 90% over 12 s and never stop moving. A frozen bar reads as "it crashed".
- If there's no answer for 30 s: "Still working… the laptop may be busy", with Keep waiting / Cancel.
- The Screen Wake Lock API needs a secure context, so it is not available in HTTP mode. If the phone sleeps, resume from `localStorage.scan_id` on `visibilitychange`.
- Respect `prefers-reduced-motion`: no sweep, just the step list.

### 2.6 Results and correction (the core screen)

```
┌──────────────────────────────┐
│ 18 Dec 2026 ✎        2 pages │ ← date chip: tap to edit; "found on page"
│ ┌──────────────────────────┐ │
│ │ TOTAL   GH₵ 1,234.00     │ │ ← sticky, 32 px bold, tabular-nums
│ │ 9 to check · 80 ok       │ │
│ └──────────────────────────┘ │
│ ⚠ Edge of facing page seen – │ ← server warnings, dismissible
│   its numbers were ignored   │
│ [ To check (9) ][ All (89) ] │ ← segmented control
│ ┌──────────────────────────┐ │
│ │ Col 2 · line 5     1 of 9│ │
│ │ ┌──────────────────────┐ │ │
│ │ │ [crop: "malta (4) 4800"]│ │ ← line crop from server
│ │ └──────────────────────┘ │ │
│ │ malta  ×4                │ │
│ │ No decimal point written │ │ ← flag_reason, plain words
│ │ ┌───────┐┌────────┐┌───┐ │ │
│ │ │ 48.00 ││4,800.00││ ✎ │ │ │ ← chips, 48 px tall; best first
│ │ └───────┘└────────┘└───┘ │ │
│ │ [ Not a sale ]  [ Skip ] │ │
│ └──────────────────────────┘ │
│ ┌──────────────────────────┐ │
│ │      CONFIRM & SAVE       │ │ ← sticky bottom bar
│ └──────────────────────────┘ │
└──────────────────────────────┘
```

**"To check" tab (opens first when there is anything to check):**
- One card per line marked `check`, in **page order** (column, then row), so the user can follow along in the real book. "1 of 9" shows progress.
- **Tapping a chip** sets the amount, marks the line `corrected` (or `ok` if it equals the reading), shows a short ✓, and **slides to the next card**. The total animates the change (e.g. `+0.00` or `−4,752.00` flashes beside it).
- **✎** opens the amount sheet (below) for a value that isn't among the chips.
- **Not a sale** marks the line `excluded`, for things like the bulk stock lines `Soft drinks (50) – 200` or a crossed‑out line. It stays visible in All, struck through, and can be undone.
- **Skip** leaves the line unconfirmed and moves on.
- The crop is tappable and opens a full‑screen pan/zoom view of the photo region around the line, for when the crop isn't enough.
- Show the qty×unit‑price hint when the backend knows a usual price, e.g. "malta is usually 12.00 → 4 × 12 = 48.00". This is the strongest clue for overwritten digits.
- When the list is empty: "All checked ✓" and a button to view All or to Save.

**"All" tab:**
```
│ Column 1                 1,040.00 │ ← column subtotal (cross-check)
│  1 Soft drinks   50   200.00  ⚠   │
│  3 Verna m/s      1     5.00      │
│  7 Bigoo Cola     1     4.00  ✓   │ ← corrected
│ …                                 │
│ [ + Add a missed line ]           │
```
- Compact rows of 48 px: row number, item, qty, amount right‑aligned in `font-variant-numeric: tabular-nums`. Status shown as **icon + colour** (⚠ amber = check, ✓ green = confirmed, strikethrough = not a sale), never colour alone.
- Tapping a row opens the **edit sheet** (bottom sheet): line crop on top, then Item (text), Qty (number), Amount.
- **Amount field:** `type="text" inputmode="numeric" pattern="[0-9]*"` with a fixed `.00` suffix drawn after the input (D7). A "has pesewas" toggle switches to `inputmode="decimal"` for the rare non‑whole amount.
- "+ Add a missed line" opens the same sheet, empty, and marks the new line `added`.
- Column subtotals help the user compare against any column totals written in the book.

**Optional reconciliation (cheap, and it matches the "Cash at hand" line in the book):** a "Cash at hand" field under the total. If filled, show "Difference: −GH₵ 12.00".

**Date:** shown as a chip with where it came from ("from the page" / "from photo time" / "you set it"). If the date is missing or doubtful it is the **first card** in To check, with chips such as `18/12/2026 | 18/12/2025` and a date picker (`<input type="date">`). Always show the year as 4 digits; the book writes `26`.

**Confirm & save:** always enabled. If lines are still unchecked: "3 lines not checked yet. Save anyway?" with [Check them] [Save anyway]. Saving with unchecked lines marks the day `! 3` in the history.

### 2.7 Multi‑page days

- The Results header has **"+ Add photo of this day"**. It goes through the same capture flow, and the new scan is attached to the same `day` (`POST /api/scans?day=2026-12-18`).
- Pages show as tabs/pills `Page 1 · Page 2` above the list. The total and the To‑check list cover all pages.
- When the server sees that two photos overlap (same lines read twice), it marks duplicates, and the UI shows them as a single "Possible duplicate" card: [Count once] [They're different].
- **Same date already saved:** "18 Dec is already saved (GH₵ 1,234.00). [Add as extra page] [Replace] [Cancel]".

### 2.8 Saved / export

```
┌──────────────────────────────┐
│            ✓                 │
│   Saved: Fri 18 Dec 2026     │
│   GH₵ 1,234.00               │
│   89 lines · 2 pages         │
│   7 corrected · 1 not a sale │
│                              │
│  ┌────────────────────────┐  │
│  │  ⬇ DOWNLOAD CSV         │  │ ← <a href="/api/days/2026-12-18.csv" download>
│  └────────────────────────┘  │
│  [ Share total ]             │ ← plain text through navigator.share if
│                              │   available, else copy to clipboard
│  [ Scan another day ]        │
│  [ Back to start ]           │
└──────────────────────────────┘
```
- CSV columns: `date,page,column,row,item,qty,amount,status,ocr_reading,flag_reason`. The amount is written as `48.00`, UTF‑8 with BOM so Excel shows `₵` correctly in any text.
- "Share total" shares only the text `18 Dec 2026 total: GH₵ 1,234.00`, never the photo. Note that `navigator.share` needs a secure context, so it is likely hidden in HTTP mode; fall back to copy, or hide the button.
- On iOS a download goes to the Files app; on Android to Downloads.

### 2.9 History (from Start)
A list of saved days with total and status. Tapping a day opens its Results screen read‑only, with an Edit option. This list is the base for the weekly analysis later (§4).

---

## 3. Technical notes on camera APIs

### 3.1 Why plain‑HTTP native capture is primary
- **Secure contexts:** only `https:`, `localhost`/`*.localhost` and `127.0.0.0/8` count as potentially trustworthy. A LAN IP over HTTP is not a secure context [S2]. `navigator.mediaDevices.getUserMedia` needs a secure context; Chrome has restricted it to secure origins since 2015 [S3].
- **The `capture` attribute** works on an ordinary file input and has no secure‑context requirement. It is supported on Chrome Android, Samsung Internet, Firefox Android and iOS Safari, and not on desktop browsers [S1]. On desktop it simply falls back to a file picker, which is fine for testing on the laptop.
- **Quality:** the native camera app handles focus, exposure, HDR and full sensor resolution. Video‑track frames from getUserMedia can be lower resolution than what the camera can do for stills [S9].
- **Risk: tab killed while the camera app is open.** On low‑memory phones Android may kill the browser tab while the camera activity is in front, and the tab reloads afterwards [S6]. Mitigations: keep all state in `localStorage`, have nothing but the Start screen in memory when the camera opens, and don't hold large blobs in JS. If the reload loses the photo, the user can still use "Choose a photo" because the picture is saved in the gallery. Tell them so in the error text.

### 3.2 HTTPS options compared (for enhanced mode)

| Option | What the user sees | Camera works? | Privacy | Verdict |
|---|---|---|---|---|
| **Self‑signed cert, click through** | Chrome: "Your connection is not private" → Advanced → Proceed, plus a red "Not secure" in the address bar. iOS Safari: may reject outright on some versions; on others "This Connection Is Not Private" → Show Details → visit this website [S4]. Has to be repeated now and then. | Unreliable: Chrome stores "granted" decisions only for secure origins [S5], and iOS behaviour varies [S4]. | Local only | **No.** Scary warnings for a non‑technical user, and not dependable. |
| **mkcert local CA installed on the phone** | One‑time setup by the installer. **iOS:** open the CA file in Safari → install the profile → Settings → General → About → Certificate Trust Settings → enable full trust [S12]. **Android:** Settings → Security → Encryption & credentials → Install a certificate → CA certificate. After that: a normal padlock, no warnings. | Yes (real secure context) | Local only | **Best HTTPS route** when we want the live camera. Put a stable hostname in the cert (mkcert can include the IP as well, but the IP changes) [S4]. |
| **Chrome flag** `chrome://flags/#unsafely-treat-insecure-origin-as-secure` with `http://192.168.x.x:8000` | One‑time setup on Android Chrome. Chrome shows a warning bar about the flag. | Yes, on Chrome only [S3] | Local only | **Developer shortcut** for testing the enhanced camera this week. Not for the shop owner. No iOS equivalent. |
| **USB + `adb reverse tcp:8000 tcp:8000`** → phone opens `http://localhost:8000` | Needs a cable and developer mode | Yes (localhost is secure) | Local only | Dev only. |
| **Tailscale HTTPS (`*.ts.net`, Let's Encrypt)** | Tailscale app on the phone and the laptop, then a normal padlock | Yes | Traffic is end‑to‑end encrypted between your own devices, but the **device name appears in public Certificate Transparency logs** [S13] | Good later option for remote access; overkill now. |
| **Public tunnel (ngrok, Cloudflare Tunnel)** | Normal padlock | Yes | **Every photo passes through a third party's servers** | **Rejected** (D10). |

### 3.3 Resolution actually needed
- Tesseract recommends at least about 300 DPI input [S14]. Handwriting OCR models (TrOCR, PaddleOCR and similar) also want digit strokes several pixels wide. As a working rule, **a digit should be about 30 px tall or more** in the image the OCR sees.
- The sample `page_18-12_shot1.png` is 1920×2560. There, about 35 lines fill about 2100 px, so each line is about 60 px and the digits are about 30–40 px tall. That is just enough. **So the target is: the page's long side should be at least 2000 px in the photo, and better 3000 px.**
- Native capture on any phone from the last 8 years gives 3000–4000 px or more on the long side, with plenty of margin.
- getUserMedia video often tops out at 1920×1080. In portrait the page would be about 1000 px wide across 3 columns, which is too small. That is another reason not to rely on canvas frame‑grabs. Use `takePhoto()` (Chrome and Samsung only [S10]; iOS Safari has no ImageCapture [S10]) and check `getPhotoCapabilities().imageWidth.max` [S9].

### 3.4 Cheap quality checks in JS
- **Blur:** convert to grayscale at 320–512 px width, apply a 3×3 Laplacian, take the variance. That is about 150k–260k pixels × about 6 operations, a few ms in modern JS, and roughly 10–20 ms on a low‑end Android (estimate; measure with `performance.now()`). Add `drawImage` + `getImageData` at about 5 ms. **At 4 fps for the live meter this is about 10% of a frame budget: fine.** Use `getContext('2d', {willReadFrequently: true})`.
- **Calibrate the thresholds on our own photos** (`data/samples/`, then deliberately blurred and dark retakes) rather than copying numbers from the web, because the variance depends on downscale size and content. Start by storing the scores the backend reports next to the OCR confidence and choose the cut‑off where confidence collapses.
- **Brightness:** the mean of the gray values (warn below about 70 of 255), plus the share of pixels above 250 (glare from flash or the sun on glossy paper).
- **Worth it for the prototype:** the post‑capture blur, brightness and resolution checks (D4), and the server‑side "date not found / page cut off / facing page" warnings.
- **Not worth it yet:** live edge detection, auto‑capture, perspective preview. These need OpenCV.js (about 8 MB, slow on low‑end phones) or a custom detector. The server straightens the page anyway.

### 3.5 Torch / flash / focus
- In native mode the camera app handles them.
- In enhanced mode: `track.getCapabilities().torch`, then `track.applyConstraints({advanced: [{torch: true}]})`. This works on Chrome Android. On iOS it is implemented in WebKit but buggy (stale `getSettings()`), so feature‑detect and don't promise it [S11].
- `focusMode: "continuous"` can be requested through `advanced` where `getCapabilities()` lists it.
- Advise the user in the tips: **daylight beats flash.** Flash on lined paper causes a hot spot and glare, which the brightness check flags.

### 3.6 Feature‑detect skeleton (for the frontend build)
```js
const canLiveCamera = window.isSecureContext && !!navigator.mediaDevices?.getUserMedia;
const canTakePhoto  = canLiveCamera && 'ImageCapture' in window;
// Always render the native <input capture> button; add "Live camera" only if canLiveCamera.
```

---

## 4. Accessibility and low‑end Android
- **Baseline device:** 360×640 CSS px, 2–3 GB RAM, Android Go‑class phones. Test with Chrome DevTools CPU throttling ×4.
- **Sunlight:** white background, near‑black text (`#111`), amber `#B45309` and green `#15803D` (both reach at least 4.5:1 contrast on white), no thin grey text. Font size 18 px base, amounts 20–24 px, total 32 px.
- **Tap targets** of at least 48×48 px with 8 px gaps. Chips in a single row that wraps.
- **Never use colour alone:** pair it with an icon and words ("Check", "Fixed"). Add `aria-live="polite"` on the total so screen readers announce changes, and use real `<button>` elements.
- **Memory:** use object URLs and revoke them after use. Thumbnails at 1024 px at most, crops come from the server, and only one page image is in memory at a time.
- **Weight:** one HTML, one CSS and one JS file. System font stack, no web fonts, no icon font (inline SVG or Unicode).
- **The `₵` (U+20B5) glyph** may be missing from older Android system fonts. Test on the real phone, and fall back to `GHS` with a CSS/JS switch.
- **Language:** short, plain English sentences. Keep the strings in one JS object so a Twi translation is easy later.
- **"Add to Home screen"** gives a one‑tap icon even over HTTP. A full PWA (service worker) needs HTTPS, so it is not part of the prototype.

---

## 5. Later phases (leave room, don't build yet)

**Categories:**
- Add a `category` field per entry. The server suggests it from an item dictionary that grows from corrections, e.g. `malta, mel malta, malt, tampico, voltic, cocacola → Drinks`; `biscuit, wheat, cake biscuit → Biscuits`; `nido, peak milk, cerelac → Milk`.
- UI: in the All tab, a "Group by: Column | Category" switch. In the edit sheet, a category chip row.
- Item‑name normalisation (`U-fresh`/`U.fresh`/`V.fresh`) also feeds the "usual price" hint used in the To‑check cards.

**Weekly analysis:**
- A "This week" card on Start: total per day as a small bar row of 7 bars (inline SVG, no chart library), week total, and change vs last week.
- A category table with arrows, e.g. "Drinks ↑ 18%, Biscuits ↓ 5%". Top 5 items by money.
- It needs only `GET /api/days?from&to` plus the per‑entry category. All of it is computed on the laptop.
- Possible AI summary later (external API, opt‑in): send **only the aggregated numbers**, never photos or line text, and label it clearly in the UI.

**Enhanced camera** (D3): once mkcert is set up, live frame overlay, sharpness meter, and later auto‑capture.

---

## Sources
- [S1] caniuse, HTML Media Capture (`capture` attribute): https://caniuse.com/html-media-capture
- [S2] MDN, Secure contexts (potentially trustworthy origins: localhost, 127.0.0.0/8; LAN IPs over HTTP are not listed): https://developer.mozilla.org/en-US/docs/Web/Security/Secure_Contexts
- [S3] Chromium, Deprecating Powerful Features on Insecure Origins (getUserMedia secure‑only; `--unsafely-treat-insecure-origin-as-secure`): https://www.chromium.org/Home/chromium-security/deprecating-powerful-features-on-insecure-origins
- [S4] Kurento docs, Self‑Signed Certificates (iOS Safari may reject untrusted self‑signed certs; trust a root CA; prefer hostnames over IPs): https://doc-kurento.readthedocs.io/en/latest/knowledge/selfsigned_certs.html
- [S5] Chromium code review 1132203002 (permission decisions "sticky" for granted only on secure origins): https://codereview.chromium.org/1132203002
- [S6] Background kill during the camera intent, and tab reload after OOM: https://lightrun.com/answers/ionic-team-capacitor-bug-crash--restart-due-to-oom-when-capturing-a-photo-via-input-element ; https://bugzilla.mozilla.org/show_bug.cgi?id=1176682
- [S7] Google Chrome Help, Use your camera and microphone (Android site settings): https://support.google.com/chrome/answer/2693767?co=GENIE.Platform%3DAndroid
- [S8] Safari per‑website camera settings: https://www.macrumors.com/how-to/access-website-settings-in-safari/ ; https://kb.strich.io/article/17-granting-camera-access-in-safari
- [S9] Chrome Developers, Take photos and control camera settings (ImageCapture; video vs still resolution; `photoCapabilities.imageWidth`): https://developer.chrome.com/blog/imagecapture
- [S10] caniuse, ImageCapture API (Chrome Android and Samsung Internet yes; iOS Safari and Firefox Android no): https://caniuse.com/imagecapture
- [S11] WebKit bugs on torch: https://bugs.webkit.org/show_bug.cgi?id=243075 ; https://bugs.webkit.org/show_bug.cgi?id=280970
- [S12] Apple Support, Trust manually installed certificate profiles in iOS: https://support.apple.com/en-us/102390
- [S13] Tailscale, Enabling HTTPS (Let's Encrypt, device names in CT logs): https://tailscale.com/kb/1153/enabling-https
- [S14] Tesseract docs, Improving the quality of the output (at least 300 DPI): https://tesseract-ocr.github.io/tessdoc/ImproveQuality.html
- Reports that self‑signed HTTPS on iOS 26 fails while HTTP works: https://support.mozilla.org/mk/questions/1576644

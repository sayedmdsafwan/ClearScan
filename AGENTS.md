# ClearScan — Agent & Maintainer Guide (v1.2)

## 1. Architecture Overview
ClearScan is a 100% offline, privacy-first document scanner distributed simultaneously as:
1. **Live Auto-Updating PWA** served directly from GitHub Pages (`main` branch root `/`) at `https://sayedmdsafwan.github.io/ClearScan/` (works on iPhone Safari, Android Chrome, and Desktop with zero installation required, or installable as an offline Home Screen app).
2. **Signed Android APK** wrapped via a lean Kotlin WebView shell in `android/` (`com.safwan.clearscan`, `compileSdk 37` / `targetSdk 37` / `minSdk 24`, `WebViewAssetLoader` serving `android/app/src/main/assets/`).

### Third-Party Dependency Policy
- Core scanner, CV detector, perspective warp, filters, PDF writer, storage, signatures, and binary backup have **zero external dependencies**.
- **Self-Hosted Lazy Offline OCR (`vendor/ocr/`):** Uses self-hosted **Tesseract.js v5.1.1** (`tesseract.min.js` 65 KB, `worker.min.js` 121 KB — Apache-2.0), **tesseract.js-core v5.1.1** (`tesseract-core-lstm.wasm.js` 3.76 MB — Apache-2.0), and **`tessdata_fast`** (`eng.traineddata.gz` 1.87 MB, `ben.traineddata.gz` 535 KB — Apache-2.0). Total ~6.3 MB, lazy-loaded ONLY on first OCR tap and cached Cache-First in `clearscan-ocr-v1` (zero CDN calls, zero startup cost).

### Core Files
- `index.html`, `styles.css`, `manifest.json`, `sw.js` — PWA shell, system-default light/dark studio UI, mobile-only Install Pill, Network-First app cache + Cache-First lazy OCR cache.
- `js/cv-engine.js` — Pure JS multi-cue 4-corner detector (paper whiteness + adaptive local contrast + chromatic border-distance + edge enclosure + max-area hull fit + perpendicular line snapping), Laplacian blur & darkness analyzer, 3×3 homography warp (up to 2500px), optional Radon fold straightener (OFF by default), and studio filters (`magic` flat-field + levels + mild unsharp, `lighten`, `gray`, `bw` Sauvola adaptive threshold, `original`).
- `js/detect-worker.js` — Off-main-thread live camera edge detector (~8–10 fps, 1 frame in flight, transferable ArrayBuffer) + 4×4 frame signature for anti-duplicate auto-capture.
- `js/process-worker.js` — Off-main-thread full-res (up to 2500px) perspective warp & filter worker.
- `js/pdf-engine.js` — Pure JS PDF 1.4 binary writer (`generatePDFAsync` streaming 1 canvas at a time for iOS memory safety; A4 / Letter / Fit; Small / Medium / Original; live file size estimator).
- `js/storage.js` — IndexedDB v3 multi-document store (`ClearScanSessionDB`: `docs`, `pages`, `signatures`) with automatic non-destructive migration from v1/v2, immutable raw JPEG 0.95 (<=3500px) stored once, OCR text indexing, and single-file binary `.clearscan` backup/restore.
- `js/ocr-engine.js` — Lazy-loaded offline OCR wrapper (`eng+ben`, `eng`, `ben`) pointing strictly to `./vendor/ocr/`.
- `js/app.js` — Full studio controller: 4K/ImageCapture + Native HD Mode camera, capability-gated focus/torch, live quad overlay, auto-crop/auto-Magic flow, page tray (Retake, Crop, Rotate, Filter, Undo-Delete, Drag-reorder, Insert, Merge), real-size A4 ID Card mode, Signature/Stamp draw/import/place/resize, Offline OCR, and Backup/Restore.
- `tools/test_cv.js` & `tools/test_samples.html` — Automated 10-case CV + filter + quality test suite and local real-photo visual test harness (`tools/samples/` is gitignored).

## 2. Mandatory Invariants
- **Mirror PWA Root ↔ Android Assets:** Every change to `index.html`, `styles.css`, `manifest.json`, `sw.js`, `js/`, `icons/`, or `vendor/` MUST be copied into `android/app/src/main/assets/` before building the APK.
- **Raw-First Non-Destructive Pipeline:** Store raw capture once (<=3500px, JPEG 0.95). Every crop, rotate, or filter change renders from raw, never from a processed output. Always release unused `<canvas>` elements (`width = 0; height = 0`) for iPhone Safari memory safety.
- **Auto-Updating PWA (`sw.js`):** Always bump `CACHE_NAME` (`clearscan-v1.2.x`) on every change. Keep Network-First for HTML/CSS/JS/manifest and Cache-First for icons and `/vendor/ocr/`.
- **iOS Icons:** Keep `icons/apple-touch-icon.png` (180×180), `icons/icon-192.png`, and `icons/icon-512.png` as **opaque 24-bit RGB PNGs**.
- **Zero Watermarks & 100% Offline:** Never introduce external CDN dependencies, tracking, ads, or watermarks.

## 3. Verification & Release Checklist
1. Run syntax checks and automated CV tests:
   ```powershell
   node --check js/cv-engine.js; node --check js/detect-worker.js; node --check js/process-worker.js; node --check js/pdf-engine.js; node --check js/storage.js; node --check js/ocr-engine.js; node --check js/app.js; node --check sw.js
   node tools/test_cv.js
   ```
2. Sync root web files into `android/app/src/main/assets/` and build signed release APK using the universal `SafwanApps` release keystore (`F:\Coding Projects\Android Studio Projects\keystore.properties` or `D:\SafwanApps-Keystore\keystore.properties` — NEVER committed to git):
   ```powershell
   cd android
   .\gradlew.bat clean assembleRelease
   ```
3. Verify APK signature with `apksigner verify --print-certs` (`O=SafwanApps`, SHA-256 `48d45cc030bc5483f2e108c6c1c6428d2bce56afe3634a863d6cc1923e7f64e2`) and `aapt2 dump badging`.
4. Push to `main`, verify GitHub Pages builds cleanly (`status: "built"`), upload `ClearScan-release.apk` to GitHub Releases, and sync `sayedmdsafwan.github.io` hub catalog.

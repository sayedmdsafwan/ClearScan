# ClearScan — Agent & Maintainer Guide

## 1. Architecture Overview
ClearScan is a 100% offline, zero-dependency document scanner distributed simultaneously as:
1. **Live Auto-Updating PWA** served directly from GitHub Pages (`main` branch root `/`) at `https://sayedmdsafwan.github.io/ClearScan/`.
2. **Signed Android APK** wrapped via a lean Kotlin WebView shell in `android/` (`com.safwan.clearscan`, `WebViewAssetLoader` serving `android/app/src/main/assets/`).

### Core Files
- `index.html`, `styles.css`, `manifest.json`, `sw.js` — PWA shell, system-default light/dark studio UI, mobile-only Install Pill, and Network-First auto-updating Service Worker.
- `js/cv-engine.js` — Pure JS dual-cue 4-corner detector, 3×3 homography perspective warp, curved-border trim, 2-pass Radon horizontal-line fold straightener, and CamScanner-grade studio filters (`magic`, `soft`, `bw`, `gray`, `original`).
- `js/pdf-engine.js` — Pure JS PDF 1.4 binary writer embedding `/DCTDecode` JPEG streams with zero watermarks.
- `js/storage.js` — IndexedDB v2 multi-document store (`ClearScanSessionDB`: lightweight `docs` metadata/cover store + `pages` store indexed by `docId`) with automatic migration from legacy v1 loose pages and `navigator.storage.persist()` request.
- `js/app.js` — My Documents Library (`view-library`), Active Document Workspace (`view-workspace`), 60fps corner + edge-midpoint cropper with auto-flipping magnifier loupe, live filter thumbnail strip, Fold Flatten toggle, fast preview canvas, batch auto-scan, PDF & JPG export, and iOS/Android Share Sheet + AndroidBridge (`saveFileBase64`, `shareFileBase64`).
- `tools/test_cv.js` — Automated Node.js test suite verifying 4-corner detection accuracy (<2.5% max corner error across cluttered/shadowed/finger-occluded scenes) and balanced Magic Color (zero over-whitening of light pencil notes, clean neutral paper, vivid colors).

## 2. Mandatory Invariants
- **Mirror PWA Root ↔ Android Assets:** Every change to `index.html`, `styles.css`, `manifest.json`, `sw.js`, `js/`, or `icons/` MUST be copied into `android/app/src/main/assets/` before building the APK.
- **Auto-Updating PWA (`sw.js`):** Always bump `CACHE_NAME` (e.g., `clearscan-v1.0.1`) on every release. Keep Network-First for HTML/CSS/JS/manifest so iPhone Safari PWA auto-updates on every push without reinstalling.
- **iOS Icons:** Keep `icons/apple-touch-icon.png` (180×180), `icons/icon-192.png`, and `icons/icon-512.png` as **opaque 24-bit RGB PNGs** (no alpha transparency).
- **Zero Watermarks & 100% Offline:** Never introduce external CDN dependencies, tracking, ads, or watermarks.
- **Balanced Magic Color:** Never revert to raw blurred RGB background division or harsh linear contrast clipping — always keep global neutral white-balance + local morphological luminance shadow removal + percentile S-curve LUT so pencil/photos never blow out.

## 3. Verification & Release Checklist
1. Run syntax checks and automated CV tests:
   ```powershell
   node --check js/cv-engine.js; node --check js/pdf-engine.js; node --check js/app.js; node --check sw.js
   node tools/test_cv.js
   ```
2. Sync root web files into `android/app/src/main/assets/` and rebuild signed release APK using the universal `SafwanApps` release keystore (`D:\SafwanApps-Keystore\keystore.properties` — NEVER committed to git):
   ```powershell
   cd android
   .\gradlew.bat clean assembleRelease
   ```
3. Verify APK signature with `apksigner verify --print-certs` (`O=SafwanApps`, SHA-256 `48d45cc030bc5483f2e108c6c1c6428d2bce56afe3634a863d6cc1923e7f64e2`).
4. Push to `main`, verify GitHub Pages builds cleanly (`status: "built"`), upload `ClearScan-release.apk` to GitHub Releases, and sync `sayedmdsafwan.github.io` hub catalog.

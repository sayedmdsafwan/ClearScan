# ClearScan — Free, Offline, Watermark-Free Document Scanner

[![Live PWA](https://img.shields.io/badge/Live%20PWA-Open%20App-0d9488?style=for-the-badge&logo=safari&logoColor=white)](https://sayedmdsafwan.github.io/ClearScan/)
[![Android APK](https://img.shields.io/badge/Android-Download%20APK-0f172a?style=for-the-badge&logo=android&logoColor=14b8a6)](https://github.com/sayedmdsafwan/ClearScan/releases/latest)
[![Safwan Apps Hub](https://img.shields.io/badge/Safwan%20Apps-Explore%20All-1e293b?style=for-the-badge)](https://sayedmdsafwan.github.io/)

**ClearScan** is a fast, 100% offline, zero-watermark document scanner built as an installable Progressive Web App (iPhone Safari & Android Chrome) and signed Android APK — designed to deliver crisp, CamScanner-grade scans with **zero watermarks, zero subscriptions, zero ads, and zero cloud uploads**.

---

## Key Features

- **Pro 4-Corner Auto-Detection:** Dual-cue Computer Vision engine (morphological closing + adaptive local-contrast paper segmentation + Canny edge enclosure + trimmed perpendicular line-snapping) locks onto skewed documents accurately — even on cluttered desks, heavy shadows, or with a finger on the edge.
- **60fps Interactive Cropper + Smart Magnifier Loupe:** Drag any of the 4 corners *or* 4 edge midpoints; the zoomed crosshair loupe automatically flips away from your finger so you always see pixel-accurate corners.
- **Balanced "Magic Color" (Zero Over-Whitening):** Global paper white-balance + local morphological luminance shadow removal + percentile-anchored smooth S-curve tone mapping + subtle unsharp mask. Eliminates shadows and turns dingy paper pure neutral white while keeping light pencil notes, blue pens, red stamps, and ID photos rich and natural.
- **5 Studio Filter Presets with Live Thumbnails:**
  - **Magic** *(Default)* — Shadow-free white paper, crisp dark ink, vivid color, zero blowout
  - **Soft** — Natural photo-safe lift for IDs, certificates, and colored brochures
  - **Clear B&W** — Smooth anti-aliased adaptive text enhancement (no jagged 1-bit noise)
  - **Gray** — Shadow-corrected studio monochrome
  - **Original** — Pure perspective-corrected document
- **Before / After Compare & Fine-Tune Controls:** Instant Compare toggle, real-time Brightness & Contrast sliders, and 90° rotation.
- **Multi-Page Session Workspace & Batch Auto-Scan:** Live camera rapid capture, native camera fallback, multi-photo gallery import with 1-tap **"Auto All"** batch scanning, page reordering, and instant privacy (session-only — zero storage bloat).
- **Clean Pure-JS PDF Generator:** Zero dependencies, zero watermarks. Custom filename, **A4 Standard** or **Fit to Scan**, **Small / Balanced / HD** quality presets, plus native **iOS / Android Share Sheet** (WhatsApp, Files, Drive, AirDrop) and direct `.pdf` download.
- **Auto-Updating iPhone Safari PWA:** Uses a Network-First Service Worker strategy — install once on iPhone and every future GitHub release updates automatically without reinstalling.

---

## Install & Use

### iPhone / iPad (Safari PWA — Recommended)
1. Open **[https://sayedmdsafwan.github.io/ClearScan/](https://sayedmdsafwan.github.io/ClearScan/)** in **Safari**.
2. Tap **Share** (`↑`) → **Add to Home Screen** → **Add**.
3. Launch ClearScan from your Home Screen — runs full-screen, works 100% offline, and auto-updates seamlessly whenever new versions ship.

### Android
- **Install PWA:** Open **[https://sayedmdsafwan.github.io/ClearScan/](https://sayedmdsafwan.github.io/ClearScan/)** in Chrome and tap **Install App**.
- **Native Signed APK:** Download `ClearScan-release.apk` from **[GitHub Releases](https://github.com/sayedmdsafwan/ClearScan/releases/latest)**.

---

## Privacy & Architecture

- **100% Client-Side & Offline:** Zero servers, zero telemetry, zero external CDNs, zero third-party SDKs. Your documents never leave your phone.
- **Zero-Build Vanilla Stack:** Pure HTML5, CSS3, and modular Vanilla JavaScript:
  - `js/cv-engine.js` — Pure JS Computer Vision (4-corner detector, 3×3 homography warp, morphological background illumination estimator, adaptive filters)
  - `js/pdf-engine.js` — Zero-dependency binary PDF 1.4 writer (`/DCTDecode` JPEG stream embedding)
  - `js/app.js` — Smooth 60fps UI controller, live camera/gallery pipeline, auto-updating SW bridge
  - `sw.js` — Network-First auto-updating Service Worker with offline cache fallback
  - `android/` — Minimal Kotlin WebView shell (`WebViewAssetLoader` + scoped `MediaStore` PDF downloads, zero storage permissions)

---

## Automated Verification

Run the built-in Node.js CV accuracy & filter balance test suite:

```bash
node tools/test_cv.js
```

---

## Links

- **Live PWA:** [https://sayedmdsafwan.github.io/ClearScan/](https://sayedmdsafwan.github.io/ClearScan/)
- **Signed Android APK:** [GitHub Releases](https://github.com/sayedmdsafwan/ClearScan/releases/latest)
- **Safwan Apps Hub:** [https://sayedmdsafwan.github.io/](https://sayedmdsafwan.github.io/)
- **Agent / Maintainer Guide:** [AGENTS.md](./AGENTS.md)

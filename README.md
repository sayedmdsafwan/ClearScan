# ClearScan — Free, Offline, Watermark-Free Document Scanner

[![Live PWA](https://img.shields.io/badge/Live%20PWA-Open%20App-0d9488?style=for-the-badge&logo=safari&logoColor=white)](https://sayedmdsafwan.github.io/ClearScan/)
[![Android APK](https://img.shields.io/badge/Android-Download%20APK-0f172a?style=for-the-badge&logo=android&logoColor=14b8a6)](https://github.com/sayedmdsafwan/ClearScan/releases/latest)
[![Safwan Apps Hub](https://img.shields.io/badge/Safwan%20Apps-Explore%20All-1e293b?style=for-the-badge)](https://sayedmdsafwan.github.io/)

**ClearScan** is a fast, 100% offline, zero-watermark document scanner built as an installable Progressive Web App (iPhone Safari & Android Chrome) and signed Android APK — designed to deliver crisp, CamScanner-grade scans with **zero watermarks, zero subscriptions, zero ads, and zero cloud uploads**.

---

## Key Features

- **Pro 4-Corner Auto-Detection:** Dual-cue Computer Vision engine (morphological closing + adaptive local-contrast paper segmentation + Canny edge enclosure + trimmed perpendicular line-snapping) locks onto skewed documents accurately — even on cluttered desks, heavy shadows, or with a finger on the edge.
- **60fps Interactive Cropper + Smart Magnifier Loupe:** Drag any of the 4 corners *or* 4 edge midpoints; the zoomed crosshair loupe automatically flips away from your finger so you always see pixel-accurate corners.
- **Fold & Crease Dewarp + Magic Pro (CamScanner-Grade):** Multi-scale fold-tracking illumination normalization, curved-border trimming, 2-pass Radon horizontal-line fold straightening (with live **Flatten** toggle), local paper-relative ink enhancement, crease-valley cleanup, and ink-only unsharp masking. Turns creased, shadowed paper clean neutral white while keeping faint pencil notes, blue pens, red stamps, and ID photos crisp and vivid.
- **5 Studio Filter Presets with Live Thumbnails:**
  - **Magic** *(Default)* — Shadow-free white paper, crisp dark ink, vivid color, zero blowout
  - **Soft** — Natural photo-safe lift for IDs, certificates, and colored brochures
  - **Clear B&W** — Smooth anti-aliased adaptive text enhancement (no jagged 1-bit noise)
  - **Gray** — Shadow-corrected studio monochrome
  - **Original** — Pure perspective-corrected document
- **Before / After Compare & Fine-Tune Controls:** Instant Compare toggle, real-time Brightness & Contrast sliders, and 90° rotation.
- **Multi-Document PDF Library (IndexedDB) & Batch Auto-Scan:** Keep multiple separate PDFs (e.g. 3–5+ documents) organized right on your phone with stacked cover cards, editable names, page counts, and 1-tap quick export/share. Every batch you capture or import together automatically bundles into **one single PDF**. Legacy `v1.0.1` pages auto-migrate cleanly into `"Previous Scans"`. All documents stay saved across Share Sheet switches and reloads until you delete them or uninstall the app.
- **PDF & JPG Image Export:** Export clean watermark-free multi-page `.pdf` **or** crisp high-res `.jpg` images (single-page quick button on every card, or batch all pages from the Export sheet). Custom filename, **A4 Standard** or **Fit to Scan**, **Small / Balanced / HD** quality presets, native **iOS / Android Share Sheet** (**Save to Files** / **Save Image** on iPhone, plus **Open PDF in Preview Tab** fallback), and scoped Android `MediaStore` saves (`Downloads/` for PDF, `Pictures/ClearScan/` for JPG).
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
  - `js/cv-engine.js` — Pure JS Computer Vision (4-corner detector, 3×3 homography warp, curved-border trim, 2-pass Radon fold straightener, multi-scale Magic Pro & adaptive filters)
  - `js/pdf-engine.js` — Zero-dependency binary PDF 1.4 writer (`/DCTDecode` JPEG stream embedding)
  - `js/storage.js` — IndexedDB session store persisting raw/warped/final blobs, corners & filter state across Share Sheet switches and reloads
  - `js/app.js` — Smooth 60fps UI controller, live camera/gallery pipeline, Fold Flatten toggle, PDF/JPG export & auto-updating SW bridge
  - `sw.js` — Network-First auto-updating Service Worker with offline cache fallback
  - `android/` — Minimal Kotlin WebView shell (`WebViewAssetLoader`, scoped `MediaStore` PDF & JPG saves, `FileProvider` native sharing, zero storage permissions)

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

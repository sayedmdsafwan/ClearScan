# ClearScan — Free, Offline, Watermark-Free Document Scanner (v1.2)

[![Live PWA](https://img.shields.io/badge/Live%20PWA-Open%20App-0d9488?style=for-the-badge&logo=safari&logoColor=white)](https://sayedmdsafwan.github.io/ClearScan/)
[![Android APK](https://img.shields.io/badge/Android-Download%20APK-0f172a?style=for-the-badge&logo=android&logoColor=14b8a6)](https://github.com/sayedmdsafwan/ClearScan/releases/latest)
[![Safwan Apps Hub](https://img.shields.io/badge/Safwan%20Apps-Explore%20All-1e293b?style=for-the-badge)](https://sayedmdsafwan.github.io/)

**ClearScan v1.2** is a fast, CamScanner-class, 100% offline, watermark-free document scanner built as an installable Progressive Web App (use directly in Safari/Chrome or install to Home Screen on iPhone & Android) and a signed Android 17 (API 37) APK — with **zero watermarks, zero subscriptions, zero ads, and zero cloud uploads**.

---

## What's New & Key Features (v1.2)

- **4K / HD Capture & Quality Guard:** Requests `3840×2160` (ideal) and uses `ImageCapture.takePhoto()` when available, with an automatic remembered **Native HD Mode** option if the live camera is under 2500px. Includes capability-gated continuous focus & torch toggle, plus instant **Laplacian blur & darkness detection** with *Retake / Use anyway*.
- **Live Edge Detection & Auto-Capture:** Dedicated background Web Worker (`detect-worker.js`) tracks document corners at ~8–10 fps with DPR & `object-fit: cover` accurate overlay, smoothed corner lock, `Searching / Move closer / Hold still / Captured` states, **Auto / Manual** toggle, and page-change anti-duplicate protection.
- **Non-Destructive Raw-First 2500px Pipeline:** Stores the raw capture once (`<=3500px`, JPEG 0.95). Every crop, rotate, or filter renders from raw in an off-main-thread Web Worker (`process-worker.js`) up to **2500px**, with aggressive canvas memory release for crash-free 10+ page scans on iPhone Safari.
- **Flat-Field Magic Color & Sauvola B&W:** Clean flat-field illumination correction + levels + mild unsharp keeps paper evenly white, removes shadows with zero halos, preserves faint pencil notes, and keeps stamps/signatures vibrant. 5 modes: **Magic** *(default)*, **Lighten**, **Gray**, **B&W (Sauvola adaptive)**, and **Original**, plus optional **Fold Flatten** *(OFF by default)* and **Apply All** across pages.
- **2-Tap Streamlined Scanner UX:** Auto-crops and applies Magic straight into the page tray when detection confidence is high (opening the 4-corner cropper only when confidence is low or on tap). Every page supports **Retake in place**, **Crop**, **Rotate**, **Filter**, **Delete with 5s Undo**, **Drag-to-Reorder**, and **Insert at position**.
- **ID Card Mode (1:1 Real-Size A4):** Captures Front & Back and places both centered on a crisp white A4 sheet at exact ISO/IEC 7810 ID-1 physical dimensions (`85.6 × 53.98 mm`).
- **Signature & Stamp Overlay:** Draw signatures (Black / Blue / Red ink) or import a photographed stamp/signature with automatic white-background removal, save for reuse, drag to place, and resize interactively.
- **Offline OCR (English + বাংলা):** Self-hosted, lazy-downloaded Tesseract.js (`eng` + `ben`, Apache-2.0) — extract and copy text completely offline in airplane mode, and **search your entire document library by scanned text**.
- **Smart PDF / JPG Export & Single-File Backup:** Choose **A4 / Letter / Fit** and **Small / Medium / Original** with **live estimated file size**, native iOS/Android Share Sheet, Merge Documents, and 1-file `.clearscan` full backup & non-destructive restore.

---

## Use Without Installing — Or Install as PWA / APK

### iPhone / iPad (Safari — Zero Install Needed, or Add to Home Screen)
1. Open **[https://sayedmdsafwan.github.io/ClearScan/](https://sayedmdsafwan.github.io/ClearScan/)** directly in **Safari** — works immediately without installing anything!
2. Optional for full-screen offline Home Screen app: tap **Share** (`↑`) → **Add to Home Screen** → **Add**. Updates automatically on every release.

### Android
- **Instant Web App / PWA:** Open **[https://sayedmdsafwan.github.io/ClearScan/](https://sayedmdsafwan.github.io/ClearScan/)** in Chrome — use immediately or tap **Install App**.
- **Signed Native APK (Android 7–17, Target SDK 37):** Download `ClearScan-release.apk` from **[GitHub Releases](https://github.com/sayedmdsafwan/ClearScan/releases/latest)**.

---

## Automated Verification

```bash
node tools/test_cv.js
```

---

## Links

- **Live PWA:** [https://sayedmdsafwan.github.io/ClearScan/](https://sayedmdsafwan.github.io/ClearScan/)
- **Signed Android APK:** [GitHub Releases](https://github.com/sayedmdsafwan/ClearScan/releases/latest)
- **Safwan Apps Hub:** [https://sayedmdsafwan.github.io/](https://sayedmdsafwan.github.io/)
- **Agent / Maintainer Guide:** [AGENTS.md](./AGENTS.md)

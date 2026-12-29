# Snap & Gone

A Manifest V3 browser extension for Chrome and Brave that lets you snap your fingers in **Google Meet** and **Microsoft Teams** web calls to dissolve into dust, reveal your empty room, and mute your microphone—then snap again to return.

Everything runs **100% locally** in your browser using MediaPipe WebAssembly models. There are no uploads, analytics, or external servers.

## Supported Sites

- `https://meet.google.com/*`
- `https://teams.microsoft.com/*`
- `https://teams.live.com/*`
- `https://teams.cloud.microsoft/*`

## Installation (Chrome / Brave)

1. Clone or download this repository.
   - Pre-downloaded MediaPipe models are included in `models/`:
     - `models/hand_landmarker.task`
     - `models/selfie_segmenter.tflite`
2. Open `chrome://extensions` (or `brave://extensions` in Brave).
3. Enable **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the `snap-gone` folder.
5. Open or reload Google Meet or Microsoft Teams and turn your camera on.

## Usage

You can control Snap & Gone from the **toolbar extension popup** or via keyboard shortcuts & gestures:

| Action | Shortcut / Control |
| --- | --- |
| Save empty room background (3s countdown to step out of frame) | `Alt + Shift + B` (`Option + Shift + B` on macOS) or **Save Empty Room (3s)** in popup |
| Vanish to dust & mute mic / Return & unmute mic | Pinch thumb & middle finger, then snap (or silent pinch hold when enabled) |
| Manual vanish / return toggle | `Alt + Shift + S` (`Option + Shift + S` on macOS) or **Vanish Now / Come Back** in popup |

### Toolbar Popup Features

Click the **Snap & Gone** icon in your browser toolbar to adjust settings live during an active call (no reload required):

- **Live Call Controls** — See connection/camera/GONE status, trigger **Save Empty Room (3s)**, or toggle **Vanish Now / Come Back** (plus a `GONE` badge on the toolbar icon while vanished).
- **Trigger Mode** — Choose **Pinch + Snap sound**, **Silent Pinch Hold (0.8s)** (no sound needed), or **Keyboard / Popup only**.
- **Snap Sensitivity** — Tune audio click + pinch tolerance (`0%–100%`).
- **Dust Dissolve Speed** — Fast (`0.8s`), Normal (`1.6s`), or Dramatic (`2.6s`).
- **Auto-mute Mic when GONE** — Toggle automatic microphone muting while vanished.
- **Clean HUD / Show On-Page Badge** — Switch between clean status messages and live pinch debug ratios, or hide the floating badge completely.

## Architecture

- **`manifest.json`** — MV3 extension manifest configuring popup UI, storage/tabs/offscreen permissions, content scripts, and web-accessible resources.
- **`popup.html` / `popup.css` / `popup.js`** — Toolbar popup control panel synced live with active Meet/Teams tabs via `chrome.storage.local` and `chrome.tabs`.
- **`inject.js`** — Runs in `MAIN` world; wraps `navigator.mediaDevices.getUserMedia`, preserves state (`plate`, `gone`, animation progress, muted mic tracks) across repeated `getUserMedia` calls and camera toggles, renders the dust dissolve canvas stream, and runs audio click + pinch detection.
- **`bridge.js`** — Runs in `ISOLATED` world; syncs settings and commands, reads bundled `.wasm` / model files for `MAIN` world, and relays inference to the offscreen runner when host page CSP blocks WebAssembly in `MAIN` world (e.g., Microsoft Teams).
- **`background.js`** — MV3 service worker that initializes default settings, updates tab toolbar badges, manages the offscreen document lifecycle, and provides fallback asset reads.
- **`offscreen.html` / `offscreen.js`** — Isolated extension context (`'wasm-unsafe-eval'`) used to run MediaPipe WebAssembly when host page security rules restrict Wasm in the page context.
- **`vendor/`** — Bundled MediaPipe Vision JS & Wasm runtime (`vision.js`, `loader.js`, `vision.wasm`).
- **`models/`** — Bundled MediaPipe models (`hand_landmarker.task`, `selfie_segmenter.tflite`).

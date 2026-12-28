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

| Action | Shortcut / Gesture |
| --- | --- |
| Save empty room background (3s countdown to step out of frame) | `Alt + Shift + B` (`Option + Shift + B` on macOS) |
| Vanish to dust & mute mic / Return & unmute mic | Pinch thumb & middle finger, then snap |
| Manual vanish / return toggle (for testing without snapping) | `Alt + Shift + S` (`Option + Shift + S` on macOS) |

### Tips

- Click once on the call page so browser audio capture can resume if `AudioContext` starts suspended.
- Look for the status badge in the top-left corner (`Snap: ...`) for feedback (`leave the frame...`, `room saved. Pinch and snap!`, `pinch detected — snap!`, `GONE, mic muted`, `you are back`).
- To re-capture your empty room at any time, press `Alt + Shift + B` (`Option + Shift + B` on macOS) again.

## Architecture

- **`manifest.json`** — MV3 extension manifest configuring content scripts, web-accessible resources, and offscreen permissions.
- **`inject.js`** — Runs in `MAIN` world; wraps `navigator.mediaDevices.getUserMedia`, preserves state (`plate`, `gone`, animation progress, muted mic tracks) across repeated `getUserMedia` calls and camera toggles, renders the dust dissolve canvas stream, and runs audio click + pinch correlation.
- **`bridge.js`** — Runs in `ISOLATED` world; reads bundled `.wasm` / model files for `MAIN` world and relays inference to the offscreen runner when host page CSP blocks WebAssembly in `MAIN` world (e.g., Microsoft Teams).
- **`background.js`** — MV3 service worker that manages the offscreen document lifecycle and fallback asset reads.
- **`offscreen.html` / `offscreen.js`** — Isolated extension context (`'wasm-unsafe-eval'`) used to run MediaPipe WebAssembly when host page security rules restrict Wasm in the page context.
- **`vendor/`** — Bundled MediaPipe Vision JS & Wasm runtime (`vision.js`, `loader.js`, `vision.wasm`).
- **`models/`** — Bundled MediaPipe models (`hand_landmarker.task`, `selfie_segmenter.tflite`).

(() => {
  const Factory = self.ModuleFactory || (typeof ModuleFactory !== 'undefined' ? ModuleFactory : null);
  let enginePromise = null;
  let lastHandTs = 0;
  let lastSegTs = 0;

  function base64ToBytes(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  function bytesToBase64(bytes) {
    let out = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      out += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(out);
  }

  async function readLocalAsset(path) {
    const resp = await fetch(chrome.runtime.getURL(path));
    if (!resp.ok) throw new Error(`Failed to fetch ${path}: ${resp.status}`);
    return resp.arrayBuffer();
  }

  function loadEngine() {
    if (!enginePromise) {
      enginePromise = (async () => {
        try {
          const V = self.__snapVision;
          if (!Factory || !V) {
            throw new Error('MediaPipe vision scripts unavailable in offscreen document');
          }
          const [wasm, hand, seg] = await Promise.all([
            readLocalAsset('vendor/vision.wasm'),
            readLocalAsset('models/hand_landmarker.task'),
            readLocalAsset('models/selfie_segmenter.tflite')
          ]);
          const make = (Task, buf, extra) => {
            self.ModuleFactory = Factory;
            self.Module = { wasmBinary: wasm, locateFile: f => f };
            return Task.createFromOptions(
              { wasmLoaderPath: '', wasmBinaryPath: '' },
              { baseOptions: { modelAssetBuffer: new Uint8Array(buf) }, runningMode: 'VIDEO', ...extra }
            );
          };
          const hands = await make(V.HandLandmarker, hand, {
            numHands: 2,
            minHandDetectionConfidence: 0.4,
            minHandPresenceConfidence: 0.4,
            minTrackingConfidence: 0.4
          });
          const cut = await make(V.ImageSegmenter, seg, {
            outputConfidenceMasks: true,
            outputCategoryMask: false
          });
          return { hands, cut };
        } catch (err) {
          enginePromise = null;
          throw err;
        }
      })();
    }
    return enginePromise;
  }

  function detectPinchFromLandmarks(landmarksList, w, h) {
    const minScale = Math.max(12, w * 0.03);
    for (const l of landmarksList) {
      const dist = (a, b) => Math.hypot((l[a].x - l[b].x) * w, (l[a].y - l[b].y) * h);
      const palmScale = Math.max(dist(0, 9), dist(5, 17), dist(0, 5));
      if (palmScale < minScale) continue;
      const pinchDist = Math.min(dist(4, 12), dist(4, 11));
      if (pinchDist < 0.48 * palmScale) return true;
    }
    return false;
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.target !== 'offscreen') return;

    if (message.type === 'init') {
      (async () => {
        try {
          await loadEngine();
          sendResponse({ ok: true });
        } catch (err) {
          sendResponse({ ok: false, error: String(err) });
        }
      })();
      return true;
    }

    if (message.type === 'infer') {
      (async () => {
        let bitmap = null;
        try {
          const { hands, cut } = await loadEngine();
          const jpegBytes = base64ToBytes(message.jpegB64);
          bitmap = await createImageBitmap(new Blob([jpegBytes], { type: 'image/jpeg' }));

          const w = bitmap.width;
          const h = bitmap.height;
          let pinched = false;
          let mw = 0;
          let mh = 0;
          let alphaB64 = null;

          if (message.wantHands) {
            lastHandTs = Math.max(lastHandTs + 1, Math.floor(message.ts || performance.now()));
            const res = hands.detectForVideo(bitmap, lastHandTs);
            if (res?.landmarks?.length) {
              pinched = detectPinchFromLandmarks(res.landmarks, w, h);
            }
          }

          if (message.wantSeg) {
            lastSegTs = Math.max(lastSegTs + 1, Math.floor(message.ts || performance.now()));
            cut.segmentForVideo(bitmap, lastSegTs, r => {
              const m = r?.confidenceMasks?.[0];
              if (!m) return;
              const a = m.getAsFloat32Array();
              mw = m.width;
              mh = m.height;
              const u8 = new Uint8Array(a.length);
              for (let i = 0; i < a.length; i++) {
                u8[i] = Math.max(0, Math.min(1, (a[i] - 0.15) * 2)) * 255;
              }
              alphaB64 = bytesToBase64(u8);
              m.close?.();
            });
          }

          sendResponse({ ok: true, pinched, mw, mh, alphaB64 });
        } catch (err) {
          sendResponse({ ok: false, error: String(err) });
        } finally {
          bitmap?.close();
        }
      })();
      return true;
    }
  });
})();

// Reads bundled extension files, syncs settings/commands, and bridges offscreen inference
(() => {
  if (self.__snapBridgeInstalled) return;
  self.__snapBridgeInstalled = true;

  const ASSET_PATHS = [
    'vendor/vision.wasm',
    'models/hand_landmarker.task',
    'models/selfie_segmenter.tflite'
  ];

  const DEFAULT_SETTINGS = {
    autoMute: true,
    cleanHud: true,
    hudVisible: true,
    sensitivity: 60,
    triggerMode: 'pinch-snap',
    effectDurationMs: 1600
  };

  let cachedAssets = null;
  let offscreenInitPromise = null;
  let sendCanvas = null;
  let sendCtx = null;
  let cmdSeq = 0;
  const pendingCmds = new Map();

  function isTrustedWindowEvent(e) {
    return e.source === window && (e.origin === location.origin || location.origin === 'null');
  }

  function postBack(payload, transfer = []) {
    const targetOrigin = location.origin === 'null' ? '*' : location.origin;
    window.postMessage(payload, targetOrigin, transfer);
  }

  function bytesToBase64(bytes) {
    let out = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      out += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(out);
  }

  function base64ToBytes(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  async function pushStoredSettings() {
    try {
      const { snapSettings } = await chrome.storage.local.get('snapSettings');
      postBack({ snapSettings: { ...DEFAULT_SETTINGS, ...(snapSettings || {}) } });
    } catch {
      postBack({ snapSettings: { ...DEFAULT_SETTINGS } });
    }
  }

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local' || !changes.snapSettings) return;
    postBack({
      snapSettings: { ...DEFAULT_SETTINGS, ...(changes.snapSettings.newValue || {}) }
    });
  });

  function sendCommandToMain(command) {
    return new Promise((resolve, reject) => {
      const id = ++cmdSeq;
      const timer = setTimeout(() => {
        pendingCmds.delete(id);
        reject(new Error('Timed out waiting for page script response'));
      }, 2000);
      pendingCmds.set(id, {
        resolve: val => {
          clearTimeout(timer);
          resolve(val);
        }
      });
      postBack({ snapCommand: { id, command } });
    });
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message) return;

    if (message.type === 'snap-get-state' || message.type === 'snap-action') {
      (async () => {
        try {
          const command = message.type === 'snap-get-state' ? 'get-state' : message.action;
          const state = await sendCommandToMain(command);
          sendResponse({ ok: true, state });
        } catch (err) {
          sendResponse({ ok: false, error: String(err) });
        }
      })();
      return true;
    }
  });

  async function readAssets() {
    if (!cachedAssets) {
      cachedAssets = (async () => {
        try {
          return await Promise.all(
            ASSET_PATHS.map(async p => {
              const resp = await fetch(chrome.runtime.getURL(p));
              if (!resp.ok) throw new Error(`Failed to fetch ${p}: ${resp.status}`);
              return resp.arrayBuffer();
            })
          );
        } catch {
          const res = await chrome.runtime.sendMessage({ type: 'snap-fetch-assets' });
          if (!res?.ok) throw new Error(res?.error || 'Background asset fetch failed');
          return res.files.map(b => base64ToBytes(b).buffer);
        }
      })();
    }
    try {
      const bufs = await cachedAssets;
      return bufs.map(b => b.slice(0));
    } catch (err) {
      cachedAssets = null;
      throw err;
    }
  }

  async function ensureOffscreenReady() {
    if (!offscreenInitPromise) {
      offscreenInitPromise = (async () => {
        try {
          const res = await chrome.runtime.sendMessage({ target: 'bg-offscreen', type: 'init' });
          if (!res?.ok) throw new Error(res?.error || 'Offscreen init failed');
          return true;
        } catch (err) {
          offscreenInitPromise = null;
          throw err;
        }
      })();
    }
    return offscreenInitPromise;
  }

  async function runOffscreenInfer(bitmap, req) {
    const maxW = 256;
    const scale = bitmap.width > maxW ? maxW / bitmap.width : 1;
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    if (!sendCanvas || sendCanvas.width !== w || sendCanvas.height !== h) {
      sendCanvas = new OffscreenCanvas(w, h);
      sendCtx = sendCanvas.getContext('2d');
    }
    sendCtx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close();
    bitmap = null;

    const blob = await sendCanvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 });
    const jpegB64 = bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
    const res = await chrome.runtime.sendMessage({
      target: 'bg-offscreen',
      type: 'infer',
      wantHands: req.wantHands,
      wantSeg: req.wantSeg,
      pinchRatioMax: req.pinchRatioMax,
      jpegB64,
      ts: req.ts
    });
    if (!res?.ok) throw new Error(res?.error || 'Offscreen inference failed');
    const alpha = res.alphaB64 ? base64ToBytes(res.alphaB64) : null;
    return {
      pinched: !!res.pinched,
      pinchRatio: res.pinchRatio ?? null,
      extRatio: res.extRatio ?? null,
      alpha,
      mw: res.mw || 0,
      mh: res.mh || 0
    };
  }

  window.addEventListener('message', async e => {
    if (!isTrustedWindowEvent(e)) return;

    if (e.data === 'snap-need-settings') {
      await pushStoredSettings();
      return;
    }

    if (e.data?.snapStateChanged) {
      chrome.runtime.sendMessage({
        type: 'snap-badge-state',
        gone: !!e.data.snapStateChanged.gone
      }).catch(() => {});
      return;
    }

    if (e.data?.snapCommandResult) {
      const res = e.data.snapCommandResult;
      if (pendingCmds.has(res.id)) {
        const { resolve } = pendingCmds.get(res.id);
        pendingCmds.delete(res.id);
        resolve(res.state);
      }
      return;
    }

    if (e.data === 'snap-need') {
      try {
        const files = await readAssets();
        postBack({ snapFiles: files }, files);
      } catch (err) {
        postBack({ snapError: String(err) });
      }
      return;
    }

    if (e.data?.snapRemoteInit) {
      try {
        await ensureOffscreenReady();
        postBack({ snapRemoteReady: true, mode: 'offscreen' });
      } catch (err) {
        postBack({ snapRemoteError: String(err) });
      }
      return;
    }

    if (e.data?.snapInfer) {
      const req = e.data.snapInfer;
      let bitmap = e.data.bitmap || null;
      try {
        if (!bitmap) throw new Error('Missing ImageBitmap for inference');
        await ensureOffscreenReady();
        const out = await runOffscreenInfer(bitmap, req);
        bitmap = null;
        postBack(
          { snapInferResult: { id: req.id, ...out } },
          out.alpha ? [out.alpha.buffer] : []
        );
      } catch (err) {
        if (bitmap) bitmap.close();
        postBack({ snapInferResult: { id: req.id, error: String(err) } });
      }
    }
  });

  pushStoredSettings();
})();

const OFFSCREEN_PATH = 'offscreen.html';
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

let creatingOffscreen = null;

function bytesToBase64(bytes) {
  let out = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(out);
}

async function ensureOffscreenDocument() {
  const url = chrome.runtime.getURL(OFFSCREEN_PATH);
  const existing = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [url]
  });
  if (existing.length > 0) return;

  if (!creatingOffscreen) {
    creatingOffscreen = (async () => {
      try {
        await chrome.offscreen.createDocument({
          url: OFFSCREEN_PATH,
          reasons: ['BLOBS'],
          justification: 'Run local MediaPipe WebAssembly models isolated from host page CSP'
        });
      } finally {
        creatingOffscreen = null;
      }
    })();
  }
  await creatingOffscreen;
}

chrome.runtime.onInstalled.addListener(async () => {
  const { snapSettings } = await chrome.storage.local.get('snapSettings');
  await chrome.storage.local.set({
    snapSettings: { ...DEFAULT_SETTINGS, ...(snapSettings || {}) }
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message) return;

  if (message.type === 'snap-badge-state' && sender.tab?.id != null) {
    (async () => {
      try {
        const text = message.gone ? 'GONE' : '';
        await chrome.action.setBadgeText({ tabId: sender.tab.id, text });
        if (message.gone) {
          await chrome.action.setBadgeBackgroundColor({
            tabId: sender.tab.id,
            color: '#d93025'
          });
        }
      } catch {
        // Tab may have closed
      }
    })();
    return;
  }

  if (message.type === 'snap-fetch-assets') {
    (async () => {
      try {
        const files = await Promise.all(
          ASSET_PATHS.map(async path => {
            const resp = await fetch(chrome.runtime.getURL(path));
            if (!resp.ok) throw new Error(`Failed to fetch ${path}: ${resp.status}`);
            const buf = await resp.arrayBuffer();
            return bytesToBase64(new Uint8Array(buf));
          })
        );
        sendResponse({ ok: true, files });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.target === 'bg-offscreen') {
    (async () => {
      try {
        await ensureOffscreenDocument();
        let response;
        try {
          response = await chrome.runtime.sendMessage({
            ...message,
            target: 'offscreen'
          });
        } catch {
          await ensureOffscreenDocument();
          response = await chrome.runtime.sendMessage({
            ...message,
            target: 'offscreen'
          });
        }
        sendResponse(response);
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }
});

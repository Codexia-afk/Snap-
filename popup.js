const SUPPORTED_URLS = [
  'https://meet.google.com/*',
  'https://teams.microsoft.com/*',
  'https://teams.live.com/*',
  'https://teams.cloud.microsoft/*'
];

const DEFAULT_SETTINGS = {
  autoMute: true,
  cleanHud: true,
  hudVisible: true,
  sensitivity: 60,
  triggerMode: 'pinch-snap',
  effectDurationMs: 1600
};

let activeTabId = null;
let pollTimer = 0;

function isSupportedUrl(url) {
  if (!url) return false;
  return (
    url.startsWith('https://meet.google.com/') ||
    url.startsWith('https://teams.microsoft.com/') ||
    url.startsWith('https://teams.live.com/') ||
    url.startsWith('https://teams.cloud.microsoft/')
  );
}

async function findTargetTab() {
  const [current] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (current && isSupportedUrl(current.url)) return current;
  const callTabs = await chrome.tabs.query({ url: SUPPORTED_URLS });
  return callTabs[0] || null;
}

function formatHost(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return 'Call tab';
  }
}

function renderState(tab, state, errorMsg = '') {
  const targetLabel = document.getElementById('targetLabel');
  const statusPill = document.getElementById('statusPill');
  const statusGlyph = document.getElementById('statusGlyph');
  const statusText = document.getElementById('statusText');
  const captureBtn = document.getElementById('captureBtn');
  const toggleBtn = document.getElementById('toggleBtn');
  const callHint = document.getElementById('callHint');

  if (!tab) {
    targetLabel.textContent = 'No Meet / Teams tab open';
    statusPill.dataset.state = 'idle';
    statusGlyph.textContent = '○';
    statusText.textContent = 'Standby';
    captureBtn.disabled = true;
    toggleBtn.disabled = true;
    toggleBtn.dataset.gone = 'false';
    toggleBtn.textContent = 'Vanish Now';
    callHint.hidden = false;
    callHint.textContent = 'Open Google Meet or Microsoft Teams to control a live call. Changes below still save.';
    return;
  }

  targetLabel.textContent = formatHost(tab.url);

  if (!state) {
    statusPill.dataset.state = 'idle';
    statusGlyph.textContent = '!';
    statusText.textContent = 'Reload tab';
    captureBtn.disabled = true;
    toggleBtn.disabled = true;
    toggleBtn.dataset.gone = 'false';
    toggleBtn.textContent = 'Vanish Now';
    callHint.hidden = false;
    callHint.textContent = errorMsg || 'Reload your Meet or Teams tab once so Snap & Gone connects.';
    return;
  }

  callHint.hidden = true;
  captureBtn.disabled = !state.hasPipeline || state.isCapturing;
  captureBtn.textContent = state.isCapturing ? 'Step out (saving…)' : 'Save Empty Room (3s)';

  toggleBtn.dataset.gone = String(Boolean(state.gone));
  if (state.gone) {
    statusPill.dataset.state = 'gone';
    statusGlyph.textContent = '◆';
    statusText.textContent = 'GONE';
    toggleBtn.disabled = false;
    toggleBtn.textContent = 'Come Back';
  } else if (!state.hasPipeline) {
    statusPill.dataset.state = 'idle';
    statusGlyph.textContent = '○';
    statusText.textContent = 'Camera off';
    toggleBtn.disabled = true;
    toggleBtn.textContent = 'Vanish Now';
    callHint.hidden = false;
    callHint.textContent = 'Turn your camera on in the call to save your room.';
  } else if (!state.hasPlate) {
    statusPill.dataset.state = 'idle';
    statusGlyph.textContent = '○';
    statusText.textContent = 'No room saved';
    toggleBtn.disabled = true;
    toggleBtn.textContent = 'Vanish Now';
  } else {
    statusPill.dataset.state = 'ready';
    statusGlyph.textContent = '●';
    statusText.textContent = state.pinchArmed ? 'Pinch armed' : 'Ready';
    toggleBtn.disabled = false;
    toggleBtn.textContent = 'Vanish Now';
  }
}

async function refreshTabState() {
  const tab = await findTargetTab();
  activeTabId = tab?.id ?? null;
  if (!tab) {
    renderState(null, null);
    return;
  }
  try {
    const resp = await chrome.tabs.sendMessage(tab.id, { type: 'snap-get-state' });
    if (resp?.ok) {
      renderState(tab, resp.state);
    } else {
      renderState(tab, null, resp?.error);
    }
  } catch {
    renderState(tab, null);
  }
}

async function sendTabAction(action) {
  if (activeTabId == null) return;
  try {
    const resp = await chrome.tabs.sendMessage(activeTabId, { type: 'snap-action', action });
    if (resp?.ok) {
      const tab = await chrome.tabs.get(activeTabId);
      renderState(tab, resp.state);
    }
  } catch {
    await refreshTabState();
  }
}

function readSettingsFromForm() {
  return {
    triggerMode: document.getElementById('triggerMode').value,
    sensitivity: Number(document.getElementById('sensitivity').value),
    effectDurationMs: Number(document.getElementById('effectDurationMs').value),
    autoMute: document.getElementById('autoMute').checked,
    cleanHud: document.getElementById('cleanHud').checked,
    hudVisible: document.getElementById('hudVisible').checked
  };
}

function writeSettingsToForm(s) {
  document.getElementById('triggerMode').value = s.triggerMode;
  document.getElementById('sensitivity').value = String(s.sensitivity);
  document.getElementById('sensitivityOut').textContent = `${s.sensitivity}%`;
  document.getElementById('effectDurationMs').value = String(s.effectDurationMs);
  document.getElementById('autoMute').checked = Boolean(s.autoMute);
  document.getElementById('cleanHud').checked = Boolean(s.cleanHud);
  document.getElementById('hudVisible').checked = Boolean(s.hudVisible);
}

async function saveSettings() {
  try {
    const settings = readSettingsFromForm();
    document.getElementById('sensitivityOut').textContent = `${settings.sensitivity}%`;
    await chrome.storage.local.set({ snapSettings: settings });
  } catch (err) {
    console.error('Failed to save settings:', err);
  }
}

document.addEventListener('DOMContentLoaded', async () => {
  const isMac = /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
  const mod = isMac ? 'Option' : 'Alt';
  document.getElementById('shortcutHint').textContent =
    `Shortcuts: ${mod}+Shift+B (save) · ${mod}+Shift+S (toggle)`;

  const { snapSettings } = await chrome.storage.local.get('snapSettings');
  writeSettingsToForm({ ...DEFAULT_SETTINGS, ...(snapSettings || {}) });

  const form = document.getElementById('settingsForm');
  form.addEventListener('input', () => {
    saveSettings();
  });
  form.addEventListener('change', () => {
    saveSettings();
  });

  document.getElementById('captureBtn').addEventListener('click', () => {
    sendTabAction('capture');
  });
  document.getElementById('toggleBtn').addEventListener('click', () => {
    sendTabAction('toggle');
  });

  await refreshTabState();
  pollTimer = setInterval(refreshTabState, 450);
});

window.addEventListener('unload', () => {
  clearInterval(pollTimer);
});

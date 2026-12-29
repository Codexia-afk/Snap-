(() => {
  if (self.__snapGoneInstalled) return;
  self.__snapGoneInstalled = true;

  const md = navigator.mediaDevices;
  if (!md || typeof md.getUserMedia !== 'function') return;

  const {
    canRunWasm,
    createVisionEngine,
    detectPinchFromLandmarks,
    quantizeConfidenceMask
  } = (() => {
    const MIN_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const Factory = self.ModuleFactory || (typeof ModuleFactory !== 'undefined' ? ModuleFactory : null);

    async function canRunWasmLocal() {
      try {
        const mod = new WebAssembly.Module(MIN_WASM);
        await WebAssembly.instantiate(mod);
        return true;
      } catch {
        return false;
      }
    }

    async function createVisionEngineLocal(wasm, handBuf, segBuf) {
      const factory = Factory || self.ModuleFactory;
      const V = self.__snapVision;
      if (!factory || !V) {
        throw new Error('MediaPipe vision scripts unavailable in MAIN world');
      }
      const prevFactory = self.ModuleFactory;
      const prevModule = self.Module;
      const make = async (Task, buf, extra) => {
        self.ModuleFactory = factory;
        self.Module = { wasmBinary: wasm, locateFile: f => f };
        try {
          return await Task.createFromOptions(
            { wasmLoaderPath: '', wasmBinaryPath: '' },
            { baseOptions: { modelAssetBuffer: new Uint8Array(buf) }, runningMode: 'VIDEO', ...extra }
          );
        } finally {
          self.ModuleFactory = prevFactory;
          self.Module = prevModule;
        }
      };
      const hands = await make(V.HandLandmarker, handBuf, {
        numHands: 2,
        minHandDetectionConfidence: 0.4,
        minHandPresenceConfidence: 0.4,
        minTrackingConfidence: 0.4
      });
      const cut = await make(V.ImageSegmenter, segBuf, {
        outputConfidenceMasks: true,
        outputCategoryMask: false
      });
      return { hands, cut };
    }

    function detectPinch(worldLandmarksList, pinchRatioMax = 0.42) {
      let best = null;
      for (const l of worldLandmarksList) {
        const dist = (a, b) =>
          Math.hypot(l[a].x - l[b].x, l[a].y - l[b].y, l[a].z - l[b].z);
        const palm = dist(0, 9);
        if (!palm) continue;
        const pinchRatio = Math.min(dist(4, 12), dist(4, 11)) / palm;
        const extRatio = dist(0, 12) / palm;
        const pinched = pinchRatio < pinchRatioMax && extRatio > 0.75;
        if (
          !best ||
          (pinched && !best.pinched) ||
          (pinched === best.pinched && pinchRatio < best.pinchRatio)
        ) {
          best = { pinched, pinchRatio, extRatio };
        }
      }
      return best || { pinched: false, pinchRatio: null, extRatio: null };
    }

    function quantizeMask(floatArr, outBuf) {
      const u8 = outBuf && outBuf.length === floatArr.length ? outBuf : new Uint8Array(floatArr.length);
      for (let i = 0; i < floatArr.length; i++) {
        u8[i] = Math.max(0, Math.min(1, (floatArr[i] - 0.15) * 2)) * 255;
      }
      return u8;
    }

    return {
      canRunWasm: canRunWasmLocal,
      createVisionEngine: createVisionEngineLocal,
      detectPinchFromLandmarks: detectPinch,
      quantizeConfidenceMask: quantizeMask
    };
  })();

  const realGUM = md.getUserMedia.bind(md);
  const targetOrigin = location.origin === 'null' ? '*' : location.origin;

  const DEFAULT_SETTINGS = {
    autoMute: true,
    cleanHud: true,
    hudVisible: true,
    sensitivity: 60,
    triggerMode: 'pinch-snap',
    effectDurationMs: 1600
  };
  let settings = { ...DEFAULT_SETTINGS };

  // Persistent state across multiple getUserMedia calls and camera toggles
  const mics = new Set();
  const mutedByUs = new Set();
  const activePipelines = new Set();

  let enginePromise = null;
  let loadedEngine = null;
  let gone = false;
  let p = 0;
  let plate = null;
  let lastBadgeText = '';
  let bodyWaitAttached = false;
  let captureGen = 0;
  let isCapturing = false;
  let lastAudioDeviceId = null;

  // Shared animation & detection drivers (one instance regardless of pipeline count)
  let rafId = 0;
  let hiddenTimerId = 0;
  let driversRunning = false;
  let lastAnimTime = 0;
  let lastRenderTime = 0;
  let lastHandAttempt = 0;
  let lastHandTs = 0;
  let lastSegTs = 0;
  let pinchTime = -Infinity;
  let pinchStreak = 0;
  let pinchHoldStart = -Infinity;
  let pinchHoldFired = false;
  let lastSnapTime = -Infinity;
  let lastClickNoteTime = -Infinity;
  let pinchHintTimer = 0;

  // Shared audio snap detector state
  let audioGen = 0;
  let audioAc = null;
  let audioMic = null;
  let audioSrc = null;
  let audioNode = null;
  let audioGain = null;
  let audioAbort = null;
  let hpState = 0;
  let prevSample = 0;
  let hpFloor = 0.004;

  // Remote inference RPC state (used when host CSP blocks Wasm in MAIN world)
  let inferSeq = 0;
  const pendingInfers = new Map();
  let remoteListenerAttached = false;

  function isTrustedWindowEvent(e) {
    return e.source === window && (e.origin === location.origin || location.origin === 'null');
  }

  function ensureRemoteListener() {
    if (remoteListenerAttached) return;
    remoteListenerAttached = true;
    window.addEventListener('message', e => {
      if (!isTrustedWindowEvent(e)) return;
      const res = e.data?.snapInferResult;
      if (!res || !pendingInfers.has(res.id)) return;
      const { resolve } = pendingInfers.get(res.id);
      pendingInfers.delete(res.id);
      resolve(res);
    });
  }

  function getSensitivityParams() {
    const t = Math.max(0, Math.min(1, Number(settings.sensitivity ?? 60) / 100));
    const inv = 1 - t;
    return {
      pinchRatioMax: 0.32 + t * 0.18,
      hpPeakMin: 0.005 + inv * inv * 0.04,
      peakMin: 0.008 + inv * inv * 0.05,
      floorMult: 6.0 - t * 2.8,
      crestMin: 2.6 - t * 0.9,
      hpCrestMin: 2.8 - t * 0.9,
      hfRatioMin: 0.18 - t * 0.11
    };
  }

  function getStateSnapshot() {
    return {
      hasPipeline: activePipelines.size > 0,
      hasPlate: Boolean(plate),
      gone,
      isCapturing,
      p,
      audioState: !audioMic ? 'no-mic' : audioAc?.state || 'pending',
      pinchArmed: performance.now() - pinchTime < 1000
    };
  }

  function notifyTabBadge() {
    window.postMessage({ snapStateChanged: { gone } }, targetOrigin);
  }

  function badge(text) {
    lastBadgeText = text;
    if (!document.body) {
      if (!bodyWaitAttached) {
        bodyWaitAttached = true;
        window.addEventListener(
          'DOMContentLoaded',
          () => {
            if (lastBadgeText) badge(lastBadgeText);
          },
          { once: true }
        );
      }
      return;
    }
    let b = document.getElementById('snap-badge');
    if (!settings.hudVisible) {
      if (b) b.style.display = 'none';
      return;
    }
    if (!b) {
      b = document.createElement('div');
      b.id = 'snap-badge';
      b.style.cssText =
        'position:fixed;left:12px;top:12px;z-index:2147483647;padding:6px 10px;' +
        'border-radius:8px;background:#000c;color:#fff;font:13px sans-serif;pointer-events:none';
      document.body.appendChild(b);
    }
    b.style.display = '';
    b.textContent = 'Snap: ' + text;
  }

  function refreshIdleBadge() {
    if (gone) return badge(settings.autoMute ? 'GONE, mic muted' : 'GONE');
    if (plate) {
      if (settings.triggerMode === 'pinch-hold') return badge('room saved — hold pinch to vanish');
      if (settings.triggerMode === 'keyboard-only') return badge('room saved — Alt+Shift+S to vanish');
      return badge('room saved. Pinch and snap!');
    }
    return badge('press Alt+Shift+B, then leave the frame');
  }

  function pruneMics() {
    for (const t of mics) {
      if (t.readyState === 'ended') {
        mics.delete(t);
        mutedByUs.delete(t);
      }
    }
  }

  function registerAudioTrack(track) {
    if (!track || mics.has(track)) return;
    mics.add(track);
    if (typeof track.clone === 'function' && !track.__snapCloneWrapped) {
      const origClone = track.clone.bind(track);
      track.clone = () => {
        const cloned = origClone();
        registerAudioTrack(cloned);
        return cloned;
      };
      track.__snapCloneWrapped = true;
    }
    if (gone && track.readyState === 'live' && track.enabled) {
      track.enabled = false;
      mutedByUs.add(track);
    }
  }

  function applyMicMuteState() {
    pruneMics();
    if (gone && settings.autoMute) {
      for (const t of mics) {
        if (t.readyState === 'live' && t.enabled) {
          t.enabled = false;
          mutedByUs.add(t);
        }
      }
    } else {
      for (const t of mutedByUs) {
        if (t.readyState === 'live') t.enabled = true;
      }
      mutedByUs.clear();
    }
  }

  function toggle() {
    if (!gone && !plate) {
      badge('press Alt+Shift+B first, then leave the frame');
      return;
    }
    clearTimeout(pinchHintTimer);
    gone = !gone;
    if (gone && p === 0) p = 0.001;
    applyMicMuteState();
    notifyTabBadge();
    badge(gone ? (settings.autoMute ? 'GONE, mic muted' : 'GONE') : 'you are back');
  }

  const makeCanvas = (w, h) => Object.assign(document.createElement('canvas'), { width: w, height: h });

  function drawCover(ctx, source, W, H) {
    const sw = source.width || source.videoWidth;
    const sh = source.height || source.videoHeight;
    if (!sw || !sh) return;
    if (sw === W && sh === H) {
      ctx.drawImage(source, 0, 0);
      return;
    }
    const scale = Math.max(W / sw, H / sh);
    const cw = W / scale;
    const ch = H / scale;
    ctx.drawImage(source, (sw - cw) * 0.5, (sh - ch) * 0.5, cw, ch, 0, 0, W, H);
  }

  function getPrimaryPipeline() {
    let best = null;
    for (const pl of activePipelines) {
      if (pl.video.readyState >= 2 && pl.W > 0 && pl.H > 0) best = pl;
    }
    return best;
  }

  async function captureRoomPlate() {
    const myGen = ++captureGen;
    const pl = getPrimaryPipeline();
    if (!pl) {
      badge('turn camera on first');
      return;
    }
    isCapturing = true;
    clearTimeout(pinchHintTimer);
    try {
      for (let i = 3; i > 0; i--) {
        badge(`leave the frame... ${i}`);
        await new Promise(r => setTimeout(r, 1000));
        if (myGen !== captureGen) return;
      }
      const livePl = getPrimaryPipeline();
      if (!livePl) {
        refreshIdleBadge();
        return;
      }
      const captured = makeCanvas(livePl.W, livePl.H);
      captured.getContext('2d').drawImage(livePl.video, 0, 0, livePl.W, livePl.H);
      plate = captured;
      refreshIdleBadge();
    } finally {
      if (myGen === captureGen) isCapturing = false;
    }
  }

  window.addEventListener('message', e => {
    if (!isTrustedWindowEvent(e)) return;

    if (e.data?.snapSettings) {
      const prevAutoMute = settings.autoMute;
      settings = { ...DEFAULT_SETTINGS, ...e.data.snapSettings };
      if (prevAutoMute !== settings.autoMute && gone) {
        applyMicMuteState();
      }
      if (!isCapturing) {
        if (!settings.hudVisible) badge(lastBadgeText);
        else if (lastBadgeText) refreshIdleBadge();
      }
      return;
    }

    if (e.data?.snapCommand) {
      const { id, command } = e.data.snapCommand;
      if (command === 'toggle') toggle();
      else if (command === 'capture') captureRoomPlate();
      window.postMessage(
        { snapCommandResult: { id, state: getStateSnapshot() } },
        targetOrigin
      );
    }
  });

  window.postMessage('snap-need-settings', targetOrigin);
  notifyTabBadge();

  window.addEventListener(
    'keydown',
    e => {
      if (!e.altKey || !e.shiftKey || e.repeat) return;
      if (e.code === 'KeyS') toggle();
      if (e.code === 'KeyB') captureRoomPlate();
    },
    true
  );

  function requestBridgeFiles() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        window.removeEventListener('message', onMsg);
        reject(new Error('Timed out waiting for extension model files'));
      }, 15000);

      function onMsg(e) {
        if (!isTrustedWindowEvent(e)) return;
        if (!(e.data?.snapFiles || e.data?.snapError)) return;
        clearTimeout(timer);
        window.removeEventListener('message', onMsg);
        if (e.data.snapError) reject(new Error(e.data.snapError));
        else resolve(e.data.snapFiles);
      }

      window.addEventListener('message', onMsg);
      window.postMessage('snap-need', targetOrigin);
    });
  }

  function initRemoteBridge() {
    ensureRemoteListener();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        window.removeEventListener('message', onMsg);
        reject(new Error('Timed out initializing extension vision worker'));
      }, 20000);

      function onMsg(e) {
        if (!isTrustedWindowEvent(e)) return;
        if (!(e.data?.snapRemoteReady || e.data?.snapRemoteError)) return;
        clearTimeout(timer);
        window.removeEventListener('message', onMsg);
        if (e.data.snapRemoteError) reject(new Error(e.data.snapRemoteError));
        else resolve({ mode: 'remote' });
      }

      window.addEventListener('message', onMsg);
      window.postMessage({ snapRemoteInit: true }, targetOrigin);
    });
  }

  function loadEngine() {
    if (!enginePromise) {
      enginePromise = (async () => {
        try {
          if (await canRunWasm()) {
            try {
              const [wasm, hand, seg] = await requestBridgeFiles();
              const { hands, cut } = await createVisionEngine(wasm, hand, seg);
              loadedEngine = { mode: 'main', hands, cut };
              return loadedEngine;
            } catch (mainErr) {
              console.warn('Snap & Gone: falling back from MAIN Wasm to isolated/offscreen:', mainErr);
            }
          }
          loadedEngine = await initRemoteBridge();
          return loadedEngine;
        } catch (err) {
          enginePromise = null;
          loadedEngine = null;
          throw err;
        }
      })();
    }
    return enginePromise;
  }

  function applyMaskAlpha(pl, alpha, mw, mh) {
    if (!alpha || !mw || !mh) return;
    pl.alpha = alpha;
    pl.mw = mw;
    pl.mh = mh;
    if (pl.mask.width !== mw || pl.mask.height !== mh) {
      pl.mask.width = mw;
      pl.mask.height = mh;
      pl.maskImg = pl.mc.createImageData(mw, mh);
    }
    const data = pl.maskImg.data;
    for (let i = 0; i < alpha.length; i++) {
      data[i * 4 + 3] = alpha[i];
    }
    pl.mc.putImageData(pl.maskImg, 0, 0);
  }

  async function requestRemoteInfer(pl, { wantHands, wantSeg, ts }) {
    if (pl.inferInFlight || pl.video.readyState < 2) return;
    pl.inferInFlight = true;
    const id = ++inferSeq;
    try {
      const maxW = wantSeg ? 320 : 256;
      const scale = pl.W > maxW ? maxW / pl.W : 1;
      const sw = Math.max(1, Math.round(pl.W * scale));
      const sh = Math.max(1, Math.round(pl.H * scale));
      if (!pl.sampleCanvas || pl.sampleCanvas.width !== sw || pl.sampleCanvas.height !== sh) {
        pl.sampleCanvas = makeCanvas(sw, sh);
        pl.sampleCtx = pl.sampleCanvas.getContext('2d');
      }
      pl.sampleCtx.drawImage(pl.video, 0, 0, sw, sh);
      const bitmap = await createImageBitmap(pl.sampleCanvas);
      const res = await new Promise(resolve => {
        const timer = setTimeout(() => {
          pendingInfers.delete(id);
          resolve({ error: 'Inference timeout' });
        }, 5000);
        pendingInfers.set(id, {
          resolve: val => {
            clearTimeout(timer);
            resolve(val);
          }
        });
        window.postMessage(
          {
            snapInfer: {
              id,
              ts,
              wantHands,
              wantSeg,
              pinchRatioMax: getSensitivityParams().pinchRatioMax
            },
            bitmap
          },
          targetOrigin,
          [bitmap]
        );
      });
      if (res.error) return;
      if (wantHands) {
        handlePinchCheck(
          {
            pinched: !!res.pinched,
            pinchRatio: res.pinchRatio ?? null,
            extRatio: res.extRatio ?? null
          },
          performance.now()
        );
      }
      if (wantSeg && res.alpha && res.mw && res.mh) {
        applyMaskAlpha(pl, res.alpha, res.mw, res.mh);
      }
    } catch {
      // Ignore transient frame transfer errors
    } finally {
      pl.inferInFlight = false;
    }
  }

  function handlePinchCheck(check, now) {
    if (check.pinched) {
      pinchStreak++;
      if (settings.triggerMode === 'pinch-hold') {
        if (pinchHoldStart === -Infinity) pinchHoldStart = now;
        if (!pinchHoldFired && now - pinchHoldStart >= 800 && now - lastSnapTime > 1800) {
          pinchHoldFired = true;
          lastSnapTime = now;
          toggle();
        }
      } else if (pinchStreak >= 2) {
        onPinchDetected(now);
      }
    } else {
      pinchStreak = 0;
      pinchHoldStart = -Infinity;
      pinchHoldFired = false;
    }
    updatePinchDebugBadge(check);
  }

  function updatePinchDebugBadge(check) {
    if (isCapturing) return;
    if (!settings.hudVisible) {
      const b = document.getElementById('snap-badge');
      if (b) b.style.display = 'none';
      return;
    }
    const goneLabel = settings.autoMute ? 'GONE, mic muted' : 'GONE';
    const now = performance.now();
    const armed =
      settings.triggerMode === 'pinch-hold'
        ? pinchHoldStart !== -Infinity && !pinchHoldFired
        : pinchStreak >= 2 || now - pinchTime < 1000;

    if (settings.cleanHud) {
      if (gone) return badge(goneLabel);
      if (settings.triggerMode === 'pinch-hold') {
        return badge(armed ? 'hold pinch to vanish…' : 'room saved — hold pinch to vanish');
      }
      if (settings.triggerMode === 'keyboard-only') {
        return badge('room saved — Alt+Shift+S to vanish');
      }
      if (!audioMic) return badge('mic blocked — use Alt+Shift+S');
      if (audioAc?.state === 'suspended') return badge('click page once for snap audio');
      return badge(armed ? 'pinch ready — snap!' : 'room saved — pinch & snap');
    }

    const prefix = gone ? `${goneLabel} | ` : '';
    const audioSuffix =
      settings.triggerMode !== 'pinch-snap'
        ? ''
        : !audioMic
          ? ' | mic blocked'
          : audioAc?.state === 'suspended'
            ? ' | click page for audio'
            : now - lastClickNoteTime < 900
              ? ' | snap heard'
              : '';
    if (check.pinchRatio === null) {
      badge(`${prefix}${armed ? 'PINCH armed — snap!' : 'no hand — no pinch'}${audioSuffix}`);
      return;
    }
    badge(
      `${prefix}4-12/0-9:${check.pinchRatio.toFixed(2)} 0-12/0-9:${check.extRatio.toFixed(2)} ${armed ? 'PINCH — snap!' : 'no pinch'}${audioSuffix}`
    );
  }

  function onPinchDetected(now) {
    pinchTime = now;
  }

  function segmentLocal(pl, cut, now) {
    lastSegTs = Math.max(lastSegTs + 1, Math.floor(now));
    cut.segmentForVideo(pl.video, lastSegTs, r => {
      const m = r?.confidenceMasks?.[0];
      if (!m) return;
      pl.alpha = quantizeConfidenceMask(m.getAsFloat32Array(), pl.alpha);
      applyMaskAlpha(pl, pl.alpha, m.width, m.height);
      m.close?.();
    });
  }

  function resizePipeline(pl, W, H) {
    const T = Math.max(1, Math.ceil(W / 160));
    pl.W = W;
    pl.H = H;
    pl.T = T;
    pl.out.width = W;
    pl.out.height = H;
    pl.person.width = W;
    pl.person.height = H;
    pl.seeds = Float32Array.from({ length: Math.ceil(W / T) * Math.ceil(H / T) }, Math.random);
  }

  function renderPipeline(pl, engine, now, wantSeg) {
    const { video, ctx, person, pc, mask } = pl;
    if (video.readyState < 2) {
      if (gone) {
        if (plate) drawCover(ctx, plate, pl.W, pl.H);
        else {
          ctx.fillStyle = '#000';
          ctx.fillRect(0, 0, pl.W, pl.H);
        }
      }
      return;
    }

    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (vw > 0 && vh > 0 && (vw !== pl.W || vh !== pl.H)) {
      resizePipeline(pl, vw, vh);
    }

    const { W, H, T } = pl;

    // Never allow real video while gone === true
    if (gone && !plate) {
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, W, H);
      return;
    }
    if (!plate || (!gone && p === 0)) {
      ctx.drawImage(video, 0, 0, W, H);
      return;
    }

    drawCover(ctx, plate, W, H);
    if (p >= 1) return;

    if (engine.mode === 'main') {
      segmentLocal(pl, engine.cut, now);
    } else if (wantSeg) {
      requestRemoteInfer(pl, { wantHands: false, wantSeg: true, ts: now });
    }

    if (!pl.alpha || !pl.mw || !pl.mh) {
      if (!gone) ctx.drawImage(video, 0, 0, W, H);
      return;
    }

    pc.globalCompositeOperation = 'copy';
    pc.drawImage(video, 0, 0, W, H);
    pc.globalCompositeOperation = 'destination-in';
    pc.drawImage(mask, 0, 0, W, H);

    const { alpha, mw, mh, seeds } = pl;
    for (let y = 0, i = 0; y < H; y += T) {
      const my = Math.min(mh - 1, Math.floor((y / H) * mh));
      for (let x = 0; x < W; x += T, i++) {
        const mx = Math.min(mw - 1, Math.floor((x / W) * mw));
        if (!alpha[my * mw + mx]) continue;
        const s = seeds[i];
        const t = Math.max(0, Math.min(1, p * 2 - (1 - x / W) * 0.6 - s * 0.4));
        if (t === 1) continue;
        const size = T * (1 - t * 0.7);
        ctx.globalAlpha = 1 - t;
        ctx.drawImage(
          person,
          x,
          y,
          T,
          T,
          x + t * t * W * 0.25 * (0.3 + s),
          y - t * t * H * 0.2 * s + Math.sin(s * 30 + t * 6) * t * 20,
          size,
          size
        );
      }
    }
    ctx.globalAlpha = 1;
  }

  function driverTick(now) {
    const engine = loadedEngine;
    if (!driversRunning || activePipelines.size === 0 || !engine) return;

    const dt = lastAnimTime ? Math.min(now - lastAnimTime, 100) : 0;
    lastAnimTime = now;
    if (gone && p === 0) p = 0.001;
    const duration = Math.max(200, Number(settings.effectDurationMs || 1600));
    p = Math.max(0, Math.min(1, p + ((gone ? dt : -dt) / duration)));

    const wantHands =
      Boolean(plate) &&
      settings.triggerMode !== 'keyboard-only' &&
      now - lastHandAttempt >= 70;
    if (wantHands) {
      lastHandAttempt = now;
      const primary = getPrimaryPipeline();
      if (primary) {
        if (engine.mode === 'main') {
          lastHandTs = Math.max(lastHandTs + 1, Math.floor(now));
          const res = engine.hands.detectForVideo(primary.video, lastHandTs);
          const check = res?.worldLandmarks?.length
            ? detectPinchFromLandmarks(res.worldLandmarks, getSensitivityParams().pinchRatioMax)
            : { pinched: false, pinchRatio: null, extRatio: null };
          handlePinchCheck(check, now);
        } else {
          requestRemoteInfer(primary, {
            wantHands: true,
            wantSeg: p > 0 && p < 1,
            ts: now
          });
        }
      } else {
        pinchStreak = 0;
        pinchHoldStart = -Infinity;
        pinchHoldFired = false;
      }
    } else if (Boolean(plate) && settings.triggerMode === 'keyboard-only' && now - lastHandAttempt >= 250) {
      lastHandAttempt = now;
      updatePinchDebugBadge({ pinched: false, pinchRatio: null, extRatio: null });
    }

    if (now - lastRenderTime >= 32) {
      lastRenderTime = now;
      const wantSeg = Boolean(plate) && p > 0 && p < 1;
      for (const pl of activePipelines) {
        renderPipeline(pl, engine, now, wantSeg);
      }
    }
  }

  function scheduleRenderLoop() {
    if (!driversRunning) return;
    const onStep = () => {
      if (!driversRunning) return;
      driverTick(performance.now());
      if (!document.hidden) {
        rafId = requestAnimationFrame(onStep);
      }
    };
    if (!document.hidden) {
      rafId = requestAnimationFrame(onStep);
    }
  }

  function onVisibilityChange() {
    if (!driversRunning) return;
    if (document.hidden) {
      cancelAnimationFrame(rafId);
      rafId = 0;
      if (!hiddenTimerId) {
        hiddenTimerId = setInterval(() => {
          if (driversRunning && document.hidden) driverTick(performance.now());
        }, 33);
      }
    } else {
      clearInterval(hiddenTimerId);
      hiddenTimerId = 0;
      if (!rafId) scheduleRenderLoop();
    }
  }

  function processAudioBuffer(d, sampleRate, now) {
    const n = d.length;
    if (n < 2) return;

    const alphaHP = Math.exp((-2 * Math.PI * Math.min(1200, sampleRate * 0.2)) / sampleRate);
    let hp = hpState;
    let prev = prevSample;
    let peak = 0;
    let hpPeak = 0;
    let sumSq = 0;
    let hpSq = 0;

    for (let i = 0; i < n; i++) {
      const x = d[i];
      hp = alphaHP * (hp + x - prev);
      prev = x;
      const ax = Math.abs(x);
      const ahp = Math.abs(hp);
      if (ax > peak) peak = ax;
      if (ahp > hpPeak) hpPeak = ahp;
      sumSq += x * x;
      hpSq += hp * hp;
    }

    hpState = hp;
    prevSample = prev;

    const rms = Math.sqrt(sumSq / n);
    const hpRms = Math.sqrt(hpSq / n);
    const crest = peak / (rms + 1e-6);
    const hpCrest = hpPeak / (hpRms + 1e-6);
    const hfRatio = hpSq / (sumSq + 1e-9);
    const sp = getSensitivityParams();

    const isSpike = hpPeak > sp.hpPeakMin && hpPeak > hpFloor * sp.floorMult && peak > sp.peakMin;
    const isSharpSnap = isSpike && crest > sp.crestMin && hpCrest > sp.hpCrestMin && hfRatio > sp.hfRatioMin;

    if (!isSpike) {
      const rate = hpRms < hpFloor ? 0.12 : 0.02;
      hpFloor = hpFloor * (1 - rate) + hpRms * rate;
    }

    if (settings.triggerMode === 'pinch-snap' && isSharpSnap) {
      if (now - pinchTime < 1000 && now - lastSnapTime > 1800) {
        lastSnapTime = now;
        pinchTime = -Infinity;
        pinchStreak = 0;
        toggle();
      } else {
        lastClickNoteTime = now;
      }
    }
  }

  async function startAudioSnap() {
    const myGen = ++audioGen;
    hpState = 0;
    prevSample = 0;
    hpFloor = 0.004;

    const rawAudioOpts = {
      noiseSuppression: false,
      echoCancellation: false,
      autoGainControl: false
    };
    if (lastAudioDeviceId) {
      rawAudioOpts.deviceId = { ideal: lastAudioDeviceId };
    }

    let mic = null;
    try {
      mic = await realGUM({ audio: rawAudioOpts });
    } catch {
      try {
        mic = await realGUM({
          audio: { noiseSuppression: false, echoCancellation: false, autoGainControl: false }
        });
      } catch {
        try {
          mic = await realGUM({ audio: true });
        } catch {
          mic = null;
        }
      }
    }

    if (myGen !== audioGen || !driversRunning) {
      mic?.getTracks().forEach(t => t.stop());
      return;
    }
    if (!mic) return;

    audioMic = mic;
    const ac = new AudioContext();
    audioAc = ac;
    const src = ac.createMediaStreamSource(mic);
    const node = ac.createScriptProcessor(512, 1, 1);
    const zeroGain = ac.createGain();
    zeroGain.gain.value = 0;

    node.onaudioprocess = e => {
      if (myGen !== audioGen || !driversRunning) return;
      const input = e.inputBuffer.getChannelData(0);
      e.outputBuffer.getChannelData(0).fill(0);
      processAudioBuffer(input, ac.sampleRate, performance.now());
    };

    src.connect(node);
    node.connect(zeroGain);
    zeroGain.connect(ac.destination);

    audioSrc = src;
    audioNode = node;
    audioGain = zeroGain;

    audioAbort = new AbortController();
    const wake = () => {
      if (audioAc && audioAc.state === 'suspended') {
        audioAc.resume().catch(() => {});
      }
    };
    wake();
    window.addEventListener('pointerdown', wake, { capture: true, signal: audioAbort.signal });
    window.addEventListener('click', wake, { capture: true, signal: audioAbort.signal });
    window.addEventListener('keydown', wake, { capture: true, signal: audioAbort.signal });
  }

  function stopAudioSnap() {
    audioGen++;
    audioAbort?.abort();
    audioAbort = null;
    if (audioNode) {
      audioNode.onaudioprocess = null;
      try { audioNode.disconnect(); } catch {}
      audioNode = null;
    }
    if (audioSrc) {
      try { audioSrc.disconnect(); } catch {}
      audioSrc = null;
    }
    if (audioGain) {
      try { audioGain.disconnect(); } catch {}
      audioGain = null;
    }
    if (audioMic) {
      audioMic.getTracks().forEach(t => t.stop());
      audioMic = null;
    }
    if (audioAc) {
      audioAc.close().catch(() => {});
      audioAc = null;
    }
  }

  function startDrivers() {
    if (driversRunning) return;
    driversRunning = true;
    lastAnimTime = performance.now();
    lastRenderTime = 0;
    document.addEventListener('visibilitychange', onVisibilityChange);
    scheduleRenderLoop();
    if (document.hidden) onVisibilityChange();
    startAudioSnap();
  }

  function stopDrivers() {
    if (!driversRunning) return;
    driversRunning = false;
    cancelAnimationFrame(rafId);
    rafId = 0;
    clearInterval(hiddenTimerId);
    hiddenTimerId = 0;
    document.removeEventListener('visibilitychange', onVisibilityChange);
    stopAudioSnap();
  }

  async function waitForVideoDimensions(video, cam) {
    if (video.videoWidth > 0 && video.videoHeight > 0) {
      return [video.videoWidth, video.videoHeight];
    }
    await new Promise(resolve => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        video.removeEventListener('loadedmetadata', check);
        video.removeEventListener('resize', check);
        resolve();
      };
      const check = () => {
        if (video.videoWidth > 0 && video.videoHeight > 0) finish();
      };
      const timer = setTimeout(finish, 1500);
      video.addEventListener('loadedmetadata', check);
      video.addEventListener('resize', check);
    });
    const s = cam.getSettings?.() || {};
    return [video.videoWidth || s.width || 640, video.videoHeight || s.height || 480];
  }

  async function pipeline(raw) {
    const cam = raw.getVideoTracks()[0];
    await loadEngine();
    if (cam.readyState === 'ended') {
      throw new Error('Camera track ended before pipeline initialized');
    }

    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = new MediaStream([cam]);
    await video.play();

    const [W, H] = await waitForVideoDimensions(video, cam);
    const T = Math.max(1, Math.ceil(W / 160));
    const out = makeCanvas(W, H);
    const ctx = out.getContext('2d');
    const person = makeCanvas(W, H);
    const pc = person.getContext('2d');
    const mask = makeCanvas(1, 1);
    const mc = mask.getContext('2d');

    const pl = {
      cam,
      video,
      W,
      H,
      T,
      out,
      ctx,
      person,
      pc,
      mask,
      mc,
      maskImg: null,
      alpha: null,
      mw: 0,
      mh: 0,
      seeds: Float32Array.from({ length: Math.ceil(W / T) * Math.ceil(H / T) }, Math.random),
      sampleCanvas: null,
      sampleCtx: null,
      inferInFlight: false
    };

    // Draw initial frame BEFORE captureStream so real video never flashes while GONE
    if (gone) {
      if (plate) drawCover(ctx, plate, W, H);
      else {
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, W, H);
      }
    } else if (plate && p > 0) {
      drawCover(ctx, plate, W, H);
    } else {
      ctx.drawImage(video, 0, 0, W, H);
    }

    const outTrack = out.captureStream(30).getVideoTracks()[0];
    const nativeStop = outTrack.stop.bind(outTrack);
    let liveRefs = 1;
    let cleaned = false;

    function cleanupPipeline() {
      if (cleaned) return;
      cleaned = true;
      activePipelines.delete(pl);
      cam.removeEventListener('ended', cleanupPipeline);
      try { nativeStop(); } catch {}
      try { cam.stop(); } catch {}
      video.pause();
      video.srcObject = null;
      if (activePipelines.size === 0) {
        stopDrivers();
      }
    }

    function attachTrackWrappers(t) {
      const origStop = t.stop.bind(t);
      const origClone = t.clone.bind(t);
      let stopped = false;

      t.stop = () => {
        if (stopped) return;
        stopped = true;
        try { origStop(); } catch {}
        liveRefs--;
        if (liveRefs <= 0) cleanupPipeline();
      };
      t.clone = () => {
        if (stopped) return origClone();
        liveRefs++;
        const cloned = origClone();
        attachTrackWrappers(cloned);
        return cloned;
      };
      t.getSettings = () => cam.getSettings();
      t.getCapabilities = () => (typeof cam.getCapabilities === 'function' ? cam.getCapabilities() : {});
      t.getConstraints = () => (typeof cam.getConstraints === 'function' ? cam.getConstraints() : {});
      t.applyConstraints = c => cam.applyConstraints(c);
      Object.defineProperty(t, 'label', { get: () => cam.label, configurable: true });
    }

    attachTrackWrappers(outTrack);
    cam.addEventListener('ended', cleanupPipeline, { once: true });

    activePipelines.add(pl);
    startDrivers();
    refreshIdleBadge();

    return new MediaStream([outTrack, ...raw.getAudioTracks()]);
  }

  md.getUserMedia = async constraints => {
    const audioConstraint = constraints?.audio;
    if (audioConstraint && typeof audioConstraint === 'object') {
      const devId = audioConstraint.deviceId;
      if (typeof devId === 'string') lastAudioDeviceId = devId;
      else if (devId && typeof devId === 'object') {
        lastAudioDeviceId = devId.exact || devId.ideal || lastAudioDeviceId;
      }
    }

    const raw = await realGUM(constraints);
    raw.getAudioTracks().forEach(registerAudioTrack);
    if (!raw.getVideoTracks().length) return raw;

    try {
      return await pipeline(raw);
    } catch (err) {
      console.error('Snap & Gone:', err);
      if (!gone) badge('failed to start, camera is normal');
      return raw;
    }
  };
})();

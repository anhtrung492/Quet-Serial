/**
 * High-Speed Live Barcode & QR Scanner + Live OCR Camera Controller.
 *
 * 3-Tier Fast Barcode Engine:
 *  1. Native window.BarcodeDetector (hardware-accelerated ML Kit / Vision, ~5-10ms/frame)
 *  2. barcode-detector@3 ponyfill (ZXing-C++ WebAssembly, ~15-25ms/frame on iOS/Desktop)
 *  3. html5-qrcode fallback (only if both native & WASM are unavailable)
 *
 * Uses direct HD getUserMedia + continuous autofocus + zoom + ROI cropping for instant 1D/2D recognition.
 */

const BARCODE_PONYFILL_CDN = 'https://cdn.jsdelivr.net/npm/barcode-detector@3/dist/es/ponyfill.min.js';

const PREFERRED_FORMATS = [
  'code_128',
  'code_39',
  'code_93',
  'ean_13',
  'ean_8',
  'upc_a',
  'upc_e',
  'itf',
  'codabar',
  'qr_code',
  'data_matrix',
  'pdf417',
  'aztec',
];

let enginePromise = null;

/**
 * Resolves and caches the fastest available BarcodeDetector engine:
 *  - Native BarcodeDetector (if supported with 1D + QR formats)
 *  - ZXing-C++ WebAssembly ponyfill (preloaded & cached by Service Worker)
 */
async function resolveBarcodeEngine() {
  if (enginePromise) return enginePromise;

  enginePromise = (async () => {
    // Tier 1: Native browser BarcodeDetector (Android Chrome ML Kit, macOS Vision)
    if (typeof window.BarcodeDetector === 'function') {
      try {
        const supported = await window.BarcodeDetector.getSupportedFormats();
        if (Array.isArray(supported) && supported.includes('code_128') && supported.includes('qr_code')) {
          const formats = PREFERRED_FORMATS.filter((f) => supported.includes(f));
          const detector = new window.BarcodeDetector({ formats });
          return { type: 'native', detector, formats };
        }
      } catch {
        // Fall through to WASM ponyfill
      }
    }

    // Tier 2: ZXing-C++ WebAssembly ponyfill (works blazing fast on iOS Safari, Firefox, Windows Chrome)
    try {
      const mod = await import(BARCODE_PONYFILL_CDN);
      if (typeof mod.prepareZXingModule === 'function') {
        const prepOpts = { fireImmediately: true };
        if (mod.ZXING_WASM_VERSION) {
          prepOpts.overrides = {
            locateFile: (path, prefix) => {
              if (path.endsWith('.wasm')) {
                return `https://cdn.jsdelivr.net/npm/zxing-wasm@${mod.ZXING_WASM_VERSION}/dist/reader/${path}`;
              }
              return prefix + path;
            },
          };
        }
        try {
          await mod.prepareZXingModule(prepOpts);
        } catch {
          // Will retry lazily inside detect()
        }
      }

      const DetectorClass = mod.BarcodeDetector;
      if (typeof DetectorClass === 'function') {
        const supported = await DetectorClass.getSupportedFormats();
        const formats = Array.isArray(supported) && supported.length
          ? PREFERRED_FORMATS.filter((f) => supported.includes(f))
          : PREFERRED_FORMATS;
        const detector = new DetectorClass({ formats: formats.length ? formats : undefined });
        return { type: 'wasm', detector, formats };
      }
    } catch {
      // Fall through to html5-qrcode fallback
    }

    return null;
  })().catch(() => {
    enginePromise = null;
    return null;
  });

  return enginePromise;
}

/**
 * Warms up the fast barcode detector (and preloads WASM if needed) in the background
 * so the first camera scan starts with zero delay.
 */
export function preloadBarcodeEngine() {
  resolveBarcodeEngine().catch(() => {
    // Non-fatal preload failure
  });
}

function pickBestBarcode(barcodes, refWidth, refHeight) {
  if (!Array.isArray(barcodes) || barcodes.length === 0) return null;
  const valid = barcodes.filter((b) => b && typeof b.rawValue === 'string' && b.rawValue.trim());
  if (valid.length === 0) return null;
  if (valid.length === 1) return valid[0];

  // Prefer the barcode closest to the center of the viewfinder/ROI
  const cx = refWidth / 2;
  const cy = refHeight / 2;
  let best = valid[0];
  let bestDist = Infinity;

  for (const item of valid) {
    const bb = item.boundingBox;
    if (!bb) continue;
    const bx = bb.x + bb.width / 2;
    const by = bb.y + bb.height / 2;
    const dist = Math.hypot(bx - cx, by - cy);
    if (dist < bestDist) {
      bestDist = dist;
      best = item;
    }
  }
  return best;
}

async function applyOptimalTrackConstraints(track) {
  if (!track || typeof track.getCapabilities !== 'function') return;
  try {
    const caps = track.getCapabilities();
    const adv = {};
    if (Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) {
      adv.focusMode = 'continuous';
    }
    if (Array.isArray(caps.exposureMode) && caps.exposureMode.includes('continuous')) {
      adv.exposureMode = 'continuous';
    }
    if (Array.isArray(caps.whiteBalanceMode) && caps.whiteBalanceMode.includes('continuous')) {
      adv.whiteBalanceMode = 'continuous';
    }
    if (Object.keys(adv).length > 0) {
      await track.applyConstraints({ advanced: [adv] });
    }
  } catch {
    // Ignore unsupported advanced camera constraints
  }
}

export class BarcodeScannerController {
  constructor(fallbackElementId = 'barcode-reader', videoElementId = 'barcode-video', guideBoxId = 'barcode-guide-box') {
    this.elementId = fallbackElementId;
    this.videoElementId = videoElementId;
    this.guideBoxId = guideBoxId;

    this.stream = null;
    this.html5QrCode = null;
    this.usingFallback = false;
    this.engineType = 'none';

    this.isRunning = false;
    this.facingMode = 'environment';
    this.torchOn = false;

    // Zoom state
    this.zoomRange = null; // { min, max, step }
    this.zoomSteps = [1];
    this.zoomStepIndex = 0;

    // Detection loop state
    this._sessionId = 0;
    this._rafId = null;
    this._isDecoding = false;
    this._handlingDetection = false;
    this._lastDecodeAt = 0;
    this._frameCounter = 0;
    this._onDetected = null;

    // Reusable offscreen canvas for ROI cropping (zero GC churn)
    this._roiCanvas = document.createElement('canvas');
    this._roiCtx = this._roiCanvas.getContext('2d', { alpha: false, willReadFrequently: true });

    this.lastScanText = '';
    this.lastScanTime = 0;
  }

  getDirectVideoEl() {
    return document.getElementById(this.videoElementId);
  }

  getVideoElement() {
    if (!this.usingFallback) {
      const direct = this.getDirectVideoEl();
      if (direct && direct.srcObject) return direct;
    }
    const host = document.getElementById(this.elementId);
    return host ? host.querySelector('video') : null;
  }

  async start(onDetected) {
    if (this.isRunning) {
      return {
        torchSupported: this.checkTorchSupported(),
        zoomSupported: this.zoomSteps.length > 1,
        zoomLabel: this.getZoomLabel(),
        engine: this.engineType,
        usingFallback: this.usingFallback,
      };
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('Trình duyệt không hỗ trợ camera trực tiếp hoặc chưa chạy qua HTTPS.');
    }

    this._onDetected = onDetected;
    this._sessionId++;
    const sessionId = this._sessionId;
    this.torchOn = false;
    this.lastScanText = '';
    this.lastScanTime = 0;
    this._frameCounter = 0;
    this._isDecoding = false;
    this._handlingDetection = false;

    // Start camera stream & barcode engine in parallel inside user gesture for instant startup (especially on iOS Safari)
    const videoEl = this.getDirectVideoEl();
    if (videoEl) {
      const engineTask = resolveBarcodeEngine();
      const streamTask = this._acquireCameraStream();
      const [engine, stream] = await Promise.all([engineTask, streamTask]);

      if (sessionId !== this._sessionId) {
        if (stream) stream.getTracks().forEach((t) => t.stop());
        return {
          torchSupported: false,
          zoomSupported: false,
          zoomLabel: '1x',
          engine: 'none',
          usingFallback: false,
        };
      }

      if (engine && stream) {
        await this._attachDirectStream(videoEl, stream, engine, sessionId);
        return {
          torchSupported: this.checkTorchSupported(),
          zoomSupported: this.zoomSteps.length > 1,
          zoomLabel: this.getZoomLabel(),
          engine: this.engineType,
          usingFallback: false,
        };
      }

      if (stream) {
        stream.getTracks().forEach((t) => t.stop());
      }
    }

    // Tier 3 Fallback: html5-qrcode (only when neither native nor WASM is available)
    await this._startHtml5Fallback(onDetected);
    return {
      torchSupported: this.checkTorchSupported(),
      zoomSupported: false,
      zoomLabel: '1x',
      engine: 'html5-qrcode',
      usingFallback: true,
    };
  }

  async _acquireCameraStream() {
    const constraintTiers = [
      {
        video: {
          facingMode: { ideal: this.facingMode },
          width: { ideal: 1920, min: 1280 },
          height: { ideal: 1080, min: 720 },
          frameRate: { ideal: 30 },
        },
        audio: false,
      },
      {
        video: {
          facingMode: { ideal: this.facingMode },
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
        audio: false,
      },
      {
        video: { facingMode: this.facingMode },
        audio: false,
      },
    ];

    let lastErr = null;
    for (const constraints of constraintTiers) {
      try {
        return await navigator.mediaDevices.getUserMedia(constraints);
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error('Không thể truy cập camera. Vui lòng cấp quyền camera.');
  }

  async _attachDirectStream(videoEl, stream, engine, sessionId) {
    this.stream = stream;
    this.usingFallback = false;
    this.engineType = engine.type;
    this._detector = engine.detector;

    const track = stream.getVideoTracks()[0];
    await applyOptimalTrackConstraints(track);
    this._initZoomCapabilities(track);

    videoEl.srcObject = stream;
    await videoEl.play();

    this.isRunning = true;
    this._scheduleLoop(sessionId);
  }

  _initZoomCapabilities(track) {
    this.zoomRange = null;
    this.zoomSteps = [1];
    this.zoomStepIndex = 0;

    try {
      const caps = track?.getCapabilities?.();
      if (caps?.zoom && typeof caps.zoom.min === 'number' && typeof caps.zoom.max === 'number') {
        const min = caps.zoom.min;
        const max = caps.zoom.max;
        if (max >= min + 0.5) {
          this.zoomRange = { min, max, step: caps.zoom.step || 0.1 };
          const candidates = [Math.max(min, 1), 1.5, 2, 2.5].filter((z) => z >= min && z <= max);
          const unique = [];
          for (const z of candidates) {
            const rounded = Math.round(z * 10) / 10;
            if (!unique.some((u) => Math.abs(u - rounded) < 0.2)) {
              unique.push(rounded);
            }
          }
          if (unique.length > 1) {
            this.zoomSteps = unique.slice(0, 3);
            this.zoomStepIndex = 0;
          }
        }
      }
    } catch {
      // Zoom unsupported
    }
  }

  getZoomLabel() {
    const z = this.zoomSteps[this.zoomStepIndex] || 1;
    return `${Number.isInteger(z) ? z : z.toFixed(1)}x`;
  }

  async cycleZoom() {
    if (!this.isRunning || this.usingFallback || this.zoomSteps.length <= 1) {
      return { zoom: 1, label: '1x' };
    }
    const track = this.stream?.getVideoTracks?.()?.[0];
    if (!track) return { zoom: 1, label: '1x' };

    const nextIdx = (this.zoomStepIndex + 1) % this.zoomSteps.length;
    const nextZoom = this.zoomSteps[nextIdx];
    try {
      await track.applyConstraints({ advanced: [{ zoom: nextZoom }] });
      this.zoomStepIndex = nextIdx;
    } catch {
      // Ignore zoom constraint errors
    }
    return { zoom: this.zoomSteps[this.zoomStepIndex], label: this.getZoomLabel() };
  }

  async refocus() {
    if (!this.isRunning || this.usingFallback) return false;
    const track = this.stream?.getVideoTracks?.()?.[0];
    if (!track || typeof track.getCapabilities !== 'function') return false;
    try {
      const caps = track.getCapabilities();
      if (Array.isArray(caps.focusMode)) {
        if (caps.focusMode.includes('single-shot')) {
          await track.applyConstraints({ advanced: [{ focusMode: 'single-shot' }] });
          setTimeout(() => {
            if (this.isRunning && caps.focusMode.includes('continuous')) {
              track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
            }
          }, 500);
          return true;
        }
        if (caps.focusMode.includes('continuous')) {
          await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
          return true;
        }
      }
    } catch {
      // Ignore focus errors
    }
    return false;
  }

  _scheduleLoop(sessionId) {
    const tick = (now) => {
      if (!this.isRunning || sessionId !== this._sessionId) return;
      this._rafId = requestAnimationFrame(tick);

      if (this._isDecoding || this._handlingDetection) return;
      const minInterval = this.engineType === 'native' ? 35 : 55;
      if (now - this._lastDecodeAt < minInterval) return;

      const videoEl = this.getDirectVideoEl();
      if (!videoEl || videoEl.readyState < 2 || !videoEl.videoWidth || !videoEl.videoHeight) return;

      this._lastDecodeAt = now;
      this._isDecoding = true;
      this._frameCounter++;

      this._decodeFrame(videoEl, sessionId)
        .catch(() => {
          // Ignore individual frame decode errors
        })
        .finally(() => {
          this._isDecoding = false;
        });
    };

    this._rafId = requestAnimationFrame(tick);
  }

  _prepareRoiCanvas(videoEl, wideMode = false) {
    const vw = videoEl.videoWidth;
    const vh = videoEl.videoHeight;
    const guideBoxEl = document.getElementById(this.guideBoxId);

    let sx = 0;
    let sy = 0;
    let sw = vw;
    let sh = vh;

    if (!wideMode && guideBoxEl) {
      const vRect = videoEl.getBoundingClientRect();
      const gRect = guideBoxEl.getBoundingClientRect();
      if (vRect.width > 0 && vRect.height > 0 && gRect.width > 0 && gRect.height > 0) {
        const videoAspect = vw / vh;
        const boxAspect = vRect.width / vRect.height;

        let renderW, renderH, offsetX, offsetY;
        if (videoAspect > boxAspect) {
          renderH = vRect.height;
          renderW = renderH * videoAspect;
          offsetX = (renderW - vRect.width) / 2;
          offsetY = 0;
        } else {
          renderW = vRect.width;
          renderH = renderW / videoAspect;
          offsetX = 0;
          offsetY = (renderH - vRect.height) / 2;
        }

        const relX = (gRect.left - vRect.left + offsetX) / renderW;
        const relY = (gRect.top - vRect.top + offsetY) / renderH;
        const relW = gRect.width / renderW;
        const relH = gRect.height / renderH;

        // Generous padding so barcodes near reticle edges decode immediately
        const padX = relW * 0.08;
        const padY = relH * 0.22;
        sx = Math.max(0, Math.round((relX - padX) * vw));
        sy = Math.max(0, Math.round((relY - padY) * vh));
        sw = Math.min(vw - sx, Math.round((relW + padX * 2) * vw));
        sh = Math.min(vh - sy, Math.round((relH + padY * 2) * vh));
      }
    } else if (wideMode) {
      // Wide center 88% x 82% scan to catch vertical / off-center barcodes
      sx = Math.round(vw * 0.06);
      sy = Math.round(vh * 0.09);
      sw = Math.round(vw * 0.88);
      sh = Math.round(vh * 0.82);
    }

    if (sw < 40 || sh < 40) {
      sx = 0;
      sy = 0;
      sw = vw;
      sh = vh;
    }

    // Keep crisp barcode bars while capping max dimension for fast WASM throughput
    const maxW = wideMode ? 800 : 960;
    const scale = Math.min(1, maxW / sw);
    const dw = Math.max(1, Math.round(sw * scale));
    const dh = Math.max(1, Math.round(sh * scale));

    if (this._roiCanvas.width !== dw || this._roiCanvas.height !== dh) {
      this._roiCanvas.width = dw;
      this._roiCanvas.height = dh;
    }
    this._roiCtx.drawImage(videoEl, sx, sy, sw, sh, 0, 0, dw, dh);
    return this._roiCanvas;
  }

  async _decodeFrame(videoEl, sessionId) {
    if (!this._detector || !this.isRunning || sessionId !== this._sessionId) return;

    let barcodes = [];
    let refW = videoEl.videoWidth;
    let refH = videoEl.videoHeight;

    if (this.engineType === 'native') {
      // Zero-copy GPU detection directly on <video>; every 4th frame test cropped ROI for dense/small labels
      if (this._frameCounter % 4 === 0) {
        const roi = this._prepareRoiCanvas(videoEl, false);
        refW = roi.width;
        refH = roi.height;
        barcodes = await this._detector.detect(roi);
      } else {
        barcodes = await this._detector.detect(videoEl);
      }
    } else {
      // WASM: fast high-res ROI on 3 of 4 frames, wide frame every 4th frame for vertical/tilted codes
      const wide = this._frameCounter % 4 === 0;
      const roi = this._prepareRoiCanvas(videoEl, wide);
      refW = roi.width;
      refH = roi.height;
      barcodes = await this._detector.detect(roi);
    }

    if (!this.isRunning || sessionId !== this._sessionId) return;

    const best = pickBestBarcode(barcodes, refW, refH);
    if (!best) return;

    const decodedText = String(best.rawValue || '').trim();
    if (!decodedText) return;

    const now = Date.now();
    // Instant detection for different codes; 1.8s debounce for identical consecutive code
    if (decodedText === this.lastScanText && now - this.lastScanTime < 1800) {
      return;
    }

    this.lastScanText = decodedText;
    this.lastScanTime = now;
    this._flashGuideBox();

    if (typeof this._onDetected === 'function') {
      this._handlingDetection = true;
      try {
        await this._onDetected(decodedText, best);
      } finally {
        this._handlingDetection = false;
      }
    }
  }

  _flashGuideBox() {
    const box = document.getElementById(this.guideBoxId);
    if (!box) return;
    box.classList.add('detected');
    setTimeout(() => box.classList.remove('detected'), 360);
  }

  async _startHtml5Fallback(onDetected) {
    if (!window.Html5Qrcode) {
      throw new Error('Thư viện quét mã đang tải, vui lòng thử lại sau vài giây.');
    }

    if (!this.html5QrCode) {
      const formats = window.Html5QrcodeSupportedFormats
        ? [
            window.Html5QrcodeSupportedFormats.CODE_128,
            window.Html5QrcodeSupportedFormats.CODE_39,
            window.Html5QrcodeSupportedFormats.CODE_93,
            window.Html5QrcodeSupportedFormats.EAN_13,
            window.Html5QrcodeSupportedFormats.EAN_8,
            window.Html5QrcodeSupportedFormats.UPC_A,
            window.Html5QrcodeSupportedFormats.UPC_E,
            window.Html5QrcodeSupportedFormats.ITF,
            window.Html5QrcodeSupportedFormats.CODABAR,
            window.Html5QrcodeSupportedFormats.QR_CODE,
            window.Html5QrcodeSupportedFormats.DATA_MATRIX,
            window.Html5QrcodeSupportedFormats.PDF_417,
            window.Html5QrcodeSupportedFormats.AZTEC,
          ].filter((f) => f !== undefined)
        : undefined;

      this.html5QrCode = new window.Html5Qrcode(this.elementId, {
        formatsToSupport: formats,
        experimentalFeatures: { useBarCodeDetectorIfSupported: true },
        verbose: false,
      });
    }

    const config = {
      fps: 20,
      qrbox: (viewfinderWidth, viewfinderHeight) => {
        const w = Math.min(Math.round(viewfinderWidth * 0.88), 360);
        const h = Math.min(Math.round(viewfinderHeight * 0.56), 190);
        return { width: Math.max(180, w), height: Math.max(110, h) };
      },
      aspectRatio: 1.333,
      disableFlip: true, // Avoid 2x scan time on normal camera feed
    };

    await this.html5QrCode.start(
      { facingMode: this.facingMode },
      config,
      (decodedText, decodedResult) => {
        const now = Date.now();
        if (decodedText === this.lastScanText && now - this.lastScanTime < 1800) {
          return;
        }
        this.lastScanText = decodedText;
        this.lastScanTime = now;
        onDetected(decodedText, decodedResult);
      },
      () => {
        // Ignore frame-by-frame scan misses
      }
    );

    this.usingFallback = true;
    this.engineType = 'html5-qrcode';
    this.isRunning = true;
  }

  checkTorchSupported() {
    try {
      if (this.usingFallback) {
        const caps = this.html5QrCode?.getRunningTrackCameraCapabilities?.();
        if (caps?.torchFeature?.()?.isSupported?.()) return true;
      }
      const track = this.getVideoElement()?.srcObject?.getVideoTracks?.()?.[0];
      const trackCaps = track?.getCapabilities?.();
      return Boolean(trackCaps?.torch);
    } catch {
      return false;
    }
  }

  async toggleTorch() {
    if (!this.isRunning) return false;
    const nextState = !this.torchOn;
    try {
      if (this.usingFallback) {
        const caps = this.html5QrCode?.getRunningTrackCameraCapabilities?.();
        if (caps?.torchFeature?.()?.isSupported?.()) {
          await caps.torchFeature().apply(nextState);
          this.torchOn = nextState;
          return this.torchOn;
        }
      }
      const track = this.getVideoElement()?.srcObject?.getVideoTracks?.()?.[0];
      if (track) {
        await track.applyConstraints({ advanced: [{ torch: nextState }] });
        this.torchOn = nextState;
        return this.torchOn;
      }
    } catch {
      return this.torchOn;
    }
    return this.torchOn;
  }

  async switchCamera(onDetected) {
    this.facingMode = this.facingMode === 'environment' ? 'user' : 'environment';
    await this.stop();
    return this.start(onDetected);
  }

  async stop() {
    this._sessionId++;
    if (this._rafId) {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
    this._isDecoding = false;
    this._handlingDetection = false;

    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }

    const directVideo = this.getDirectVideoEl();
    if (directVideo) {
      directVideo.srcObject = null;
    }

    if (this.usingFallback && this.html5QrCode) {
      try {
        await this.html5QrCode.stop();
      } catch {
        // Ignore stop errors if already stopped
      }
      try {
        await this.html5QrCode.clear();
      } catch {
        // Ignore clear errors
      }
    }

    this.isRunning = false;
    this.usingFallback = false;
    this.torchOn = false;
    this.zoomRange = null;
    this.zoomSteps = [1];
    this.zoomStepIndex = 0;
  }

  async scanFile(file) {
    // Try fast native/WASM detector first (much faster & handles dense barcodes from phone photos!)
    const engine = await resolveBarcodeEngine();
    if (engine?.detector) {
      const url = URL.createObjectURL(file);
      try {
        const img = await new Promise((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = () => reject(new Error('Không thể đọc ảnh'));
          el.src = url;
        });

        const srcW = img.naturalWidth || img.width;
        const srcH = img.naturalHeight || img.height;

        // Pass 1: Full image (capped at 2000px for crisp bars + speed)
        const scale = Math.min(1, 2000 / Math.max(srcW, srcH));
        const w = Math.max(1, Math.round(srcW * scale));
        const h = Math.max(1, Math.round(srcH * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
        ctx.drawImage(img, 0, 0, w, h);

        let barcodes = await engine.detector.detect(canvas);
        let best = pickBestBarcode(barcodes, w, h);
        if (best?.rawValue) return best.rawValue.trim();

        // Pass 2: Center crop (65% x 65%) in case barcode is small inside a cluttered photo
        const cx = Math.round(srcW * 0.175);
        const cy = Math.round(srcH * 0.175);
        const cw = Math.round(srcW * 0.65);
        const ch = Math.round(srcH * 0.65);
        if (cw > 80 && ch > 80) {
          const cScale = Math.min(1, 1400 / Math.max(cw, ch));
          canvas.width = Math.round(cw * cScale);
          canvas.height = Math.round(ch * cScale);
          ctx.drawImage(img, cx, cy, cw, ch, 0, 0, canvas.width, canvas.height);
          barcodes = await engine.detector.detect(canvas);
          best = pickBestBarcode(barcodes, canvas.width, canvas.height);
          if (best?.rawValue) return best.rawValue.trim();
        }
      } catch {
        // Fall through to html5-qrcode
      } finally {
        URL.revokeObjectURL(url);
      }
    }

    // Fallback: html5-qrcode file scan
    if (!window.Html5Qrcode) {
      throw new Error('Không tìm thấy mã vạch trong ảnh.');
    }
    const tempScanner = new window.Html5Qrcode('barcode-file-scanner-hidden', {
      experimentalFeatures: { useBarCodeDetectorIfSupported: true },
      verbose: false,
    });
    try {
      const result = await tempScanner.scanFile(file, false);
      return result;
    } finally {
      try {
        tempScanner.clear();
      } catch {
        // Ignore
      }
    }
  }
}

/**
 * Live Camera controller for OCR Photo Capture (with guide box, torch, camera switch).
 */
export class OcrCameraController {
  constructor(videoEl) {
    this.videoEl = videoEl;
    this.stream = null;
    this.facingMode = 'environment';
    this.torchOn = false;
  }

  get isRunning() {
    return Boolean(this.stream);
  }

  async start() {
    if (this.stream) return { torchSupported: this.checkTorchSupported() };

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('Trình duyệt không hỗ trợ camera trực tiếp hoặc chưa chạy qua HTTPS.');
    }

    const constraints = {
      video: {
        facingMode: { ideal: this.facingMode },
        width: { ideal: 1920 },
        height: { ideal: 1080 },
      },
      audio: false,
    };

    try {
      this.stream = await navigator.mediaDevices.getUserMedia(constraints);
    } catch {
      // Fallback with simpler constraints on older devices
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: this.facingMode },
        audio: false,
      });
    }

    const track = this.stream.getVideoTracks()[0];
    await applyOptimalTrackConstraints(track);

    this.videoEl.srcObject = this.stream;
    await this.videoEl.play();
    this.torchOn = false;

    return { torchSupported: this.checkTorchSupported() };
  }

  checkTorchSupported() {
    try {
      const track = this.stream?.getVideoTracks?.()?.[0];
      const caps = track?.getCapabilities?.();
      return Boolean(caps?.torch);
    } catch {
      return false;
    }
  }

  async toggleTorch() {
    if (!this.stream) return false;
    const track = this.stream.getVideoTracks()[0];
    if (!track) return false;
    const nextState = !this.torchOn;
    try {
      await track.applyConstraints({ advanced: [{ torch: nextState }] });
      this.torchOn = nextState;
    } catch {
      // Torch unsupported on current camera
    }
    return this.torchOn;
  }

  async switchCamera() {
    this.facingMode = this.facingMode === 'environment' ? 'user' : 'environment';
    this.stop();
    return this.start();
  }

  stop() {
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    if (this.videoEl) {
      this.videoEl.srcObject = null;
    }
    this.torchOn = false;
  }
}

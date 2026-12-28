/**
 * Live Barcode & QR Scanner powered by html5-qrcode + live OCR camera controller.
 * Supports Narrow Laser Slit mode (for stacked multi-barcode labels),
 * 1D-Serial-only format mode (ignoring QR/EAN/UPC), and hardware camera Zoom.
 */

export class BarcodeScannerController {
  constructor(elementId) {
    this.elementId = elementId;
    this.html5QrCode = null;
    this.isRunning = false;
    this.facingMode = 'environment';
    this.torchOn = false;
    this.zoomLevel = 1;
    this.zoomRange = null; // { min, max, step }
    this.lastScanText = '';
    this.lastScanTime = 0;
    this.currentOptions = {};
  }

  _buildFormats(serial1dOnly = false) {
    const F = window.Html5QrcodeSupportedFormats;
    if (!F) return undefined;

    const serial1dFormats = [
      F.CODE_128,
      F.CODE_39,
      F.CODE_93,
      F.ITF,
      F.CODABAR,
    ].filter((f) => f !== undefined);

    if (serial1dOnly) {
      return serial1dFormats;
    }

    return [
      ...serial1dFormats,
      F.EAN_13,
      F.EAN_8,
      F.UPC_A,
      F.UPC_E,
      F.QR_CODE,
      F.DATA_MATRIX,
      F.PDF_417,
      F.AZTEC,
    ].filter((f) => f !== undefined);
  }

  async start(onDetected, options = {}) {
    if (this.isRunning) {
      await this.stop();
    }

    if (!window.Html5Qrcode) {
      throw new Error('Thư viện quét mã đang tải, vui lòng thử lại sau vài giây.');
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('Trình duyệt không hỗ trợ camera trực tiếp hoặc chưa chạy qua HTTPS.');
    }

    const {
      narrowLaser = true,
      serial1dOnly = false,
      debounceMs = 1800,
    } = options;
    this.currentOptions = { narrowLaser, serial1dOnly, debounceMs };

    // Recreate Html5Qrcode instance so updated formatsToSupport always take effect
    const formats = this._buildFormats(serial1dOnly);
    this.html5QrCode = new window.Html5Qrcode(this.elementId, {
      formatsToSupport: formats,
      experimentalFeatures: { useBarCodeDetectorIfSupported: true },
      verbose: false,
    });

    const config = {
      fps: 15,
      qrbox: (viewfinderWidth, viewfinderHeight) => {
        if (narrowLaser) {
          // Narrow horizontal laser slit (keeps >= 52px to satisfy html5-qrcode's 50px min)
          const w = Math.max(200, Math.min(Math.round(viewfinderWidth * 0.88), 350));
          const h = Math.max(54, Math.min(68, Math.round(viewfinderHeight * 0.24)));
          return { width: w, height: h };
        }
        const w = Math.max(180, Math.min(Math.round(viewfinderWidth * 0.82), 320));
        const h = Math.max(110, Math.min(Math.round(viewfinderHeight * 0.54), 190));
        return { width: w, height: h };
      },
      aspectRatio: 1.333,
      disableFlip: false,
    };

    this.torchOn = false;
    this.zoomLevel = 1;
    this.zoomRange = null;
    this.lastScanText = '';
    this.lastScanTime = 0;

    await this.html5QrCode.start(
      { facingMode: this.facingMode },
      config,
      (decodedText, decodedResult) => {
        const now = Date.now();
        const waitMs = this.currentOptions.debounceMs ?? 1800;
        if (decodedText === this.lastScanText && now - this.lastScanTime < waitMs) {
          return;
        }
        this.lastScanText = decodedText;
        this.lastScanTime = now;
        onDetected(decodedText, decodedResult);
      },
      () => {
        // Ignore frame-by-frame misses
      }
    );

    this.isRunning = true;
    const torchSupported = this.checkTorchSupported();
    this.zoomRange = this.detectZoomRange();

    return {
      torchSupported,
      zoomSupported: Boolean(this.zoomRange),
      zoomLevel: this.zoomLevel,
    };
  }

  resetDebounce() {
    this.lastScanText = '';
    this.lastScanTime = 0;
  }

  getVideoElement() {
    const host = document.getElementById(this.elementId);
    return host ? host.querySelector('video') : null;
  }

  checkTorchSupported() {
    try {
      const caps = this.html5QrCode?.getRunningTrackCameraCapabilities?.();
      if (caps?.torchFeature?.()?.isSupported?.()) return true;
      const track = this.getVideoElement()?.srcObject?.getVideoTracks?.()?.[0];
      const trackCaps = track?.getCapabilities?.();
      return Boolean(trackCaps?.torch);
    } catch {
      return false;
    }
  }

  detectZoomRange() {
    try {
      const caps = this.html5QrCode?.getRunningTrackCameraCapabilities?.();
      const zoomFeat = caps?.zoomFeature?.();
      if (zoomFeat?.isSupported?.()) {
        const min = Number(zoomFeat.min()) || 1;
        const max = Number(zoomFeat.max()) || 1;
        if (max > min + 0.1) {
          return { min, max, step: Number(zoomFeat.step()) || 0.1 };
        }
      }
      const track = this.getVideoElement()?.srcObject?.getVideoTracks?.()?.[0];
      const trackCaps = track?.getCapabilities?.();
      if (trackCaps?.zoom && trackCaps.zoom.max > trackCaps.zoom.min + 0.1) {
        return {
          min: Number(trackCaps.zoom.min) || 1,
          max: Number(trackCaps.zoom.max) || 1,
          step: Number(trackCaps.zoom.step) || 0.1,
        };
      }
    } catch {
      // Ignore zoom capability detection errors
    }
    return null;
  }

  async cycleZoom() {
    if (!this.isRunning || !this.zoomRange) return this.zoomLevel;
    const { min, max } = this.zoomRange;
    const candidates = [1, 1.5, 2, 2.5].filter((z) => z >= min && z <= max);
    if (!candidates.length) candidates.push(min, max);

    // Find next higher zoom step, or wrap back to first (1x)
    const next = candidates.find((z) => z > this.zoomLevel + 0.08) ?? candidates[0];
    return this.setZoom(next);
  }

  async setZoom(level) {
    if (!this.isRunning || !this.zoomRange) return this.zoomLevel;
    const clamped = Math.max(this.zoomRange.min, Math.min(this.zoomRange.max, level));
    try {
      const caps = this.html5QrCode?.getRunningTrackCameraCapabilities?.();
      const zoomFeat = caps?.zoomFeature?.();
      if (zoomFeat?.isSupported?.()) {
        await zoomFeat.apply(clamped);
        this.zoomLevel = clamped;
        return this.zoomLevel;
      }
      const track = this.getVideoElement()?.srcObject?.getVideoTracks?.()?.[0];
      if (track) {
        await track.applyConstraints({ advanced: [{ zoom: clamped }] });
        this.zoomLevel = clamped;
        return this.zoomLevel;
      }
    } catch {
      // Ignore zoom errors on unsupported devices
    }
    return this.zoomLevel;
  }

  async toggleTorch() {
    if (!this.isRunning) return false;
    const nextState = !this.torchOn;
    try {
      const caps = this.html5QrCode?.getRunningTrackCameraCapabilities?.();
      if (caps?.torchFeature?.()?.isSupported?.()) {
        await caps.torchFeature().apply(nextState);
        this.torchOn = nextState;
        return this.torchOn;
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

  async switchCamera(onDetected, options = null) {
    this.facingMode = this.facingMode === 'environment' ? 'user' : 'environment';
    const opts = options || this.currentOptions;
    await this.stop();
    return this.start(onDetected, opts);
  }

  async stop() {
    if (!this.isRunning || !this.html5QrCode) return;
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
    this.isRunning = false;
    this.torchOn = false;
    this.zoomLevel = 1;
    this.zoomRange = null;
  }

  async scanFile(file) {
    if (!window.Html5Qrcode) {
      throw new Error('Thư viện quét mã chưa sẵn sàng');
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
 * Evaluates a scanned barcode against user-configured multi-barcode filter rules.
 * Returns { allowed: boolean, reason: string }.
 */
export function evaluateBarcodeFilter(rawValue, formatName = '', filter = {}) {
  const value = String(rawValue || '').trim();
  const upper = value.toUpperCase();
  const fmt = String(formatName || '').toUpperCase();

  if (!value) return { allowed: false, reason: 'Mã trống' };

  // 1. 1D Serial only check (backup check in case native BarcodeDetector returns EAN/QR)
  if (filter.serial1dOnly) {
    if (/(QR|DATA_MATRIX|AZTEC|PDF_417|EAN|UPC)/i.test(fmt)) {
      return { allowed: false, reason: `Bỏ qua loại ${fmt}` };
    }
    // Also reject standard 13-digit EAN/8-digit EAN purely numeric if no format provided & starts with common EAN patterns?
    // Keep format check primary; if format is unknown and value is an URL, block it as QR noise
    if (/^https?:\/\//i.test(value)) {
      return { allowed: false, reason: 'Bỏ qua link QR' };
    }
  }

  // 2. Ignore hyphenated SKU/Model codes (e.g. f08100210-300)
  if (filter.ignoreHyphen && value.includes('-')) {
    return { allowed: false, reason: 'Có dấu gạch (-)' };
  }

  // 3. Minimum length check
  const minLen = Number(filter.minLength) || 0;
  if (minLen > 0 && value.length < minLen) {
    return { allowed: false, reason: `Quá ngắn (<${minLen} ký tự)` };
  }

  // 4. Required prefixes (comma-separated, e.g. "W26, WT")
  const includeList = String(filter.prefixInclude || '')
    .split(/[,;\s]+/)
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  if (includeList.length > 0) {
    const matched = includeList.some((p) => upper.startsWith(p));
    if (!matched) {
      return { allowed: false, reason: `Không bắt đầu bằng ${includeList.join('/')}` };
    }
  }

  // 5. Excluded prefixes (comma-separated, e.g. "BOX, TYW, EAN")
  const excludeList = String(filter.prefixExclude || '')
    .split(/[,;\s]+/)
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  if (excludeList.length > 0) {
    const blocked = excludeList.find((p) => upper.startsWith(p));
    if (blocked) {
      return { allowed: false, reason: `Thuộc nhóm loại trừ (${blocked})` };
    }
  }

  return { allowed: true, reason: '' };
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
        focusMode: { ideal: 'continuous' },
      },
      audio: false,
    };

    try {
      this.stream = await navigator.mediaDevices.getUserMedia(constraints);
    } catch {
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: this.facingMode },
        audio: false,
      });
    }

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

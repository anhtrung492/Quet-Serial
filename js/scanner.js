/**
 * Live Barcode & QR Scanner powered by html5-qrcode + live OCR camera controller.
 */

export class BarcodeScannerController {
  constructor(elementId) {
    this.elementId = elementId;
    this.html5QrCode = null;
    this.isRunning = false;
    this.facingMode = 'environment';
    this.torchOn = false;
    this.lastScanText = '';
    this.lastScanTime = 0;
  }

  async start(onDetected) {
    if (this.isRunning) return { torchSupported: false };

    if (!window.Html5Qrcode) {
      throw new Error('Thư viện quét mã đang tải, vui lòng thử lại sau vài giây.');
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('Trình duyệt không hỗ trợ camera trực tiếp hoặc chưa chạy qua HTTPS.');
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
      fps: 12,
      qrbox: (viewfinderWidth, viewfinderHeight) => {
        const w = Math.min(Math.round(viewfinderWidth * 0.84), 340);
        const h = Math.min(Math.round(viewfinderHeight * 0.52), 180);
        return { width: Math.max(180, w), height: Math.max(100, h) };
      },
      aspectRatio: 1.333,
      disableFlip: false,
    };

    this.torchOn = false;
    await this.html5QrCode.start(
      { facingMode: this.facingMode },
      config,
      (decodedText, decodedResult) => {
        const now = Date.now();
        if (decodedText === this.lastScanText && now - this.lastScanTime < 2200) {
          return; // Debounce duplicate consecutive detections
        }
        this.lastScanText = decodedText;
        this.lastScanTime = now;
        onDetected(decodedText, decodedResult);
      },
      () => {
        // Ignore frame-by-frame scan misses
      }
    );

    this.isRunning = true;
    const torchSupported = this.checkTorchSupported();
    return { torchSupported };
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

  async switchCamera(onDetected) {
    this.facingMode = this.facingMode === 'environment' ? 'user' : 'environment';
    await this.stop();
    return this.start(onDetected);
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
      // Fallback with simpler constraints on older devices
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

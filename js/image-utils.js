/**
 * Client-side image compression, thumbnail generation, cropping, and OCR preprocessing.
 */

export function loadImageFromSource(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Không thể đọc file hình ảnh'));
    img.src = src;
  });
}

export async function blobToImage(blob) {
  const url = URL.createObjectURL(blob);
  try {
    return await loadImageFromSource(url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

function canvasToBlob(canvas, type = 'image/jpeg', quality = 0.84) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Không thể nén ảnh'));
      },
      type,
      quality
    );
  });
}

/**
 * Compresses an uploaded File or Blob into:
 * - compressed full Blob (maxDim px)
 * - thumbnail Blob (320px)
 * - dimensions & size metadata
 * Optional watermarkText stamps customer name and date onto the bottom edge.
 */
export async function processPhotoBlob(fileOrBlob, maxDim = 1600, quality = 0.84, watermarkText = '') {
  const img = await blobToImage(fileOrBlob);
  const srcW = img.naturalWidth || img.width;
  const srcH = img.naturalHeight || img.height;

  // Full resized image
  const scale = Math.min(1, maxDim / Math.max(srcW, srcH));
  const width = Math.max(1, Math.round(srcW * scale));
  const height = Math.max(1, Math.round(srcH * scale));

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(img, 0, 0, width, height);

  if (watermarkText) {
    drawWatermarkBar(ctx, width, height, watermarkText);
  }

  const blob = await canvasToBlob(canvas, 'image/jpeg', quality);

  // Thumbnail (320px)
  const thumbScale = Math.min(1, 320 / Math.max(srcW, srcH));
  const tw = Math.max(1, Math.round(srcW * thumbScale));
  const th = Math.max(1, Math.round(srcH * thumbScale));
  const tCanvas = document.createElement('canvas');
  tCanvas.width = tw;
  tCanvas.height = th;
  const tCtx = tCanvas.getContext('2d', { alpha: false });
  tCtx.fillStyle = '#FFFFFF';
  tCtx.fillRect(0, 0, tw, th);
  tCtx.drawImage(canvas, 0, 0, tw, th);
  const thumbBlob = await canvasToBlob(tCanvas, 'image/jpeg', 0.72);

  return {
    blob,
    thumbBlob,
    width,
    height,
    size: blob.size,
  };
}

function drawWatermarkBar(ctx, width, height, text) {
  const fontSize = Math.max(15, Math.min(32, Math.round(width * 0.025)));
  const padY = Math.round(fontSize * 0.55);
  const padX = Math.round(fontSize * 0.75);
  const barH = fontSize + padY * 2;

  ctx.save();
  ctx.fillStyle = 'rgba(15, 23, 42, 0.76)';
  ctx.fillRect(0, height - barH, width, barH);

  ctx.font = `600 ${fontSize}px 'Be Vietnam Pro', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif`;
  ctx.fillStyle = '#F8FAFC';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';

  // Truncate cleanly if extremely narrow photo
  let display = String(text);
  const maxTextW = width - padX * 2;
  while (display.length > 12 && ctx.measureText(display).width > maxTextW) {
    display = display.slice(0, -2) + '…';
  }
  ctx.fillText(display, padX, height - barH / 2);
  ctx.restore();
}

/**
 * Captures the current frame from a live <video> element as a JPEG Blob.
 * Optionally also returns a cropped ROI Blob matching an overlay guide box.
 */
export async function captureVideoFrame(videoEl, guideBoxEl = null, maxDim = 1600) {
  const vw = videoEl.videoWidth;
  const vh = videoEl.videoHeight;
  if (!vw || !vh) throw new Error('Camera chưa sẵn sàng để chụp');

  // Full frame
  const scale = Math.min(1, maxDim / Math.max(vw, vh));
  const fw = Math.round(vw * scale);
  const fh = Math.round(vh * scale);
  const fullCanvas = document.createElement('canvas');
  fullCanvas.width = fw;
  fullCanvas.height = fh;
  fullCanvas.getContext('2d').drawImage(videoEl, 0, 0, fw, fh);
  const fullBlob = await canvasToBlob(fullCanvas, 'image/jpeg', 0.9);

  let roiBlob = null;
  if (guideBoxEl) {
    const vRect = videoEl.getBoundingClientRect();
    const gRect = guideBoxEl.getBoundingClientRect();
    if (vRect.width > 0 && vRect.height > 0 && gRect.width > 0 && gRect.height > 0) {
      // Account for object-fit: cover scaling on <video>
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

      // Expand crop slightly (6%) for safer margins around text
      const padX = relW * 0.06;
      const padY = relH * 0.14;
      const sx = Math.max(0, Math.round((relX - padX) * vw));
      const sy = Math.max(0, Math.round((relY - padY) * vh));
      const sw = Math.min(vw - sx, Math.round((relW + padX * 2) * vw));
      const sh = Math.min(vh - sy, Math.round((relH + padY * 2) * vh));

      if (sw > 40 && sh > 20) {
        const roiCanvas = document.createElement('canvas');
        roiCanvas.width = sw;
        roiCanvas.height = sh;
        roiCanvas.getContext('2d').drawImage(videoEl, sx, sy, sw, sh, 0, 0, sw, sh);
        roiBlob = await canvasToBlob(roiCanvas, 'image/jpeg', 0.92);
      }
    }
  }

  return { fullBlob, roiBlob };
}

/**
 * Enhances an image for Tesseract OCR:
 * - Upscales small crops to readable height
 * - Converts to grayscale
 * - Stretches contrast / mild sharpening for printed serial labels
 */
export async function preprocessForOcr(blob) {
  const img = await blobToImage(blob);
  const srcW = img.naturalWidth || img.width;
  const srcH = img.naturalHeight || img.height;

  // Ensure text isn't too small nor excessively huge
  let scale = 1;
  const maxSide = Math.max(srcW, srcH);
  if (maxSide < 900) {
    scale = Math.min(2.2, 1100 / maxSide);
  } else if (maxSide > 1800) {
    scale = 1800 / maxSide;
  }

  const w = Math.max(1, Math.round(srcW * scale));
  const h = Math.max(1, Math.round(srcH * scale));

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, w, h);

  const imageData = ctx.getImageData(0, 0, w, h);
  const data = imageData.data;

  // Compute histogram bounds (2nd & 98th percentile) for robust contrast stretch
  const hist = new Uint32Array(256);
  const totalPixels = w * h;
  for (let i = 0; i < data.length; i += 4) {
    const gray = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
    hist[gray]++;
  }

  let low = 0;
  let high = 255;
  let acc = 0;
  const lowTarget = totalPixels * 0.02;
  const highTarget = totalPixels * 0.98;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= lowTarget) {
      low = v;
      break;
    }
  }
  acc = 0;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= highTarget) {
      high = v;
      break;
    }
  }

  const range = Math.max(20, high - low);
  for (let i = 0; i < data.length; i += 4) {
    const gray = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    let norm = ((gray - low) / range) * 255;
    // Slight S-curve contrast boost
    norm = norm < 128 ? norm * 0.92 : 128 + (norm - 128) * 1.12;
    const clamped = Math.max(0, Math.min(255, Math.round(norm)));
    data[i] = clamped;
    data[i + 1] = clamped;
    data[i + 2] = clamped;
  }

  ctx.putImageData(imageData, 0, 0);
  return canvasToBlob(canvas, 'image/png', 1);
}

export function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = String(reader.result || '');
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error('Lỗi chuyển đổi ảnh'));
    reader.readAsDataURL(blob);
  });
}

export function base64ToBlob(base64, mimeType = 'image/jpeg') {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

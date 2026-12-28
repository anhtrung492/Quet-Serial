/**
 * Offline OCR engine using Tesseract.js v5 (lazy-loaded) + Smart Serial Extractor.
 */

import { preprocessForOcr } from './image-utils.js';

const TESSERACT_CDN = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';

let tesseractScriptPromise = null;
let workerPromise = null;

function loadTesseractScript() {
  if (window.Tesseract) return Promise.resolve(window.Tesseract);
  if (tesseractScriptPromise) return tesseractScriptPromise;

  tesseractScriptPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = TESSERACT_CDN;
    script.async = true;
    script.onload = () => {
      if (window.Tesseract) resolve(window.Tesseract);
      else reject(new Error('Không thể khởi tạo Tesseract.js'));
    };
    script.onerror = () => {
      tesseractScriptPromise = null;
      reject(new Error('Không tải được thư viện OCR. Vui lòng kiểm tra kết nối mạng lần đầu sử dụng.'));
    };
    document.head.appendChild(script);
  });

  return tesseractScriptPromise;
}

async function getWorker(onProgress) {
  const Tesseract = await loadTesseractScript();
  if (!workerPromise) {
    workerPromise = (async () => {
      const worker = await Tesseract.createWorker('eng', 1, {
        logger: (m) => {
          if (typeof onProgress === 'function' && m?.status) {
            onProgress(m);
          }
        },
      });
      await worker.setParameters({
        tessedit_char_whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-/:._# ',
      });
      return worker;
    })().catch((err) => {
      workerPromise = null;
      throw err;
    });
  }
  return workerPromise;
}

/**
 * Runs offline OCR on a Blob image and extracts ranked serial candidates.
 */
export async function runLocalOcr(imageBlob, onProgress) {
  const report = (text, pct) => {
    if (typeof onProgress === 'function') onProgress(text, pct);
  };

  report('Đang xử lý tăng nét hình ảnh...', 12);
  const processedBlob = await preprocessForOcr(imageBlob);

  report('Đang tải bộ nhận diện OCR (chỉ tải 1 lần)...', 28);
  const worker = await getWorker((m) => {
    if (m.status === 'loading tesseract core') report('Đang tải lõi OCR...', 35);
    else if (m.status === 'loading language traineddata') {
      const pct = 38 + Math.round((m.progress || 0) * 30);
      report('Đang tải gói ngôn ngữ OCR (~4MB, lưu cache)...', pct);
    } else if (m.status === 'recognizing text') {
      const pct = 68 + Math.round((m.progress || 0) * 30);
      report('Đang đọc ký tự trên tem...', pct);
    }
  });

  report('Đang đọc ký tự trên tem...', 70);
  const { data } = await worker.recognize(processedBlob);
  report('Hoàn tất phân tích!', 100);

  const rawText = (data?.text || '').trim();
  const candidates = extractSerialCandidates(rawText);

  return {
    engine: 'local',
    serial: candidates[0]?.value || '',
    candidates,
    productName: '',
    model: extractModelCandidate(rawText),
    rawText,
    confidence: Math.round(data?.confidence || 0),
  };
}

// Words that are commonly printed on hardware labels but are NOT serial numbers
const NOISE_WORDS = new Set([
  'SERIAL', 'NUMBER', 'MODEL', 'INPUT', 'OUTPUT', 'POWER', 'RATING', 'MADE', 'CHINA',
  'VIETNAM', 'KOREA', 'JAPAN', 'TAIWAN', 'VOLTAGE', 'CLASS', 'CAUTION', 'WARNING',
  'FCCID', 'CONTAINS', 'PATENT', 'DESIGNED', 'ASSEMBLED', 'PRODUCT', 'MANUFACTURED',
  'BATTERY', 'ADAPTER', 'EDITION', 'VERSION', 'REV', 'TYPE', 'DATE', 'BATCH',
]);

function cleanCodeToken(token) {
  return String(token || '')
    .trim()
    .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '')
    .replace(/\s+/g, '');
}

/**
 * Extracts and ranks likely serial numbers from raw OCR text.
 */
export function extractSerialCandidates(rawText) {
  if (!rawText) return [];

  const found = new Map(); // normalized -> { value, label, score }

  const addCandidate = (value, label, score, isExplicitLabel = false) => {
    const cleaned = cleanCodeToken(value);
    if (cleaned.length < 4 || cleaned.length > 40) return;

    const upper = cleaned.toUpperCase();
    if (NOISE_WORDS.has(upper)) return;
    // Must contain at least 1 digit to avoid pure English words
    if (!/\d/.test(cleaned)) return;
    // Reject obvious electrical specs like 220V, 50Hz, 12VDC, 2024
    if (/^\d{1,3}(V|W|A|MA|HZ|VAC|VDC|MAH)$/i.test(cleaned)) return;
    if (/^(19|20)\d{2}$/.test(cleaned)) return;

    const existing = found.get(upper);
    if (existing) {
      // Never let a generic Pass-2 guess overwrite an explicitly labeled Pass-1 candidate
      if (existing.isExplicitLabel && !isExplicitLabel) return;
      if (score > existing.score) {
        found.set(upper, { value: upper, label, score, isExplicitLabel });
      }
      return;
    }

    // Avoid adding a truncated prefix of an already-found explicit token (e.g. MVVJ2SA vs MVVJ2SA/A)
    if (!isExplicitLabel) {
      for (const [existingKey, existingItem] of found.entries()) {
        if (existingItem.isExplicitLabel && existingKey.includes(upper)) return;
      }
    }

    found.set(upper, { value: upper, label, score, isExplicitLabel });
  };

  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // Pass 1: Explicit prefixed labels (highest confidence)
  const labeledPatterns = [
    { regex: /(?:^|[\s,;])(?:SERVICE\s*TAG|STAG|S\s*\/?\s*N|SERIAL(?:\s*NO\.?|\s*NUM(?:BER)?)?|SER\.?\s*NO\.?)\s*[:#=\-.]?\s*([A-Za-z0-9][A-Za-z0-9\-/_]{3,34})/gi, label: 'S/N', score: 100 },
    { regex: /(?:^|[\s,;])(IMEI\s*[12]?|MEID)\s*[:#=\-.]?\s*([0-9][0-9\-\s]{11,18})/gi, label: 'IMEI', score: 96, group: 2 },
    { regex: /(?:^|[\s,;])(?:P\s*\/?\s*N|PART\s*NO\.?|SKU)\s*[:#=\-.]?\s*([A-Za-z0-9][A-Za-z0-9\-/_]{3,30})/gi, label: 'P/N', score: 74 },
    { regex: /(?:^|[\s,;])(?:MAC(?:\s*ADDR(?:ESS)?)?)\s*[:#=\-.]?\s*([0-9A-Fa-f]{2}(?:[:\-]?[0-9A-Fa-f]{2}){5})/gi, label: 'MAC', score: 66 },
  ];

  for (const line of lines) {
    for (const pat of labeledPatterns) {
      pat.regex.lastIndex = 0;
      let m;
      while ((m = pat.regex.exec(line)) !== null) {
        const val = m[pat.group || 1];
        addCandidate(val, pat.label, pat.score, true);
      }
    }

    // Handle label on one line ("S/N:") and serial value on the next line
    const idx = lines.indexOf(line);
    if (/^(?:S\s*\/?\s*N|SERIAL(?:\s*NO\.?)?|SERVICE\s*TAG|IMEI)\s*[:#=\-]?$/i.test(line) && lines[idx + 1]) {
      const nextToken = lines[idx + 1].split(/\s+/)[0];
      addCandidate(nextToken, 'S/N', 95, true);
    }
  }

  // Pass 2: Standalone alphanumeric serial-like tokens
  const tokenRegex = /[A-Za-z0-9][A-Za-z0-9\-_]{5,32}/g;
  for (const line of lines) {
    let m;
    while ((m = tokenRegex.exec(line)) !== null) {
      const token = cleanCodeToken(m[0]);
      if (token.length < 6) continue;

      const hasAlpha = /[A-Za-z]/.test(token);
      const hasDigit = /\d/.test(token);
      if (!hasDigit) continue;

      let score = 45;
      if (hasAlpha && hasDigit) score += 22; // Mixed alphanumeric is classic serial
      if (token.length >= 8 && token.length <= 20) score += 14;
      if (/^\d{15}$/.test(token)) score += 28; // 15-digit IMEI
      if (/^\d{12,14}$/.test(token)) score += 15; // EAN/UPC/numeric serial
      if (/^[A-Z0-9]{2,5}-[A-Z0-9]{3,}/.test(token.toUpperCase())) score += 10;

      addCandidate(token, hasAlpha ? 'Mã dự đoán' : 'Dãy số', score);
    }
  }

  return Array.from(found.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, 8);
}

function extractModelCandidate(rawText) {
  if (!rawText) return '';
  const m = rawText.match(/(?:^|[\s,;])(?:MODEL(?:\s*NO\.?)?|M\/N|MOD\.?)\s*[:#=\-.]?\s*([A-Za-z0-9][A-Za-z0-9\-_/]{2,24})/i);
  return m ? cleanCodeToken(m[1]).toUpperCase() : '';
}

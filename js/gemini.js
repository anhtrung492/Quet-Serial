/**
 * Gemini Vision API OCR client (direct browser REST call using user's API key).
 */

import { blobToBase64, processPhotoBlob } from './image-utils.js';

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

const OCR_PROMPT = `Bạn là hệ thống đọc tem nhãn hàng hóa và số Serial cực kỳ chính xác.
Hãy phân tích hình ảnh tem nhãn / sản phẩm này và trả về JSON duy nhất với cấu trúc sau:
{
  "serial": "số Serial / S/N / IMEI / Service Tag chính xác nhất (nếu không có thì để chuỗi rỗng)",
  "candidates": [
    { "value": "mã tìm thấy", "label": "S/N hoặc IMEI hoặc P/N hoặc Model hoặc MAC hoặc Barcode" }
  ],
  "productName": "tên sản phẩm / thương hiệu nếu nhìn thấy trên tem hoặc ảnh (không chắc thì để rỗng)",
  "model": "mã model sản phẩm nếu thấy trên tem (không chắc thì để rỗng)",
  "rawText": "toàn bộ văn bản quan trọng đọc được từ ảnh"
}

Quy tắc quan trọng:
1. Chú ý phân biệt kỹ số 0 (zero) và chữ O, số 1 và chữ I/l, số 5 và chữ S, số 8 và chữ B.
2. Ưu tiên mã có nhãn S/N, SN, Serial, Serial No, Service Tag, IMEI làm "serial" chính.
3. Giữ nguyên dấu gạch ngang nếu có trong số serial, bỏ khoảng trắng thừa ở đầu/cuối.
4. Liệt kê tất cả các mã có khả năng là serial/IMEI/PN/Model trong mảng "candidates" để người dùng có thể chọn nhanh.`;

/**
 * Analyzes an image blob via Gemini Vision API and returns structured serial info.
 */
export async function runGeminiOcr(imageBlob, { apiKey, model = 'gemini-2.5-flash' }, onProgress) {
  const key = String(apiKey || '').trim();
  if (!key) {
    throw new Error('Chưa nhập Gemini API Key. Vui lòng vào mục Cài đặt để nhập key miễn phí.');
  }

  const report = (text, pct) => {
    if (typeof onProgress === 'function') onProgress(text, pct);
  };

  report('Đang tối ưu ảnh gửi lên AI Gemini...', 20);
  const processed = await processPhotoBlob(imageBlob, 1400, 0.88);
  const base64Data = await blobToBase64(processed.blob);

  report(`Đang phân tích bằng ${model}...`, 55);
  const endpoint = `${API_BASE}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;

  const payload = {
    contents: [
      {
        parts: [
          { text: OCR_PROMPT },
          {
            inline_data: {
              mime_type: 'image/jpeg',
              data: base64Data,
            },
          },
        ],
      },
    ],
    generationConfig: {
      temperature: 0.1,
      responseMimeType: 'application/json',
    },
  };

  let response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    throw new Error('Không thể kết nối tới Google Gemini API. Kiểm tra kết nối internet của bạn.');
  }

  const json = await response.json().catch(() => null);
  if (!response.ok) {
    const apiMsg = json?.error?.message || `HTTP ${response.status}`;
    if (response.status === 400 || response.status === 403) {
      throw new Error(`API Key không hợp lệ hoặc không có quyền (${apiMsg})`);
    }
    if (response.status === 429) {
      throw new Error('Đã chạm giới hạn tốc độ miễn phí của Gemini. Đợi vài giây rồi thử lại hoặc đổi model flash-lite.');
    }
    throw new Error(`Lỗi Gemini API: ${apiMsg}`);
  }

  report('Đang trích xuất kết quả...', 90);
  const textPart = json?.candidates?.[0]?.content?.parts?.find((p) => typeof p.text === 'string')?.text || '';
  if (!textPart) {
    throw new Error('AI không trả về dữ liệu văn bản cho ảnh này.');
  }

  let parsed;
  try {
    const cleanedJson = textPart
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/```$/i, '')
      .trim();
    parsed = JSON.parse(cleanedJson);
  } catch {
    parsed = {
      serial: '',
      candidates: [],
      productName: '',
      model: '',
      rawText: textPart,
    };
  }

  // Deduplicate candidates and ensure primary serial is first
  const candMap = new Map();
  const primarySerial = String(parsed.serial || '').trim();
  if (primarySerial) {
    candMap.set(primarySerial.toUpperCase(), {
      value: primarySerial,
      label: 'AI Serial',
      score: 100,
    });
  }

  if (Array.isArray(parsed.candidates)) {
    for (const c of parsed.candidates) {
      const val = String(c?.value || '').trim();
      if (!val) continue;
      const keyNorm = val.toUpperCase();
      if (!candMap.has(keyNorm)) {
        candMap.set(keyNorm, {
          value: val,
          label: String(c?.label || 'Mã phụ').slice(0, 14),
          score: 80,
        });
      }
    }
  }

  report('Hoàn tất!', 100);
  return {
    engine: 'gemini',
    serial: primarySerial || Array.from(candMap.values())[0]?.value || '',
    candidates: Array.from(candMap.values()),
    productName: String(parsed.productName || '').trim(),
    model: String(parsed.model || '').trim(),
    rawText: String(parsed.rawText || '').trim(),
  };
}

/**
 * Verifies that the configured Gemini API key works with the selected model.
 */
export async function testGeminiConnection(apiKey, model = 'gemini-2.5-flash') {
  const key = String(apiKey || '').trim();
  if (!key) throw new Error('Vui lòng nhập API Key trước khi kiểm tra.');

  const endpoint = `${API_BASE}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: 'Reply with OK' }] }],
      generationConfig: { maxOutputTokens: 8 },
    }),
  });

  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error?.message || `Lỗi kết nối (HTTP ${res.status})`);
  }
  return true;
}

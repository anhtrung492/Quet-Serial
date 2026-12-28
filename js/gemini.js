/**
 * Gemini Vision API OCR client (direct browser REST call using user's API key).
 * Dynamically discovers active Flash models so retired model IDs never break OCR.
 */

import { blobToBase64, processPhotoBlob } from './image-utils.js';

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

const OCR_PROMPT = `Bạn là hệ thống đọc tem nhãn hàng hóa và số Serial cực kỳ chính xác.
Hãy phân tích hình ảnh tem nhãn / sản phẩm này và trả về JSON duy nhất với cấu trúc sau:
{
  "serial": "số Serial / S/N / IMEI / Service Tag chính xác nhất (nếu không có thì để chuỗi rỗng)",
  "candidates": [
    { "value": "mã tìm thấy", "label": "S/N hoặc IMEI hoặc P/N hoặc Model hoặc BOX hoặc EAN hoặc Barcode" }
  ],
  "productName": "tên sản phẩm / thương hiệu / cấu hình ngắn gọn nếu nhìn thấy trên tem hoặc ảnh (không chắc thì để rỗng)",
  "model": "mã model / mã hàng sản phẩm nếu thấy trên tem (không chắc thì để rỗng)",
  "rawText": "toàn bộ văn bản quan trọng đọc được từ ảnh"
}

Quy tắc quan trọng:
1. Chú ý phân biệt kỹ số 0 (zero) và chữ O, số 1 và chữ I/l, số 5 và chữ S, số 8 và chữ B.
2. Ưu tiên mã có nhãn S/N, SN, Serial, Serial No, Service Tag, IMEI làm "serial" chính. KHÔNG lấy mã EAN, PO, QTY, hoặc mã thùng (BOX) làm serial chính nếu có mã S/N riêng.
3. Nếu tem có 2 mã vạch chồng nhau mà không ghi chữ S/N (ví dụ 1 mã hàng/SKU có dấu gạch ngang và 1 mã Serial chữ+số dài 10-16 ký tự), ưu tiên mã Serial làm "serial" và đưa mã còn lại vào "model" + "candidates".
4. Giữ nguyên dấu gạch ngang nếu có trong số serial, bỏ khoảng trắng thừa ở đầu/cuối.
5. Liệt kê tất cả các mã có khả năng là serial/IMEI/PN/Model/BOX trong mảng "candidates" để người dùng có thể chọn nhanh.`;

/**
 * Fetches live generateContent-capable Gemini models directly from Google for this API key.
 */
export async function listAvailableGeminiModels(apiKey) {
  const key = String(apiKey || '').trim();
  if (!key) throw new Error('Vui lòng nhập Gemini API Key trước.');

  let res;
  try {
    res = await fetch(`${API_BASE}?key=${encodeURIComponent(key)}&pageSize=100`);
  } catch {
    throw new Error('Không thể kết nối tới Google Gemini API. Kiểm tra kết nối internet.');
  }

  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const apiMsg = data?.error?.message || `HTTP ${res.status}`;
    if (res.status === 400 || res.status === 403) {
      throw new Error(`API Key không hợp lệ hoặc bị từ chối (${apiMsg})`);
    }
    throw new Error(`Không tải được danh sách model: ${apiMsg}`);
  }

  const models = (data?.models || [])
    .filter((m) => {
      const id = String(m.name || '').replace(/^models\//, '');
      const methods = m.supportedGenerationMethods || [];
      if (!methods.includes('generateContent')) return false;
      if (!/^gemini-/i.test(id)) return false;
      // Exclude audio-only, tts, image-generation-only, embedding, robotics/computer-use models
      if (/(tts|audio|embedding|imagen|veo|robotics|computer-use|image-generation|live)/i.test(id)) return false;
      return true;
    })
    .map((m) => ({
      id: String(m.name || '').replace(/^models\//, ''),
      displayName: m.displayName || String(m.name || '').replace(/^models\//, ''),
    }));

  // Rank Flash models first (fastest & generous free tier), newest versions near the top
  const scoreModel = (id) => {
    let s = 0;
    if (/flash/i.test(id)) s += 100;
    if (/flash-lite/i.test(id)) s -= 5; // Prefer regular flash slightly over flash-lite
    if (/latest/i.test(id)) s += 20;
    if (/preview|exp/i.test(id)) s -= 15;
    const ver = id.match(/gemini-(\d+(?:\.\d+)?)/i);
    if (ver) s += parseFloat(ver[1]) * 10;
    return s;
  };

  models.sort((a, b) => scoreModel(b.id) - scoreModel(a.id));
  return models;
}

async function callGenerateContent(key, model, payload) {
  const endpoint = `${API_BASE}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;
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
  return { response, json };
}

/**
 * Analyzes an image blob via Gemini Vision API and returns structured serial info.
 * Automatically falls back to an active Flash model if the saved model ID was retired (HTTP 404).
 */
export async function runGeminiOcr(imageBlob, { apiKey, model = 'gemini-flash-latest' }, onProgress) {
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

  let activeModel = model || 'gemini-flash-latest';
  report(`Đang phân tích bằng ${activeModel}...`, 55);
  let { response, json } = await callGenerateContent(key, activeModel, payload);

  // Auto-recover if the configured model was deprecated/removed (404)
  if (response.status === 404) {
    report('Model cũ không khả dụng — đang tự chọn model Flash mới nhất...', 65);
    const liveModels = await listAvailableGeminiModels(key).catch(() => []);
    if (liveModels.length > 0 && liveModels[0].id !== activeModel) {
      activeModel = liveModels[0].id;
      ({ response, json } = await callGenerateContent(key, activeModel, payload));
    }
  }

  if (!response.ok) {
    const apiMsg = json?.error?.message || `HTTP ${response.status}`;
    if (response.status === 400 || response.status === 403) {
      throw new Error(`API Key không hợp lệ hoặc không có quyền (${apiMsg})`);
    }
    if (response.status === 429) {
      throw new Error('Đã chạm giới hạn tốc độ miễn phí của Gemini. Đợi vài giây rồi thử lại hoặc chọn model flash-lite.');
    }
    throw new Error(`Lỗi Gemini API (${activeModel}): ${apiMsg}`);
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
    modelUsed: activeModel,
    serial: primarySerial || Array.from(candMap.values())[0]?.value || '',
    candidates: Array.from(candMap.values()),
    productName: String(parsed.productName || '').trim(),
    model: String(parsed.model || '').trim(),
    rawText: String(parsed.rawText || '').trim(),
  };
}

/**
 * Verifies the Gemini API key, fetches live active models, and tests generateContent.
 * Returns { ok: true, model: testedModel, models: [...] }.
 */
export async function testGeminiConnection(apiKey, preferredModel = 'gemini-flash-latest') {
  const key = String(apiKey || '').trim();
  if (!key) throw new Error('Vui lòng nhập API Key trước khi kiểm tra.');

  // Step 1: Validate key & list currently active models from Google
  const models = await listAvailableGeminiModels(key);

  // Pick preferred model if present, else pick top ranked Flash model
  let targetModel = preferredModel;
  if (models.length > 0 && !models.some((m) => m.id === preferredModel) && !/latest$/i.test(preferredModel)) {
    targetModel = models[0].id;
  }

  const payload = {
    contents: [{ parts: [{ text: 'Reply with OK' }] }],
    generationConfig: { maxOutputTokens: 64 },
  };

  let { response, json } = await callGenerateContent(key, targetModel, payload);

  // If preferred model alias returned 404, retry with top discovered live model
  if (response.status === 404 && models.length > 0 && targetModel !== models[0].id) {
    targetModel = models[0].id;
    ({ response, json } = await callGenerateContent(key, targetModel, payload));
  }

  if (!response.ok) {
    throw new Error(json?.error?.message || `Lỗi kết nối với ${targetModel} (HTTP ${response.status})`);
  }

  return { ok: true, model: targetModel, models };
}

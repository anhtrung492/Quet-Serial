/**
 * Cloud Sync module for Warehouse Dispatch:
 * 1. Telegram Bot API (direct browser FormData requests — zero CORS preflight!)
 * 2. Google Drive via Google Apps Script Web App (text/plain POST — zero CORS preflight!)
 */

import { blobToBase64 } from './image-utils.js';
import { formatDateTime, methodLabel, sanitizeFilename } from './ui.js';

const TELEGRAM_API_BASE = 'https://api.telegram.org';

/**
 * Ready-to-paste Google Apps Script source embedded for 1-tap copy inside Settings.
 */
export const GOOGLE_APPS_SCRIPT_CODE = `function doGet() {
  return jsonResponse({ ok: true, service: 'SerialSnap Drive Sync', time: new Date().toISOString() });
}

function doPost(e) {
  try {
    var payload = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    var action = payload.action || 'upload';
    var rootName = sanitizeName(payload.rootFolderName || 'SerialSnap_XuatKho');
    var rootFolder = getOrCreateFolder(DriveApp.getRootFolder(), rootName);

    if (action === 'ping') {
      return jsonResponse({ ok: true, message: 'Kết nối Google Drive thành công!', folderUrl: rootFolder.getUrl() });
    }

    var item = payload.item || {};
    var photos = Array.isArray(payload.photos) ? payload.photos : [];
    var now = item.createdAt ? new Date(item.createdAt) : new Date();
    var monthName = Utilities.formatDate(now, Session.getScriptTimeZone(), 'yyyy-MM');
    var targetFolder = getOrCreateFolder(rootFolder, monthName);

    if (payload.groupByOrder !== false) {
      var orderFolder = item.orderCode ? sanitizeName(item.orderCode) : 'Khong_Co_Ma_Don';
      targetFolder = getOrCreateFolder(targetFolder, orderFolder);
    }

    var fileUrls = [];
    for (var i = 0; i < photos.length; i++) {
      var p = photos[i];
      if (!p || !p.base64) continue;
      var bytes = Utilities.base64Decode(p.base64);
      var blob = Utilities.newBlob(bytes, p.mimeType || 'image/jpeg', sanitizeName(p.filename || ('photo_' + (i + 1) + '.jpg')));
      fileUrls.push(targetFolder.createFile(blob).getUrl());
    }

    var sheetUrl = appendToLogSheet(rootFolder, item, targetFolder.getUrl(), fileUrls);
    return jsonResponse({ ok: true, folderUrl: targetFolder.getUrl(), fileUrls: fileUrls, sheetUrl: sheetUrl, uploadedPhotos: fileUrls.length });
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}

function getOrCreateFolder(parent, name) {
  var it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}

function appendToLogSheet(rootFolder, item, folderUrl, fileUrls) {
  var sheetName = 'Nhat_Ky_Xuat_Kho_SerialSnap';
  var files = rootFolder.getFilesByName(sheetName);
  var ss;
  if (files.hasNext()) {
    ss = SpreadsheetApp.openById(files.next().getId());
  } else {
    ss = SpreadsheetApp.create(sheetName);
    var ssFile = DriveApp.getFileById(ss.getId());
    rootFolder.addFile(ssFile);
    try { DriveApp.getRootFolder().removeFile(ssFile); } catch (e) {}
    var s0 = ss.getActiveSheet();
    s0.setName('XuatKho');
    s0.appendRow(['Thời gian', 'Mã đơn hàng', 'Khách hàng', 'Số Serial', 'Tên hàng hóa', 'Model', 'Ghi chú', 'Cách nhập', 'Số ảnh', 'Thư mục Drive', 'Link ảnh']);
    s0.getRange(1, 1, 1, 11).setFontWeight('bold');
    s0.setFrozenRows(1);
  }
  var sheet = ss.getSheets()[0];
  var timeStr = Utilities.formatDate(item.createdAt ? new Date(item.createdAt) : new Date(), Session.getScriptTimeZone(), 'dd/MM/yyyy HH:mm:ss');
  var serialVal = String(item.serial || '');
  if (/^\\d{8,}$/.test(serialVal) || /^0\\d+/.test(serialVal)) serialVal = "'" + serialVal;
  sheet.appendRow([timeStr, item.orderCode || '', item.customer || '', serialVal, item.productName || '', item.model || '', item.notes || '', item.scanMethod || '', fileUrls.length, folderUrl, fileUrls.join('\\n')]);
  return ss.getUrl();
}

function sanitizeName(str) {
  return String(str || 'Untitled').replace(/[\\\\/:*?"<>|]/g, '_').trim().slice(0, 90) || 'Untitled';
}

function jsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}`;

function buildPhotoName(item, photo, index) {
  const orderPart = item.orderCode ? `${sanitizeFilename(item.orderCode)}_` : '';
  const serialPart = sanitizeFilename(item.serial || item.id);
  const num = String(index + 1).padStart(2, '0');
  const tag = photo.type === 'serial' ? 'tem-serial' : 'hang-hoa';
  return `${orderPart}${serialPart}_${num}_${tag}.jpg`;
}

function buildTelegramCaption(item, photoCount) {
  const lines = [];
  if (item.orderCode) {
    lines.push(`📦 ĐƠN HÀNG: ${item.orderCode}`);
  } else {
    lines.push(`📦 XUẤT KHO SERIAL`);
  }
  lines.push(`🔢 Serial: ${item.serial}`);
  if (item.productName || item.model) {
    lines.push(`🏷️ Hàng hóa: ${[item.productName, item.model].filter(Boolean).join(' — ')}`);
  }
  if (item.customer) {
    lines.push(`👤 Khách hàng: ${item.customer}`);
  }
  if (item.notes) {
    lines.push(`📝 Ghi chú: ${item.notes}`);
  }
  lines.push(`🕒 ${formatDateTime(item.createdAt)} • ${methodLabel(item.scanMethod)}${photoCount ? ` • ${photoCount} ảnh` : ''}`);
  // Telegram photo captions have a 1024-char limit
  return lines.join('\n').slice(0, 1000);
}

// ==================== TELEGRAM BOT SYNC ====================

async function telegramPostForm(botToken, method, formData) {
  const token = String(botToken || '').trim();
  if (!token) throw new Error('Chưa nhập Telegram Bot Token.');

  const url = `${TELEGRAM_API_BASE}/bot${encodeURIComponent(token)}/${method}`;
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      body: formData, // FormData is a CORS simple request -> no OPTIONS preflight!
    });
  } catch {
    throw new Error('Không thể kết nối tới Telegram API. Kiểm tra mạng của bạn.');
  }

  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok) {
    // Helpful hint when a Telegram group was upgraded to a Supergroup (-100...)
    const migratedId = data?.parameters?.migrate_to_chat_id;
    if (migratedId) {
      throw new Error(`Nhóm Telegram đã nâng cấp lên Supergroup — hãy đổi Chat ID thành: ${migratedId}`);
    }
    if (res.status === 401) {
      throw new Error('Bot Token không đúng (HTTP 401). Hãy kiểm tra lại mã lấy từ @BotFather.');
    }
    if (res.status === 400 && /chat not found/i.test(data?.description || '')) {
      throw new Error('Không tìm thấy Chat ID. Hãy đảm bảo đã bấm Start với bot hoặc thêm bot vào nhóm!');
    }
    throw new Error(data?.description || `Lỗi Telegram API (HTTP ${res.status})`);
  }
  return data.result;
}

/**
 * Auto-discovers recent Chat IDs (personal chat, group, supergroup, channel)
 * using negative offset so it always reads the MOST RECENT updates.
 */
export async function detectTelegramChats(botToken) {
  const token = String(botToken || '').trim();
  if (!token) throw new Error('Vui lòng nhập Bot Token trước.');

  const url = `${TELEGRAM_API_BASE}/bot${encodeURIComponent(token)}/getUpdates?offset=-25&limit=25`;
  let res;
  try {
    res = await fetch(url);
  } catch {
    throw new Error('Không thể kết nối tới Telegram API. Kiểm tra mạng của bạn.');
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok) {
    if (res.status === 409) {
      throw new Error('Bot này đang bật Webhook ở ứng dụng khác nên không tự dò Chat ID được. Hãy nhập Chat ID thủ công hoặc tạo bot mới.');
    }
    throw new Error(data?.description || 'Bot Token không hợp lệ');
  }

  const chats = new Map();
  for (const upd of data.result || []) {
    const msg = upd.message || upd.channel_post || upd.edited_message || upd.my_chat_member;
    const chat = msg?.chat;
    if (!chat?.id) continue;
    const title =
      chat.title ||
      [chat.first_name, chat.last_name].filter(Boolean).join(' ') ||
      chat.username ||
      String(chat.id);
    chats.set(String(chat.id), {
      id: String(chat.id),
      title,
      type: chat.type || 'chat',
      threadId: msg?.message_thread_id ? String(msg.message_thread_id) : '',
    });
  }

  return Array.from(chats.values());
}

export async function testTelegramConnection({ botToken, chatId, threadId = '' }) {
  if (!botToken?.trim() || !chatId?.trim()) {
    throw new Error('Vui lòng nhập đầy đủ Bot Token và Chat ID.');
  }

  const fd = new FormData();
  fd.append('chat_id', chatId.trim());
  if (threadId && String(threadId).trim()) {
    fd.append('message_thread_id', String(threadId).trim());
  }
  fd.append(
    'text',
    `✅ Kết nối SerialSnap thành công!\n🕒 ${formatDateTime(Date.now())}\nẢnh & số Serial xuất kho sẽ được gửi vào đây.`
  );

  return telegramPostForm(botToken, 'sendMessage', fd);
}

/**
 * Sends an item (with 0, 1, or multiple photos as a media album) to Telegram.
 */
export async function syncItemToTelegram(item, photos, { botToken, chatId, threadId = '' }) {
  const token = String(botToken || '').trim();
  const chat = String(chatId || '').trim();
  if (!token || !chat) {
    throw new Error('Chưa cấu hình Telegram Bot Token hoặc Chat ID.');
  }

  const validPhotos = (photos || []).filter((p) => p?.blob);
  const caption = buildTelegramCaption(item, validPhotos.length);

  if (validPhotos.length === 0) {
    const fd = new FormData();
    fd.append('chat_id', chat);
    if (threadId && String(threadId).trim()) fd.append('message_thread_id', String(threadId).trim());
    fd.append('text', caption);
    const result = await telegramPostForm(token, 'sendMessage', fd);
    return { messageId: String(result?.message_id || '') };
  }

  if (validPhotos.length === 1) {
    const fd = new FormData();
    fd.append('chat_id', chat);
    if (threadId && String(threadId).trim()) fd.append('message_thread_id', String(threadId).trim());
    fd.append('caption', caption);
    fd.append('photo', validPhotos[0].blob, buildPhotoName(item, validPhotos[0], 0));
    const result = await telegramPostForm(token, 'sendPhoto', fd);
    return { messageId: String(result?.message_id || '') };
  }

  // 2+ photos: send in albums of up to 10 photos (Telegram sendMediaGroup limit)
  let firstMsgId = '';
  for (let start = 0; start < validPhotos.length; start += 10) {
    const batch = validPhotos.slice(start, start + 10);
    const fd = new FormData();
    fd.append('chat_id', chat);
    if (threadId && String(threadId).trim()) fd.append('message_thread_id', String(threadId).trim());

    const media = batch.map((p, idx) => {
      const attachName = `photo${idx}`;
      fd.append(attachName, p.blob, buildPhotoName(item, p, start + idx));
      const entry = {
        type: 'photo',
        media: `attach://${attachName}`,
      };
      if (start === 0 && idx === 0) {
        entry.caption = caption;
      }
      return entry;
    });

    fd.append('media', JSON.stringify(media));
    const result = await telegramPostForm(token, 'sendMediaGroup', fd);
    if (!firstMsgId && Array.isArray(result) && result[0]?.message_id) {
      firstMsgId = String(result[0].message_id);
    }
  }

  return { messageId: firstMsgId };
}

// ==================== GOOGLE DRIVE (APPS SCRIPT) SYNC ====================

async function postAppsScript(webAppUrl, payload) {
  const url = String(webAppUrl || '').trim();
  if (!url) throw new Error('Chưa nhập URL Google Apps Script Web App.');
  if (!/^https:\/\/script\.google\.com\/macros\/s\//i.test(url)) {
    throw new Error('URL không đúng định dạng Apps Script (phải bắt đầu bằng https://script.google.com/macros/s/...)');
  }

  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      // Use text/plain to keep this a CORS simple request (Apps Script doesn't answer OPTIONS preflight)
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(payload),
      redirect: 'follow',
    });
  } catch {
    throw new Error('Không thể kết nối tới Google Apps Script. Hãy kiểm tra mạng và quyền truy cập "Bất kỳ ai (Anyone)".');
  }

  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('Apps Script trả về HTML thay vì JSON — kiểm tra lại đã chọn "Ai có quyền truy cập: Bất kỳ ai (Anyone)" chưa!');
  }

  if (!data?.ok) {
    throw new Error(data?.error || 'Google Drive trả về lỗi không xác định.');
  }
  return data;
}

export async function testDriveConnection({ webAppUrl, rootFolderName = 'SerialSnap_XuatKho' }) {
  return postAppsScript(webAppUrl, {
    action: 'ping',
    rootFolderName,
  });
}

export async function syncItemToDrive(item, photos, { webAppUrl, rootFolderName = 'SerialSnap_XuatKho', groupByOrder = true }) {
  const encodedPhotos = [];
  const validPhotos = (photos || []).filter((p) => p?.blob);

  for (let i = 0; i < validPhotos.length; i++) {
    const p = validPhotos[i];
    encodedPhotos.push({
      filename: buildPhotoName(item, p, i),
      type: p.type,
      mimeType: p.blob.type || 'image/jpeg',
      base64: await blobToBase64(p.blob),
    });
  }

  return postAppsScript(webAppUrl, {
    action: 'upload',
    rootFolderName,
    groupByOrder,
    item: {
      id: item.id,
      serial: item.serial,
      orderCode: item.orderCode || '',
      customer: item.customer || '',
      productName: item.productName || '',
      model: item.model || '',
      notes: item.notes || '',
      scanMethod: methodLabel(item.scanMethod),
      createdAt: item.createdAt,
    },
    photos: encodedPhotos,
  });
}

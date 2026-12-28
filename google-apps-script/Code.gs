/**
 * SerialSnap — Google Apps Script Web App
 * Tự động lưu ảnh hàng hóa vào Google Drive (phân thư mục theo Tháng / Mã đơn hàng)
 * và ghi nhật ký Serial + link ảnh vào Google Sheets.
 *
 * Cách cài đặt (chỉ làm 1 lần, miễn phí vĩnh viễn):
 * 1. Mở https://script.google.com -> Dự án mới (New Project)
 * 2. Xóa hết code mẫu, dán toàn bộ file này vào và bấm Lưu (Ctrl+S)
 * 3. Bấm Triển khai (Deploy) -> Tùy chọn triển khai mới (New deployment)
 * 4. Chọn loại: Ứng dụng web (Web app)
 *    - Thực thi với tư cách (Execute as): Tôi (Me)
 *    - Ai có quyền truy cập (Who has access): Bất kỳ ai (Anyone)
 * 5. Bấm Triển khai -> Cấp quyền Drive & Sheets -> Sao chép URL kết thúc bằng /exec
 * 6. Dán URL vào mục Cài đặt -> Đồng bộ Google Drive trong SerialSnap.
 */

function doGet() {
  return jsonResponse({
    ok: true,
    service: 'SerialSnap Drive Sync',
    message: 'Web App đang hoạt động bình thường',
    time: new Date().toISOString(),
  });
}

function doPost(e) {
  try {
    var raw = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    var payload = JSON.parse(raw);
    var action = payload.action || 'upload';

    if (action === 'ping') {
      var rootName = sanitizeName(payload.rootFolderName || 'SerialSnap_XuatKho');
      var root = getOrCreateFolder(DriveApp.getRootFolder(), rootName);
      return jsonResponse({
        ok: true,
        message: 'Kết nối Google Drive thành công!',
        folderName: root.getName(),
        folderUrl: root.getUrl(),
      });
    }

    if (action === 'upload') {
      var item = payload.item || {};
      var photos = Array.isArray(payload.photos) ? payload.photos : [];
      var rootFolderName = sanitizeName(payload.rootFolderName || 'SerialSnap_XuatKho');
      var groupByOrder = payload.groupByOrder !== false;

      var rootFolder = getOrCreateFolder(DriveApp.getRootFolder(), rootFolderName);

      // Thư mục theo tháng: YYYY-MM
      var now = item.createdAt ? new Date(item.createdAt) : new Date();
      var monthName = Utilities.formatDate(now, Session.getScriptTimeZone(), 'yyyy-MM');
      var targetFolder = getOrCreateFolder(rootFolder, monthName);

      // Thư mục theo mã đơn hàng (nếu bật)
      if (groupByOrder) {
        var orderFolderName = item.orderCode
          ? sanitizeName(item.orderCode)
          : 'Khong_Co_Ma_Don';
        targetFolder = getOrCreateFolder(targetFolder, orderFolderName);
      }

      var fileUrls = [];
      for (var i = 0; i < photos.length; i++) {
        var p = photos[i];
        if (!p || !p.base64) continue;
        var bytes = Utilities.base64Decode(p.base64);
        var fileName = sanitizeName(p.filename || ('photo_' + (i + 1) + '.jpg'));
        var blob = Utilities.newBlob(bytes, p.mimeType || 'image/jpeg', fileName);
        var savedFile = targetFolder.createFile(blob);
        fileUrls.push(savedFile.getUrl());
      }

      // Tự động ghi nhật ký vào Google Sheet nằm trong thư mục gốc
      var sheetUrl = appendToLogSheet(rootFolder, item, targetFolder.getUrl(), fileUrls);

      return jsonResponse({
        ok: true,
        folderUrl: targetFolder.getUrl(),
        fileUrls: fileUrls,
        sheetUrl: sheetUrl,
        uploadedPhotos: fileUrls.length,
      });
    }

    return jsonResponse({ ok: false, error: 'Action không hợp lệ: ' + action });
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}

function getOrCreateFolder(parent, name) {
  var it = parent.getFoldersByName(name);
  if (it.hasNext()) return it.next();
  return parent.createFolder(name);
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
    try {
      DriveApp.getRootFolder().removeFile(ssFile);
    } catch (e) {
      // Bỏ qua nếu không thể gỡ khỏi Root
    }
    var sheet0 = ss.getActiveSheet();
    sheet0.setName('XuatKho');
    sheet0.appendRow([
      'Thời gian',
      'Mã đơn hàng',
      'Khách hàng',
      'Số Serial',
      'Tên hàng hóa',
      'Model',
      'Ghi chú',
      'Cách nhập',
      'Số ảnh',
      'Thư mục Drive',
      'Link ảnh',
    ]);
    sheet0.getRange(1, 1, 1, 11).setFontWeight('bold');
    sheet0.setFrozenRows(1);
  }

  var sheet = ss.getSheets()[0];
  var timeStr = Utilities.formatDate(
    item.createdAt ? new Date(item.createdAt) : new Date(),
    Session.getScriptTimeZone(),
    'dd/MM/yyyy HH:mm:ss'
  );

  // Thêm dấu nháy đơn trước Serial thuần số để Google Sheets giữ nguyên số 0 đầu
  var serialVal = String(item.serial || '');
  if (/^\d{8,}$/.test(serialVal) || /^0\d+/.test(serialVal)) {
    serialVal = "'" + serialVal;
  }

  sheet.appendRow([
    timeStr,
    item.orderCode || '',
    item.customer || '',
    serialVal,
    item.productName || '',
    item.model || '',
    item.notes || '',
    item.scanMethod || '',
    fileUrls.length,
    folderUrl,
    fileUrls.join('\n'),
  ]);

  return ss.getUrl();
}

function sanitizeName(str) {
  return String(str || 'Untitled')
    .replace(/[\\/:*?"<>|]/g, '_')
    .trim()
    .slice(0, 90) || 'Untitled';
}

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * Export & Backup module:
 * - Real Excel (.xlsx) preserving leading zeros on serial numbers
 * - UTF-8 BOM CSV
 * - Complete ZIP archive (Excel + CSV + HTML visual report + photos named by Serial)
 * - Full JSON Backup & Restore (with embedded photos)
 */

import { getPhotosByItemId, saveItemWithPhotos } from './db.js';
import { groupItemsByCustomerAndProduct } from './grouping.js';
import { base64ToBlob, blobToBase64, processPhotoBlob } from './image-utils.js';
import {
  escapeHtml,
  formatDateForFile,
  formatDateTime,
  sanitizeFilename,
  triggerDownload,
} from './ui.js';

function buildGroupPhotoRelativePath(prodGroup, photo, index) {
  const safeProduct = sanitizeFilename(prodGroup.productName || prodGroup.serialTokens[0] || 'hang-hoa');
  const num = String(index + 1).padStart(2, '0');
  const tag = photo.type === 'serial' ? 'tem-serial' : 'hang-hoa';
  const fileName = `${safeProduct}_${num}_${tag}.jpg`;
  if (prodGroup.customer) {
    return `${sanitizeFilename(prodGroup.customer)}/${fileName}`;
  }
  return fileName;
}

async function hydrateProductGroupsWithPhotos(items) {
  const customerGroups = groupItemsByCustomerAndProduct(items, { sort: 'newest' });
  const hydratedGroups = [];
  for (const custGroup of customerGroups) {
    for (const prodGroup of custGroup.products) {
      const photoLists = await Promise.all(prodGroup.items.map((it) => getPhotosByItemId(it.id)));
      const photos = photoLists.flat();
      hydratedGroups.push({ group: prodGroup, photos });
    }
  }
  return hydratedGroups;
}

function buildRowsData(hydratedGroups) {
  return hydratedGroups.map(({ group, photos }, idx) => {
    const fileNames = photos.map((p, i) => buildGroupPhotoRelativePath(group, p, i));
    return {
      stt: idx + 1,
      customer: group.customer || '',
      productName: group.productName || '',
      serialCount: group.serialTokens.length,
      combinedSerial: group.combinedSerial || '',
      photoCount: photos.length,
      photoFiles: fileNames.join('; '),
      driveUrl: group.syncStatus?.driveUrl || '',
      createdAt: formatDateTime(group.latestAt),
    };
  });
}

async function hydrateItemsWithPhotos(items) {
  const result = [];
  for (const item of items) {
    const photos = await getPhotosByItemId(item.id);
    result.push({ item, photos });
  }
  return result;
}

/**
 * Generates an Excel (.xlsx) ArrayBuffer using SheetJS, forcing Serial column to Text.
 */
function buildExcelBuffer(rowsData) {
  if (!window.XLSX) {
    throw new Error('Thư viện xuất Excel đang tải, vui lòng thử lại sau vài giây.');
  }

  const headers = [
    'STT',
    'Tên khách hàng',
    'Tên hàng hóa',
    'Số lượng Serial',
    'Serial tổng',
    'Số ảnh',
    'Tên file ảnh',
    'Link Drive',
    'Thời gian',
  ];

  const aoa = [
    headers,
    ...rowsData.map((r) => [
      r.stt,
      r.customer,
      r.productName,
      r.serialCount,
      r.combinedSerial,
      r.photoCount,
      r.photoFiles,
      r.driveUrl,
      r.createdAt,
    ]),
  ];

  const ws = window.XLSX.utils.aoa_to_sheet(aoa);

  // Force Serial tổng (col 4) to Text so leading zeros stay intact
  for (let row = 1; row <= rowsData.length; row++) {
    const addr = window.XLSX.utils.encode_cell({ r: row, c: 4 });
    if (ws[addr]) {
      ws[addr].t = 's';
      ws[addr].z = '@';
    }
  }

  ws['!cols'] = [
    { wch: 6 },
    { wch: 24 },
    { wch: 26 },
    { wch: 14 },
    { wch: 42 },
    { wch: 8 },
    { wch: 36 },
    { wch: 32 },
    { wch: 18 },
  ];

  const wb = window.XLSX.utils.book_new();
  window.XLSX.utils.book_append_sheet(wb, ws, 'DanhSachSerial');
  return window.XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
}

function csvEscape(value) {
  const str = String(value ?? '');
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function buildCsvString(rowsData) {
  const headers = [
    'STT',
    'Tên khách hàng',
    'Tên hàng hóa',
    'Số lượng Serial',
    'Serial tổng',
    'Số ảnh',
    'Tên file ảnh',
    'Link Drive',
    'Thời gian',
  ];

  const lines = [headers.map(csvEscape).join(',')];
  for (const r of rowsData) {
    lines.push(
      [
        r.stt,
        r.customer,
        r.productName,
        r.serialCount,
        r.combinedSerial,
        r.photoCount,
        r.photoFiles,
        r.driveUrl,
        r.createdAt,
      ]
        .map(csvEscape)
        .join(',')
    );
  }
  return '\uFEFF' + lines.join('\r\n');
}

function buildHtmlReport(hydratedGroups) {
  const generatedAt = formatDateTime(Date.now());
  const rowsHtml = hydratedGroups
    .map(({ group, photos }, idx) => {
      const photosHtml = photos.length
        ? photos
            .map((p, i) => {
              const relPath = buildGroupPhotoRelativePath(group, p, i);
              const hrefPath = relPath.split('/').map(encodeURIComponent).join('/');
              const label = p.type === 'serial' ? 'Tem Serial' : 'Hàng hóa';
              return `<a href="./photos/${hrefPath}" target="_blank" class="thumb-link">
                <img src="./photos/${hrefPath}" alt="${escapeHtml(label)}">
                <span>${escapeHtml(label)}</span>
              </a>`;
            })
            .join('')
        : '<span class="muted">Không có ảnh</span>';

      return `<tr>
        <td>${idx + 1}</td>
        <td><strong>${escapeHtml(group.customer || '—')}</strong></td>
        <td>${escapeHtml(group.productName || '—')}</td>
        <td class="mono"><strong>${escapeHtml(group.combinedSerial)}</strong></td>
        <td>${group.serialTokens.length}</td>
        <td>${escapeHtml(formatDateTime(group.latestAt))}</td>
        <td><div class="thumbs">${photosHtml}</div></td>
      </tr>`;
    })
    .join('');

  return `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8">
  <title>Báo cáo Quét Serial &amp; Hình ảnh</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; margin: 24px; color: #0F172A; background: #F8FAFC; }
    h1 { margin: 0 0 4px; font-size: 22px; }
    .sub { color: #64748B; margin-bottom: 18px; font-size: 13px; }
    table { width: 100%; border-collapse: collapse; background: #FFF; box-shadow: 0 1px 4px rgba(0,0,0,.08); border-radius: 10px; overflow: hidden; }
    th, td { padding: 10px 12px; border-bottom: 1px solid #E2E8F0; text-align: left; vertical-align: top; font-size: 13.5px; }
    th { background: #1E293B; color: #FFF; font-weight: 600; }
    .mono { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; word-break: break-all; }
    .muted { color: #64748B; font-size: 12px; }
    .thumbs { display: flex; flex-wrap: wrap; gap: 6px; }
    .thumb-link { display: inline-flex; flex-direction: column; align-items: center; text-decoration: none; color: #334155; font-size: 11px; border: 1px solid #E2E8F0; border-radius: 6px; overflow: hidden; background: #F8FAFC; }
    .thumb-link img { width: 92px; height: 68px; object-fit: cover; display: block; }
    .thumb-link span { padding: 2px 4px; }
    @media print { body { background: #FFF; margin: 0; } }
  </style>
</head>
<body>
  <h1>Báo cáo Danh sách Serial &amp; Hình ảnh Hàng hóa</h1>
  <div class="sub">Xuất từ Quét Serial • Thời gian: ${escapeHtml(generatedAt)} • Tổng cộng: ${hydratedGroups.length} nhóm hàng hóa</div>
  <table>
    <thead>
      <tr>
        <th>STT</th>
        <th>Tên khách hàng</th>
        <th>Tên hàng hóa</th>
        <th>Serial tổng</th>
        <th>SL</th>
        <th>Thời gian</th>
        <th>Hình ảnh</th>
      </tr>
    </thead>
    <tbody>${rowsHtml}</tbody>
  </table>
</body>
</html>`;
}

export async function exportToExcel(items) {
  if (!items.length) throw new Error('Không có dữ liệu để xuất.');
  const hydrated = await hydrateProductGroupsWithPhotos(items);
  const rowsData = buildRowsData(hydrated);
  const buf = buildExcelBuffer(rowsData);
  const blob = new Blob([buf], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  triggerDownload(blob, `QuetSerial_${formatDateForFile()}.xlsx`);
}

export async function exportToCsv(items) {
  if (!items.length) throw new Error('Không có dữ liệu để xuất.');
  const hydrated = await hydrateProductGroupsWithPhotos(items);
  const rowsData = buildRowsData(hydrated);
  const csv = buildCsvString(rowsData);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  triggerDownload(blob, `QuetSerial_${formatDateForFile()}.csv`);
}

export async function exportToZip(items, onProgress) {
  if (!items.length) throw new Error('Không có dữ liệu để xuất.');
  if (!window.JSZip) {
    throw new Error('Thư viện nén ZIP đang tải, vui lòng thử lại sau vài giây.');
  }

  const report = (text, pct) => {
    if (typeof onProgress === 'function') onProgress(text, pct);
  };

  report('Đang đọc dữ liệu và ảnh...', 15);
  const hydrated = await hydrateProductGroupsWithPhotos(items);
  const rowsData = buildRowsData(hydrated);

  const zip = new window.JSZip();
  zip.file('danh-sach-serial.csv', buildCsvString(rowsData));
  zip.file('bao-cao-hinh-anh.html', buildHtmlReport(hydrated));

  if (window.XLSX) {
    try {
      zip.file('danh-sach-serial.xlsx', buildExcelBuffer(rowsData));
    } catch {
      // Keep ZIP working even if XLSX fails
    }
  }

  const photosFolder = zip.folder('photos');
  const usedNames = new Map();

  let added = 0;
  const totalPhotos = hydrated.reduce((sum, x) => sum + x.photos.length, 0);

  for (const { group, photos } of hydrated) {
    for (let i = 0; i < photos.length; i++) {
      const photo = photos[i];
      let relPath = buildGroupPhotoRelativePath(group, photo, i);
      const count = usedNames.get(relPath) || 0;
      usedNames.set(relPath, count + 1);
      if (count > 0) {
        relPath = relPath.replace(/\.jpg$/i, `_dup${count + 1}.jpg`);
      }

      if (photo.blob) {
        photosFolder.file(relPath, photo.blob);
      }
      added++;
      if (totalPhotos > 0) {
        report(`Đang thêm ảnh (${added}/${totalPhotos})...`, 20 + Math.round((added / totalPhotos) * 45));
      }
    }
  }

  report('Đang tạo file ZIP...', 70);
  const zipBlob = await zip.generateAsync(
    { type: 'blob', compression: 'STORE' }, // JPEGs are already compressed; STORE is super fast on phones!
    (meta) => {
      report(`Đang nén gói ZIP (${Math.round(meta.percent)}%)...`, 70 + Math.round(meta.percent * 0.28));
    }
  );

  report('Hoàn tất!', 100);
  triggerDownload(zipBlob, `QuetSerial_Full_${formatDateForFile()}.zip`);
}

/**
 * Full JSON backup (includes base64-encoded full images so user can restore on another phone).
 */
export async function exportJsonBackup(items, onProgress) {
  if (!items.length) throw new Error('Không có dữ liệu để sao lưu.');

  const report = (text, pct) => {
    if (typeof onProgress === 'function') onProgress(text, pct);
  };

  report('Đang chuẩn bị bản sao lưu...', 10);
  const hydrated = await hydrateItemsWithPhotos(items);
  const serialized = [];

  for (let idx = 0; idx < hydrated.length; idx++) {
    const { item, photos } = hydrated[idx];
    const encodedPhotos = [];
    for (const p of photos) {
      if (!p.blob) continue;
      encodedPhotos.push({
        id: p.id,
        type: p.type,
        mimeType: p.blob.type || 'image/jpeg',
        width: p.width,
        height: p.height,
        createdAt: p.createdAt,
        base64: await blobToBase64(p.blob),
      });
    }
    serialized.push({ item, photos: encodedPhotos });
    report(
      `Đang mã hóa mục ${idx + 1}/${hydrated.length}...`,
      15 + Math.round(((idx + 1) / hydrated.length) * 80)
    );
  }

  const backupObj = {
    app: 'QuetSerial',
    version: 1,
    exportedAt: new Date().toISOString(),
    records: serialized,
  };

  const blob = new Blob([JSON.stringify(backupObj)], { type: 'application/json' });
  report('Hoàn tất!', 100);
  triggerDownload(blob, `QuetSerial_Backup_${formatDateForFile()}.json`);
}

/**
 * Imports items and photos from a Quét Serial (or legacy SerialSnap) JSON backup file.
 */
export async function importJsonBackup(file) {
  const text = await file.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('File sao lưu JSON không hợp lệ.');
  }

  if (
    !parsed ||
    (parsed.app !== 'QuetSerial' && parsed.app !== 'SerialSnap') ||
    !Array.isArray(parsed.records)
  ) {
    throw new Error('File không đúng định dạng sao lưu của Quét Serial.');
  }

  let importedCount = 0;
  for (const rec of parsed.records) {
    if (!rec?.item?.serial) continue;
    const photosDraft = [];
    if (Array.isArray(rec.photos)) {
      for (const p of rec.photos) {
        if (!p?.base64) continue;
        const rawBlob = base64ToBlob(p.base64, p.mimeType || 'image/jpeg');
        const processed = await processPhotoBlob(rawBlob, 2048, 0.9);
        photosDraft.push({
          id: p.id,
          type: p.type === 'serial' ? 'serial' : 'product',
          blob: rawBlob,
          thumbBlob: processed.thumbBlob,
          width: p.width || processed.width,
          height: p.height || processed.height,
          size: rawBlob.size,
          createdAt: p.createdAt,
        });
      }
    }

    await saveItemWithPhotos(rec.item, photosDraft);
    importedCount++;
  }

  return importedCount;
}

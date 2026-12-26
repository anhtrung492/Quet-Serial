/**
 * Quét Serial — Main Application Controller
 * Warehouse Dispatch Edition: Order Tracking, Continuous Scan & Capture,
 * Local IndexedDB + Google Drive & Telegram Cloud Sync.
 */

import {
  GOOGLE_APPS_SCRIPT_CODE,
  detectTelegramChats,
  syncItemToDrive,
  syncItemToTelegram,
  testDriveConnection,
  testTelegramConnection,
} from './cloud-sync.js';
import {
  appendPhotoToItem,
  clearAllData,
  deleteItems,
  extractSerialTokens,
  findItemsBySerial,
  getAllItems,
  getItemById,
  getPhotosByItemId,
  getStorageStats,
  saveItemWithPhotos,
  updateItemSyncStatus,
} from './db.js';
import {
  exportJsonBackup,
  exportToCsv,
  exportToExcel,
  exportToZip,
  importJsonBackup,
} from './export.js';
import { runGeminiOcr, testGeminiConnection } from './gemini.js';
import {
  buildDuplicateSerialTokenSet,
  groupItemsByCustomerAndProduct,
  splitDisplaySerialTokens,
} from './grouping.js';
import { captureVideoFrame, processPhotoBlob } from './image-utils.js';
import { runLocalOcr } from './ocr.js';
import { BarcodeScannerController, OcrCameraController, preloadBarcodeEngine } from './scanner.js';
import {
  copyText,
  escapeHtml,
  formatBytes,
  formatDate,
  formatDateTime,
  methodLabel,
  playScanFeedback,
  playWarningFeedback,
  sanitizeFilename,
  showConfirm,
  showToast,
  triggerDownload,
} from './ui.js';

const SETTINGS_KEY = 'serialsnap_settings_v1';

const DEFAULT_SETTINGS = {
  geminiApiKey: '',
  geminiModel: 'gemini-2.5-flash',
  ocrEngine: 'local', // 'local' | 'gemini'

  // Scanner & photo preferences
  continuousScan: false,
  continuousOcr: false,
  ocrAutoSave: false,
  autoSnapOnBarcode: true,
  watermarkEnabled: true,
  keepOrderOnSave: true,
  soundEnabled: true,
  autoUppercase: true,
  darkMode: false,
  imageQuality: 1600,

  // Google Drive (Apps Script) sync
  driveWebAppUrl: '',
  driveRootFolder: 'QuetSerial_XuatKho',
  driveGroupByOrder: true,
  driveAutoSync: false,

  // Telegram Bot sync
  telegramBotToken: '',
  telegramChatId: '',
  telegramThreadId: '',
  telegramAutoSync: false,
};

// ==================== APPLICATION STATE ====================
const state = {
  settings: loadSettings(),
  activeView: 'scan', // 'scan' | 'list' | 'settings'
  scanMode: 'barcode', // 'barcode' | 'ocr' | 'manual'

  // Active Customer & Product Session
  customer: '',
  productName: '',

  // Continuous scan tracking
  lastContinuousItem: null, // { id, serial, syncTimer }

  // Form / Draft state
  editingItemId: null,
  editingMergedIds: [],
  editingCreatedAt: null,
  editingSyncStatus: null,
  currentScanMethod: 'manual',
  draftPhotos: [],
  duplicateMatchId: null,

  // OCR session context
  lastOcrContext: null,
  lastOcrAutoToken: null,
  ocrBusy: false,

  // Background Cloud Sync Queue
  syncQueue: [], // [{ itemId, forceDrive, forceTelegram }]
  syncInFlight: false,

  // Inventory list state
  items: [],
  searchQuery: '',
  filter: 'all', // 'all' | 'today' | 'photos' | 'unsynced' | 'duplicates'
  sort: 'newest',
  selectMode: false,
  selectedIds: new Set(),

  exportSubsetIds: null,

  // Active modals
  detailGroup: null,
  detailPhotos: [],
  lightboxPhotos: [],
  lightboxIndex: 0,
  lightboxSerial: '',

  deferredInstallPrompt: null,
};

// Object URL pools for clean memory management
const urlPools = {
  draft: [],
  list: [],
  detail: [],
  lightbox: [],
  ocrPreview: [],
};

function revokePool(poolName) {
  for (const url of urlPools[poolName]) {
    URL.revokeObjectURL(url);
  }
  urlPools[poolName] = [];
}

function trackUrl(poolName, blob) {
  const url = URL.createObjectURL(blob);
  urlPools[poolName].push(url);
  return url;
}

const barcodeScanner = new BarcodeScannerController('barcode-reader');
let ocrCamera = null;

// ==================== SETTINGS HELPERS ====================
function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings(partial = {}) {
  state.settings = { ...state.settings, ...partial };
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings));
  } catch {
    // Ignore storage quota errors for settings
  }
  applySettingsToUI();
  updateHeaderSyncPill();
}

function isDriveConfigured() {
  return Boolean(state.settings.driveWebAppUrl && state.settings.driveWebAppUrl.trim());
}

function isTelegramConfigured() {
  return Boolean(
    state.settings.telegramBotToken?.trim() && state.settings.telegramChatId?.trim()
  );
}

function applySettingsToUI() {
  const s = state.settings;

  // Theme
  document.documentElement.setAttribute('data-theme', s.darkMode ? 'dark' : 'light');
  const metaTheme = document.getElementById('meta-theme-color');
  if (metaTheme) metaTheme.setAttribute('content', s.darkMode ? '#111827' : '#2563EB');

  // Scanner & quick toggles
  const setChecked = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.checked = Boolean(val);
  };
  const setValIfUnfocused = (id, val) => {
    const el = document.getElementById(id);
    if (el && document.activeElement !== el) el.value = val ?? '';
  };

  setChecked('quick-continuous-scan', s.continuousScan);
  setChecked('pref-continuous-scan', s.continuousScan);
  setChecked('quick-auto-snap', s.autoSnapOnBarcode);
  setChecked('pref-auto-snap', s.autoSnapOnBarcode);
  setChecked('quick-continuous-ocr', s.continuousOcr);
  setChecked('quick-ocr-autosave', s.ocrAutoSave);
  setChecked('pref-watermark', s.watermarkEnabled);
  setChecked('pref-sound', s.soundEnabled);
  setChecked('pref-uppercase', s.autoUppercase);
  setChecked('pref-dark-mode', s.darkMode);

  const prefQuality = document.getElementById('pref-image-quality');
  if (prefQuality) prefQuality.value = String(s.imageQuality || 1600);

  // Continuous HUD bar visibility when barcode camera is live
  const contHud = document.getElementById('continuous-hud-bar');
  if (contHud) {
    contHud.classList.toggle('hidden', !(barcodeScanner.isRunning && s.continuousScan));
  }

  // Gemini status
  const hasGemini = Boolean(s.geminiApiKey && s.geminiApiKey.trim());
  setValIfUnfocused('input-gemini-key', s.geminiApiKey || '');
  const modelSelect = document.getElementById('select-gemini-model');
  if (modelSelect) modelSelect.value = s.geminiModel || 'gemini-2.5-flash';

  const geminiBadge = document.getElementById('gemini-badge');
  if (geminiBadge) {
    geminiBadge.textContent = hasGemini ? 'Đã cấu hình' : 'Chưa cài';
    geminiBadge.className = `status-badge ${hasGemini ? 'status-ok' : 'status-neutral'}`;
  }
  const geminiDot = document.getElementById('gemini-status-dot');
  if (geminiDot) geminiDot.classList.toggle('ready', hasGemini);
  const geminiPillSub = document.getElementById('gemini-pill-sub');
  if (geminiPillSub) geminiPillSub.textContent = hasGemini ? 'Sẵn sàng' : 'Cần Key';

  document.querySelectorAll('.engine-pill').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.engine === s.ocrEngine);
  });

  // Google Drive status
  const hasDrive = isDriveConfigured();
  setValIfUnfocused('input-drive-url', s.driveWebAppUrl || '');
  setValIfUnfocused('input-drive-folder', s.driveRootFolder || 'QuetSerial_XuatKho');
  setChecked('pref-drive-group-order', s.driveGroupByOrder);
  setChecked('pref-drive-auto', s.driveAutoSync);

  const driveBadge = document.getElementById('drive-badge');
  if (driveBadge) {
    driveBadge.textContent = hasDrive ? (s.driveAutoSync ? 'Tự đồng bộ' : 'Đã kết nối') : 'Chưa cài';
    driveBadge.className = `status-badge ${hasDrive ? 'status-ok' : 'status-neutral'}`;
  }

  // Telegram status
  const hasTg = isTelegramConfigured();
  setValIfUnfocused('input-tg-token', s.telegramBotToken || '');
  setValIfUnfocused('input-tg-chat-id', s.telegramChatId || '');
  setValIfUnfocused('input-tg-thread-id', s.telegramThreadId || '');
  setChecked('pref-tg-auto', s.telegramAutoSync);

  const tgBadge = document.getElementById('tg-badge');
  if (tgBadge) {
    tgBadge.textContent = hasTg ? (s.telegramAutoSync ? 'Tự gửi' : 'Đã kết nối') : 'Chưa cài';
    tgBadge.className = `status-badge ${hasTg ? 'status-ok' : 'status-neutral'}`;
  }
}

// ==================== WATERMARK HELPER ====================
function buildWatermarkText(timestamp = Date.now()) {
  if (!state.settings.watermarkEnabled) return '';
  const customer = state.customer.trim();
  const dateStr = formatDate(timestamp);
  return [customer, dateStr].filter(Boolean).join(' | ');
}

// ==================== CUSTOMER & PRODUCT SESSION ====================
function getSessionSerialCount() {
  const custNorm = state.customer.trim().toLowerCase();
  const prodNorm = state.productName.trim().toLowerCase();
  if (!custNorm && !prodNorm) return 0;

  let total = 0;
  for (const item of state.items) {
    const ic = String(item.customer || '').trim().toLowerCase();
    const ip = String(item.productName || '').trim().toLowerCase();
    if (custNorm && prodNorm) {
      if (ic === custNorm && ip === prodNorm) total += splitDisplaySerialTokens(item.serial).length;
    } else if (custNorm) {
      if (ic === custNorm) total += splitDisplaySerialTokens(item.serial).length;
    } else if (prodNorm) {
      if (ip === prodNorm) total += splitDisplaySerialTokens(item.serial).length;
    }
  }
  return total;
}

function updateSessionUI() {
  const customer = state.customer.trim();
  const productName = state.productName.trim();
  const count = getSessionSerialCount();

  const summaryEl = document.getElementById('session-active-summary');
  const pillEl = document.getElementById('session-count-pill');

  if (!customer && !productName) {
    summaryEl.textContent = 'Nhập tên khách hàng và tên hàng hóa';
    pillEl.classList.add('hidden');
  } else {
    summaryEl.textContent = [customer || 'Chưa nhập khách', productName || 'Chưa nhập hàng hóa'].join(' • ');
    if (count > 0) {
      pillEl.textContent = `${count} serial`;
      pillEl.classList.remove('hidden');
    } else {
      pillEl.classList.add('hidden');
    }
  }

  // Update live camera badge text if active
  updateBarcodeLiveBadgeText();
}

function updateBarcodeLiveBadgeText() {
  const liveText = document.getElementById('barcode-live-text');
  if (!liveText) return;
  const customer = state.customer.trim();
  const productName = state.productName.trim();
  const count = getSessionSerialCount();

  if (productName) {
    liveText.textContent = count > 0 ? `${productName} (${count})` : productName;
  } else if (customer) {
    liveText.textContent = count > 0 ? `${customer} (${count})` : customer;
  } else if (state.settings.continuousScan) {
    liveText.textContent = 'Quét liên tục...';
  } else {
    liveText.textContent = 'Đang quét mã...';
  }
}

// ==================== CAMERA LIFECYCLE ====================
async function stopAllCameras() {
  flushLastContinuousSync();
  if (barcodeScanner.isRunning) {
    await barcodeScanner.stop();
  }
  updateBarcodeCameraUI(false);

  if (ocrCamera && ocrCamera.isRunning) {
    ocrCamera.stop();
  }
  updateOcrCameraUI(false, false);
}

function updateBarcodeCameraUI(
  running,
  { torchSupported = false, zoomSupported = false, zoomLabel = '1x', usingFallback = false } = {}
) {
  document.getElementById('barcode-idle').classList.toggle('hidden', running);
  document.getElementById('barcode-hud').classList.toggle('hidden', !running);
  document.getElementById('barcode-video').classList.toggle('hidden', !running || usingFallback);
  document.getElementById('barcode-guide-overlay').classList.toggle('hidden', !running || usingFallback);
  document.getElementById('barcode-reader').classList.toggle('hidden', !running || !usingFallback);

  const torchBtn = document.getElementById('btn-barcode-torch');
  torchBtn.classList.toggle('hidden', !torchSupported);
  torchBtn.classList.toggle('active', barcodeScanner.torchOn);

  const zoomBtn = document.getElementById('btn-barcode-zoom');
  if (zoomBtn) {
    zoomBtn.classList.toggle('hidden', !running || !zoomSupported);
    zoomBtn.textContent = zoomLabel;
    zoomBtn.classList.toggle('active', zoomLabel !== '1x');
  }

  const showCont = running && state.settings.continuousScan;
  document.getElementById('continuous-hud-bar').classList.toggle('hidden', !showCont);
  updateBarcodeLiveBadgeText();
}

function updateOcrCameraUI(running, torchSupported = false) {
  document.getElementById('ocr-video').classList.toggle('hidden', !running);
  document.getElementById('ocr-guide-overlay').classList.toggle('hidden', !running);
  document.getElementById('ocr-idle').classList.toggle('hidden', running);
  document.getElementById('ocr-hud').classList.toggle('hidden', !running);
  const torchBtn = document.getElementById('btn-ocr-torch');
  torchBtn.classList.toggle('hidden', !torchSupported);
  torchBtn.classList.toggle('active', Boolean(ocrCamera?.torchOn));
  document.getElementById('ocr-burst-count').textContent = `${state.draftPhotos.length} ảnh`;
}

// ==================== NAVIGATION & MODES ====================
async function switchView(viewName) {
  if (viewName !== 'scan') {
    await stopAllCameras();
  }
  state.activeView = viewName;

  document.querySelectorAll('.view').forEach((el) => {
    el.classList.toggle('active', el.id === `view-${viewName}`);
  });
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === viewName);
  });

  if (viewName === 'list') {
    await refreshInventoryList();
  } else if (viewName === 'settings') {
    await refreshStorageStats();
  }
  window.scrollTo({ top: 0, behavior: 'instant' });
}

async function switchScanMode(mode) {
  if (state.scanMode !== mode) {
    await stopAllCameras();
  }
  state.scanMode = mode;

  document.querySelectorAll('.mode-tab').forEach((tab) => {
    const active = tab.dataset.mode === mode;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
  });

  document.querySelectorAll('.mode-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `panel-${mode}`);
  });
}

// ==================== BARCODE & CONTINUOUS SCAN ====================
function flushLastContinuousSync() {
  if (state.lastContinuousItem?.syncTimer) {
    clearTimeout(state.lastContinuousItem.syncTimer);
    state.lastContinuousItem.syncTimer = null;
    const itemId = state.lastContinuousItem.id;
    enqueueAutoSyncIfEnabled(itemId);
  }
}

function scheduleContinuousSync(itemId) {
  if (!state.lastContinuousItem || state.lastContinuousItem.id !== itemId) return;
  if (state.lastContinuousItem.syncTimer) {
    clearTimeout(state.lastContinuousItem.syncTimer);
  }
  // 3.5s grace period so user can snap "+ Chụp ảnh hàng" or hit "Hoàn tác" before Cloud upload
  state.lastContinuousItem.syncTimer = setTimeout(() => {
    if (state.lastContinuousItem && state.lastContinuousItem.id === itemId) {
      state.lastContinuousItem.syncTimer = null;
    }
    enqueueAutoSyncIfEnabled(itemId);
  }, 3500);
}

function updateContinuousHud(text, showActions = false) {
  document.getElementById('continuous-last-label').textContent = text;
  document.getElementById('btn-continuous-snap-product').classList.toggle('hidden', !showActions);
  document.getElementById('btn-continuous-undo').classList.toggle('hidden', !showActions);
}

async function handleBarcodeDetected(decodedText) {
  const value = formatSerialToken(decodedText);
  if (!value) return;

  const serialWithSemi = `${value};`;

  // Case 1: Continuous Scan Mode (Auto-save with trailing ";" & keep camera open!)
  if (state.settings.continuousScan) {
    const existingMatches = await findItemsBySerial(serialWithSemi);
    const activeCustNorm = state.customer.trim().toLowerCase();
    const sameCustDup = activeCustNorm
      ? existingMatches.find((m) => String(m.customer || '').trim().toLowerCase() === activeCustNorm)
      : existingMatches.find((m) => Date.now() - (m.createdAt || 0) < 60 * 60 * 1000);

    if (sameCustDup) {
      playWarningFeedback(state.settings.soundEnabled);
      updateContinuousHud(`⚠️ Trùng Serial: ${value}`, Boolean(state.lastContinuousItem));
      showToast(`Serial "${value}" đã quét rồi — bỏ qua để tránh trùng!`, 'warning', 2600);
      return;
    }

    // Flush any previous pending continuous item so it uploads right away
    flushLastContinuousSync();
    playScanFeedback(state.settings.soundEnabled);

    const photosDraft = [];
    if (state.settings.autoSnapOnBarcode) {
      const videoEl = barcodeScanner.getVideoElement();
      if (videoEl && videoEl.videoWidth > 0) {
        try {
          const { fullBlob } = await captureVideoFrame(videoEl, null, state.settings.imageQuality);
          const processed = await processPhotoBlob(
            fullBlob,
            state.settings.imageQuality || 1600,
            0.84,
            buildWatermarkText()
          );
          photosDraft.push({
            type: 'serial',
            blob: processed.blob,
            thumbBlob: processed.thumbBlob,
            width: processed.width,
            height: processed.height,
            size: processed.size,
            createdAt: Date.now(),
          });
        } catch {
          // Ignore snapshot error
        }
      }
    }

    const syncStatus = buildInitialSyncStatus();
    const saved = await saveItemWithPhotos(
      {
        serial: serialWithSemi,
        customer: state.customer.trim(),
        productName: state.productName.trim(),
        scanMethod: 'barcode',
        syncStatus,
      },
      photosDraft
    );

    await loadAllItemsIntoState();
    state.lastContinuousItem = { id: saved.item.id, serial: serialWithSemi, syncTimer: null };
    scheduleContinuousSync(saved.item.id);

    const count = getSessionSerialCount();
    const countText = count > 0 ? `(#${count})` : '';
    updateContinuousHud(`✓ Đã lưu ${countText}: ${serialWithSemi}`, true);
    updateSessionUI();
    showToast(`Đã lưu tự động: ${serialWithSemi}`, 'success', 1700);
    return;
  }

  // Case 2: Standard Single-Scan Mode (auto-adds ";" and appends cleanly if field already has serials)
  playScanFeedback(state.settings.soundEnabled);
  if (state.settings.autoSnapOnBarcode) {
    const videoEl = barcodeScanner.getVideoElement();
    if (videoEl && videoEl.videoWidth > 0) {
      try {
        const { fullBlob } = await captureVideoFrame(videoEl, null, state.settings.imageQuality);
        await addBlobToDraftPhotos(fullBlob, 'serial', { replaceAutoSnap: true });
      } catch {
        // Ignore frame capture errors
      }
    }
  }

  await barcodeScanner.stop();
  updateBarcodeCameraUI(false);

  state.lastOcrAutoToken = null;
  const res = appendScannedSerial(value, 'barcode');
  if (res.duplicateInField) {
    showToast(`Serial ${value} đã có sẵn trong ô nhập!`, 'warning');
  } else {
    showToast(`Đã quét mã: ${serialWithSemi}`, 'success');
  }
}

async function handleContinuousSnapProduct() {
  const last = state.lastContinuousItem;
  if (!last?.id) return;
  const videoEl = barcodeScanner.getVideoElement();
  if (!videoEl || !videoEl.videoWidth) {
    showToast('Camera chưa sẵn sàng', 'warning');
    return;
  }

  try {
    const { fullBlob } = await captureVideoFrame(videoEl, null, state.settings.imageQuality);
    const processed = await processPhotoBlob(
      fullBlob,
      state.settings.imageQuality || 1600,
      0.84,
      buildWatermarkText()
    );
    const updated = await appendPhotoToItem(last.id, {
      type: 'product',
      ...processed,
    });
    playScanFeedback(state.settings.soundEnabled);
    await loadAllItemsIntoState();
    const total = updated?.item?.photoCount || 1;
    updateContinuousHud(`✓ ${last.serial} — đã có ${total} ảnh`, true);
    showToast(`Đã thêm ảnh hàng hóa cho ${last.serial} (${total} ảnh)`, 'success', 1800);

    // Reset grace period or re-sync if already synced
    if (last.syncTimer) {
      scheduleContinuousSync(last.id);
    } else {
      enqueueAutoSyncIfEnabled(last.id, true);
    }
  } catch (err) {
    showToast(err.message || 'Không thể chụp ảnh hàng hóa', 'error');
  }
}

async function handleContinuousUndo() {
  const last = state.lastContinuousItem;
  if (!last?.id) return;
  if (last.syncTimer) clearTimeout(last.syncTimer);
  state.lastContinuousItem = null;

  await deleteItems([last.id]);
  await loadAllItemsIntoState();
  updateSessionUI();
  updateContinuousHud(`Đã hoàn tác mã ${last.serial} — tiếp tục quét`, false);
  showToast(`Đã xóa mã vừa quét: ${last.serial}`, 'info', 2000);
}

async function startBarcodeCamera() {
  await stopAllCameras();
  const btn = document.getElementById('btn-start-barcode');
  btn.disabled = true;
  try {
    const camInfo = await barcodeScanner.start(handleBarcodeDetected);
    updateBarcodeCameraUI(true, camInfo);
    if (state.settings.continuousScan) {
      updateContinuousHud('Sẵn sàng quét liên tục — đưa mã vào khung', false);
    }
  } catch (err) {
    updateBarcodeCameraUI(false);
    showToast(err.message || 'Không thể mở camera quét mã', 'error', 4200);
  } finally {
    btn.disabled = false;
  }
}

async function handleBarcodeFromFile(file) {
  if (!file) return;
  try {
    const decoded = await barcodeScanner.scanFile(file);
    const value = formatSerialToken(decoded);
    if (!value) throw new Error('Empty barcode');

    playScanFeedback(state.settings.soundEnabled);
    await addBlobToDraftPhotos(file, 'serial');
    state.lastOcrAutoToken = null;
    const res = appendScannedSerial(value, 'barcode');
    if (res.duplicateInField) {
      showToast(`Serial ${value} đã có sẵn trong ô nhập!`, 'warning');
    } else {
      showToast(`Đã đọc mã từ ảnh: ${value};`, 'success');
    }
  } catch {
    showToast('Không tìm thấy mã vạch rõ nét trong ảnh. Hãy thử chế độ Chụp OCR!', 'warning', 4200);
  }
}

// ==================== OCR CAMERA & CONTINUOUS CAPTURE ====================
async function startOcrCamera() {
  await stopAllCameras();
  const btn = document.getElementById('btn-start-ocr-cam');
  btn.disabled = true;
  try {
    const { torchSupported } = await ocrCamera.start();
    updateOcrCameraUI(true, torchSupported);
  } catch (err) {
    updateOcrCameraUI(false, false);
    showToast(err.message || 'Không thể mở camera trực tiếp. Hãy dùng nút Camera gốc!', 'error', 4200);
  } finally {
    btn.disabled = false;
  }
}

async function handleLiveOcrCapture() {
  if (state.ocrBusy) return;
  const videoEl = document.getElementById('ocr-video');
  const guideBox = document.getElementById('ocr-guide-box');

  try {
    const { fullBlob, roiBlob } = await captureVideoFrame(videoEl, guideBox, state.settings.imageQuality);

    // Keep camera open if Continuous OCR mode is enabled!
    if (!state.settings.continuousOcr) {
      ocrCamera.stop();
      updateOcrCameraUI(false, false);
    }

    await addBlobToDraftPhotos(fullBlob, 'serial');
    document.getElementById('ocr-burst-count').textContent = `${state.draftPhotos.length} ảnh`;

    const preferFull = state.settings.ocrEngine === 'gemini' || !roiBlob;
    state.lastOcrContext = { fullBlob, roiBlob, usedFull: preferFull };

    await executeOcr(preferFull ? fullBlob : roiBlob, state.settings.ocrEngine, {
      allowAutoSave: state.settings.ocrAutoSave,
    });
  } catch (err) {
    showToast(err.message || 'Lỗi chụp ảnh OCR', 'error');
  }
}

async function handleOcrSnapProductLive() {
  const videoEl = document.getElementById('ocr-video');
  if (!videoEl || !videoEl.videoWidth) {
    showToast('Camera chưa sẵn sàng', 'warning');
    return;
  }
  try {
    const { fullBlob } = await captureVideoFrame(videoEl, null, state.settings.imageQuality);
    await addBlobToDraftPhotos(fullBlob, 'product');
    playScanFeedback(state.settings.soundEnabled);
    document.getElementById('ocr-burst-count').textContent = `${state.draftPhotos.length} ảnh`;
    showToast(`Đã chụp ảnh hàng hóa (${state.draftPhotos.length} ảnh)`, 'success', 1500);
  } catch (err) {
    showToast(err.message || 'Lỗi chụp ảnh hàng hóa', 'error');
  }
}

async function handleOcrFileInput(file) {
  if (!file || state.ocrBusy) return;
  await stopAllCameras();
  try {
    const processed = await addBlobToDraftPhotos(file, 'serial');
    const targetBlob = processed?.blob || file;
    state.lastOcrContext = { fullBlob: targetBlob, roiBlob: null, usedFull: true };
    await executeOcr(targetBlob, state.settings.ocrEngine, {
      allowAutoSave: state.settings.ocrAutoSave,
    });
  } catch (err) {
    showToast(err.message || 'Lỗi xử lý ảnh', 'error');
  }
}

function setOcrProgress(visible, text = '', pct = 0) {
  const card = document.getElementById('ocr-progress-card');
  card.classList.toggle('hidden', !visible);
  if (visible) {
    document.getElementById('ocr-progress-text').textContent = text;
    document.getElementById('ocr-progress-pct').textContent = `${Math.min(100, Math.max(0, Math.round(pct)))}%`;
    document.getElementById('ocr-progress-bar').style.width = `${Math.min(100, Math.max(4, Math.round(pct)))}%`;
  }
}

async function executeOcr(imageBlob, engine, { allowAutoSave = false } = {}) {
  if (state.ocrBusy) return;

  if (engine === 'gemini' && !state.settings.geminiApiKey?.trim()) {
    showToast('Chưa cài Gemini API Key — vào Cài đặt để nhập key miễn phí hoặc dùng OCR Tại Máy.', 'warning', 4500);
    return;
  }

  state.ocrBusy = true;
  document.getElementById('ocr-result-card').classList.add('hidden');
  setOcrProgress(true, engine === 'gemini' ? 'Đang gửi ảnh tới AI Gemini...' : 'Đang khởi động OCR tại máy...', 8);

  try {
    let result;
    if (engine === 'gemini') {
      result = await runGeminiOcr(
        imageBlob,
        {
          apiKey: state.settings.geminiApiKey,
          model: state.settings.geminiModel,
        },
        (msg, pct) => setOcrProgress(true, msg, pct)
      );
    } else {
      result = await runLocalOcr(imageBlob, (msg, pct) => setOcrProgress(true, msg, pct));
    }

    renderOcrResult(result, imageBlob);

    const nameInput = document.getElementById('input-product-name');
    if (result.productName && !nameInput.value.trim()) {
      nameInput.value = result.productName;
      state.productName = result.productName;
      updateSessionUI();
    }

    if (result.serial) {
      const serialToken = formatSerialToken(result.serial);
      if (serialToken) {
        appendScannedSerial(serialToken, engine === 'gemini' ? 'ocr-gemini' : 'ocr-local');
        state.lastOcrAutoToken = serialToken;
        playScanFeedback(state.settings.soundEnabled);

        if (allowAutoSave && !state.editingItemId) {
          await saveCurrentDraftForm();
        } else {
          showToast(`Đã nhận diện Serial: ${serialToken};`, 'success');
        }
      }
    } else {
      state.lastOcrAutoToken = null;
      showToast('Đã đọc ảnh xong — chưa lọc rõ mã Serial, hãy chọn từ kết quả hoặc thử lại!', 'warning', 4000);
    }
  } catch (err) {
    showToast(err.message || 'Nhận diện OCR thất bại', 'error', 4800);
  } finally {
    state.ocrBusy = false;
    setOcrProgress(false);
  }
}

function renderOcrResult(result, previewBlob) {
  const card = document.getElementById('ocr-result-card');
  const titleEl = document.getElementById('ocr-result-title');
  const subtitleEl = document.getElementById('ocr-result-subtitle');
  const previewImg = document.getElementById('ocr-preview-img');
  const chipsContainer = document.getElementById('ocr-candidates');
  const rawBox = document.getElementById('ocr-raw-text');
  const btnFull = document.getElementById('btn-ocr-rerun-full');
  const btnAlt = document.getElementById('btn-ocr-rerun-alt');

  revokePool('ocrPreview');
  previewImg.src = trackUrl('ocrPreview', previewBlob);

  const isAi = result.engine === 'gemini';
  titleEl.textContent = isAi ? 'Kết quả AI Gemini Vision' : 'Kết quả OCR tại máy';
  subtitleEl.textContent = result.candidates.length
    ? 'Chạm vào mã bên dưới để điền nhanh vào ô Số Serial'
    : 'Không tìm thấy mã dạng Serial rõ ràng — thử Quét toàn ảnh hoặc AI Gemini';

  btnFull.classList.toggle('hidden', !state.lastOcrContext || state.lastOcrContext.usedFull);
  btnAlt.textContent = isAi ? 'Thử OCR tại máy' : 'Thử AI Gemini';

  chipsContainer.innerHTML = '';
  if (result.candidates.length) {
    result.candidates.forEach((cand, idx) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `serial-chip${idx === 0 ? ' best' : ''}`;
      chip.innerHTML = `<span class="chip-label">${escapeHtml(cand.label || 'Mã')}</span><span>${escapeHtml(cand.value)}</span>`;
      chip.addEventListener('click', () => {
        const val = formatSerialToken(cand.value);
        if (!val) return;
        appendScannedSerial(val, isAi ? 'ocr-gemini' : 'ocr-local', {
          replaceLastToken: state.lastOcrAutoToken,
        });
        state.lastOcrAutoToken = val;
        playScanFeedback(state.settings.soundEnabled);
        showToast(`Đã chọn: ${val};`, 'success', 1800);
      });
      chipsContainer.appendChild(chip);
    });
  } else {
    const emptyMsg = document.createElement('span');
    emptyMsg.className = 'text-muted-xs';
    emptyMsg.textContent = 'Không tìm thấy dãy mã hợp lệ trong vùng quét.';
    chipsContainer.appendChild(emptyMsg);
  }

  rawBox.textContent = result.rawText || '(Không đọc được chữ nào)';
  card.classList.remove('hidden');
}

// ==================== CLOUD SYNC QUEUE ====================
function buildInitialSyncStatus() {
  const drivePending = isDriveConfigured() && state.settings.driveAutoSync;
  const tgPending = isTelegramConfigured() && state.settings.telegramAutoSync;
  return {
    drive: drivePending ? 'pending' : 'none',
    telegram: tgPending ? 'pending' : 'none',
    driveUrl: '',
    telegramMsgId: '',
    lastError: '',
  };
}

function itemNeedsSync(item) {
  const ss = item.syncStatus || {};
  const needDrive =
    isDriveConfigured() &&
    (ss.drive === 'pending' || ss.drive === 'error' || (state.settings.driveAutoSync && ss.drive !== 'synced'));
  const needTg =
    isTelegramConfigured() &&
    (ss.telegram === 'pending' || ss.telegram === 'error' || (state.settings.telegramAutoSync && ss.telegram !== 'synced'));
  return needDrive || needTg;
}

function enqueueAutoSyncIfEnabled(itemId, forceResync = false) {
  const doDrive = isDriveConfigured() && state.settings.driveAutoSync;
  const doTg = isTelegramConfigured() && state.settings.telegramAutoSync;
  if (!doDrive && !doTg) return;

  enqueueSyncJob({
    itemId,
    forceDrive: doDrive && forceResync,
    forceTelegram: doTg && forceResync,
    autoDrive: doDrive,
    autoTelegram: doTg,
  });
}

function enqueueSyncJob(job) {
  const existing = state.syncQueue.find((j) => j.itemId === job.itemId);
  if (existing) {
    existing.forceDrive = existing.forceDrive || job.forceDrive;
    existing.forceTelegram = existing.forceTelegram || job.forceTelegram;
    existing.autoDrive = existing.autoDrive || job.autoDrive;
    existing.autoTelegram = existing.autoTelegram || job.autoTelegram;
  } else {
    state.syncQueue.push(job);
  }
  updateHeaderSyncPill();
  processSyncQueue();
}

async function processSyncQueue() {
  if (state.syncInFlight) return;
  if (!state.syncQueue.length) {
    updateHeaderSyncPill();
    return;
  }
  if (!navigator.onLine) {
    updateHeaderSyncPill();
    return;
  }

  state.syncInFlight = true;
  updateHeaderSyncPill();

  while (state.syncQueue.length > 0 && navigator.onLine) {
    const job = state.syncQueue.shift();
    updateHeaderSyncPill();

    try {
      const item = await getItemById(job.itemId);
      if (!item) continue;
      const photos = await getPhotosByItemId(job.itemId);
      const ss = item.syncStatus || {};

      const runDrive =
        isDriveConfigured() && (job.forceDrive || (job.autoDrive && ss.drive !== 'synced'));
      const runTg =
        isTelegramConfigured() && (job.forceTelegram || (job.autoTelegram && ss.telegram !== 'synced'));

      const patch = {};
      const errors = [];

      if (runDrive) {
        try {
          const res = await syncItemToDrive(item, photos, {
            webAppUrl: state.settings.driveWebAppUrl,
            rootFolderName: state.settings.driveRootFolder || 'QuetSerial_XuatKho',
            groupByOrder: state.settings.driveGroupByOrder !== false,
          });
          patch.drive = 'synced';
          if (res.folderUrl) patch.driveUrl = res.folderUrl;
        } catch (err) {
          patch.drive = 'error';
          errors.push(`Drive: ${err.message}`);
        }
      }

      if (runTg) {
        try {
          const res = await syncItemToTelegram(item, photos, {
            botToken: state.settings.telegramBotToken,
            chatId: state.settings.telegramChatId,
            threadId: state.settings.telegramThreadId,
          });
          patch.telegram = 'synced';
          if (res.messageId) patch.telegramMsgId = res.messageId;
        } catch (err) {
          patch.telegram = 'error';
          errors.push(`Telegram: ${err.message}`);
        }
      }

      if (Object.keys(patch).length > 0) {
        patch.lastError = errors.join(' | ');
        await updateItemSyncStatus(item.id, patch);
        if (errors.length && job.manual) {
          showToast(errors[0], 'error', 4200);
        } else if (!errors.length && job.manual) {
          showToast(`Đã đồng bộ ${item.serial} lên Cloud!`, 'success', 2200);
        }
      }
    } catch {
      // Keep processing rest of queue
    }
  }

  state.syncInFlight = false;
  await loadAllItemsIntoState();
  if (state.activeView === 'list') {
    await refreshInventoryList();
  }
  if (state.detailGroup) {
    await refreshDetailSyncUI(state.detailGroup.itemIds);
  }
  updateHeaderSyncPill();
}

function updateHeaderSyncPill() {
  const pill = document.getElementById('btn-header-sync');
  const textEl = document.getElementById('header-sync-text');
  const listSyncBtn = document.getElementById('btn-list-sync-pending');

  const unsyncedCount = state.items.filter(itemNeedsSync).length;
  const queued = state.syncQueue.length;

  if (listSyncBtn) {
    const canSyncAny = isDriveConfigured() || isTelegramConfigured();
    listSyncBtn.classList.toggle('hidden', !(canSyncAny && unsyncedCount > 0));
    listSyncBtn.textContent = `Đồng bộ (${unsyncedCount})`;
  }

  if (state.syncInFlight) {
    pill.classList.remove('hidden', 'sync-pending');
    textEl.textContent = queued > 0 ? `Đang gửi (${queued + 1})` : 'Đang gửi...';
  } else if (unsyncedCount > 0 && (isDriveConfigured() || isTelegramConfigured())) {
    pill.classList.remove('hidden');
    pill.classList.add('sync-pending');
    textEl.textContent = `Chờ gửi (${unsyncedCount})`;
  } else {
    pill.classList.add('hidden');
  }
}

async function syncAllUnsyncedItems(forceAllConfigured = false) {
  const hasDrive = isDriveConfigured();
  const hasTg = isTelegramConfigured();
  if (!hasDrive && !hasTg) {
    showToast('Bạn chưa cấu hình Google Drive hoặc Telegram trong mục Cài đặt!', 'warning', 3600);
    await switchView('settings');
    return;
  }

  await loadAllItemsIntoState();
  const targets = state.items.filter((item) => {
    const ss = item.syncStatus || {};
    const needDrive = hasDrive && ss.drive !== 'synced';
    const needTg = hasTg && ss.telegram !== 'synced';
    return forceAllConfigured ? needDrive || needTg : itemNeedsSync(item);
  });

  if (!targets.length) {
    showToast('Tất cả dữ liệu đã được đồng bộ lên Cloud!', 'success');
    return;
  }

  showToast(`Đang đồng bộ ${targets.length} mặt hàng lên Cloud...`, 'info', 2500);
  for (const item of targets) {
    const ss = item.syncStatus || {};
    enqueueSyncJob({
      itemId: item.id,
      forceDrive: hasDrive && ss.drive !== 'synced',
      forceTelegram: hasTg && ss.telegram !== 'synced',
    });
  }
}

// ==================== DRAFT FORM & PHOTOS ====================
function autoResizeSerialInput() {
  const el = document.getElementById('input-serial');
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.max(48, Math.min(el.scrollHeight, 130))}px`;
}

function formatSerialToken(rawValue) {
  let token = String(rawValue || '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .replace(/^;+|;+$/g, '')
    .trim();
  if (!token) return '';
  if (state.settings.autoUppercase) token = token.toUpperCase();
  return token;
}

function splitSerialTokens(rawValue) {
  return String(rawValue || '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
}

function insertSemicolonAtCursor(el) {
  const start = el.selectionStart ?? el.value.length;
  const end = el.selectionEnd ?? el.value.length;
  const before = el.value.slice(0, start).replace(/[ \t]+$/, '');
  const after = el.value.slice(end);

  if (!before) return;

  let nextBefore = before;
  if (state.settings.autoUppercase) nextBefore = nextBefore.toUpperCase();

  if (nextBefore.endsWith(';')) {
    el.value = `${nextBefore}${after}`;
    el.setSelectionRange(nextBefore.length, nextBefore.length);
  } else {
    el.value = `${nextBefore};${after}`;
    const pos = nextBefore.length + 1;
    el.setSelectionRange(pos, pos);
  }

  state.lastOcrAutoToken = null;
  autoResizeSerialInput();
  updateClearSerialButton();
  checkDuplicateSerialLive();
}

function appendScannedSerial(rawValue, method = null, { replaceLastToken = null } = {}) {
  const token = formatSerialToken(rawValue);
  if (!token) return { value: '', duplicateInField: false };

  const input = document.getElementById('input-serial');
  const existingTokens = splitSerialTokens(input.value);

  if (
    replaceLastToken &&
    existingTokens.length > 0 &&
    existingTokens[existingTokens.length - 1].toUpperCase() === String(replaceLastToken).toUpperCase()
  ) {
    existingTokens[existingTokens.length - 1] = token;
    const nextVal = `${existingTokens.join(';')};`;
    setSerialField(nextVal, method);
    return { value: nextVal, duplicateInField: false };
  }

  const alreadyExists = existingTokens.some((t) => t.toUpperCase() === token.toUpperCase());
  if (alreadyExists) {
    if (method) {
      state.currentScanMethod = method;
      updateMethodPill();
    }
    return { value: input.value, duplicateInField: true };
  }

  existingTokens.push(token);
  const nextVal = `${existingTokens.join(';')};`;
  setSerialField(nextVal, method);
  return { value: nextVal, duplicateInField: false };
}

function setSerialField(value, method = null) {
  const input = document.getElementById('input-serial');
  input.value = value;
  if (method) {
    state.currentScanMethod = method;
    updateMethodPill();
  }
  autoResizeSerialInput();
  updateClearSerialButton();
  checkDuplicateSerialLive();
}

function updateMethodPill() {
  const pill = document.getElementById('scan-method-pill');
  if (state.currentScanMethod && state.currentScanMethod !== 'manual') {
    pill.textContent = methodLabel(state.currentScanMethod);
    pill.classList.remove('hidden');
  } else {
    pill.classList.add('hidden');
  }
}

function updateClearSerialButton() {
  const val = document.getElementById('input-serial').value;
  document.getElementById('btn-clear-serial').classList.toggle('hidden', !val);
}

let dupCheckTimer = null;
function checkDuplicateSerialLive() {
  clearTimeout(dupCheckTimer);
  dupCheckTimer = setTimeout(async () => {
    const val = document.getElementById('input-serial').value.trim();
    const alertBox = document.getElementById('duplicate-alert');
    if (!val) {
      alertBox.classList.add('hidden');
      state.duplicateMatchId = null;
      return;
    }

    try {
      const excludeIds = state.editingItemId
        ? [state.editingItemId, ...(state.editingMergedIds || [])]
        : null;
      const matches = await findItemsBySerial(val, excludeIds);
      if (matches.length > 0) {
        state.duplicateMatchId = matches[0].id;
        const firstInfo = [matches[0].customer, matches[0].productName].filter(Boolean).join(' • ');
        document.getElementById('duplicate-alert-msg').textContent =
          matches.length === 1
            ? `Số Serial này đã tồn tại (${firstInfo ? `${firstInfo} • ` : ''}${formatDateTime(matches[0].createdAt)})`
            : `Số Serial này đã tồn tại ${matches.length} lần trong danh sách`;
        alertBox.classList.remove('hidden');
      } else {
        state.duplicateMatchId = null;
        alertBox.classList.add('hidden');
      }
    } catch {
      alertBox.classList.add('hidden');
    }
  }, 160);
}

async function addBlobToDraftPhotos(fileOrBlob, type = 'product', { replaceAutoSnap = false } = {}) {
  const watermarkText = buildWatermarkText();
  const processed = await processPhotoBlob(
    fileOrBlob,
    state.settings.imageQuality || 1600,
    0.84,
    watermarkText
  );
  const photoEntry = {
    type,
    blob: processed.blob,
    thumbBlob: processed.thumbBlob,
    rawBlob: fileOrBlob,
    appliedWatermark: watermarkText,
    width: processed.width,
    height: processed.height,
    size: processed.size,
    isAutoSnap: replaceAutoSnap,
    createdAt: Date.now(),
  };

  if (replaceAutoSnap) {
    const existingAutoIdx = state.draftPhotos.findIndex((p) => p.isAutoSnap);
    if (existingAutoIdx >= 0) {
      state.draftPhotos[existingAutoIdx] = photoEntry;
    } else {
      state.draftPhotos.unshift(photoEntry);
    }
  } else if (type === 'serial') {
    state.draftPhotos.unshift(photoEntry);
  } else {
    state.draftPhotos.push(photoEntry);
  }

  renderDraftPhotos();
  return photoEntry;
}

function renderDraftPhotos() {
  const strip = document.getElementById('draft-photo-strip');
  const countBadge = document.getElementById('draft-photo-count');
  revokePool('draft');

  countBadge.textContent = `${state.draftPhotos.length} ảnh`;
  const burstBadge = document.getElementById('ocr-burst-count');
  if (burstBadge) burstBadge.textContent = `${state.draftPhotos.length} ảnh`;

  strip.innerHTML = '';
  strip.classList.toggle('hidden', state.draftPhotos.length === 0);

  state.draftPhotos.forEach((photo, idx) => {
    const card = document.createElement('div');
    card.className = 'photo-thumb-card';

    const img = document.createElement('img');
    img.src = trackUrl('draft', photo.thumbBlob || photo.blob);
    img.alt = photo.type === 'serial' ? 'Tem Serial' : 'Hàng hóa';
    img.addEventListener('click', () => {
      openLightbox(state.draftPhotos, idx, document.getElementById('input-serial').value.trim() || 'anh');
    });

    const badge = document.createElement('span');
    badge.className = `photo-tag-badge ${photo.type === 'serial' ? 'tag-serial' : 'tag-product'}`;
    badge.textContent = photo.type === 'serial' ? 'Tem Serial' : 'Hàng hóa';
    badge.title = 'Chạm để đổi nhãn Tem Serial / Hàng hóa';
    badge.style.cursor = 'pointer';
    badge.addEventListener('click', (e) => {
      e.stopPropagation();
      photo.type = photo.type === 'serial' ? 'product' : 'serial';
      renderDraftPhotos();
    });

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'photo-remove-btn';
    removeBtn.setAttribute('aria-label', 'Xóa ảnh này');
    removeBtn.textContent = '×';
    removeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      state.draftPhotos.splice(idx, 1);
      renderDraftPhotos();
    });

    card.append(img, badge, removeBtn);
    strip.appendChild(card);
  });
}

function resetForm({ clearProduct = false, clearCustomer = false } = {}) {
  state.editingItemId = null;
  state.editingMergedIds = [];
  state.editingCreatedAt = null;
  state.editingSyncStatus = null;
  state.currentScanMethod = 'manual';
  state.draftPhotos = [];
  state.duplicateMatchId = null;
  state.lastOcrContext = null;
  state.lastOcrAutoToken = null;

  document.getElementById('item-form').reset();

  if (clearProduct) {
    state.productName = '';
    document.getElementById('input-product-name').value = '';
  }
  if (clearCustomer) {
    state.customer = '';
    document.getElementById('input-customer').value = '';
  }

  document.getElementById('edit-mode-banner').classList.add('hidden');
  document.getElementById('duplicate-alert').classList.add('hidden');
  document.getElementById('ocr-result-card').classList.add('hidden');
  document.getElementById('btn-save-label').textContent = 'Lưu hàng hóa';

  autoResizeSerialInput();
  updateMethodPill();
  updateClearSerialButton();
  renderDraftPhotos();
  updateSessionUI();
}

async function confirmUnsavedBeforeSwitch(actionLabel) {
  const hasUnsavedSerial = Boolean(document.getElementById('input-serial')?.value.trim());
  const hasUnsavedPhotos = state.draftPhotos.length > 0;
  if (!hasUnsavedSerial && !hasUnsavedPhotos && !state.editingItemId) return true;

  return showConfirm({
    title: `${actionLabel}?`,
    message: 'Serial hoặc ảnh đang nhập chưa được lưu. Bạn vẫn muốn tiếp tục?',
    okText: 'Tiếp tục',
    danger: false,
  });
}

async function handleNewProduct() {
  const ok = await confirmUnsavedBeforeSwitch('Tạo hàng hóa mới');
  if (!ok) return;

  flushLastContinuousSync();
  state.lastContinuousItem = null;

  // Keep customer name intact; clear product name, serial, and draft photos
  resetForm({ clearProduct: true, clearCustomer: false });
  document.getElementById('session-card').classList.remove('collapsed');
  document.getElementById('input-product-name').focus();

  const cust = state.customer.trim();
  showToast(
    cust ? `Hàng hóa mới — giữ khách hàng: ${cust}` : 'Đã tạo hàng hóa mới',
    'info',
    2000
  );
}

async function handleNewCustomer() {
  const ok = await confirmUnsavedBeforeSwitch('Tạo khách hàng mới');
  if (!ok) return;

  flushLastContinuousSync();
  state.lastContinuousItem = null;

  // Clear both customer and product name, serial, and draft photos
  resetForm({ clearProduct: true, clearCustomer: true });
  document.getElementById('session-card').classList.remove('collapsed');
  document.getElementById('input-customer').focus();
  showToast('Đã tạo khách hàng mới', 'info', 1800);
}

async function saveCurrentDraftForm() {
  const serialInput = document.getElementById('input-serial');
  let serial = serialInput.value.trim();
  if (!serial) {
    showToast('Vui lòng nhập hoặc quét Số Serial trước khi lưu!', 'warning');
    serialInput.focus();
    return;
  }
  if (state.settings.autoUppercase) {
    serial = serial.toUpperCase();
    serialInput.value = serial;
  }

  const saveBtn = document.getElementById('btn-save-item');
  saveBtn.disabled = true;

  try {
    // Refresh watermark on newly captured photos if customer name or watermark toggle changed after capture
    const currentWatermark = buildWatermarkText();
    for (const photo of state.draftPhotos) {
      if (photo.rawBlob && photo.appliedWatermark !== currentWatermark) {
        const reprocessed = await processPhotoBlob(
          photo.rawBlob,
          state.settings.imageQuality || 1600,
          0.84,
          currentWatermark
        );
        photo.blob = reprocessed.blob;
        photo.thumbBlob = reprocessed.thumbBlob;
        photo.width = reprocessed.width;
        photo.height = reprocessed.height;
        photo.size = reprocessed.size;
        photo.appliedWatermark = currentWatermark;
      }
    }

    const isEditing = Boolean(state.editingItemId);
    const mergedToDelete = isEditing ? [...(state.editingMergedIds || [])] : [];
    const customer = document.getElementById('input-customer').value.trim();
    const productName = document.getElementById('input-product-name').value.trim();
    state.customer = customer;
    state.productName = productName;

    const itemData = {
      id: state.editingItemId || undefined,
      createdAt: state.editingCreatedAt || undefined,
      syncStatus: isEditing ? state.editingSyncStatus : buildInitialSyncStatus(),
      serial,
      customer,
      productName,
      scanMethod: state.currentScanMethod || 'manual',
    };

    const saved = await saveItemWithPhotos(itemData, state.draftPhotos);
    if (mergedToDelete.length > 0) {
      await deleteItems(mergedToDelete);
    }

    await loadAllItemsIntoState();
    // Keep customer & product filled; user taps "Hàng hóa mới" or "Khách hàng mới" when switching
    resetForm({ clearProduct: false, clearCustomer: false });

    // Auto-sync to Google Drive / Telegram in background if enabled
    if (!isEditing) {
      enqueueAutoSyncIfEnabled(saved.item.id);
    }

    showToast(
      isEditing ? `Đã cập nhật: ${productName || serial}` : `Đã lưu thành công: ${serial}`,
      'success'
    );
  } catch (err) {
    showToast(err.message || 'Không thể lưu dữ liệu vào máy', 'error');
  } finally {
    saveBtn.disabled = false;
  }
}

async function handleSaveItem(event) {
  event.preventDefault();
  await saveCurrentDraftForm();
}

async function startEditingGroup(group) {
  if (!group || !group.items?.length) return;
  const primaryItem = group.items[0];
  const mergedIds = group.items.slice(1).map((it) => it.id);

  const photoGroups = await Promise.all(group.items.map((it) => getPhotosByItemId(it.id)));
  const allPhotos = photoGroups.flat();

  closeDetailModal();
  await switchView('scan');
  await switchScanMode('manual');

  state.editingItemId = primaryItem.id;
  state.editingMergedIds = mergedIds;
  state.editingCreatedAt = primaryItem.createdAt;
  state.editingSyncStatus = primaryItem.syncStatus || null;
  state.currentScanMethod = primaryItem.scanMethod || 'manual';
  state.draftPhotos = allPhotos.map((p) => ({ ...p }));

  state.customer = group.customer || '';
  state.productName = group.productName || '';
  document.getElementById('input-customer').value = state.customer;
  document.getElementById('input-product-name').value = state.productName;
  document.getElementById('session-card').classList.remove('collapsed');

  const combinedForEdit = group.combinedSerial ? `${group.combinedSerial};` : primaryItem.serial || '';
  document.getElementById('input-serial').value = combinedForEdit;
  document.getElementById('edit-mode-banner').classList.remove('hidden');
  document.getElementById('btn-save-label').textContent = 'Cập nhật hàng hóa';

  autoResizeSerialInput();
  updateSessionUI();
  updateMethodPill();
  updateClearSerialButton();
  renderDraftPhotos();
  checkDuplicateSerialLive();
}

// ==================== INVENTORY LIST ====================
async function loadAllItemsIntoState() {
  state.items = await getAllItems();
  updateNavBadge();
  updateFormSuggestions();
  updateSessionUI();
  updateHeaderSyncPill();
}

function updateNavBadge() {
  const badge = document.getElementById('nav-count-badge');
  const groups = groupItemsByCustomerAndProduct(state.items);
  const productCount = groups.reduce((sum, g) => sum + g.products.length, 0);
  const serialCount = groups.reduce((sum, g) => sum + g.totalSerials, 0);

  badge.textContent = productCount > 999 ? '999+' : String(productCount);
  badge.classList.toggle('hidden', productCount === 0);

  const sub = document.getElementById('header-subtitle');
  sub.textContent =
    serialCount > 0 ? `${groups.length} khách • ${serialCount} serial` : 'Quét & Lưu Serial';
}

function updateFormSuggestions() {
  const names = new Set();
  const customers = new Set();

  for (const item of state.items) {
    if (item.productName) names.add(item.productName);
    if (item.customer) customers.add(item.customer);
  }

  const fillDatalist = (id, set) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.innerHTML = Array.from(set)
      .slice(0, 60)
      .map((v) => `<option value="${escapeHtml(v)}"></option>`)
      .join('');
  };

  fillDatalist('product-name-suggestions', names);
  fillDatalist('customer-suggestions', customers);
}

function itemHasDuplicateSerial(item, dupSet) {
  const tokens = extractSerialTokens(item.serial);
  return tokens.some((t) => dupSet.has(t));
}

function getFilteredSortedItems() {
  const dupSet = buildDuplicateSerialTokenSet(state.items);
  const q = state.searchQuery.trim().toLowerCase();
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const todayMs = todayStart.getTime();

  const list = state.items.filter((item) => {
    if (state.filter === 'today' && (item.createdAt || 0) < todayMs) return false;
    if (state.filter === 'photos' && !(item.photoCount > 0)) return false;
    if (state.filter === 'unsynced') {
      const ss = item.syncStatus || {};
      const syncedBothOrAny = ss.drive === 'synced' || ss.telegram === 'synced';
      if (isDriveConfigured() || isTelegramConfigured()) {
        if (!itemNeedsSync(item)) return false;
      } else if (syncedBothOrAny) {
        return false;
      }
    }
    if (state.filter === 'duplicates' && !itemHasDuplicateSerial(item, dupSet)) {
      return false;
    }

    if (q) {
      const hay = `${item.customer || ''} ${item.productName || ''} ${item.serial || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const customerGroups = groupItemsByCustomerAndProduct(list, {
    allItems: state.items,
    sort: state.sort,
  });

  return { list, customerGroups, dupSet };
}

function renderSyncStatusBadgesHtml(syncStatus) {
  const ss = syncStatus || {};
  const parts = [];
  if (ss.drive === 'synced') parts.push('<span class="sync-badge-xs">Drive ✓</span>');
  else if (ss.drive === 'pending') parts.push('<span class="sync-badge-xs pending">Drive…</span>');
  else if (ss.drive === 'error') parts.push('<span class="sync-badge-xs error">Drive !</span>');

  if (ss.telegram === 'synced') parts.push('<span class="sync-badge-xs">TG ✓</span>');
  else if (ss.telegram === 'pending') parts.push('<span class="sync-badge-xs pending">TG…</span>');
  else if (ss.telegram === 'error') parts.push('<span class="sync-badge-xs error">TG !</span>');

  return parts.join('');
}

async function refreshInventoryList() {
  await loadAllItemsIntoState();
  const { list, customerGroups } = getFilteredSortedItems();

  const container = document.getElementById('items-list');
  const emptyEl = document.getElementById('list-empty');
  const summaryText = document.getElementById('list-summary-text');

  const productCount = customerGroups.reduce((sum, g) => sum + g.products.length, 0);
  const totalSerials = customerGroups.reduce((sum, g) => sum + g.totalSerials, 0);
  summaryText.textContent = `${customerGroups.length} khách • ${productCount} hàng hóa • ${totalSerials} serial`;

  const existingIds = new Set(state.items.map((i) => i.id));
  for (const id of Array.from(state.selectedIds)) {
    if (!existingIds.has(id)) state.selectedIds.delete(id);
  }
  updateBatchBar(list);

  revokePool('list');
  container.innerHTML = '';

  if (customerGroups.length === 0) {
    emptyEl.classList.remove('hidden');
    const hasFilter = Boolean(state.searchQuery.trim() || state.filter !== 'all');
    document.getElementById('empty-title').textContent = hasFilter
      ? 'Không tìm thấy mặt hàng phù hợp'
      : 'Chưa có hàng hóa nào';
    document.getElementById('empty-desc').textContent = hasFilter
      ? 'Thử đổi từ khóa tìm kiếm hoặc chọn bộ lọc "Tất cả".'
      : 'Bắt đầu quét mã vạch hoặc chụp ảnh tem Serial để lưu vào danh sách.';
    document.getElementById('btn-empty-start').classList.toggle('hidden', hasFilter);
    return;
  }

  emptyEl.classList.add('hidden');

  const frag = document.createDocumentFragment();

  for (const custGroup of customerGroups) {
    const custCard = document.createElement('div');
    custCard.className = 'customer-group-card';

    // Customer Group Header
    const header = document.createElement('div');
    header.className = 'customer-group-header';
    header.innerHTML = `
      <div class="customer-header-left">
        <span class="customer-avatar">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
        </span>
        <div class="customer-header-info">
          <span class="customer-header-name">${escapeHtml(custGroup.customerLabel)}</span>
          <span class="customer-header-sub">${custGroup.products.length} hàng hóa • ${custGroup.totalSerials} serial${custGroup.totalPhotos ? ` • ${custGroup.totalPhotos} ảnh` : ''}</span>
        </div>
      </div>
    `;

    if (!state.selectMode) {
      const custShareBtn = document.createElement('button');
      custShareBtn.type = 'button';
      custShareBtn.className = 'customer-share-btn';
      custShareBtn.title = `Chia sẻ tất cả hàng hóa của ${custGroup.customerLabel}`;
      custShareBtn.innerHTML = `
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg>
        <span>Chia sẻ</span>
      `;
      custShareBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        shareItems(custGroup.items);
      });
      header.appendChild(custShareBtn);
    }

    const body = document.createElement('div');
    body.className = 'customer-group-body';

    // Product rows inside this customer (NO images shown in list — tap "Chi tiết" to see images!)
    for (const prodGroup of custGroup.products) {
      const allGroupSelected =
        prodGroup.itemIds.length > 0 && prodGroup.itemIds.every((id) => state.selectedIds.has(id));

      const row = document.createElement('div');
      row.className = `product-group-row${allGroupSelected ? ' selected' : ''}`;
      row.dataset.groupKey = prodGroup.key;

      const topRow = document.createElement('div');
      topRow.className = 'product-row-top';

      const titleWrap = document.createElement('div');
      titleWrap.className = 'product-row-title-wrap';

      if (state.selectMode) {
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.className = 'item-select-check';
        cb.checked = allGroupSelected;
        cb.addEventListener('click', (e) => {
          e.stopPropagation();
          toggleGroupSelection(prodGroup, list);
        });
        titleWrap.appendChild(cb);
      }

      const nameEl = document.createElement('span');
      nameEl.className = 'product-group-name';
      nameEl.textContent = prodGroup.productLabel;
      titleWrap.appendChild(nameEl);

      const badgesWrap = document.createElement('div');
      badgesWrap.className = 'product-row-badges';
      badgesWrap.innerHTML = `
        <span class="serial-count-tag">${prodGroup.serialTokens.length} serial</span>
        ${prodGroup.hasDuplicate ? '<span class="dup-tag">Trùng</span>' : ''}
      `;

      topRow.append(titleWrap, badgesWrap);

      const serialBox = document.createElement('div');
      serialBox.className = 'product-serial-box';
      serialBox.textContent = prodGroup.combinedSerial || '—';

      const footer = document.createElement('div');
      footer.className = 'product-row-footer';

      const meta = document.createElement('div');
      meta.className = 'product-row-meta';
      const syncBadges = renderSyncStatusBadgesHtml(prodGroup.syncStatus);
      meta.innerHTML = `
        <span>${escapeHtml(formatDateTime(prodGroup.latestAt))}</span>
        ${prodGroup.photoCount > 0 ? `<span class="photo-count-pill">${prodGroup.photoCount} ảnh</span>` : ''}
        ${syncBadges}
      `;

      const actions = document.createElement('div');
      actions.className = 'product-row-actions';

      if (!state.selectMode) {
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'btn-row-action';
        copyBtn.title = 'Sao chép Serial tổng';
        copyBtn.innerHTML = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg><span>Chép</span>`;
        copyBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          try {
            await copyText(prodGroup.combinedSerial);
            showToast(`Đã sao chép ${prodGroup.serialTokens.length} serial`, 'success', 1700);
          } catch {
            showToast('Không thể sao chép tự động', 'error');
          }
        });

        const shareBtn = document.createElement('button');
        shareBtn.type = 'button';
        shareBtn.className = 'btn-row-action';
        shareBtn.title = 'Chia sẻ sang ứng dụng khác';
        shareBtn.innerHTML = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg><span>Chia sẻ</span>`;
        shareBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          shareItems(prodGroup.items);
        });

        const detailBtn = document.createElement('button');
        detailBtn.type = 'button';
        detailBtn.className = 'btn-row-action btn-row-detail';
        detailBtn.textContent = 'Chi tiết';
        detailBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          openDetailModal(prodGroup);
        });

        actions.append(copyBtn, shareBtn, detailBtn);
      }

      footer.append(meta, actions);
      row.append(topRow, serialBox, footer);

      row.addEventListener('click', () => {
        if (state.selectMode) {
          toggleGroupSelection(prodGroup, list);
        } else {
          openDetailModal(prodGroup);
        }
      });

      body.appendChild(row);
    }

    custCard.append(header, body);
    frag.appendChild(custCard);
  }

  container.appendChild(frag);
}

function toggleSelectMode(forceState = null) {
  state.selectMode = forceState !== null ? forceState : !state.selectMode;
  if (!state.selectMode) state.selectedIds.clear();
  const btn = document.getElementById('btn-toggle-select');
  btn.classList.toggle('active', state.selectMode);
  btn.textContent = state.selectMode ? 'Xong' : 'Chọn';
  refreshInventoryList();
}

function toggleGroupSelection(prodGroup, currentList) {
  const allSelected = prodGroup.itemIds.every((id) => state.selectedIds.has(id));
  if (allSelected) {
    prodGroup.itemIds.forEach((id) => state.selectedIds.delete(id));
  } else {
    prodGroup.itemIds.forEach((id) => state.selectedIds.add(id));
  }

  const row = document.querySelector(`.product-group-row[data-group-key="${CSS.escape(prodGroup.key)}"]`);
  if (row) {
    const selected = !allSelected;
    row.classList.toggle('selected', selected);
    const cb = row.querySelector('.item-select-check');
    if (cb) cb.checked = selected;
  }
  updateBatchBar(currentList);
}

function updateBatchBar(currentList = []) {
  const bar = document.getElementById('batch-bar');
  bar.classList.toggle('hidden', !state.selectMode);
  if (!state.selectMode) return;

  const count = state.selectedIds.size;
  document.getElementById('batch-count').textContent = `Đã chọn ${count}`;
  const allChecked = currentList.length > 0 && currentList.every((i) => state.selectedIds.has(i.id));
  document.getElementById('checkbox-select-all').checked = allChecked;
  const batchShareBtn = document.getElementById('btn-batch-share');
  if (batchShareBtn) batchShareBtn.disabled = count === 0;
  document.getElementById('btn-batch-export').disabled = count === 0;
  document.getElementById('btn-batch-delete').disabled = count === 0;
}

// ==================== SHARE TO OTHER APPS ====================
function buildShareText(items) {
  const customerGroups = groupItemsByCustomerAndProduct(items, { sort: 'newest' });

  if (customerGroups.length === 1 && customerGroups[0].products.length === 1) {
    const cg = customerGroups[0];
    const pg = cg.products[0];
    return [
      cg.customer ? `Khách hàng: ${cg.customer}` : '',
      pg.productName ? `Hàng hóa: ${pg.productName}` : '',
      `Serial: ${pg.combinedSerial}`,
      `Ngày: ${formatDate(pg.latestAt)}`,
    ]
      .filter(Boolean)
      .join('\n');
  }

  if (customerGroups.length === 1) {
    const cg = customerGroups[0];
    const lines = [cg.customer ? `Khách hàng: ${cg.customer}` : 'Danh sách Quét Serial'];
    cg.products.forEach((pg, idx) => {
      lines.push('');
      lines.push(`${idx + 1}. ${pg.productLabel} (${pg.serialTokens.length} serial)`);
      lines.push(`Serial: ${pg.combinedSerial}`);
    });
    return lines.join('\n');
  }

  const sections = ['Danh sách Quét Serial'];
  for (const cg of customerGroups) {
    const block = [`[${cg.customerLabel}]`];
    for (const pg of cg.products) {
      block.push(`- ${pg.productLabel}: ${pg.combinedSerial}`);
    }
    sections.push(block.join('\n'));
  }
  return sections.join('\n\n');
}

async function shareItems(items, preloadedPhotos = null) {
  if (!items || !items.length) {
    showToast('Chưa có mục nào để chia sẻ!', 'warning');
    return;
  }

  const customerGroups = groupItemsByCustomerAndProduct(items, { sort: 'newest' });
  const title =
    customerGroups.length === 1
      ? `Quét Serial — ${customerGroups[0].customerLabel}`
      : `Quét Serial (${customerGroups.length} khách hàng)`;
  const text = buildShareText(items);

  // Gather image files (up to 10 photos to stay compatible with mobile OS share sheets)
  const files = [];
  if (navigator.share && navigator.canShare) {
    try {
      let flatPhotos = [];
      if (Array.isArray(preloadedPhotos)) {
        flatPhotos = preloadedPhotos.map((p) => ({
          photo: p,
          label: customerGroups[0]?.products[0]?.productName || customerGroups[0]?.customer || 'serial',
        }));
      } else {
        const photoGroups = await Promise.all(items.map((it) => getPhotosByItemId(it.id)));
        for (let i = 0; i < items.length; i++) {
          const it = items[i];
          for (const p of photoGroups[i] || []) {
            flatPhotos.push({ photo: p, label: it.productName || it.serial || 'serial' });
          }
        }
      }

      for (let i = 0; i < flatPhotos.length && files.length < 10; i++) {
        const { photo, label } = flatPhotos[i];
        if (!photo?.blob) continue;
        const fileName = `${sanitizeFilename(label)}_${i + 1}.jpg`;
        files.push(new File([photo.blob], fileName, { type: photo.blob.type || 'image/jpeg' }));
      }
    } catch {
      // Proceed with text-only share if photo read fails
    }
  }

  if (navigator.share) {
    if (files.length > 0 && navigator.canShare && navigator.canShare({ files })) {
      try {
        await navigator.share({ title, text, files });
        return;
      } catch (err) {
        if (err?.name === 'AbortError') return;
      }
    }
    try {
      await navigator.share({ title, text });
      return;
    } catch (err) {
      if (err?.name === 'AbortError') return;
    }
  }

  // Graceful fallback on desktop browsers without Web Share API
  try {
    await copyText(text);
    showToast('Đã sao chép nội dung để dán và gửi sang ứng dụng khác!', 'success', 3000);
  } catch {
    showToast('Trình duyệt không hỗ trợ chia sẻ trực tiếp.', 'warning');
  }
}

// ==================== DETAIL MODAL & LIGHTBOX ====================
async function refreshDetailSyncUI(itemIds) {
  const ids = Array.isArray(itemIds) ? itemIds : [itemIds].filter(Boolean);
  if (!ids.length) return;

  const freshItems = (await Promise.all(ids.map((id) => getItemById(id)))).filter(Boolean);
  if (!freshItems.length) return;

  const agg = (field) => {
    const vals = freshItems.map((it) => it.syncStatus?.[field] || 'none');
    if (vals.some((v) => v === 'error')) return 'error';
    if (vals.some((v) => v === 'pending')) return 'pending';
    if (vals.every((v) => v === 'synced')) return 'synced';
    if (vals.some((v) => v === 'synced')) return 'pending';
    return 'none';
  };

  const drive = agg('drive');
  const telegram = agg('telegram');
  const driveUrl = freshItems.find((it) => it.syncStatus?.driveUrl)?.syncStatus?.driveUrl || '';

  const statusWrap = document.getElementById('detail-sync-statuses');
  const openDriveBtn = document.getElementById('btn-detail-open-drive');
  const syncBtn = document.getElementById('btn-detail-sync');

  const pills = [];
  if (drive === 'synced') pills.push('<span class="sync-badge-xs">Drive: Đã lưu</span>');
  else if (drive === 'pending') pills.push('<span class="sync-badge-xs pending">Drive: Đang chờ</span>');
  else if (drive === 'error') pills.push('<span class="sync-badge-xs error">Drive: Lỗi</span>');
  else pills.push('<span class="text-muted-xs">Drive: Chưa gửi</span>');

  if (telegram === 'synced') pills.push('<span class="sync-badge-xs">Telegram: Đã gửi</span>');
  else if (telegram === 'pending') pills.push('<span class="sync-badge-xs pending">Telegram: Đang chờ</span>');
  else if (telegram === 'error') pills.push('<span class="sync-badge-xs error">Telegram: Lỗi</span>');
  else pills.push('<span class="text-muted-xs">Telegram: Chưa gửi</span>');

  statusWrap.innerHTML = pills.join(' ');

  if (driveUrl) {
    openDriveBtn.href = driveUrl;
    openDriveBtn.classList.remove('hidden');
  } else {
    openDriveBtn.classList.add('hidden');
  }

  const configured = isDriveConfigured() || isTelegramConfigured();
  syncBtn.textContent = configured ? 'Gửi Drive / Telegram' : 'Cài Drive / Telegram';
}

async function resolveProductGroupForDetail(groupOrItemId) {
  if (groupOrItemId && typeof groupOrItemId === 'object' && Array.isArray(groupOrItemId.items)) {
    return groupOrItemId;
  }
  const item = await getItemById(groupOrItemId);
  if (!item) return null;

  await loadAllItemsIntoState();
  const custNorm = String(item.customer || '').trim().toLowerCase();
  const prodNorm = String(item.productName || '').trim().toLowerCase();
  const matching = state.items.filter(
    (it) =>
      String(it.customer || '').trim().toLowerCase() === custNorm &&
      String(it.productName || '').trim().toLowerCase() === prodNorm
  );
  const groups = groupItemsByCustomerAndProduct(matching.length ? matching : [item], {
    allItems: state.items,
  });
  return groups[0]?.products[0] || null;
}

async function openDetailModal(groupOrItemId) {
  const group = await resolveProductGroupForDetail(groupOrItemId);
  if (!group) return;

  // Load images ONLY when the user opens Detail!
  const photoGroups = await Promise.all(group.items.map((it) => getPhotosByItemId(it.id)));
  const photos = photoGroups.flat();

  state.detailGroup = group;
  state.detailPhotos = photos;
  revokePool('detail');

  document.getElementById('detail-customer-label').textContent = group.customerLabel;
  document.getElementById('detail-title').textContent = group.productLabel;

  const metaGrid = document.getElementById('detail-meta-grid');
  metaGrid.innerHTML = `
    <div class="detail-meta-item">
      <span>Tên khách hàng</span>
      <strong>${escapeHtml(group.customer || '—')}</strong>
    </div>
    <div class="detail-meta-item">
      <span>Tên hàng hóa</span>
      <strong>${escapeHtml(group.productName || '—')}</strong>
    </div>
    <div class="detail-meta-item">
      <span>Tổng Serial</span>
      <strong>${group.serialTokens.length} serial</strong>
    </div>
    <div class="detail-meta-item">
      <span>Cập nhật • Ảnh</span>
      <strong>${escapeHtml(formatDateTime(group.latestAt))} • ${photos.length} ảnh</strong>
    </div>
  `;

  document.getElementById('detail-serial-all').textContent = group.combinedSerial || '—';

  await refreshDetailSyncUI(group.itemIds);

  const photosTitle = document.getElementById('detail-photos-title');
  const photoGrid = document.getElementById('detail-photo-grid');
  photosTitle.textContent = photos.length ? `Hình ảnh đính kèm (${photos.length})` : 'Chưa có hình ảnh';
  photoGrid.innerHTML = '';

  photos.forEach((photo, idx) => {
    const tile = document.createElement('div');
    tile.className = 'detail-photo-tile';

    const img = document.createElement('img');
    img.src = trackUrl('detail', photo.thumbBlob || photo.blob);
    img.alt = photo.type === 'serial' ? 'Tem Serial' : 'Hàng hóa';

    const badge = document.createElement('span');
    badge.className = `photo-tag-badge ${photo.type === 'serial' ? 'tag-serial' : 'tag-product'}`;
    badge.textContent = photo.type === 'serial' ? 'Tem Serial' : 'Hàng hóa';

    tile.append(img, badge);
    tile.addEventListener('click', () =>
      openLightbox(photos, idx, group.productName || group.customer || 'anh')
    );
    photoGrid.appendChild(tile);
  });

  document.getElementById('detail-modal').classList.remove('hidden');
}

function closeDetailModal() {
  document.getElementById('detail-modal').classList.add('hidden');
  state.detailGroup = null;
  state.detailPhotos = [];
  revokePool('detail');
}

function openLightbox(photos, index = 0, serial = 'photo') {
  if (!photos || !photos.length) return;
  state.lightboxPhotos = photos;
  state.lightboxIndex = Math.max(0, Math.min(index, photos.length - 1));
  state.lightboxSerial = serial;
  renderLightboxSlide();
  document.getElementById('lightbox-modal').classList.remove('hidden');
}

function renderLightboxSlide() {
  revokePool('lightbox');
  const photos = state.lightboxPhotos;
  const idx = state.lightboxIndex;
  const photo = photos[idx];
  if (!photo) return;

  const img = document.getElementById('lightbox-img');
  img.src = trackUrl('lightbox', photo.blob || photo.thumbBlob);

  const tagEl = document.getElementById('lightbox-tag');
  tagEl.textContent = photo.type === 'serial' ? 'Tem Serial' : 'Hàng hóa';
  tagEl.className = `photo-tag-badge ${photo.type === 'serial' ? 'tag-serial' : 'tag-product'}`;

  document.getElementById('lightbox-counter').textContent = `${idx + 1} / ${photos.length}`;
  const dims = photo.width && photo.height ? `${photo.width}×${photo.height}` : '';
  const size = photo.size ? formatBytes(photo.size) : '';
  document.getElementById('lightbox-meta').textContent = [dims, size].filter(Boolean).join(' • ');

  document.getElementById('btn-lightbox-prev').classList.toggle('hidden', photos.length <= 1);
  document.getElementById('btn-lightbox-next').classList.toggle('hidden', photos.length <= 1);
}

function closeLightbox() {
  document.getElementById('lightbox-modal').classList.add('hidden');
  state.lightboxPhotos = [];
  revokePool('lightbox');
}

// ==================== EXPORT & STORAGE ====================
function openExportModal(subsetIds = null) {
  state.exportSubsetIds = subsetIds ? new Set(subsetIds) : null;
  const count = state.exportSubsetIds ? state.exportSubsetIds.size : state.items.length;
  document.getElementById('export-scope-label').textContent = state.exportSubsetIds
    ? `Xuất ${count} mặt hàng đã chọn.`
    : `Xuất toàn bộ ${count} mặt hàng đang lưu trên máy.`;
  document.getElementById('export-progress').classList.add('hidden');
  document.getElementById('export-modal').classList.remove('hidden');
}

function closeExportModal() {
  document.getElementById('export-modal').classList.add('hidden');
  state.exportSubsetIds = null;
}

async function runExportAction(format, subsetIds = null) {
  await loadAllItemsIntoState();
  const targetItems = subsetIds ? state.items.filter((i) => subsetIds.has(i.id)) : state.items;

  if (!targetItems.length) {
    showToast('Chưa có dữ liệu nào để xuất!', 'warning');
    return;
  }

  const progressBox = document.getElementById('export-progress');
  const progressText = document.getElementById('export-progress-text');
  const progressBar = document.getElementById('export-progress-bar');

  const showProgress = (text, pct) => {
    progressBox.classList.remove('hidden');
    progressText.textContent = text;
    progressBar.style.width = `${Math.max(8, Math.min(100, pct))}%`;
  };

  try {
    if (format === 'xlsx') {
      await exportToExcel(targetItems);
      showToast(`Đã xuất Excel (${targetItems.length} mặt hàng)`, 'success');
    } else if (format === 'csv') {
      await exportToCsv(targetItems);
      showToast(`Đã xuất CSV (${targetItems.length} mặt hàng)`, 'success');
    } else if (format === 'zip') {
      showProgress('Đang chuẩn bị gói ZIP...', 10);
      await exportToZip(targetItems, showProgress);
      showToast(`Đã tải gói ZIP (${targetItems.length} mặt hàng + ảnh)`, 'success');
    } else if (format === 'json') {
      showToast('Đang tạo bản sao lưu JSON...', 'info', 2000);
      await exportJsonBackup(targetItems);
      showToast(`Đã tải file sao lưu JSON (${targetItems.length} mặt hàng)`, 'success');
    }
    closeExportModal();
  } catch (err) {
    showToast(err.message || 'Xuất dữ liệu thất bại', 'error', 4200);
  } finally {
    progressBox.classList.add('hidden');
  }
}

async function refreshStorageStats() {
  const stats = await getStorageStats();
  document.getElementById('stat-items').textContent = String(stats.itemCount);
  document.getElementById('stat-photos').textContent = String(stats.photoCount);
  document.getElementById('stat-size').textContent = formatBytes(stats.totalPhotoBytes);

  const quotaWrap = document.getElementById('quota-wrap');
  if (stats.quota && stats.usage !== null) {
    const pct = Math.min(100, (stats.usage / stats.quota) * 100);
    document.getElementById('quota-text').textContent = `${formatBytes(stats.usage)} / ${formatBytes(stats.quota)}`;
    document.getElementById('quota-bar').style.width = `${Math.max(1, pct).toFixed(1)}%`;
    quotaWrap.classList.remove('hidden');
  } else {
    quotaWrap.classList.add('hidden');
  }
}

// ==================== EVENT WIRING ====================
function bindEvents() {
  // Bottom navigation
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  // Header actions
  document.getElementById('btn-header-sync').addEventListener('click', () => syncAllUnsyncedItems(false));
  document.getElementById('btn-header-export').addEventListener('click', async () => {
    await loadAllItemsIntoState();
    openExportModal(null);
  });

  document.getElementById('btn-install-pwa').addEventListener('click', async () => {
    if (!state.deferredInstallPrompt) return;
    state.deferredInstallPrompt.prompt();
    const { outcome } = await state.deferredInstallPrompt.userChoice;
    if (outcome === 'accepted') {
      document.getElementById('btn-install-pwa').classList.add('hidden');
    }
    state.deferredInstallPrompt = null;
  });

  // Customer & Product Session Card events
  document.getElementById('btn-toggle-session-card').addEventListener('click', () => {
    document.getElementById('session-card').classList.toggle('collapsed');
  });
  document.getElementById('input-customer').addEventListener('input', (e) => {
    state.customer = e.target.value;
    updateSessionUI();
  });
  document.getElementById('input-product-name').addEventListener('input', (e) => {
    state.productName = e.target.value;
    updateSessionUI();
  });
  document.getElementById('btn-new-product').addEventListener('click', handleNewProduct);
  document.getElementById('btn-new-customer').addEventListener('click', handleNewCustomer);

  // Scan mode tabs
  document.querySelectorAll('.mode-tab').forEach((tab) => {
    tab.addEventListener('click', () => switchScanMode(tab.dataset.mode));
  });

  // Barcode camera controls
  document.getElementById('btn-start-barcode').addEventListener('click', () => startBarcodeCamera());
  document.getElementById('btn-stop-barcode').addEventListener('click', async () => {
    flushLastContinuousSync();
    await barcodeScanner.stop();
    updateBarcodeCameraUI(false);
  });
  document.getElementById('btn-barcode-zoom').addEventListener('click', async () => {
    const { label } = await barcodeScanner.cycleZoom();
    const zoomBtn = document.getElementById('btn-barcode-zoom');
    zoomBtn.textContent = label;
    zoomBtn.classList.toggle('active', label !== '1x');
  });
  document.getElementById('barcode-video').addEventListener('click', () => {
    barcodeScanner.refocus();
  });
  document.getElementById('btn-barcode-torch').addEventListener('click', async () => {
    const on = await barcodeScanner.toggleTorch();
    document.getElementById('btn-barcode-torch').classList.toggle('active', on);
  });
  document.getElementById('btn-barcode-switch').addEventListener('click', async () => {
    try {
      const camInfo = await barcodeScanner.switchCamera(handleBarcodeDetected);
      updateBarcodeCameraUI(true, camInfo);
    } catch (err) {
      showToast(err.message || 'Không thể đổi camera', 'error');
    }
  });
  document.getElementById('btn-continuous-snap-product').addEventListener('click', handleContinuousSnapProduct);
  document.getElementById('btn-continuous-undo').addEventListener('click', handleContinuousUndo);

  document.getElementById('quick-continuous-scan').addEventListener('change', (e) => {
    saveSettings({ continuousScan: e.target.checked });
    if (e.target.checked) {
      showToast('Đã bật Quét liên tục: quét xong tự lưu và giữ camera mở!', 'info', 2400);
    }
  });
  document.getElementById('quick-auto-snap').addEventListener('change', (e) => {
    saveSettings({ autoSnapOnBarcode: e.target.checked });
  });
  document.getElementById('btn-barcode-from-file').addEventListener('click', () => {
    document.getElementById('file-barcode-image').click();
  });
  document.getElementById('file-barcode-image').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) await handleBarcodeFromFile(file);
  });

  // OCR controls
  document.querySelectorAll('.engine-pill').forEach((pill) => {
    pill.addEventListener('click', () => {
      const engine = pill.dataset.engine;
      if (engine === 'gemini' && !state.settings.geminiApiKey?.trim()) {
        showToast('Hãy nhập Gemini API Key miễn phí trong mục Cài đặt để bật AI OCR!', 'warning', 3600);
      }
      saveSettings({ ocrEngine: engine });
    });
  });
  document.getElementById('btn-goto-gemini-settings').addEventListener('click', () => switchView('settings'));

  document.getElementById('btn-start-ocr-cam').addEventListener('click', startOcrCamera);
  document.getElementById('btn-stop-ocr-cam').addEventListener('click', () => {
    ocrCamera.stop();
    updateOcrCameraUI(false, false);
  });
  document.getElementById('btn-ocr-torch').addEventListener('click', async () => {
    const on = await ocrCamera.toggleTorch();
    document.getElementById('btn-ocr-torch').classList.toggle('active', on);
  });
  document.getElementById('btn-ocr-switch').addEventListener('click', async () => {
    try {
      const { torchSupported } = await ocrCamera.switchCamera();
      updateOcrCameraUI(true, torchSupported);
    } catch (err) {
      showToast(err.message || 'Không thể đổi camera', 'error');
    }
  });
  document.getElementById('btn-ocr-capture').addEventListener('click', handleLiveOcrCapture);
  document.getElementById('btn-ocr-snap-product').addEventListener('click', handleOcrSnapProductLive);
  document.getElementById('quick-continuous-ocr').addEventListener('change', (e) => {
    saveSettings({ continuousOcr: e.target.checked });
  });
  document.getElementById('quick-ocr-autosave').addEventListener('change', (e) => {
    saveSettings({ ocrAutoSave: e.target.checked });
  });

  document.getElementById('btn-ocr-native-cam').addEventListener('click', () => {
    document.getElementById('file-ocr-camera').click();
  });
  document.getElementById('file-ocr-camera').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) await handleOcrFileInput(file);
  });
  document.getElementById('btn-ocr-from-gallery').addEventListener('click', () => {
    document.getElementById('file-ocr-gallery').click();
  });
  document.getElementById('file-ocr-gallery').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) await handleOcrFileInput(file);
  });

  // OCR result re-run buttons
  document.getElementById('btn-close-ocr-result').addEventListener('click', () => {
    document.getElementById('ocr-result-card').classList.add('hidden');
  });
  document.getElementById('btn-ocr-rerun-full').addEventListener('click', async () => {
    if (!state.lastOcrContext?.fullBlob) return;
    state.lastOcrContext.usedFull = true;
    await executeOcr(state.lastOcrContext.fullBlob, state.settings.ocrEngine);
  });
  document.getElementById('btn-ocr-rerun-alt').addEventListener('click', async () => {
    if (!state.lastOcrContext?.fullBlob) return;
    const altEngine = state.settings.ocrEngine === 'gemini' ? 'local' : 'gemini';
    if (altEngine === 'gemini' && !state.settings.geminiApiKey?.trim()) {
      showToast('Chưa cấu hình Gemini API Key — mở mục Cài đặt để nhập key miễn phí!', 'warning', 3800);
      switchView('settings');
      return;
    }
    saveSettings({ ocrEngine: altEngine });
    state.lastOcrContext.usedFull = true;
    await executeOcr(state.lastOcrContext.fullBlob, altEngine);
  });
  document.getElementById('btn-ocr-try-barcode').addEventListener('click', async () => {
    if (!state.lastOcrContext?.fullBlob) return;
    const file = new File([state.lastOcrContext.fullBlob], 'capture.jpg', { type: 'image/jpeg' });
    try {
      const decoded = await barcodeScanner.scanFile(file);
      const val = formatSerialToken(decoded);
      if (!val) throw new Error('Empty');
      state.lastOcrAutoToken = null;
      appendScannedSerial(val, 'barcode');
      playScanFeedback(state.settings.soundEnabled);
      showToast(`Đã đọc mã vạch từ ảnh: ${val};`, 'success');
    } catch {
      showToast('Không phát hiện mã vạch trên ảnh này.', 'warning');
    }
  });

  // Item form inputs (Enter adds ";" for manual entry, also handles mobile IME newlines)
  const serialInput = document.getElementById('input-serial');
  serialInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.keyCode === 13) {
      e.preventDefault();
      insertSemicolonAtCursor(serialInput);
    }
  });
  serialInput.addEventListener('input', () => {
    if (/[\r\n]/.test(serialInput.value)) {
      const pos = serialInput.selectionStart ?? serialInput.value.length;
      const before = serialInput.value
        .slice(0, pos)
        .replace(/[ \t]*[\r\n]+/g, ';')
        .replace(/;{2,}/g, ';')
        .replace(/^;+/, '');
      const after = serialInput.value
        .slice(pos)
        .replace(/[ \t]*[\r\n]+/g, ';')
        .replace(/;{2,}/g, ';');
      let combined = `${before}${after}`.replace(/;{2,}/g, ';');
      if (state.settings.autoUppercase) combined = combined.toUpperCase();
      serialInput.value = combined;
      const nextPos = Math.min(before.length, combined.length);
      serialInput.setSelectionRange(nextPos, nextPos);
    }
    state.lastOcrAutoToken = null;
    autoResizeSerialInput();
    updateClearSerialButton();
    checkDuplicateSerialLive();
  });
  serialInput.addEventListener('blur', () => {
    if (state.settings.autoUppercase && serialInput.value) {
      serialInput.value = serialInput.value.trim().toUpperCase();
    }
  });

  document.getElementById('btn-clear-serial').addEventListener('click', () => {
    state.lastOcrAutoToken = null;
    setSerialField('', 'manual');
    serialInput.focus();
  });

  document.getElementById('btn-paste-serial').addEventListener('click', async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        let cleaned = text
          .trim()
          .replace(/[ \t]*[\r\n]+/g, ';')
          .replace(/;{2,}/g, ';');
        if (state.settings.autoUppercase) cleaned = cleaned.toUpperCase();
        state.lastOcrAutoToken = null;
        setSerialField(cleaned, 'manual');
        showToast('Đã dán số Serial', 'success', 1600);
      }
    } catch {
      showToast('Trình duyệt không cho phép đọc clipboard tự động — hãy nhấn giữ ô nhập để dán.', 'warning');
    }
  });

  document.getElementById('btn-view-duplicate').addEventListener('click', () => {
    if (state.duplicateMatchId) openDetailModal(state.duplicateMatchId);
  });

  // Draft photo attachment buttons
  document.getElementById('btn-add-serial-photo').addEventListener('click', () => {
    document.getElementById('file-photo-serial').click();
  });
  document.getElementById('file-photo-serial').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) {
      try {
        await addBlobToDraftPhotos(file, 'serial');
        showToast('Đã thêm ảnh Tem Serial', 'success', 1600);
      } catch (err) {
        showToast(err.message || 'Lỗi xử lý ảnh', 'error');
      }
    }
  });

  document.getElementById('btn-add-product-photo').addEventListener('click', () => {
    document.getElementById('file-photo-product').click();
  });
  document.getElementById('file-photo-product').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) {
      try {
        await addBlobToDraftPhotos(file, 'product');
        showToast('Đã thêm ảnh Hàng Hóa', 'success', 1600);
      } catch (err) {
        showToast(err.message || 'Lỗi xử lý ảnh', 'error');
      }
    }
  });

  document.getElementById('btn-add-gallery-photos').addEventListener('click', () => {
    document.getElementById('file-photo-gallery').click();
  });
  document.getElementById('file-photo-gallery').addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (!files.length) return;
    let added = 0;
    for (const f of files) {
      try {
        await addBlobToDraftPhotos(f, 'product');
        added++;
      } catch {
        // Skip invalid files
      }
    }
    if (added) showToast(`Đã thêm ${added} ảnh từ thư viện`, 'success', 1800);
  });

  // Form submit & reset
  document.getElementById('item-form').addEventListener('submit', handleSaveItem);
  document.getElementById('btn-reset-form').addEventListener('click', () => {
    resetForm();
    showToast('Đã làm mới biểu mẫu', 'info', 1400);
  });
  document.getElementById('btn-cancel-edit').addEventListener('click', () => {
    resetForm();
    showToast('Đã hủy chỉnh sửa', 'info', 1500);
  });

  // ==================== LIST VIEW EVENTS ====================
  const searchInput = document.getElementById('search-input');
  const clearSearchBtn = document.getElementById('btn-clear-search');
  searchInput.addEventListener('input', () => {
    state.searchQuery = searchInput.value;
    clearSearchBtn.classList.toggle('hidden', !state.searchQuery);
    refreshInventoryList();
  });
  clearSearchBtn.addEventListener('click', () => {
    searchInput.value = '';
    state.searchQuery = '';
    clearSearchBtn.classList.add('hidden');
    refreshInventoryList();
  });

  document.querySelectorAll('.filter-pill').forEach((pill) => {
    pill.addEventListener('click', () => {
      state.filter = pill.dataset.filter;
      document.querySelectorAll('.filter-pill').forEach((p) => {
        p.classList.toggle('active', p.dataset.filter === state.filter);
      });
      refreshInventoryList();
    });
  });

  document.getElementById('sort-select').addEventListener('change', (e) => {
    state.sort = e.target.value;
    refreshInventoryList();
  });

  document.getElementById('btn-toggle-select').addEventListener('click', () => toggleSelectMode());

  document.getElementById('checkbox-select-all').addEventListener('change', (e) => {
    const { list } = getFilteredSortedItems();
    if (e.target.checked) {
      list.forEach((i) => state.selectedIds.add(i.id));
    } else {
      list.forEach((i) => state.selectedIds.delete(i.id));
    }
    refreshInventoryList();
  });

  document.getElementById('btn-batch-share').addEventListener('click', () => {
    if (!state.selectedIds.size) return;
    const selectedItems = state.items.filter((i) => state.selectedIds.has(i.id));
    shareItems(selectedItems);
  });

  document.getElementById('btn-batch-export').addEventListener('click', () => {
    if (!state.selectedIds.size) return;
    openExportModal(state.selectedIds);
  });

  document.getElementById('btn-batch-delete').addEventListener('click', async () => {
    const count = state.selectedIds.size;
    if (!count) return;
    const ok = await showConfirm({
      title: `Xóa ${count} mặt hàng?`,
      message: 'Toàn bộ số Serial và ảnh của các mục đã chọn sẽ bị xóa khỏi thiết bị.',
      okText: `Xóa ${count} mục`,
    });
    if (!ok) return;
    await deleteItems(Array.from(state.selectedIds));
    state.selectedIds.clear();
    toggleSelectMode(false);
    showToast(`Đã xóa ${count} mặt hàng`, 'success');
  });

  document.getElementById('btn-list-sync-pending').addEventListener('click', () => syncAllUnsyncedItems(false));
  document.getElementById('btn-list-quick-share').addEventListener('click', () => {
    const { list } = getFilteredSortedItems();
    shareItems(list);
  });
  document.getElementById('btn-list-quick-export').addEventListener('click', () => {
    const { list } = getFilteredSortedItems();
    const isFiltered = Boolean(state.searchQuery.trim() || state.filter !== 'all');
    openExportModal(isFiltered ? list.map((i) => i.id) : null);
  });
  document.getElementById('btn-empty-start').addEventListener('click', () => switchView('scan'));

  // ==================== DETAIL MODAL EVENTS ====================
  document.getElementById('btn-detail-close').addEventListener('click', closeDetailModal);
  document.getElementById('detail-modal').addEventListener('click', (e) => {
    if (e.target.id === 'detail-modal') closeDetailModal();
  });
  document.getElementById('btn-detail-copy').addEventListener('click', async () => {
    const serial = state.detailGroup?.combinedSerial || document.getElementById('detail-serial-all').textContent;
    if (!serial || serial === '—') return;
    try {
      await copyText(serial);
      showToast(`Đã sao chép Serial tổng`, 'success', 1800);
    } catch {
      showToast('Không thể sao chép tự động', 'error');
    }
  });
  document.getElementById('btn-detail-sync').addEventListener('click', async () => {
    if (!state.detailGroup?.itemIds?.length) return;
    const hasDrive = isDriveConfigured();
    const hasTg = isTelegramConfigured();
    if (!hasDrive && !hasTg) {
      closeDetailModal();
      await switchView('settings');
      showToast('Hãy cấu hình Google Drive hoặc Telegram ở mục Cài đặt!', 'info', 3000);
      return;
    }
    showToast('Đang gửi dữ liệu & ảnh lên Cloud...', 'info', 2000);
    for (const id of state.detailGroup.itemIds) {
      enqueueSyncJob({
        itemId: id,
        forceDrive: hasDrive,
        forceTelegram: hasTg,
        manual: true,
      });
    }
  });
  document.getElementById('btn-detail-edit').addEventListener('click', () => {
    if (state.detailGroup) startEditingGroup(state.detailGroup);
  });
  document.getElementById('btn-detail-delete').addEventListener('click', async () => {
    const group = state.detailGroup;
    if (!group?.itemIds?.length) return;
    const ok = await showConfirm({
      title: 'Xóa hàng hóa này?',
      message: `Xóa "${group.productLabel}" (${group.serialTokens.length} serial) của "${group.customerLabel}" cùng toàn bộ hình ảnh đính kèm?`,
      okText: 'Xóa ngay',
    });
    if (!ok) return;
    await deleteItems(group.itemIds);
    closeDetailModal();
    await refreshInventoryList();
    showToast(`Đã xóa ${group.productLabel}`, 'success');
  });
  document.getElementById('btn-detail-share').addEventListener('click', async () => {
    if (!state.detailGroup?.items?.length) return;
    await shareItems(state.detailGroup.items, state.detailPhotos);
  });

  // ==================== LIGHTBOX EVENTS ====================
  document.getElementById('btn-lightbox-close').addEventListener('click', closeLightbox);
  document.getElementById('btn-lightbox-prev').addEventListener('click', () => {
    if (state.lightboxPhotos.length <= 1) return;
    state.lightboxIndex = (state.lightboxIndex - 1 + state.lightboxPhotos.length) % state.lightboxPhotos.length;
    renderLightboxSlide();
  });
  document.getElementById('btn-lightbox-next').addEventListener('click', () => {
    if (state.lightboxPhotos.length <= 1) return;
    state.lightboxIndex = (state.lightboxIndex + 1) % state.lightboxPhotos.length;
    renderLightboxSlide();
  });
  document.getElementById('btn-lightbox-download').addEventListener('click', () => {
    const photo = state.lightboxPhotos[state.lightboxIndex];
    if (!photo?.blob) return;
    const tag = photo.type === 'serial' ? 'tem-serial' : 'hang-hoa';
    const name = `${sanitizeFilename(state.lightboxSerial)}_${state.lightboxIndex + 1}_${tag}.jpg`;
    triggerDownload(photo.blob, name);
  });

  // ==================== EXPORT MODAL EVENTS ====================
  document.getElementById('btn-export-close').addEventListener('click', closeExportModal);
  document.getElementById('export-modal').addEventListener('click', (e) => {
    if (e.target.id === 'export-modal') closeExportModal();
  });
  document.querySelectorAll('[data-modal-export]').forEach((btn) => {
    btn.addEventListener('click', () => runExportAction(btn.dataset.modalExport, state.exportSubsetIds));
  });

  // ==================== SETTINGS: GOOGLE DRIVE ====================
  document.getElementById('btn-save-drive').addEventListener('click', () => {
    const url = document.getElementById('input-drive-url').value.trim();
    const folder = document.getElementById('input-drive-folder').value.trim() || 'QuetSerial_XuatKho';
    if (!url) {
      showToast('Vui lòng dán URL Google Apps Script Web App trước khi lưu', 'warning');
      return;
    }
    saveSettings({
      driveWebAppUrl: url,
      driveRootFolder: folder,
      driveGroupByOrder: document.getElementById('pref-drive-group-order').checked,
      driveAutoSync: document.getElementById('pref-drive-auto').checked,
    });
    showToast('Đã lưu cấu hình Google Drive!', 'success');
  });

  document.getElementById('pref-drive-group-order').addEventListener('change', (e) => {
    saveSettings({ driveGroupByOrder: e.target.checked });
  });
  document.getElementById('pref-drive-auto').addEventListener('change', (e) => {
    saveSettings({ driveAutoSync: e.target.checked });
  });

  document.getElementById('btn-test-drive').addEventListener('click', async () => {
    const url = document.getElementById('input-drive-url').value.trim();
    const folder = document.getElementById('input-drive-folder').value.trim() || 'QuetSerial_XuatKho';
    const btn = document.getElementById('btn-test-drive');
    btn.disabled = true;
    btn.textContent = 'Đang kiểm tra...';
    try {
      const res = await testDriveConnection({ webAppUrl: url, rootFolderName: folder });
      saveSettings({ driveWebAppUrl: url, driveRootFolder: folder });
      showToast(res.message || 'Kết nối Google Drive thành công!', 'success', 3400);
    } catch (err) {
      showToast(err.message || 'Kiểm tra Google Drive thất bại', 'error', 4800);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Kiểm tra';
    }
  });

  document.getElementById('btn-clear-drive').addEventListener('click', () => {
    document.getElementById('input-drive-url').value = '';
    saveSettings({ driveWebAppUrl: '', driveAutoSync: false });
    showToast('Đã xóa cấu hình Google Drive', 'info');
  });

  document.getElementById('btn-copy-apps-script').addEventListener('click', async () => {
    try {
      await copyText(GOOGLE_APPS_SCRIPT_CODE);
      showToast('Đã sao chép mã Google Apps Script! Hãy dán vào script.google.com', 'success', 3500);
    } catch {
      showToast('Không thể sao chép tự động — hãy mở file google-apps-script/Code.gs', 'warning');
    }
  });

  // ==================== SETTINGS: TELEGRAM ====================
  document.getElementById('btn-toggle-tg-vis').addEventListener('click', () => {
    const input = document.getElementById('input-tg-token');
    input.type = input.type === 'password' ? 'text' : 'password';
  });

  document.getElementById('btn-detect-tg-chat').addEventListener('click', async () => {
    const token = document.getElementById('input-tg-token').value.trim();
    const btn = document.getElementById('btn-detect-tg-chat');
    const container = document.getElementById('tg-detected-chats');
    btn.disabled = true;
    btn.textContent = 'Đang tìm...';
    try {
      const chats = await detectTelegramChats(token);
      container.innerHTML = '';
      if (!chats.length) {
        container.classList.add('hidden');
        showToast('Chưa thấy tin nhắn nào gửi tới bot! Hãy mở Telegram nhắn 1 tin cho bot hoặc vào nhóm có bot rồi bấm lại.', 'warning', 4800);
        return;
      }
      chats.forEach((c) => {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'serial-chip best';
        chip.innerHTML = `<span class="chip-label">${escapeHtml(c.type)}</span><span>${escapeHtml(c.title)} (${escapeHtml(c.id)})</span>`;
        chip.addEventListener('click', () => {
          document.getElementById('input-tg-chat-id').value = c.id;
          if (c.threadId) document.getElementById('input-tg-thread-id').value = c.threadId;
          showToast(`Đã chọn Chat ID: ${c.id}`, 'success', 1800);
        });
        container.appendChild(chip);
      });
      container.classList.remove('hidden');
      showToast(`Tìm thấy ${chats.length} nhóm/cuộc trò chuyện — chạm để chọn!`, 'success', 2600);
    } catch (err) {
      showToast(err.message || 'Không thể tìm Chat ID', 'error', 4200);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Tự tìm Chat ID gần nhất';
    }
  });

  document.getElementById('btn-save-tg').addEventListener('click', () => {
    const botToken = document.getElementById('input-tg-token').value.trim();
    const chatId = document.getElementById('input-tg-chat-id').value.trim();
    const threadId = document.getElementById('input-tg-thread-id').value.trim();
    if (!botToken || !chatId) {
      showToast('Vui lòng nhập đầy đủ Bot Token và Chat ID', 'warning');
      return;
    }
    saveSettings({
      telegramBotToken: botToken,
      telegramChatId: chatId,
      telegramThreadId: threadId,
      telegramAutoSync: document.getElementById('pref-tg-auto').checked,
    });
    showToast('Đã lưu cấu hình Telegram!', 'success');
  });

  document.getElementById('pref-tg-auto').addEventListener('change', (e) => {
    saveSettings({ telegramAutoSync: e.target.checked });
  });

  document.getElementById('btn-test-tg').addEventListener('click', async () => {
    const botToken = document.getElementById('input-tg-token').value.trim();
    const chatId = document.getElementById('input-tg-chat-id').value.trim();
    const threadId = document.getElementById('input-tg-thread-id').value.trim();
    const btn = document.getElementById('btn-test-tg');
    btn.disabled = true;
    btn.textContent = 'Đang gửi...';
    try {
      await testTelegramConnection({ botToken, chatId, threadId });
      saveSettings({ telegramBotToken: botToken, telegramChatId: chatId, telegramThreadId: threadId });
      showToast('Đã gửi tin nhắn kiểm tra tới Telegram thành công!', 'success', 3200);
    } catch (err) {
      showToast(err.message || 'Gửi thử Telegram thất bại', 'error', 4500);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Gửi thử';
    }
  });

  document.getElementById('btn-clear-tg').addEventListener('click', () => {
    document.getElementById('input-tg-token').value = '';
    document.getElementById('input-tg-chat-id').value = '';
    document.getElementById('input-tg-thread-id').value = '';
    document.getElementById('tg-detected-chats').classList.add('hidden');
    saveSettings({
      telegramBotToken: '',
      telegramChatId: '',
      telegramThreadId: '',
      telegramAutoSync: false,
    });
    showToast('Đã xóa cấu hình Telegram', 'info');
  });

  document.getElementById('btn-sync-all-pending').addEventListener('click', () => syncAllUnsyncedItems(true));

  // ==================== SETTINGS: GEMINI AI ====================
  document.getElementById('btn-toggle-key-vis').addEventListener('click', () => {
    const input = document.getElementById('input-gemini-key');
    input.type = input.type === 'password' ? 'text' : 'password';
  });

  document.getElementById('btn-save-gemini').addEventListener('click', () => {
    const key = document.getElementById('input-gemini-key').value.trim();
    const model = document.getElementById('select-gemini-model').value;
    if (!key) {
      showToast('Vui lòng dán Gemini API Key vào ô trước khi lưu', 'warning');
      return;
    }
    saveSettings({ geminiApiKey: key, geminiModel: model, ocrEngine: 'gemini' });
    showToast('Đã lưu Gemini API Key & kích hoạt AI OCR!', 'success');
  });

  document.getElementById('select-gemini-model').addEventListener('change', (e) => {
    saveSettings({ geminiModel: e.target.value });
  });

  document.getElementById('btn-test-gemini').addEventListener('click', async () => {
    const key = document.getElementById('input-gemini-key').value.trim();
    const model = document.getElementById('select-gemini-model').value;
    const btn = document.getElementById('btn-test-gemini');
    btn.disabled = true;
    btn.textContent = 'Đang kiểm tra...';
    try {
      await testGeminiConnection(key, model);
      saveSettings({ geminiApiKey: key, geminiModel: model, ocrEngine: 'gemini' });
      showToast(`Kết nối thành công với ${model}!`, 'success');
    } catch (err) {
      showToast(err.message || 'Kiểm tra kết nối thất bại', 'error', 4500);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Kiểm tra';
    }
  });

  document.getElementById('btn-clear-gemini').addEventListener('click', () => {
    document.getElementById('input-gemini-key').value = '';
    saveSettings({ geminiApiKey: '', ocrEngine: 'local' });
    showToast('Đã xóa Gemini API Key', 'info');
  });

  // Export buttons in Settings
  document.querySelectorAll('[data-export]').forEach((btn) => {
    btn.addEventListener('click', () => runExportAction(btn.dataset.export, null));
  });

  // Import JSON backup
  document.getElementById('btn-import-json').addEventListener('click', () => {
    document.getElementById('file-import-json').click();
  });
  document.getElementById('file-import-json').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      showToast('Đang khôi phục dữ liệu từ file sao lưu...', 'info', 2500);
      const count = await importJsonBackup(file);
      await loadAllItemsIntoState();
      await refreshStorageStats();
      showToast(`Đã khôi phục thành công ${count} mặt hàng!`, 'success', 3500);
    } catch (err) {
      showToast(err.message || 'Khôi phục thất bại', 'error', 4200);
    }
  });

  // Preferences toggles
  document.getElementById('pref-continuous-scan').addEventListener('change', (e) => {
    saveSettings({ continuousScan: e.target.checked });
  });
  document.getElementById('pref-watermark').addEventListener('change', (e) => {
    saveSettings({ watermarkEnabled: e.target.checked });
  });
  document.getElementById('pref-auto-snap').addEventListener('change', (e) => {
    saveSettings({ autoSnapOnBarcode: e.target.checked });
  });
  document.getElementById('pref-sound').addEventListener('change', (e) => {
    saveSettings({ soundEnabled: e.target.checked });
  });
  document.getElementById('pref-uppercase').addEventListener('change', (e) => {
    saveSettings({ autoUppercase: e.target.checked });
  });
  document.getElementById('pref-dark-mode').addEventListener('change', (e) => {
    saveSettings({ darkMode: e.target.checked });
  });
  document.getElementById('pref-image-quality').addEventListener('change', (e) => {
    saveSettings({ imageQuality: Number(e.target.value) || 1600 });
  });

  // Clear all data
  document.getElementById('btn-clear-all-data').addEventListener('click', async () => {
    const ok = await showConfirm({
      title: 'Xóa toàn bộ dữ liệu?',
      message: 'Hành động này sẽ xóa VĨNH VIỄN tất cả số Serial và hình ảnh đã lưu trên thiết bị này. Hãy sao lưu trước nếu cần!',
      okText: 'Xóa tất cả',
    });
    if (!ok) return;
    await clearAllData();
    resetForm({ clearProduct: true, clearCustomer: true });
    await loadAllItemsIntoState();
    await refreshStorageStats();
    showToast('Đã xóa toàn bộ dữ liệu trên thiết bị', 'info');
  });

  // Auto-retry pending Cloud sync when connection returns
  window.addEventListener('online', () => {
    const unsynced = state.items.filter(itemNeedsSync);
    if (unsynced.length && (isDriveConfigured() || isTelegramConfigured())) {
      showToast(`Đã có mạng trở lại — tự đồng bộ ${unsynced.length} mục...`, 'info', 2500);
      syncAllUnsyncedItems(false);
    }
  });

  // Pause camera if app goes to background
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopAllCameras();
    }
  });

  // Keyboard Escape closes modals
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!document.getElementById('lightbox-modal').classList.contains('hidden')) {
      closeLightbox();
    } else if (!document.getElementById('export-modal').classList.contains('hidden')) {
      closeExportModal();
    } else if (!document.getElementById('detail-modal').classList.contains('hidden')) {
      closeDetailModal();
    }
  });
}

// ==================== PWA & INITIALIZATION ====================
function setupPwa() {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.deferredInstallPrompt = e;
    document.getElementById('btn-install-pwa').classList.remove('hidden');
  });

  window.addEventListener('appinstalled', () => {
    state.deferredInstallPrompt = null;
    document.getElementById('btn-install-pwa').classList.add('hidden');
    showToast('Đã cài đặt Quét Serial lên màn hình chính!', 'success');
  });

  if ('serviceWorker' in navigator && window.isSecureContext) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {
        // Ignore SW registration failure
      });
    });
  }
}

async function init() {
  ocrCamera = new OcrCameraController(document.getElementById('ocr-video'));

  if (!window.isSecureContext) {
    document.getElementById('insecure-banner').classList.remove('hidden');
  }

  applySettingsToUI();
  bindEvents();
  setupPwa();

  // Pre-warm native/WASM barcode engine in background for instant scanning
  preloadBarcodeEngine();

  try {
    await loadAllItemsIntoState();
  } catch (err) {
    showToast(err.message || 'Lỗi khởi tạo bộ nhớ cục bộ', 'error', 5000);
  }
}

init();

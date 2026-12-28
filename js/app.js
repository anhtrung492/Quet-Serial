/**
 * SerialSnap — Main Application Controller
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
  findItemsBySerial,
  getAllItems,
  getItemById,
  getPhotoById,
  getPhotosByItemId,
  getStorageStats,
  normalizeSerial,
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
import { captureVideoFrame, processPhotoBlob } from './image-utils.js';
import { runLocalOcr } from './ocr.js';
import { BarcodeScannerController, OcrCameraController, evaluateBarcodeFilter } from './scanner.js';
import {
  copyText,
  escapeHtml,
  formatBytes,
  formatDateTime,
  methodLabel,
  playOrderCompleteFeedback,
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
  geminiModel: 'gemini-flash-latest',
  ocrEngine: 'local', // 'local' | 'gemini'

  // Scanner & photo preferences
  narrowLaser: true,
  aimConfirm: false,
  continuousScan: false,
  continuousOcr: false,
  ocrAutoSave: false,
  autoSnapOnBarcode: true,
  watermarkEnabled: false,
  keepOrderOnSave: true,
  soundEnabled: true,
  autoUppercase: true,
  darkMode: false,
  imageQuality: 1600,

  // Smart multi-barcode filter rules
  filter1dOnly: false,
  filterIgnoreHyphen: false,
  filterPrefixInclude: '',
  filterPrefixExclude: '',
  filterMinLength: 0,

  // Google Drive (Apps Script) sync
  driveWebAppUrl: '',
  driveRootFolder: 'SerialSnap_XuatKho',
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
  scanTarget: 'serial', // 'serial' | 'order'

  // Active Warehouse Order Session
  orderCode: '',
  customer: '',
  orderTarget: 0,
  defaultProductName: '',

  // Continuous scan & Aim-Confirm tracking
  lastContinuousItem: null, // { id, serial, syncTimer }
  aimCurrentCode: '',
  aimSeenCodes: [], // up to 4 most recent distinct barcodes seen on current label
  filterNoticeTimer: null,

  // Form / Draft state
  editingItemId: null,
  editingCreatedAt: null,
  editingSyncStatus: null,
  currentScanMethod: 'manual',
  draftPhotos: [],
  duplicateMatchId: null,

  // OCR session context
  lastOcrContext: null,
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
  detailItemId: null,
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

  setChecked('quick-narrow-laser', s.narrowLaser);
  setChecked('quick-aim-confirm', s.aimConfirm);
  setChecked('quick-continuous-scan', s.continuousScan);
  setChecked('pref-continuous-scan', s.continuousScan);
  setChecked('quick-auto-snap', s.autoSnapOnBarcode);
  setChecked('pref-auto-snap', s.autoSnapOnBarcode);
  setChecked('quick-continuous-ocr', s.continuousOcr);
  setChecked('quick-ocr-autosave', s.ocrAutoSave);
  setChecked('pref-keep-order', s.keepOrderOnSave);
  setChecked('pref-watermark', s.watermarkEnabled);
  setChecked('pref-sound', s.soundEnabled);
  setChecked('pref-uppercase', s.autoUppercase);
  setChecked('pref-dark-mode', s.darkMode);

  // Barcode filter controls sync
  setChecked('filter-1d-only', s.filter1dOnly);
  setChecked('filter-ignore-hyphen', s.filterIgnoreHyphen);
  setValIfUnfocused('filter-prefix-include', s.filterPrefixInclude || '');
  setValIfUnfocused('filter-prefix-exclude', s.filterPrefixExclude || '');
  setValIfUnfocused('filter-min-length', s.filterMinLength ? String(s.filterMinLength) : '');
  updateBarcodeFilterBadge();

  const prefQuality = document.getElementById('pref-image-quality');
  if (prefQuality) prefQuality.value = String(s.imageQuality || 1600);

  // Laser line, Aim-Confirm HUD & Continuous HUD visibility when barcode camera is live
  updateBarcodeOverlaysVisibility();

  // Gemini status
  const hasGemini = Boolean(s.geminiApiKey && s.geminiApiKey.trim());
  setValIfUnfocused('input-gemini-key', s.geminiApiKey || '');
  const modelSelect = document.getElementById('select-gemini-model');
  if (modelSelect) {
    const savedModel = s.geminiModel || 'gemini-flash-latest';
    if (!Array.from(modelSelect.options).some((opt) => opt.value === savedModel)) {
      const opt = document.createElement('option');
      opt.value = savedModel;
      opt.textContent = savedModel;
      modelSelect.appendChild(opt);
    }
    modelSelect.value = savedModel;
  }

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
  setValIfUnfocused('input-drive-folder', s.driveRootFolder || 'SerialSnap_XuatKho');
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
function buildWatermarkText(serialOverride = '') {
  if (!state.settings.watermarkEnabled) return '';
  const order = state.orderCode.trim();
  const serial = (serialOverride || document.getElementById('input-serial')?.value || '').trim();
  const time = formatDateTime(Date.now());
  return [order ? `Đơn: ${order}` : '', serial ? `SN: ${serial}` : '', time].filter(Boolean).join(' | ');
}

// ==================== ORDER SESSION ====================
function getOrderItemCount(orderCode) {
  const norm = String(orderCode || '').trim().toUpperCase();
  if (!norm) return 0;
  return state.items.filter((i) => String(i.orderCode || '').trim().toUpperCase() === norm).length;
}

function updateOrderSessionUI() {
  const order = state.orderCode.trim();
  const customer = state.customer.trim();
  const target = Number(state.orderTarget) || 0;
  const count = getOrderItemCount(order);

  const summaryEl = document.getElementById('order-active-summary');
  const pillEl = document.getElementById('order-progress-pill');

  if (!order && !customer) {
    summaryEl.textContent = 'Chưa chọn mã đơn (tùy chọn)';
    pillEl.classList.add('hidden');
  } else {
    summaryEl.textContent = [order || 'Đơn chưa có mã', customer].filter(Boolean).join(' • ');
    if (order) {
      pillEl.textContent = target > 0 ? `${count} / ${target}` : `${count} món`;
      pillEl.classList.toggle('complete', target > 0 && count >= target);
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
  if (state.scanTarget === 'order') {
    liveText.textContent = 'Đưa MÃ ĐƠN HÀNG vào khung...';
    return;
  }
  const order = state.orderCode.trim();
  if (order) {
    const count = getOrderItemCount(order);
    const target = Number(state.orderTarget) || 0;
    const prog = target > 0 ? `${count}/${target}` : `${count}`;
    liveText.textContent = `Đơn ${order} (${prog})`;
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
  state.scanTarget = 'serial';
  updateBarcodeCameraUI(false, false);

  if (ocrCamera && ocrCamera.isRunning) {
    ocrCamera.stop();
  }
  updateOcrCameraUI(false, false);
}

function updateBarcodeCameraUI(running, torchSupported = false, zoomSupported = false) {
  document.getElementById('barcode-idle').classList.toggle('hidden', running);
  document.getElementById('barcode-hud').classList.toggle('hidden', !running);
  const torchBtn = document.getElementById('btn-barcode-torch');
  torchBtn.classList.toggle('hidden', !torchSupported);
  torchBtn.classList.toggle('active', barcodeScanner.torchOn);

  const zoomBtn = document.getElementById('btn-barcode-zoom');
  zoomBtn.classList.toggle('hidden', !(running && zoomSupported));
  updateZoomButtonLabel(barcodeScanner.zoomLevel);

  updateBarcodeOverlaysVisibility();
  updateBarcodeLiveBadgeText();
}

function updateZoomButtonLabel(level = 1) {
  const zoomBtn = document.getElementById('btn-barcode-zoom');
  if (!zoomBtn) return;
  const rounded = Math.round(level * 10) / 10;
  zoomBtn.textContent = `${rounded}x`;
  zoomBtn.classList.toggle('zoomed', rounded > 1.05);
}

function updateBarcodeOverlaysVisibility() {
  const running = barcodeScanner.isRunning;
  const isSerialTarget = state.scanTarget === 'serial';
  const showLaser = running && state.settings.narrowLaser && isSerialTarget;
  const showAim = running && state.settings.aimConfirm && isSerialTarget;
  const showCont = running && state.settings.continuousScan && isSerialTarget && !showAim;

  document.getElementById('barcode-laser-line')?.classList.toggle('hidden', !showLaser);
  document.getElementById('aim-confirm-bar')?.classList.toggle('hidden', !showAim);
  document.getElementById('continuous-hud-bar')?.classList.toggle('hidden', !showCont);
}

function getBarcodeFilterConfig() {
  return {
    serial1dOnly: state.settings.filter1dOnly,
    ignoreHyphen: state.settings.filterIgnoreHyphen,
    prefixInclude: state.settings.filterPrefixInclude,
    prefixExclude: state.settings.filterPrefixExclude,
    minLength: Number(state.settings.filterMinLength) || 0,
  };
}

function updateBarcodeFilterBadge() {
  const f = getBarcodeFilterConfig();
  const tags = [];
  if (f.serial1dOnly) tags.push('Chỉ 1D');
  if (f.ignoreHyphen) tags.push('Bỏ (-)');
  if (f.prefixInclude?.trim()) tags.push(`Đầu: ${f.prefixInclude.trim()}`);
  if (f.prefixExclude?.trim()) tags.push(`Trừ: ${f.prefixExclude.trim()}`);
  if (f.minLength > 0) tags.push(`≥${f.minLength} ký tự`);

  const card = document.getElementById('barcode-filter-card');
  const badge = document.getElementById('filter-active-badge');
  if (!card || !badge) return;

  const hasRules = tags.length > 0;
  card.classList.toggle('has-rules', hasRules);
  badge.textContent = hasRules ? tags.join(' • ') : 'Tắt';
}

function showBarcodeFilterNotice(text) {
  const el = document.getElementById('barcode-filter-notice');
  if (!el) return;
  el.textContent = text;
  el.classList.remove('hidden');
  clearTimeout(state.filterNoticeTimer);
  state.filterNoticeTimer = setTimeout(() => {
    el.classList.add('hidden');
  }, 1900);
}

function resetAimConfirmState() {
  state.aimCurrentCode = '';
  state.aimSeenCodes = [];
  renderAimConfirmHud();
}

function renderAimConfirmHud() {
  const codeEl = document.getElementById('aim-current-code');
  const pickBtn = document.getElementById('btn-aim-confirm-pick');
  const chipsEl = document.getElementById('aim-seen-chips');
  if (!codeEl || !pickBtn || !chipsEl) return;

  if (state.aimCurrentCode) {
    codeEl.textContent = state.aimCurrentCode;
    pickBtn.disabled = false;
  } else {
    codeEl.textContent = 'Đưa tia ngắm vào mã cần lấy...';
    pickBtn.disabled = true;
  }

  chipsEl.innerHTML = '';
  if (state.aimSeenCodes.length > 1) {
    chipsEl.classList.remove('hidden');
    for (const code of state.aimSeenCodes) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `aim-chip${code === state.aimCurrentCode ? ' active' : ''}`;
      btn.textContent = code;
      btn.addEventListener('click', () => commitScannedSerial(code));
      chipsEl.appendChild(btn);
    }
  } else {
    chipsEl.classList.add('hidden');
  }
}

function getBarcodeScannerOptions() {
  if (state.scanTarget === 'order') {
    return { narrowLaser: false, serial1dOnly: false, debounceMs: 1200 };
  }
  return {
    narrowLaser: Boolean(state.settings.narrowLaser),
    serial1dOnly: Boolean(state.settings.filter1dOnly),
    debounceMs: state.settings.aimConfirm ? 450 : 1800,
  };
}

async function restartBarcodeCameraIfRunning() {
  if (!barcodeScanner.isRunning) return;
  const target = state.scanTarget;
  await startBarcodeCamera(target);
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

async function handleBarcodeDetected(decodedText, decodedResult = null) {
  let value = String(decodedText || '').trim();
  if (!value) return;
  if (state.settings.autoUppercase) value = value.toUpperCase();

  // Case 1: Scanning into Order Code field (no serial filter applied)
  if (state.scanTarget === 'order') {
    playScanFeedback(state.settings.soundEnabled);
    state.orderCode = value;
    document.getElementById('input-order-code').value = value;
    state.scanTarget = 'serial';
    updateOrderSessionUI();

    if (state.settings.continuousScan) {
      await startBarcodeCamera('serial');
      updateContinuousHud(`Đã nhận đơn ${value} — quét Serial hàng hóa`, false);
      showToast(`Đã nhận Mã đơn: ${value}. Tiếp tục quét Serial!`, 'success');
    } else {
      await barcodeScanner.stop();
      updateBarcodeCameraUI(false, false, false);
      showToast(`Đã nhận Mã đơn hàng: ${value}`, 'success');
    }
    return;
  }

  // Apply smart multi-barcode filter rules
  const formatName = decodedResult?.result?.format?.formatName || '';
  const check = evaluateBarcodeFilter(value, formatName, getBarcodeFilterConfig());
  if (!check.allowed) {
    showBarcodeFilterNotice(`Bỏ qua: ${value} (${check.reason})`);
    return;
  }

  // Case 2: Aim & Confirm mode (preview aimed code + chips of seen codes; user taps to pick!)
  if (state.settings.aimConfirm) {
    state.aimCurrentCode = value;
    state.aimSeenCodes = [value, ...state.aimSeenCodes.filter((c) => c !== value)].slice(0, 4);
    renderAimConfirmHud();
    return;
  }

  await commitScannedSerial(value);
}

async function commitScannedSerial(value) {
  if (!value) return;
  resetAimConfirmState();

  // Continuous Scan Mode (Auto-save & keep camera open!)
  if (state.settings.continuousScan) {
    const existingMatches = await findItemsBySerial(value);
    const activeOrderNorm = state.orderCode.trim().toUpperCase();
    const sameOrderDup = activeOrderNorm
      ? existingMatches.find((m) => String(m.orderCode || '').trim().toUpperCase() === activeOrderNorm)
      : existingMatches.find((m) => Date.now() - (m.createdAt || 0) < 60 * 60 * 1000);

    if (sameOrderDup) {
      playWarningFeedback(state.settings.soundEnabled);
      updateContinuousHud(`⚠️ Trùng Serial: ${value}`, Boolean(state.lastContinuousItem));
      showToast(`Serial "${value}" đã quét rồi — bỏ qua để tránh trùng!`, 'warning', 2600);
      return;
    }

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
            buildWatermarkText(value)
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
    const productName =
      document.getElementById('input-product-name').value.trim() || state.defaultProductName.trim();
    const model = document.getElementById('input-model').value.trim();
    const notes = document.getElementById('input-notes').value.trim();

    const saved = await saveItemWithPhotos(
      {
        serial: value,
        orderCode: state.orderCode.trim(),
        customer: state.customer.trim(),
        productName,
        model,
        notes,
        scanMethod: 'barcode',
        syncStatus,
      },
      photosDraft
    );

    await loadAllItemsIntoState();
    state.lastContinuousItem = { id: saved.item.id, serial: value, syncTimer: null };
    scheduleContinuousSync(saved.item.id);

    const orderCount = getOrderItemCount(state.orderCode);
    const target = Number(state.orderTarget) || 0;
    const countText = state.orderCode.trim()
      ? target > 0
        ? `(${orderCount}/${target})`
        : `(#${orderCount})`
      : '';

    updateContinuousHud(`✓ Đã lưu ${countText}: ${value}`, true);
    updateOrderSessionUI();

    if (target > 0 && state.orderCode.trim() && orderCount === target) {
      playOrderCompleteFeedback(state.settings.soundEnabled);
      showToast(`Đủ số lượng đơn ${state.orderCode.trim()} (${orderCount}/${target})!`, 'success', 4000);
    } else {
      showToast(`Đã lưu tự động: ${value}`, 'success', 1700);
    }
    return;
  }

  // Standard Single-Scan Mode
  playScanFeedback(state.settings.soundEnabled);
  if (state.settings.autoSnapOnBarcode) {
    const videoEl = barcodeScanner.getVideoElement();
    if (videoEl && videoEl.videoWidth > 0) {
      try {
        const { fullBlob } = await captureVideoFrame(videoEl, null, state.settings.imageQuality);
        await addBlobToDraftPhotos(fullBlob, 'serial', { replaceAutoSnap: true, serialHint: value });
      } catch {
        // Ignore frame capture errors
      }
    }
  }

  await barcodeScanner.stop();
  updateBarcodeCameraUI(false, false, false);

  setSerialField(value, 'barcode');
  if (!document.getElementById('input-product-name').value.trim() && state.defaultProductName.trim()) {
    document.getElementById('input-product-name').value = state.defaultProductName.trim();
  }
  showToast(`Đã quét mã: ${value}`, 'success');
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
      buildWatermarkText(last.serial)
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
  updateOrderSessionUI();
  updateContinuousHud(`Đã hoàn tác mã ${last.serial} — tiếp tục quét`, false);
  showToast(`Đã xóa mã vừa quét: ${last.serial}`, 'info', 2000);
}

async function startBarcodeCamera(target = 'serial') {
  await stopAllCameras();
  state.scanTarget = target;
  resetAimConfirmState();
  const btn = document.getElementById('btn-start-barcode');
  btn.disabled = true;
  try {
    const { torchSupported, zoomSupported } = await barcodeScanner.start(
      handleBarcodeDetected,
      getBarcodeScannerOptions()
    );
    updateBarcodeCameraUI(true, torchSupported, zoomSupported);
    if (state.settings.continuousScan && target === 'serial') {
      updateContinuousHud('Sẵn sàng quét liên tục — đưa mã vào khung', false);
    }
  } catch (err) {
    state.scanTarget = 'serial';
    updateBarcodeCameraUI(false, false, false);
    showToast(err.message || 'Không thể mở camera quét mã', 'error', 4200);
  } finally {
    btn.disabled = false;
  }
}

async function handleBarcodeFromFile(file) {
  if (!file) return;
  try {
    const decoded = await barcodeScanner.scanFile(file);
    let value = String(decoded || '').trim();
    if (state.settings.autoUppercase) value = value.toUpperCase();

    playScanFeedback(state.settings.soundEnabled);
    await addBlobToDraftPhotos(file, 'serial', { serialHint: value });
    setSerialField(value, 'barcode');
    showToast(`Đã đọc mã từ ảnh: ${value}`, 'success');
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
      if (result.modelUsed && result.modelUsed !== state.settings.geminiModel) {
        saveSettings({ geminiModel: result.modelUsed });
      }
    } else {
      result = await runLocalOcr(imageBlob, (msg, pct) => setOcrProgress(true, msg, pct));
    }

    renderOcrResult(result, imageBlob);

    const nameInput = document.getElementById('input-product-name');
    if (result.productName && !nameInput.value.trim()) {
      nameInput.value = result.productName;
    } else if (!nameInput.value.trim() && state.defaultProductName.trim()) {
      nameInput.value = state.defaultProductName.trim();
    }
    const modelInput = document.getElementById('input-model');
    if (result.model && !modelInput.value.trim()) {
      modelInput.value = result.model;
    }

    if (result.serial) {
      let serialVal = result.serial;
      if (state.settings.autoUppercase) serialVal = serialVal.toUpperCase();
      setSerialField(serialVal, engine === 'gemini' ? 'ocr-gemini' : 'ocr-local');
      playScanFeedback(state.settings.soundEnabled);

      if (allowAutoSave && !state.editingItemId) {
        await saveCurrentDraftForm();
      } else {
        showToast(`Đã nhận diện Serial: ${serialVal}`, 'success');
      }
    } else {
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
        let val = cand.value;
        if (state.settings.autoUppercase) val = val.toUpperCase();
        setSerialField(val, isAi ? 'ocr-gemini' : 'ocr-local');
        playScanFeedback(state.settings.soundEnabled);
        showToast(`Đã chọn: ${val}`, 'success', 1800);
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
            rootFolderName: state.settings.driveRootFolder || 'SerialSnap_XuatKho',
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
  if (state.detailItemId) {
    await refreshDetailSyncUI(state.detailItemId);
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
function setSerialField(value, method = null) {
  const input = document.getElementById('input-serial');
  input.value = value;
  if (method) {
    state.currentScanMethod = method;
    updateMethodPill();
  }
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
      const matches = await findItemsBySerial(val, state.editingItemId);
      if (matches.length > 0) {
        state.duplicateMatchId = matches[0].id;
        document.getElementById('duplicate-alert-msg').textContent =
          matches.length === 1
            ? `Số Serial này đã tồn tại (${matches[0].orderCode ? `Đơn ${matches[0].orderCode} • ` : ''}${formatDateTime(matches[0].createdAt)})`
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

async function addBlobToDraftPhotos(fileOrBlob, type = 'product', { replaceAutoSnap = false, serialHint = '' } = {}) {
  const processed = await processPhotoBlob(
    fileOrBlob,
    state.settings.imageQuality || 1600,
    0.84,
    buildWatermarkText(serialHint)
  );
  const photoEntry = {
    type,
    blob: processed.blob,
    thumbBlob: processed.thumbBlob,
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

function resetForm({ clearOrder = false } = {}) {
  state.editingItemId = null;
  state.editingCreatedAt = null;
  state.editingSyncStatus = null;
  state.currentScanMethod = 'manual';
  state.draftPhotos = [];
  state.duplicateMatchId = null;
  state.lastOcrContext = null;

  document.getElementById('item-form').reset();
  if (!clearOrder && state.settings.keepOrderOnSave && state.defaultProductName.trim()) {
    document.getElementById('input-product-name').value = state.defaultProductName.trim();
  }
  if (clearOrder) {
    state.orderCode = '';
    state.customer = '';
    state.orderTarget = 0;
    state.defaultProductName = '';
    document.getElementById('input-order-code').value = '';
    document.getElementById('input-customer').value = '';
    document.getElementById('input-order-target').value = '';
    document.getElementById('input-default-product').value = '';
    updateOrderSessionUI();
  }

  document.getElementById('edit-mode-banner').classList.add('hidden');
  document.getElementById('duplicate-alert').classList.add('hidden');
  document.getElementById('ocr-result-card').classList.add('hidden');
  document.getElementById('btn-save-label').textContent = 'Lưu hàng hóa';

  updateMethodPill();
  updateClearSerialButton();
  renderDraftPhotos();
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
    const isEditing = Boolean(state.editingItemId);
    const productName =
      document.getElementById('input-product-name').value.trim() || state.defaultProductName.trim();

    const itemData = {
      id: state.editingItemId || undefined,
      createdAt: state.editingCreatedAt || undefined,
      syncStatus: isEditing ? state.editingSyncStatus : buildInitialSyncStatus(),
      serial,
      orderCode: state.orderCode.trim(),
      customer: state.customer.trim(),
      productName,
      model: document.getElementById('input-model').value.trim(),
      notes: document.getElementById('input-notes').value.trim(),
      scanMethod: state.currentScanMethod || 'manual',
    };

    const saved = await saveItemWithPhotos(itemData, state.draftPhotos);
    await loadAllItemsIntoState();

    const shouldClearOrder = !state.settings.keepOrderOnSave;
    resetForm({ clearOrder: shouldClearOrder });
    updateOrderSessionUI();

    // Auto-sync to Google Drive / Telegram in background if enabled
    if (!isEditing) {
      enqueueAutoSyncIfEnabled(saved.item.id);
    }

    const target = Number(state.orderTarget) || 0;
    const orderCount = getOrderItemCount(state.orderCode);
    if (!isEditing && target > 0 && state.orderCode.trim() && orderCount === target) {
      playOrderCompleteFeedback(state.settings.soundEnabled);
      showToast(`Hoàn tất đủ ${orderCount}/${target} món cho đơn ${state.orderCode.trim()}!`, 'success', 3800);
    } else {
      showToast(
        isEditing ? `Đã cập nhật Serial: ${serial}` : `Đã lưu thành công: ${serial}`,
        'success'
      );
    }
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

async function startEditingItem(itemId) {
  const item = await getItemById(itemId);
  if (!item) return;
  const photos = await getPhotosByItemId(itemId);

  closeDetailModal();
  await switchView('scan');
  await switchScanMode('manual');

  state.editingItemId = item.id;
  state.editingCreatedAt = item.createdAt;
  state.editingSyncStatus = item.syncStatus || null;
  state.currentScanMethod = item.scanMethod || 'manual';
  state.draftPhotos = photos.map((p) => ({ ...p }));

  state.orderCode = item.orderCode || '';
  state.customer = item.customer || '';
  document.getElementById('input-order-code').value = state.orderCode;
  document.getElementById('input-customer').value = state.customer;
  updateOrderSessionUI();

  document.getElementById('input-serial').value = item.serial || '';
  document.getElementById('input-product-name').value = item.productName || '';
  document.getElementById('input-model').value = item.model || '';
  document.getElementById('input-notes').value = item.notes || '';
  document.getElementById('edit-mode-banner').classList.remove('hidden');
  document.getElementById('btn-save-label').textContent = 'Cập nhật hàng hóa';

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
  updateOrderSessionUI();
  updateHeaderSyncPill();
}

function updateNavBadge() {
  const badge = document.getElementById('nav-count-badge');
  const count = state.items.length;
  badge.textContent = count > 999 ? '999+' : String(count);
  badge.classList.toggle('hidden', count === 0);

  const sub = document.getElementById('header-subtitle');
  sub.textContent = count > 0 ? `${count} hàng hóa đã lưu` : 'Quét & Lưu Serial';
}

function updateFormSuggestions() {
  const names = new Set();
  const models = new Set();
  const orders = new Set();
  const customers = new Set();

  for (const item of state.items) {
    if (item.productName) names.add(item.productName);
    if (item.model) models.add(item.model);
    if (item.orderCode) orders.add(item.orderCode);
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
  fillDatalist('model-suggestions', models);
  fillDatalist('order-code-suggestions', orders);
  fillDatalist('customer-suggestions', customers);
}

function getDuplicateSerialSet() {
  const counts = new Map();
  for (const item of state.items) {
    const key = item.serialNormalized || normalizeSerial(item.serial);
    if (!key) continue;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const dups = new Set();
  for (const [key, count] of counts.entries()) {
    if (count > 1) dups.add(key);
  }
  return dups;
}

function getFilteredSortedItems() {
  const dupSet = getDuplicateSerialSet();
  const q = state.searchQuery.trim().toLowerCase();
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const todayMs = todayStart.getTime();

  let list = state.items.filter((item) => {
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
    if (state.filter === 'duplicates' && !dupSet.has(item.serialNormalized || normalizeSerial(item.serial))) {
      return false;
    }

    if (q) {
      const hay = `${item.orderCode || ''} ${item.customer || ''} ${item.serial || ''} ${item.productName || ''} ${item.model || ''} ${item.notes || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  list = [...list];
  switch (state.sort) {
    case 'oldest':
      list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      break;
    case 'serial-asc':
      list.sort((a, b) => (a.serial || '').localeCompare(b.serial || '', 'vi'));
      break;
    case 'name-asc':
      list.sort((a, b) => (a.productName || 'zzz').localeCompare(b.productName || 'zzz', 'vi'));
      break;
    default:
      list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }

  return { list, dupSet };
}

function renderItemSyncBadgesHtml(item) {
  const ss = item.syncStatus || {};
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
  const { list, dupSet } = getFilteredSortedItems();

  const container = document.getElementById('items-list');
  const emptyEl = document.getElementById('list-empty');
  const summaryText = document.getElementById('list-summary-text');

  const totalPhotos = list.reduce((sum, it) => sum + (it.photoCount || 0), 0);
  summaryText.textContent = `${list.length} mặt hàng • ${totalPhotos} ảnh`;

  const existingIds = new Set(state.items.map((i) => i.id));
  for (const id of Array.from(state.selectedIds)) {
    if (!existingIds.has(id)) state.selectedIds.delete(id);
  }
  updateBatchBar(list);

  revokePool('list');
  container.innerHTML = '';

  if (list.length === 0) {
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
  const thumbJobs = [];

  for (const item of list) {
    const isDup = dupSet.has(item.serialNormalized || normalizeSerial(item.serial));
    const isSelected = state.selectedIds.has(item.id);

    const card = document.createElement('div');
    card.className = `item-card${isSelected ? ' selected' : ''}`;
    card.dataset.id = item.id;

    if (state.selectMode) {
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.className = 'item-select-check';
      cb.checked = isSelected;
      cb.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleItemSelection(item.id, list);
      });
      card.appendChild(cb);
    }

    const thumbWrap = document.createElement('div');
    thumbWrap.className = 'item-thumb-wrap';
    if (item.coverPhotoId) {
      const img = document.createElement('img');
      img.alt = item.serial;
      img.loading = 'lazy';
      thumbWrap.appendChild(img);
      thumbJobs.push({ photoId: item.coverPhotoId, img });
      if (item.photoCount > 1) {
        const badge = document.createElement('span');
        badge.className = 'item-photo-badge';
        badge.textContent = `${item.photoCount} ảnh`;
        thumbWrap.appendChild(badge);
      }
    } else {
      thumbWrap.innerHTML = `<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>`;
    }

    const body = document.createElement('div');
    body.className = 'item-body';

    const subtitle =
      [item.productName, item.model, item.customer].filter(Boolean).join(' • ') || 'Chưa nhập tên hàng';
    const isAi = item.scanMethod === 'ocr-gemini';
    const syncBadges = renderItemSyncBadgesHtml(item);

    body.innerHTML = `
      <div class="item-top-row">
        <span class="item-serial">${escapeHtml(item.serial)}</span>
        ${item.orderCode ? `<span class="order-tag">${escapeHtml(item.orderCode)}</span>` : ''}
        ${isDup ? '<span class="dup-tag">Trùng</span>' : ''}
      </div>
      <div class="item-name">${escapeHtml(subtitle)}</div>
      <div class="item-meta-row">
        <span class="method-tag${isAi ? ' ai' : ''}">${escapeHtml(methodLabel(item.scanMethod))}</span>
        ${syncBadges}
        <span>${escapeHtml(formatDateTime(item.createdAt))}</span>
      </div>
    `;

    card.append(thumbWrap, body);
    card.addEventListener('click', () => {
      if (state.selectMode) {
        toggleItemSelection(item.id, list);
      } else {
        openDetailModal(item.id);
      }
    });

    frag.appendChild(card);
  }

  container.appendChild(frag);

  await Promise.all(
    thumbJobs.map(async ({ photoId, img }) => {
      try {
        const photo = await getPhotoById(photoId);
        if (photo && (photo.thumbBlob || photo.blob)) {
          img.src = trackUrl('list', photo.thumbBlob || photo.blob);
        }
      } catch {
        // Ignore broken thumb
      }
    })
  );
}

function toggleSelectMode(forceState = null) {
  state.selectMode = forceState !== null ? forceState : !state.selectMode;
  if (!state.selectMode) state.selectedIds.clear();
  const btn = document.getElementById('btn-toggle-select');
  btn.classList.toggle('active', state.selectMode);
  btn.textContent = state.selectMode ? 'Xong' : 'Chọn';
  refreshInventoryList();
}

function toggleItemSelection(id, currentList) {
  if (state.selectedIds.has(id)) state.selectedIds.delete(id);
  else state.selectedIds.add(id);

  const card = document.querySelector(`.item-card[data-id="${CSS.escape(id)}"]`);
  if (card) {
    const selected = state.selectedIds.has(id);
    card.classList.toggle('selected', selected);
    const cb = card.querySelector('.item-select-check');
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
  document.getElementById('btn-batch-export').disabled = count === 0;
  document.getElementById('btn-batch-delete').disabled = count === 0;
}

// ==================== DETAIL MODAL & LIGHTBOX ====================
async function refreshDetailSyncUI(itemId) {
  const item = await getItemById(itemId);
  if (!item) return;
  const ss = item.syncStatus || {};
  const statusWrap = document.getElementById('detail-sync-statuses');
  const openDriveBtn = document.getElementById('btn-detail-open-drive');
  const syncBtn = document.getElementById('btn-detail-sync');

  const pills = [];
  if (ss.drive === 'synced') pills.push('<span class="sync-badge-xs">Drive: Đã lưu</span>');
  else if (ss.drive === 'pending') pills.push('<span class="sync-badge-xs pending">Drive: Đang chờ</span>');
  else if (ss.drive === 'error') pills.push('<span class="sync-badge-xs error">Drive: Lỗi</span>');
  else pills.push('<span class="text-muted-xs">Drive: Chưa gửi</span>');

  if (ss.telegram === 'synced') pills.push('<span class="sync-badge-xs">Telegram: Đã gửi</span>');
  else if (ss.telegram === 'pending') pills.push('<span class="sync-badge-xs pending">Telegram: Đang chờ</span>');
  else if (ss.telegram === 'error') pills.push('<span class="sync-badge-xs error">Telegram: Lỗi</span>');
  else pills.push('<span class="text-muted-xs">Telegram: Chưa gửi</span>');

  statusWrap.innerHTML = pills.join(' ');

  if (ss.driveUrl) {
    openDriveBtn.href = ss.driveUrl;
    openDriveBtn.classList.remove('hidden');
  } else {
    openDriveBtn.classList.add('hidden');
  }

  const configured = isDriveConfigured() || isTelegramConfigured();
  syncBtn.textContent = configured ? 'Gửi Drive / Telegram' : 'Cài Drive / Telegram';
}

async function openDetailModal(itemId) {
  const item = await getItemById(itemId);
  if (!item) return;
  const photos = await getPhotosByItemId(itemId);

  state.detailItemId = item.id;
  state.detailPhotos = photos;
  revokePool('detail');

  document.getElementById('detail-method-label').textContent = item.orderCode
    ? `Đơn ${item.orderCode} • ${methodLabel(item.scanMethod)}`
    : methodLabel(item.scanMethod);
  document.getElementById('detail-serial').textContent = item.serial;

  const metaGrid = document.getElementById('detail-meta-grid');
  metaGrid.innerHTML = `
    <div class="detail-meta-item">
      <span>Mã đơn hàng</span>
      <strong>${escapeHtml(item.orderCode || '—')}</strong>
    </div>
    <div class="detail-meta-item">
      <span>Khách hàng</span>
      <strong>${escapeHtml(item.customer || '—')}</strong>
    </div>
    <div class="detail-meta-item">
      <span>Tên hàng hóa</span>
      <strong>${escapeHtml(item.productName || '—')}</strong>
    </div>
    <div class="detail-meta-item">
      <span>Model / Mã SP</span>
      <strong>${escapeHtml(item.model || '—')}</strong>
    </div>
    <div class="detail-meta-item">
      <span>Thời gian lưu</span>
      <strong>${escapeHtml(formatDateTime(item.createdAt))}</strong>
    </div>
    <div class="detail-meta-item">
      <span>Số lượng ảnh</span>
      <strong>${photos.length} ảnh</strong>
    </div>
  `;

  const notesWrap = document.getElementById('detail-notes-wrap');
  if (item.notes) {
    notesWrap.textContent = item.notes;
    notesWrap.classList.remove('hidden');
  } else {
    notesWrap.classList.add('hidden');
  }

  await refreshDetailSyncUI(item.id);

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
    tile.addEventListener('click', () => openLightbox(photos, idx, item.serial));
    photoGrid.appendChild(tile);
  });

  const shareBtn = document.getElementById('btn-detail-share');
  shareBtn.classList.toggle('hidden', !navigator.share);

  document.getElementById('detail-modal').classList.remove('hidden');
}

function closeDetailModal() {
  document.getElementById('detail-modal').classList.add('hidden');
  state.detailItemId = null;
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

  // Order Session Card events
  document.getElementById('btn-toggle-order-card').addEventListener('click', () => {
    document.getElementById('order-session-card').classList.toggle('collapsed');
  });
  document.getElementById('input-order-code').addEventListener('input', (e) => {
    state.orderCode = e.target.value;
    updateOrderSessionUI();
  });
  document.getElementById('input-order-code').addEventListener('blur', (e) => {
    if (state.settings.autoUppercase && e.target.value) {
      e.target.value = e.target.value.trim().toUpperCase();
      state.orderCode = e.target.value;
      updateOrderSessionUI();
    }
  });
  document.getElementById('input-customer').addEventListener('input', (e) => {
    state.customer = e.target.value;
    updateOrderSessionUI();
  });
  document.getElementById('input-order-target').addEventListener('input', (e) => {
    state.orderTarget = Math.max(0, Number(e.target.value) || 0);
    updateOrderSessionUI();
  });
  document.getElementById('input-default-product').addEventListener('input', (e) => {
    state.defaultProductName = e.target.value;
    const prodInput = document.getElementById('input-product-name');
    if (!prodInput.value.trim()) prodInput.value = e.target.value;
  });
  document.getElementById('pref-keep-order').addEventListener('change', (e) => {
    saveSettings({ keepOrderOnSave: e.target.checked });
  });
  document.getElementById('btn-new-order').addEventListener('click', () => {
    resetForm({ clearOrder: true });
    showToast('Đã tạo phiên đơn hàng mới', 'info', 1600);
    document.getElementById('input-order-code').focus();
  });
  document.getElementById('btn-scan-order-code').addEventListener('click', async () => {
    await switchScanMode('barcode');
    await startBarcodeCamera('order');
  });

  // Scan mode tabs
  document.querySelectorAll('.mode-tab').forEach((tab) => {
    tab.addEventListener('click', () => switchScanMode(tab.dataset.mode));
  });

  // Barcode camera controls
  document.getElementById('btn-start-barcode').addEventListener('click', () => startBarcodeCamera('serial'));
  document.getElementById('btn-stop-barcode').addEventListener('click', async () => {
    flushLastContinuousSync();
    await barcodeScanner.stop();
    state.scanTarget = 'serial';
    resetAimConfirmState();
    updateBarcodeCameraUI(false, false, false);
  });
  document.getElementById('btn-barcode-zoom').addEventListener('click', async () => {
    const level = await barcodeScanner.cycleZoom();
    updateZoomButtonLabel(level);
  });
  document.getElementById('btn-barcode-torch').addEventListener('click', async () => {
    const on = await barcodeScanner.toggleTorch();
    document.getElementById('btn-barcode-torch').classList.toggle('active', on);
  });
  document.getElementById('btn-barcode-switch').addEventListener('click', async () => {
    try {
      const { torchSupported, zoomSupported } = await barcodeScanner.switchCamera(
        handleBarcodeDetected,
        getBarcodeScannerOptions()
      );
      updateBarcodeCameraUI(true, torchSupported, zoomSupported);
    } catch (err) {
      showToast(err.message || 'Không thể đổi camera', 'error');
    }
  });
  document.getElementById('btn-aim-confirm-pick').addEventListener('click', async () => {
    if (state.aimCurrentCode) {
      await commitScannedSerial(state.aimCurrentCode);
    }
  });
  document.getElementById('btn-continuous-snap-product').addEventListener('click', handleContinuousSnapProduct);
  document.getElementById('btn-continuous-undo').addEventListener('click', handleContinuousUndo);

  document.getElementById('quick-narrow-laser').addEventListener('change', async (e) => {
    saveSettings({ narrowLaser: e.target.checked });
    await restartBarcodeCameraIfRunning();
  });
  document.getElementById('quick-aim-confirm').addEventListener('change', async (e) => {
    saveSettings({ aimConfirm: e.target.checked });
    resetAimConfirmState();
    await restartBarcodeCameraIfRunning();
    if (e.target.checked) {
      showToast('Đã bật Nhắm & Chốt: camera hiển thị mã trước, chạm Chốt mã để lưu!', 'info', 2600);
    }
  });
  document.getElementById('quick-continuous-scan').addEventListener('change', (e) => {
    saveSettings({ continuousScan: e.target.checked });
    if (e.target.checked) {
      showToast('Đã bật Quét liên tục: quét xong tự lưu và giữ camera mở!', 'info', 2400);
    }
  });
  document.getElementById('quick-auto-snap').addEventListener('change', (e) => {
    saveSettings({ autoSnapOnBarcode: e.target.checked });
  });

  // Smart Multi-Barcode Filter controls
  const toggleFilterCard = () => {
    document.getElementById('barcode-filter-card').classList.toggle('collapsed');
  };
  document.getElementById('btn-toggle-barcode-filter').addEventListener('click', toggleFilterCard);
  document.getElementById('btn-toggle-barcode-filter').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      toggleFilterCard();
    }
  });
  document.getElementById('filter-1d-only').addEventListener('change', async (e) => {
    saveSettings({ filter1dOnly: e.target.checked });
    await restartBarcodeCameraIfRunning();
  });
  document.getElementById('filter-ignore-hyphen').addEventListener('change', (e) => {
    saveSettings({ filterIgnoreHyphen: e.target.checked });
  });
  document.getElementById('filter-prefix-include').addEventListener('input', (e) => {
    saveSettings({ filterPrefixInclude: e.target.value });
  });
  document.getElementById('filter-prefix-exclude').addEventListener('input', (e) => {
    saveSettings({ filterPrefixExclude: e.target.value });
  });
  document.getElementById('filter-min-length').addEventListener('input', (e) => {
    saveSettings({ filterMinLength: Math.max(0, Number(e.target.value) || 0) });
  });
  document.getElementById('btn-reset-barcode-filter').addEventListener('click', async () => {
    document.getElementById('filter-prefix-include').value = '';
    document.getElementById('filter-prefix-exclude').value = '';
    document.getElementById('filter-min-length').value = '';
    saveSettings({
      filter1dOnly: false,
      filterIgnoreHyphen: false,
      filterPrefixInclude: '',
      filterPrefixExclude: '',
      filterMinLength: 0,
    });
    await restartBarcodeCameraIfRunning();
    showToast('Đã xóa toàn bộ bộ lọc mã vạch', 'info', 1600);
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
      let val = String(decoded || '').trim();
      if (state.settings.autoUppercase) val = val.toUpperCase();
      setSerialField(val, 'barcode');
      playScanFeedback(state.settings.soundEnabled);
      showToast(`Đã đọc mã vạch từ ảnh: ${val}`, 'success');
    } catch {
      showToast('Không phát hiện mã vạch trên ảnh này.', 'warning');
    }
  });

  // Item form inputs
  const serialInput = document.getElementById('input-serial');
  serialInput.addEventListener('input', () => {
    updateClearSerialButton();
    checkDuplicateSerialLive();
  });
  serialInput.addEventListener('blur', () => {
    if (state.settings.autoUppercase && serialInput.value) {
      serialInput.value = serialInput.value.trim().toUpperCase();
    }
  });

  document.getElementById('btn-clear-serial').addEventListener('click', () => {
    setSerialField('', 'manual');
    serialInput.focus();
  });

  document.getElementById('btn-paste-serial').addEventListener('click', async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        let cleaned = text.trim();
        if (state.settings.autoUppercase) cleaned = cleaned.toUpperCase();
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
    const serial = document.getElementById('detail-serial').textContent;
    try {
      await copyText(serial);
      showToast(`Đã sao chép: ${serial}`, 'success', 1800);
    } catch {
      showToast('Không thể sao chép tự động', 'error');
    }
  });
  document.getElementById('btn-detail-sync').addEventListener('click', async () => {
    if (!state.detailItemId) return;
    const hasDrive = isDriveConfigured();
    const hasTg = isTelegramConfigured();
    if (!hasDrive && !hasTg) {
      closeDetailModal();
      await switchView('settings');
      showToast('Hãy cấu hình Google Drive hoặc Telegram ở mục Cài đặt!', 'info', 3000);
      return;
    }
    showToast('Đang gửi dữ liệu & ảnh lên Cloud...', 'info', 2000);
    enqueueSyncJob({
      itemId: state.detailItemId,
      forceDrive: hasDrive,
      forceTelegram: hasTg,
      manual: true,
    });
  });
  document.getElementById('btn-detail-edit').addEventListener('click', () => {
    if (state.detailItemId) startEditingItem(state.detailItemId);
  });
  document.getElementById('btn-detail-delete').addEventListener('click', async () => {
    const id = state.detailItemId;
    if (!id) return;
    const serial = document.getElementById('detail-serial').textContent;
    const ok = await showConfirm({
      title: 'Xóa hàng hóa này?',
      message: `Xóa bản ghi Serial "${serial}" cùng toàn bộ hình ảnh đính kèm?`,
      okText: 'Xóa ngay',
    });
    if (!ok) return;
    await deleteItems([id]);
    closeDetailModal();
    await refreshInventoryList();
    showToast(`Đã xóa ${serial}`, 'success');
  });
  document.getElementById('btn-detail-share').addEventListener('click', async () => {
    if (!state.detailItemId || !navigator.share) return;
    const item = await getItemById(state.detailItemId);
    if (!item) return;
    const text = [
      item.orderCode ? `Đơn hàng: ${item.orderCode}` : '',
      `Serial: ${item.serial}`,
      item.productName ? `Hàng hóa: ${item.productName}` : '',
      item.model ? `Model: ${item.model}` : '',
      item.customer ? `Khách hàng: ${item.customer}` : '',
      item.notes ? `Ghi chú: ${item.notes}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    const shareData = { title: `Serial ${item.serial}`, text };
    try {
      if (state.detailPhotos.length && navigator.canShare) {
        const files = state.detailPhotos.map(
          (p, i) => new File([p.blob], `${sanitizeFilename(item.serial)}_${i + 1}.jpg`, { type: 'image/jpeg' })
        );
        if (navigator.canShare({ files })) {
          shareData.files = files;
        }
      }
      await navigator.share(shareData);
    } catch (err) {
      if (err?.name !== 'AbortError') {
        showToast('Không thể chia sẻ trực tiếp trên trình duyệt này', 'warning');
      }
    }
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
    const folder = document.getElementById('input-drive-folder').value.trim() || 'SerialSnap_XuatKho';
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
    const folder = document.getElementById('input-drive-folder').value.trim() || 'SerialSnap_XuatKho';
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
    const modelSelect = document.getElementById('select-gemini-model');
    const model = modelSelect.value;
    const btn = document.getElementById('btn-test-gemini');
    btn.disabled = true;
    btn.textContent = 'Đang kiểm tra...';
    try {
      const res = await testGeminiConnection(key, model);
      // Refresh model dropdown with live models returned by Google for this API key
      if (Array.isArray(res.models) && res.models.length > 0) {
        const seen = new Set();
        const opts = [
          { id: 'gemini-flash-latest', label: 'gemini-flash-latest (Tự chọn Flash mới nhất)' },
          { id: 'gemini-flash-lite-latest', label: 'gemini-flash-lite-latest (Siêu nhẹ & Tiết kiệm)' },
          ...res.models.slice(0, 12).map((m) => ({
            id: m.id,
            label: m.displayName && m.displayName !== m.id ? `${m.id} — ${m.displayName}` : m.id,
          })),
        ];
        modelSelect.innerHTML = '';
        for (const o of opts) {
          if (seen.has(o.id)) continue;
          seen.add(o.id);
          const opt = document.createElement('option');
          opt.value = o.id;
          opt.textContent = o.label;
          modelSelect.appendChild(opt);
        }
      }
      saveSettings({ geminiApiKey: key, geminiModel: res.model || model, ocrEngine: 'gemini' });
      showToast(`Kết nối thành công với ${res.model || model}!`, 'success', 3200);
    } catch (err) {
      showToast(err.message || 'Kiểm tra kết nối thất bại', 'error', 4800);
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
    resetForm({ clearOrder: true });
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
    showToast('Đã cài đặt SerialSnap lên màn hình chính!', 'success');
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

  try {
    await loadAllItemsIntoState();
  } catch (err) {
    showToast(err.message || 'Lỗi khởi tạo bộ nhớ cục bộ', 'error', 5000);
  }
}

init();

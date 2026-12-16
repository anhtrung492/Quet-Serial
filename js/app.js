/**
 * SerialSnap — Main Application Controller
 */

import {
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
import { BarcodeScannerController, OcrCameraController } from './scanner.js';
import {
  copyText,
  escapeHtml,
  formatBytes,
  formatDateTime,
  methodLabel,
  playScanFeedback,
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
  autoSnapOnBarcode: true,
  soundEnabled: true,
  autoUppercase: true,
  darkMode: false,
  imageQuality: 1600,
};

// ==================== APPLICATION STATE ====================
const state = {
  settings: loadSettings(),
  activeView: 'scan', // 'scan' | 'list' | 'settings'
  scanMode: 'barcode', // 'barcode' | 'ocr' | 'manual'

  // Form / Draft state
  editingItemId: null,
  editingCreatedAt: null,
  currentScanMethod: 'manual',
  draftPhotos: [], // [{ id?, type: 'serial'|'product', blob, thumbBlob, width, height, size, createdAt? }]
  duplicateMatchId: null,

  // OCR session context (for re-running OCR on same captured image)
  lastOcrContext: null, // { fullBlob, roiBlob, usedFull }
  ocrBusy: false,

  // Inventory list state
  items: [],
  searchQuery: '',
  filter: 'all', // 'all' | 'today' | 'photos' | 'duplicates'
  sort: 'newest',
  selectMode: false,
  selectedIds: new Set(),

  // Export modal scope (null = all items, Set/Array = subset)
  exportSubsetIds: null,

  // Active modals
  detailItemId: null,
  detailPhotos: [],
  lightboxPhotos: [],
  lightboxIndex: 0,
  lightboxSerial: '',

  // PWA install prompt event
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

// Controllers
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
}

function applySettingsToUI() {
  const s = state.settings;

  // Theme
  document.documentElement.setAttribute('data-theme', s.darkMode ? 'dark' : 'light');
  const metaTheme = document.getElementById('meta-theme-color');
  if (metaTheme) metaTheme.setAttribute('content', s.darkMode ? '#111827' : '#2563EB');

  // Form & settings controls sync
  const quickAutoSnap = document.getElementById('quick-auto-snap');
  if (quickAutoSnap) quickAutoSnap.checked = s.autoSnapOnBarcode;

  const prefAutoSnap = document.getElementById('pref-auto-snap');
  if (prefAutoSnap) prefAutoSnap.checked = s.autoSnapOnBarcode;

  const prefSound = document.getElementById('pref-sound');
  if (prefSound) prefSound.checked = s.soundEnabled;

  const prefUppercase = document.getElementById('pref-uppercase');
  if (prefUppercase) prefUppercase.checked = s.autoUppercase;

  const prefDark = document.getElementById('pref-dark-mode');
  if (prefDark) prefDark.checked = s.darkMode;

  const prefQuality = document.getElementById('pref-image-quality');
  if (prefQuality) prefQuality.value = String(s.imageQuality || 1600);

  // Gemini status indicators
  const hasKey = Boolean(s.geminiApiKey && s.geminiApiKey.trim());
  const keyInput = document.getElementById('input-gemini-key');
  if (keyInput && document.activeElement !== keyInput) {
    keyInput.value = s.geminiApiKey || '';
  }
  const modelSelect = document.getElementById('select-gemini-model');
  if (modelSelect) modelSelect.value = s.geminiModel || 'gemini-2.5-flash';

  const geminiBadge = document.getElementById('gemini-badge');
  if (geminiBadge) {
    geminiBadge.textContent = hasKey ? 'Đã cấu hình' : 'Chưa cài';
    geminiBadge.className = `status-badge ${hasKey ? 'status-ok' : 'status-neutral'}`;
  }

  const geminiDot = document.getElementById('gemini-status-dot');
  if (geminiDot) geminiDot.classList.toggle('ready', hasKey);

  const geminiPillSub = document.getElementById('gemini-pill-sub');
  if (geminiPillSub) geminiPillSub.textContent = hasKey ? 'Sẵn sàng' : 'Cần Key';

  // OCR Engine toggle pills
  document.querySelectorAll('.engine-pill').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.engine === s.ocrEngine);
  });
}

// ==================== CAMERA LIFECYCLE ====================
async function stopAllCameras() {
  if (barcodeScanner.isRunning) {
    await barcodeScanner.stop();
  }
  updateBarcodeCameraUI(false, false);

  if (ocrCamera && ocrCamera.isRunning) {
    ocrCamera.stop();
  }
  updateOcrCameraUI(false, false);
}

function updateBarcodeCameraUI(running, torchSupported = false) {
  document.getElementById('barcode-idle').classList.toggle('hidden', running);
  document.getElementById('barcode-hud').classList.toggle('hidden', !running);
  const torchBtn = document.getElementById('btn-barcode-torch');
  torchBtn.classList.toggle('hidden', !torchSupported);
  torchBtn.classList.toggle('active', barcodeScanner.torchOn);
}

function updateOcrCameraUI(running, torchSupported = false) {
  document.getElementById('ocr-video').classList.toggle('hidden', !running);
  document.getElementById('ocr-guide-overlay').classList.toggle('hidden', !running);
  document.getElementById('ocr-idle').classList.toggle('hidden', running);
  document.getElementById('ocr-hud').classList.toggle('hidden', !running);
  const torchBtn = document.getElementById('btn-ocr-torch');
  torchBtn.classList.toggle('hidden', !torchSupported);
  torchBtn.classList.toggle('active', Boolean(ocrCamera?.torchOn));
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

// ==================== BARCODE HANDLERS ====================
async function handleBarcodeDetected(decodedText) {
  let value = String(decodedText || '').trim();
  if (!value) return;
  if (state.settings.autoUppercase) value = value.toUpperCase();

  playScanFeedback(state.settings.soundEnabled);

  // Auto-snap video frame before stopping camera if enabled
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
  updateBarcodeCameraUI(false, false);

  setSerialField(value, 'barcode');
  showToast(`Đã quét mã: ${value}`, 'success');
}

async function startBarcodeCamera() {
  await stopAllCameras();
  const btn = document.getElementById('btn-start-barcode');
  btn.disabled = true;
  try {
    const { torchSupported } = await barcodeScanner.start(handleBarcodeDetected);
    updateBarcodeCameraUI(true, torchSupported);
  } catch (err) {
    updateBarcodeCameraUI(false, false);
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
    await addBlobToDraftPhotos(file, 'serial');
    setSerialField(value, 'barcode');
    showToast(`Đã đọc mã từ ảnh: ${value}`, 'success');
  } catch {
    showToast('Không tìm thấy mã vạch rõ nét trong ảnh. Hãy thử chế độ Chụp OCR!', 'warning', 4200);
  }
}

// ==================== OCR CAMERA & RECOGNITION ====================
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
    ocrCamera.stop();
    updateOcrCameraUI(false, false);

    await addBlobToDraftPhotos(fullBlob, 'serial');
    const preferFull = state.settings.ocrEngine === 'gemini' || !roiBlob;
    state.lastOcrContext = { fullBlob, roiBlob, usedFull: preferFull };

    await executeOcr(preferFull ? fullBlob : roiBlob, state.settings.ocrEngine);
  } catch (err) {
    showToast(err.message || 'Lỗi chụp ảnh OCR', 'error');
  }
}

async function handleOcrFileInput(file) {
  if (!file || state.ocrBusy) return;
  await stopAllCameras();
  try {
    const processed = await addBlobToDraftPhotos(file, 'serial');
    const targetBlob = processed?.blob || file;
    state.lastOcrContext = { fullBlob: targetBlob, roiBlob: null, usedFull: true };
    await executeOcr(targetBlob, state.settings.ocrEngine);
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

async function executeOcr(imageBlob, engine) {
  if (state.ocrBusy) return;

  if (engine === 'gemini' && !state.settings.geminiApiKey?.trim()) {
    showToast('Chưa cài Gemini API Key — chuyển sang Cài đặt để nhập key miễn phí hoặc dùng OCR Tại Máy.', 'warning', 4500);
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

    // Auto-fill fields cleanly
    if (result.serial) {
      let serialVal = result.serial;
      if (state.settings.autoUppercase) serialVal = serialVal.toUpperCase();
      setSerialField(serialVal, engine === 'gemini' ? 'ocr-gemini' : 'ocr-local');
      playScanFeedback(state.settings.soundEnabled);
      showToast(`Đã nhận diện Serial: ${serialVal}`, 'success');
    } else {
      showToast('Đã đọc ảnh xong — chưa lọc rõ mã Serial, hãy chọn từ kết quả hoặc thử lại!', 'warning', 4000);
    }

    const nameInput = document.getElementById('input-product-name');
    if (result.productName && !nameInput.value.trim()) {
      nameInput.value = result.productName;
    }
    const modelInput = document.getElementById('input-model');
    if (result.model && !modelInput.value.trim()) {
      modelInput.value = result.model;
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
            ? `Số Serial này đã tồn tại (${formatDateTime(matches[0].createdAt)})`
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
  const processed = await processPhotoBlob(fileOrBlob, state.settings.imageQuality || 1600, 0.84);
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

function resetForm() {
  state.editingItemId = null;
  state.editingCreatedAt = null;
  state.currentScanMethod = 'manual';
  state.draftPhotos = [];
  state.duplicateMatchId = null;
  state.lastOcrContext = null;

  document.getElementById('item-form').reset();
  document.getElementById('edit-mode-banner').classList.add('hidden');
  document.getElementById('duplicate-alert').classList.add('hidden');
  document.getElementById('ocr-result-card').classList.add('hidden');
  document.getElementById('btn-save-label').textContent = 'Lưu hàng hóa';

  updateMethodPill();
  updateClearSerialButton();
  renderDraftPhotos();
}

async function handleSaveItem(event) {
  event.preventDefault();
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
    const itemData = {
      id: state.editingItemId || undefined,
      createdAt: state.editingCreatedAt || undefined,
      serial,
      productName: document.getElementById('input-product-name').value.trim(),
      model: document.getElementById('input-model').value.trim(),
      notes: document.getElementById('input-notes').value.trim(),
      scanMethod: state.currentScanMethod || 'manual',
    };

    await saveItemWithPhotos(itemData, state.draftPhotos);
    await loadAllItemsIntoState();
    resetForm();

    showToast(
      isEditing ? `Đã cập nhật Serial: ${serial}` : `Đã lưu thành công: ${serial}`,
      'success'
    );
  } catch (err) {
    showToast(err.message || 'Không thể lưu dữ liệu vào máy', 'error');
  } finally {
    saveBtn.disabled = false;
  }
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
  state.currentScanMethod = item.scanMethod || 'manual';
  state.draftPhotos = photos.map((p) => ({ ...p }));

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
  for (const item of state.items) {
    if (item.productName) names.add(item.productName);
    if (item.model) models.add(item.model);
  }

  const nameList = document.getElementById('product-name-suggestions');
  nameList.innerHTML = Array.from(names)
    .slice(0, 60)
    .map((v) => `<option value="${escapeHtml(v)}"></option>`)
    .join('');

  const modelList = document.getElementById('model-suggestions');
  modelList.innerHTML = Array.from(models)
    .slice(0, 60)
    .map((v) => `<option value="${escapeHtml(v)}"></option>`)
    .join('');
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
    if (state.filter === 'duplicates' && !dupSet.has(item.serialNormalized || normalizeSerial(item.serial))) {
      return false;
    }

    if (q) {
      const hay = `${item.serial || ''} ${item.productName || ''} ${item.model || ''} ${item.notes || ''}`.toLowerCase();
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

async function refreshInventoryList() {
  await loadAllItemsIntoState();
  const { list, dupSet } = getFilteredSortedItems();

  const container = document.getElementById('items-list');
  const emptyEl = document.getElementById('list-empty');
  const summaryText = document.getElementById('list-summary-text');

  const totalPhotos = list.reduce((sum, it) => sum + (it.photoCount || 0), 0);
  summaryText.textContent = `${list.length} mặt hàng • ${totalPhotos} ảnh`;

  // Prune selections that no longer exist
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

    const subtitle = [item.productName, item.model].filter(Boolean).join(' • ') || 'Chưa nhập tên hàng';
    const isAi = item.scanMethod === 'ocr-gemini';

    body.innerHTML = `
      <div class="item-top-row">
        <span class="item-serial">${escapeHtml(item.serial)}</span>
        ${isDup ? '<span class="dup-tag">Trùng</span>' : ''}
      </div>
      <div class="item-name">${escapeHtml(subtitle)}</div>
      <div class="item-meta-row">
        <span class="method-tag${isAi ? ' ai' : ''}">${escapeHtml(methodLabel(item.scanMethod))}</span>
        <span>•</span>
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

  // Hydrate thumbnails asynchronously from IndexedDB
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
async function openDetailModal(itemId) {
  const item = await getItemById(itemId);
  if (!item) return;
  const photos = await getPhotosByItemId(itemId);

  state.detailItemId = item.id;
  state.detailPhotos = photos;
  revokePool('detail');

  document.getElementById('detail-method-label').textContent = methodLabel(item.scanMethod);
  document.getElementById('detail-serial').textContent = item.serial;

  const metaGrid = document.getElementById('detail-meta-grid');
  metaGrid.innerHTML = `
    <div class="detail-meta-item">
      <span>Tên hàng hóa</span>
      <strong>${escapeHtml(item.productName || '—')}</strong>
    </div>
    <div class="detail-meta-item">
      <span>Model / Mã SP</span>
      <strong>${escapeHtml(item.model || '—')}</strong>
    </div>
    <div class="detail-meta-item">
      <span>Thời gian tạo</span>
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

  // Web Share API availability on mobile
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
  const targetItems = subsetIds
    ? state.items.filter((i) => subsetIds.has(i.id))
    : state.items;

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

  // Scan mode tabs
  document.querySelectorAll('.mode-tab').forEach((tab) => {
    tab.addEventListener('click', () => switchScanMode(tab.dataset.mode));
  });

  // Barcode camera controls
  document.getElementById('btn-start-barcode').addEventListener('click', startBarcodeCamera);
  document.getElementById('btn-stop-barcode').addEventListener('click', async () => {
    await barcodeScanner.stop();
    updateBarcodeCameraUI(false, false);
  });
  document.getElementById('btn-barcode-torch').addEventListener('click', async () => {
    const on = await barcodeScanner.toggleTorch();
    document.getElementById('btn-barcode-torch').classList.toggle('active', on);
  });
  document.getElementById('btn-barcode-switch').addEventListener('click', async () => {
    try {
      const { torchSupported } = await barcodeScanner.switchCamera(handleBarcodeDetected);
      updateBarcodeCameraUI(true, torchSupported);
    } catch (err) {
      showToast(err.message || 'Không thể đổi camera', 'error');
    }
  });
  document.getElementById('btn-barcode-from-file').addEventListener('click', () => {
    document.getElementById('file-barcode-image').click();
  });
  document.getElementById('file-barcode-image').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) await handleBarcodeFromFile(file);
  });
  document.getElementById('quick-auto-snap').addEventListener('change', (e) => {
    saveSettings({ autoSnapOnBarcode: e.target.checked });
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
      `Serial: ${item.serial}`,
      item.productName ? `Hàng hóa: ${item.productName}` : '',
      item.model ? `Model: ${item.model}` : '',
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

  // ==================== SETTINGS VIEW EVENTS ====================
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
    resetForm();
    await loadAllItemsIntoState();
    await refreshStorageStats();
    showToast('Đã xóa toàn bộ dữ liệu trên thiết bị', 'info');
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
        // Ignore SW registration failure on unsupported environments
      });
    });
  }
}

async function init() {
  ocrCamera = new OcrCameraController(document.getElementById('ocr-video'));

  // Show warning banner if opened via non-HTTPS (except localhost)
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

/**
 * IndexedDB storage layer for Quét Serial.
 * Stores items metadata and binary image Blobs separately for fast list rendering
 * and high-capacity local storage on mobile phones.
 */

const DB_NAME = 'SerialSnapDB';
const DB_VERSION = 1;
const STORE_ITEMS = 'items';
const STORE_PHOTOS = 'photos';

let dbInstance = null;

function generateId(prefix = 'id') {
  if (crypto?.randomUUID) {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function normalizeSerial(serial) {
  return String(serial || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '')
    .replace(/;+$/g, '');
}

export function extractSerialTokens(serial) {
  return String(serial || '')
    .split(';')
    .map((s) => normalizeSerial(s))
    .filter(Boolean);
}

export function openDB() {
  if (dbInstance) return Promise.resolve(dbInstance);

  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = event.target.result;

      if (!db.objectStoreNames.contains(STORE_ITEMS)) {
        const itemStore = db.createObjectStore(STORE_ITEMS, { keyPath: 'id' });
        itemStore.createIndex('serialNormalized', 'serialNormalized', { unique: false });
        itemStore.createIndex('createdAt', 'createdAt', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORE_PHOTOS)) {
        const photoStore = db.createObjectStore(STORE_PHOTOS, { keyPath: 'id' });
        photoStore.createIndex('itemId', 'itemId', { unique: false });
      }
    };

    request.onsuccess = () => {
      dbInstance = request.result;
      dbInstance.onversionchange = () => {
        dbInstance.close();
        dbInstance = null;
      };
      resolve(dbInstance);
    };

    request.onerror = () => {
      reject(request.error || new Error('Không thể mở cơ sở dữ liệu trình duyệt (IndexedDB)'));
    };
  });
}

function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Giao dịch lưu dữ liệu bị hủy'));
  });
}

/**
 * Saves a new item or updates an existing item along with its full photo list.
 * photosDraft: array of { id?, type: 'serial'|'product', blob, thumbBlob, width, height, size, createdAt? }
 */
export async function saveItemWithPhotos(itemData, photosDraft = []) {
  const db = await openDB();
  const now = Date.now();
  const isUpdate = Boolean(itemData.id);
  const itemId = itemData.id || generateId('item');

  // If updating, inspect existing photos so removed photos are deleted cleanly
  let existingPhotoIds = [];
  if (isUpdate) {
    const existingPhotos = await getPhotosByItemId(itemId);
    existingPhotoIds = existingPhotos.map((p) => p.id);
  }

  const normalizedPhotos = photosDraft.map((p, idx) => ({
    id: p.id || generateId('photo'),
    itemId,
    type: p.type === 'serial' ? 'serial' : 'product',
    blob: p.blob,
    thumbBlob: p.thumbBlob || p.blob,
    width: p.width || 0,
    height: p.height || 0,
    size: p.size || p.blob?.size || 0,
    order: idx,
    createdAt: p.createdAt || now + idx,
  }));

  const keepIds = new Set(normalizedPhotos.map((p) => p.id));
  const removeIds = existingPhotoIds.filter((id) => !keepIds.has(id));

  const record = {
    id: itemId,
    serial: String(itemData.serial || '').trim(),
    serialNormalized: normalizeSerial(itemData.serial),
    customer: String(itemData.customer || '').trim(),
    productName: String(itemData.productName || '').trim(),
    scanMethod: itemData.scanMethod || 'manual',
    photoCount: normalizedPhotos.length,
    coverPhotoId: normalizedPhotos[0]?.id || null,
    syncStatus: itemData.syncStatus || {
      drive: 'none',
      telegram: 'none',
      driveUrl: '',
      telegramMsgId: '',
      lastError: '',
    },
    createdAt: itemData.createdAt || now,
    updatedAt: now,
  };

  const tx = db.transaction([STORE_ITEMS, STORE_PHOTOS], 'readwrite');
  const itemStore = tx.objectStore(STORE_ITEMS);
  const photoStore = tx.objectStore(STORE_PHOTOS);

  itemStore.put(record);
  for (const id of removeIds) {
    photoStore.delete(id);
  }
  for (const photo of normalizedPhotos) {
    photoStore.put(photo);
  }

  await txDone(tx);
  return { item: record, photos: normalizedPhotos };
}

export async function getAllItems() {
  const db = await openDB();
  const tx = db.transaction(STORE_ITEMS, 'readonly');
  const items = await reqToPromise(tx.objectStore(STORE_ITEMS).getAll());
  return items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

export async function getItemById(id) {
  const db = await openDB();
  const tx = db.transaction(STORE_ITEMS, 'readonly');
  return reqToPromise(tx.objectStore(STORE_ITEMS).get(id));
}

export async function getPhotosByItemId(itemId) {
  const db = await openDB();
  const tx = db.transaction(STORE_PHOTOS, 'readonly');
  const idx = tx.objectStore(STORE_PHOTOS).index('itemId');
  const photos = await reqToPromise(idx.getAll(itemId));
  return photos.sort((a, b) => (a.order ?? a.createdAt ?? 0) - (b.order ?? b.createdAt ?? 0));
}

export async function getPhotoById(photoId) {
  if (!photoId) return null;
  const db = await openDB();
  const tx = db.transaction(STORE_PHOTOS, 'readonly');
  return reqToPromise(tx.objectStore(STORE_PHOTOS).get(photoId));
}

export async function getAllPhotos() {
  const db = await openDB();
  const tx = db.transaction(STORE_PHOTOS, 'readonly');
  return reqToPromise(tx.objectStore(STORE_PHOTOS).getAll());
}

export async function findItemsBySerial(serial, excludeIds = null) {
  const tokens = extractSerialTokens(serial);
  if (!tokens.length) return [];
  const tokenSet = new Set(tokens);
  const excluded = excludeIds
    ? new Set(Array.isArray(excludeIds) || excludeIds instanceof Set ? excludeIds : [excludeIds])
    : null;
  const items = await getAllItems();
  return items.filter((item) => {
    if (excluded && excluded.has(item.id)) return false;
    const itemTokens = extractSerialTokens(item.serial);
    return itemTokens.some((t) => tokenSet.has(t));
  });
}

export async function deleteItems(itemIds) {
  const ids = Array.isArray(itemIds) ? itemIds : [itemIds];
  if (!ids.length) return;

  const db = await openDB();

  // Gather photos for all items first
  const photoIdsToDelete = [];
  for (const id of ids) {
    const photos = await getPhotosByItemId(id);
    for (const p of photos) photoIdsToDelete.push(p.id);
  }

  const tx = db.transaction([STORE_ITEMS, STORE_PHOTOS], 'readwrite');
  const itemStore = tx.objectStore(STORE_ITEMS);
  const photoStore = tx.objectStore(STORE_PHOTOS);

  for (const id of ids) itemStore.delete(id);
  for (const pid of photoIdsToDelete) photoStore.delete(pid);

  await txDone(tx);
}

export async function updateItemSyncStatus(itemId, syncPatch) {
  const db = await openDB();
  const tx = db.transaction(STORE_ITEMS, 'readwrite');
  const store = tx.objectStore(STORE_ITEMS);
  const item = await reqToPromise(store.get(itemId));
  if (!item) return null;

  item.syncStatus = {
    drive: 'none',
    telegram: 'none',
    driveUrl: '',
    telegramMsgId: '',
    lastError: '',
    ...(item.syncStatus || {}),
    ...syncPatch,
  };
  item.updatedAt = Date.now();
  store.put(item);
  await txDone(tx);
  return item;
}

export async function appendPhotoToItem(itemId, photoDraft) {
  const db = await openDB();
  const item = await getItemById(itemId);
  if (!item) return null;

  const existingPhotos = await getPhotosByItemId(itemId);
  const now = Date.now();
  const photo = {
    id: generateId('photo'),
    itemId,
    type: photoDraft.type === 'serial' ? 'serial' : 'product',
    blob: photoDraft.blob,
    thumbBlob: photoDraft.thumbBlob || photoDraft.blob,
    width: photoDraft.width || 0,
    height: photoDraft.height || 0,
    size: photoDraft.size || photoDraft.blob?.size || 0,
    order: existingPhotos.length,
    createdAt: now,
  };

  item.photoCount = existingPhotos.length + 1;
  if (!item.coverPhotoId) item.coverPhotoId = photo.id;
  item.updatedAt = now;

  const tx = db.transaction([STORE_ITEMS, STORE_PHOTOS], 'readwrite');
  tx.objectStore(STORE_PHOTOS).put(photo);
  tx.objectStore(STORE_ITEMS).put(item);
  await txDone(tx);
  return { item, photo };
}

export async function clearAllData() {
  const db = await openDB();
  const tx = db.transaction([STORE_ITEMS, STORE_PHOTOS], 'readwrite');
  tx.objectStore(STORE_ITEMS).clear();
  tx.objectStore(STORE_PHOTOS).clear();
  await txDone(tx);
}

export async function getStorageStats() {
  const [items, photos] = await Promise.all([getAllItems(), getAllPhotos()]);
  let totalPhotoBytes = 0;
  for (const p of photos) {
    totalPhotoBytes += (p.blob?.size || p.size || 0) + (p.thumbBlob?.size || 0);
  }

  let quota = null;
  let usage = null;
  if (navigator.storage && navigator.storage.estimate) {
    try {
      const est = await navigator.storage.estimate();
      quota = est.quota || null;
      usage = est.usage || null;
    } catch {
      // Ignore estimate errors
    }
  }

  return {
    itemCount: items.length,
    photoCount: photos.length,
    totalPhotoBytes,
    quota,
    usage,
  };
}

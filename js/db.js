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

export function splitDisplaySerialTokens(serial) {
  return String(serial || '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function buildDuplicateSerialTokenSet(allItems) {
  const counts = new Map();
  for (const item of allItems || []) {
    if (!item) continue;
    const tokens = extractSerialTokens(item.serial);
    for (const token of tokens) {
      counts.set(token, (counts.get(token) || 0) + 1);
    }
  }
  const dups = new Set();
  for (const [token, count] of counts.entries()) {
    if (count > 1) dups.add(token);
  }
  return dups;
}

function toValidTimestamp(val) {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) return val;
  if (typeof val === 'string' && val.trim()) {
    const parsed = Date.parse(val);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

function formatDateLocal(ts) {
  const valid = toValidTimestamp(ts);
  if (!valid) return '';
  const d = new Date(valid);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
}

function getDateBucketKey(ts) {
  const valid = toValidTimestamp(ts);
  if (!valid) return '0000-00-00';
  const d = new Date(valid);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function aggregateSyncField(items, field) {
  const statuses = items.map((it) => it?.syncStatus?.[field] || 'none');
  if (statuses.some((s) => s === 'error')) return 'error';
  if (statuses.some((s) => s === 'pending')) return 'pending';
  if (statuses.length > 0 && statuses.every((s) => s === 'synced')) return 'synced';
  if (statuses.some((s) => s === 'synced')) return 'pending';
  return 'none';
}

/**
 * Groups items by (Customer + Date) -> Product Name -> Combined Serials (separated by ";").
 * Default order is always newest first.
 */
export function groupItemsByCustomerAndProduct(items, { allItems = null } = {}) {
  const validItems = (items || []).filter((it) => it && typeof it === 'object');
  const dupSet = buildDuplicateSerialTokenSet(allItems || validItems);
  const customerMap = new Map();

  // Process chronologically ascending so serials concatenate in natural scan/save order
  const chronological = [...validItems].sort(
    (a, b) => toValidTimestamp(a.createdAt) - toValidTimestamp(b.createdAt)
  );

  for (const item of chronological) {
    const rawCustomer = String(item.customer || '').trim();
    const rawProduct = String(item.productName || '').trim();
    const itemTime = toValidTimestamp(item.createdAt);
    const itemUpdated = toValidTimestamp(item.updatedAt) || itemTime;
    const dateKey = getDateBucketKey(itemTime);
    const dateLabel = formatDateLocal(itemTime);
    const custKey = `${rawCustomer.toLowerCase()}@@${dateKey}`;
    const prodKey = `${custKey}::${rawProduct.toLowerCase()}`;

    if (!customerMap.has(custKey)) {
      customerMap.set(custKey, {
        key: custKey,
        customer: rawCustomer,
        customerLabel: rawCustomer || 'Chưa nhập khách hàng',
        dateKey,
        dateLabel,
        productsMap: new Map(),
        items: [],
        itemIds: [],
        latestAt: 0,
        oldestAt: Infinity,
        totalSerials: 0,
        totalPhotos: 0,
        hasDuplicate: false,
      });
    }

    const custGroup = customerMap.get(custKey);
    if (rawCustomer && !custGroup.customer) {
      custGroup.customer = rawCustomer;
      custGroup.customerLabel = rawCustomer;
    }
    custGroup.items.push(item);
    custGroup.itemIds.push(item.id);
    if (itemUpdated > custGroup.latestAt) custGroup.latestAt = itemUpdated;
    if (itemTime < custGroup.oldestAt) custGroup.oldestAt = itemTime;

    if (!custGroup.productsMap.has(prodKey)) {
      custGroup.productsMap.set(prodKey, {
        key: prodKey,
        customer: custGroup.customer,
        customerLabel: custGroup.customerLabel,
        dateLabel,
        productName: rawProduct,
        productLabel: rawProduct || 'Chưa nhập tên hàng hóa',
        items: [],
        itemIds: [],
        serialTokens: [],
        combinedSerial: '',
        photoCount: 0,
        latestAt: 0,
        oldestAt: Infinity,
        hasDuplicate: false,
        syncStatus: { drive: 'none', telegram: 'none', driveUrl: '' },
      });
    }

    const prodGroup = custGroup.productsMap.get(prodKey);
    if (rawProduct && !prodGroup.productName) {
      prodGroup.productName = rawProduct;
      prodGroup.productLabel = rawProduct;
    }
    prodGroup.items.push(item);
    prodGroup.itemIds.push(item.id);

    const tokens = splitDisplaySerialTokens(item.serial);
    for (const t of tokens) {
      prodGroup.serialTokens.push(t);
    }

    prodGroup.photoCount += Number(item.photoCount) || 0;
    if (itemUpdated > prodGroup.latestAt) prodGroup.latestAt = itemUpdated;
    if (itemTime < prodGroup.oldestAt) prodGroup.oldestAt = itemTime;
  }

  const customerGroups = [];
  for (const custGroup of customerMap.values()) {
    const products = [];
    let custSerials = 0;
    let custPhotos = 0;
    let custHasDup = false;

    for (const prodGroup of custGroup.productsMap.values()) {
      prodGroup.customer = custGroup.customer;
      prodGroup.customerLabel = custGroup.customerLabel;
      prodGroup.combinedSerial = prodGroup.serialTokens.join(';');
      prodGroup.hasDuplicate = prodGroup.serialTokens.some((t) => dupSet.has(normalizeSerial(t)));
      prodGroup.syncStatus = {
        drive: aggregateSyncField(prodGroup.items, 'drive'),
        telegram: aggregateSyncField(prodGroup.items, 'telegram'),
        driveUrl: prodGroup.items.find((it) => it.syncStatus?.driveUrl)?.syncStatus?.driveUrl || '',
      };

      if (prodGroup.hasDuplicate) custHasDup = true;
      custSerials += prodGroup.serialTokens.length;
      custPhotos += prodGroup.photoCount;
      products.push(prodGroup);
    }

    products.sort((a, b) => b.latestAt - a.latestAt);

    customerGroups.push({
      key: custGroup.key,
      customer: custGroup.customer,
      customerLabel: custGroup.customerLabel,
      dateKey: custGroup.dateKey,
      dateLabel: custGroup.dateLabel,
      products,
      items: custGroup.items,
      itemIds: custGroup.itemIds,
      latestAt: custGroup.latestAt,
      oldestAt: custGroup.oldestAt,
      totalSerials: custSerials,
      totalPhotos: custPhotos,
      hasDuplicate: custHasDup,
      syncStatus: {
        drive: aggregateSyncField(custGroup.items, 'drive'),
        telegram: aggregateSyncField(custGroup.items, 'telegram'),
        driveUrl: custGroup.items.find((it) => it.syncStatus?.driveUrl)?.syncStatus?.driveUrl || '',
      },
    });
  }

  // Default: newest customer entries always on top
  customerGroups.sort((a, b) => b.latestAt - a.latestAt);
  return customerGroups;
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

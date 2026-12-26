/**
 * Grouping & aggregation utilities for Quét Serial.
 * Groups saved records hierarchically by:
 *   Customer (+ Date) -> Product Name -> Combined Serials (separated by ";")
 * Always sorted newest-first by default.
 */

import { extractSerialTokens, normalizeSerial } from './db.js';
import { formatDate } from './ui.js';

export function splitDisplaySerialTokens(serial) {
  return String(serial || '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function buildDuplicateSerialTokenSet(allItems) {
  const counts = new Map();
  for (const item of allItems || []) {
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

function aggregateSyncField(items, field) {
  const statuses = items.map((it) => it.syncStatus?.[field] || 'none');
  if (statuses.some((s) => s === 'error')) return 'error';
  if (statuses.some((s) => s === 'pending')) return 'pending';
  if (statuses.length > 0 && statuses.every((s) => s === 'synced')) return 'synced';
  if (statuses.some((s) => s === 'synced')) return 'pending';
  return 'none';
}

function getDateBucketKey(ts) {
  if (!ts) return '0000-00-00';
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * Groups items by (Customer + Date) -> Product Name -> Combined Serials (separated by ";").
 * Default order is always newest first.
 */
export function groupItemsByCustomerAndProduct(items, { allItems = null } = {}) {
  const dupSet = buildDuplicateSerialTokenSet(allItems || items);
  const customerMap = new Map();

  // Process chronologically ascending so serials concatenate in natural scan/save order
  const chronological = [...(items || [])].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

  for (const item of chronological) {
    const rawCustomer = String(item.customer || '').trim();
    const rawProduct = String(item.productName || '').trim();
    const itemTime = item.createdAt || 0;
    const itemUpdated = item.updatedAt || itemTime;
    const dateKey = getDateBucketKey(itemTime);
    const dateLabel = formatDate(itemTime) || '';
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

    prodGroup.photoCount += item.photoCount || 0;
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

    // Newest products first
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

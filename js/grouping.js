/**
 * Grouping & aggregation utilities for Quét Serial.
 * Groups saved records hierarchically by:
 *   Customer -> Product Name -> Combined Serials (separated by ";")
 */

import { extractSerialTokens, normalizeSerial } from './db.js';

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

/**
 * Groups items by Customer -> Product Name -> Combined Serials (separated by ";").
 */
export function groupItemsByCustomerAndProduct(items, { allItems = null, sort = 'newest' } = {}) {
  const dupSet = buildDuplicateSerialTokenSet(allItems || items);
  const customerMap = new Map();

  // Sort input chronologically ascending so serials combine in scan/save order
  const chronological = [...(items || [])].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

  for (const item of chronological) {
    const rawCustomer = String(item.customer || '').trim();
    const rawProduct = String(item.productName || '').trim();
    const custKey = rawCustomer.toLowerCase();
    const prodKey = `${custKey}::${rawProduct.toLowerCase()}`;

    if (!customerMap.has(custKey)) {
      customerMap.set(custKey, {
        key: custKey,
        customer: rawCustomer,
        customerLabel: rawCustomer || 'Chưa nhập khách hàng',
        productsMap: new Map(),
        items: [],
        latestAt: 0,
        oldestAt: Infinity,
        totalSerials: 0,
        totalPhotos: 0,
      });
    }

    const custGroup = customerMap.get(custKey);
    if (rawCustomer && !custGroup.customer) {
      custGroup.customer = rawCustomer;
      custGroup.customerLabel = rawCustomer;
    }
    custGroup.items.push(item);

    const itemTime = item.createdAt || 0;
    const itemUpdated = item.updatedAt || itemTime;
    if (itemUpdated > custGroup.latestAt) custGroup.latestAt = itemUpdated;
    if (itemTime < custGroup.oldestAt) custGroup.oldestAt = itemTime;

    if (!custGroup.productsMap.has(prodKey)) {
      custGroup.productsMap.set(prodKey, {
        key: prodKey,
        customer: custGroup.customer,
        customerLabel: custGroup.customerLabel,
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

      custSerials += prodGroup.serialTokens.length;
      custPhotos += prodGroup.photoCount;
      products.push(prodGroup);
    }

    // Sort products within each customer group
    switch (sort) {
      case 'oldest':
        products.sort((a, b) => a.oldestAt - b.oldestAt);
        break;
      case 'name-asc':
        products.sort((a, b) => (a.productName || 'zzz').localeCompare(b.productName || 'zzz', 'vi'));
        break;
      case 'serial-asc':
        products.sort((a, b) => (a.combinedSerial || 'zzz').localeCompare(b.combinedSerial || 'zzz', 'vi'));
        break;
      default:
        products.sort((a, b) => b.latestAt - a.latestAt);
    }

    customerGroups.push({
      key: custGroup.key,
      customer: custGroup.customer,
      customerLabel: custGroup.customerLabel,
      products,
      items: custGroup.items,
      latestAt: custGroup.latestAt,
      oldestAt: custGroup.oldestAt,
      totalSerials: custSerials,
      totalPhotos: custPhotos,
    });
  }

  // Sort customer groups
  switch (sort) {
    case 'oldest':
      customerGroups.sort((a, b) => a.oldestAt - b.oldestAt);
      break;
    case 'customer-asc':
      customerGroups.sort((a, b) => (a.customer || 'zzz').localeCompare(b.customer || 'zzz', 'vi'));
      break;
    case 'name-asc':
      customerGroups.sort((a, b) =>
        (a.products[0]?.productName || 'zzz').localeCompare(b.products[0]?.productName || 'zzz', 'vi')
      );
      break;
    case 'serial-asc':
      customerGroups.sort((a, b) =>
        (a.products[0]?.combinedSerial || 'zzz').localeCompare(b.products[0]?.combinedSerial || 'zzz', 'vi')
      );
      break;
    default:
      customerGroups.sort((a, b) => b.latestAt - a.latestAt);
  }

  return customerGroups;
}

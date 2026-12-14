'use strict';

/**
 * Katalog paket Smartfren (196 SKU) dari skus.json, sama seperti menu
 * All SKU di aplikasi web smatpren: Hot SKU, kategori, subkategori,
 * pencarian, dan pagination.
 *
 * Modul murni tanpa efek samping supaya mudah dites. Setiap SKU diberi
 * `index` (posisi di skus.json) untuk dipakai di callback_data Telegram
 * yang dibatasi 64 byte.
 */

const rows = require('./skus.json');

const SKUS = rows.map((row, index) => ({ ...row, index }));

function purchaseModeList(sku) {
  return String((sku && sku.purchaseModes) || '')
    .split('|')
    .map((mode) => mode.trim().toLowerCase())
    .filter(Boolean);
}

/** Bisa dibayar potong pulsa (mode balance/pulsa). */
function canPayPulsa(sku) {
  const modes = purchaseModeList(sku);
  return modes.includes('balance') || modes.includes('pulsa');
}

/**
 * Paket yang benar-benar bisa dibeli: harga di atas 0 dan punya mode
 * pembayaran. Baris EVO (konversi, purchaseModes kosong) bukan paket
 * yang bisa ditembak, jadi dikeluarkan dari browsing/pencarian/Hot SKU.
 */
function isBuyable(sku) {
  return Boolean(sku) && Number(sku.price) > 0 && purchaseModeList(sku).length > 0;
}

function byPriceThenName(a, b) {
  return a.price - b.price || String(a.name).localeCompare(String(b.name), 'id');
}

const BUYABLE = SKUS.filter(isBuyable).sort(byPriceThenName);

/** Semua SKU yang bisa dibeli, urut harga naik lalu nama. */
function all() {
  return BUYABLE.slice();
}

/** 8 Hot SKU (hotRank 1-8), urut hotRank. */
function hotSkus() {
  return BUYABLE.filter((sku) => Number(sku.hotRank) > 0).sort(
    (a, b) => Number(a.hotRank) - Number(b.hotRank),
  );
}

function countBy(items, keyOf) {
  const counts = new Map();
  for (const item of items) {
    const key = keyOf(item);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'id'))
    .map((entry, index) => ({ ...entry, index }));
}

/**
 * Kategori yang punya paket bisa dibeli: [{ name, count, index }].
 * `index` stabil (data statis) untuk callback_data.
 */
function categories() {
  return countBy(BUYABLE, (sku) => sku.category);
}

function categoryByIndex(index) {
  return categories()[Number(index)] || null;
}

/** Subkategori dalam satu kategori: [{ name, count, index }]. */
function subcategories(category) {
  return countBy(
    BUYABLE.filter((sku) => sku.category === category),
    (sku) => sku.subcategory || '',
  );
}

function subcategoryByIndex(category, index) {
  return subcategories(category)[Number(index)] || null;
}

/** Paket dalam satu subkategori, urut harga naik lalu nama. */
function listBySubcategory(category, subcategory) {
  return BUYABLE.filter(
    (sku) => sku.category === category && (sku.subcategory || '') === (subcategory || ''),
  );
}

/**
 * Paket Unlimited untuk pintasan "Perpanjang Masa Aktif": nama mengandung
 * "Unlimited" atau subkategori "Unlimited", hanya yang bisa dibeli,
 * urut harga termurah dulu.
 */
function unlimitedSkus() {
  return BUYABLE.filter(
    (sku) =>
      String(sku.name || '').toLowerCase().includes('unlimited') ||
      String(sku.subcategory || '').toLowerCase() === 'unlimited',
  );
}

/**
 * Cari paket: kata kunci terkandung (tidak peka huruf besar/kecil) di
 * nama, kode, kategori, atau subkategori. Kata kunci kosong -> [].
 */
function search(keyword) {
  const needle = String(keyword || '').trim().toLowerCase();
  if (!needle) return [];
  return BUYABLE.filter((sku) =>
    [sku.name, sku.code, sku.category, sku.subcategory]
      .some((field) => String(field || '').toLowerCase().includes(needle)),
  );
}

/** SKU berdasarkan kode persis (tidak peka huruf besar/kecil), atau null. */
function byCode(code) {
  const wanted = String(code || '').trim().toLowerCase();
  if (!wanted) return null;
  return SKUS.find((sku) => String(sku.code).toLowerCase() === wanted) || null;
}

/** SKU berdasarkan index di skus.json, atau null bila di luar rentang. */
function byIndex(index) {
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i >= SKUS.length) return null;
  return SKUS[i];
}

/**
 * Potong daftar jadi satu halaman. Halaman di luar rentang dijepit ke
 * halaman terdekat yang valid. page mulai dari 0.
 */
function paginate(items, page, perPage) {
  const list = Array.isArray(items) ? items : [];
  const size = Math.max(1, Math.floor(Number(perPage)) || 1);
  const total = list.length;
  const pages = Math.max(1, Math.ceil(total / size));
  let current = Math.floor(Number(page)) || 0;
  if (current < 0) current = 0;
  if (current > pages - 1) current = pages - 1;
  return {
    items: list.slice(current * size, current * size + size),
    page: current,
    pages,
    total,
  };
}

module.exports = {
  all,
  hotSkus,
  unlimitedSkus,
  categories,
  categoryByIndex,
  subcategories,
  subcategoryByIndex,
  listBySubcategory,
  search,
  byCode,
  byIndex,
  isBuyable,
  canPayPulsa,
  paginate,
};

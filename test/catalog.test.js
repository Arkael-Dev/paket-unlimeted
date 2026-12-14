'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const catalog = require('../catalog');

test('all hanya berisi SKU yang bisa dibeli, urut harga naik', () => {
  const items = catalog.all();
  assert.equal(items.length, 192);
  for (const sku of items) assert.ok(catalog.isBuyable(sku), sku.code);
  for (let i = 1; i < items.length; i += 1) {
    assert.ok(items[i - 1].price <= items[i].price, 'harga harus naik');
  }
});

test('hotSkus berisi 8 Hot SKU urut hotRank', () => {
  const hot = catalog.hotSkus();
  assert.equal(hot.length, 8);
  assert.deepEqual(
    hot.map((sku) => sku.hotRank),
    [1, 2, 3, 4, 5, 6, 7, 8],
  );
  assert.equal(hot[0].code, 'NS8GB1D');
  for (const sku of hot) assert.ok(catalog.isBuyable(sku), sku.code);
});

test('unlimitedSkus otomatis: hanya buyable, semua Unlimited, urut harga', () => {
  const items = catalog.unlimitedSkus();
  assert.ok(items.length > 8, 'harus lebih dari satu halaman');
  for (const sku of items) {
    assert.ok(catalog.isBuyable(sku), sku.code);
    assert.ok(
      sku.name.toLowerCase().includes('unlimited') ||
        String(sku.subcategory).toLowerCase() === 'unlimited',
      `${sku.code} harus Unlimited`,
    );
  }
  for (let i = 1; i < items.length; i += 1) {
    assert.ok(items[i - 1].price <= items[i].price, 'harga harus naik');
  }
  // Termurah untuk perpanjang masa aktif ada di paling atas.
  assert.equal(items[0].code, 'UNL10GB1DNMR');
  assert.equal(items[0].price, 10000);
  // Semua paket subkategori Unlimited ikut masuk.
  const subUnlimited = catalog.listBySubcategory('Internet', 'Unlimited');
  for (const sku of subUnlimited) {
    assert.ok(items.some((item) => item.code === sku.code), sku.code);
  }
});

test('categories berisi hitungan buyable saja, tanpa EVO', () => {
  const cats = catalog.categories();
  const byName = Object.fromEntries(cats.map((cat) => [cat.name, cat.count]));
  assert.deepEqual(byName, {
    Internet: 108,
    'Add On': 55,
    International: 28,
    'Package Detail': 1,
  });
  assert.equal(
    cats.reduce((sum, cat) => sum + cat.count, 0),
    192,
  );
  for (const cat of cats) {
    assert.equal(catalog.categoryByIndex(cat.index).name, cat.name);
  }
  assert.equal(catalog.categoryByIndex(99), null);
});

test('subcategories berisi hitungan yang benar', () => {
  const subs = catalog.subcategories('Internet');
  const byName = Object.fromEntries(subs.map((sub) => [sub.name, sub.count]));
  assert.deepEqual(byName, {
    'Kuota Nonstop': 40,
    Combo: 31,
    Unlimited: 13,
    'Paket Plus Google Gemini': 12,
    'Paling Dicari Warga': 8,
    '5G+': 3,
    'Penawaran Terbaik': 1,
  });
  assert.equal(
    subs.reduce((sum, sub) => sum + sub.count, 0),
    108,
  );
  for (const sub of subs) {
    assert.equal(catalog.subcategoryByIndex('Internet', sub.index).name, sub.name);
    assert.equal(catalog.listBySubcategory('Internet', sub.name).length, sub.count);
  }
  assert.deepEqual(catalog.subcategories('EVO'), []);
  assert.deepEqual(catalog.subcategories('Tidak Ada'), []);
});

test('listBySubcategory urut harga naik dan hanya buyable', () => {
  const items = catalog.listBySubcategory('Internet', 'Unlimited');
  assert.equal(items.length, 13);
  for (const sku of items) {
    assert.equal(sku.category, 'Internet');
    assert.equal(sku.subcategory, 'Unlimited');
    assert.ok(catalog.isBuyable(sku), sku.code);
  }
  for (let i = 1; i < items.length; i += 1) {
    assert.ok(items[i - 1].price <= items[i].price, 'harga harus naik');
  }
  // Subkategori kosong (Package Detail) tetap bisa didaftar.
  assert.equal(catalog.listBySubcategory('Package Detail', '').length, 1);
});

test('search tidak peka huruf besar/kecil dan mencari di semua field', () => {
  const lower = catalog.search('unlimited');
  const upper = catalog.search('UNLIMITED');
  assert.ok(lower.length > 0);
  assert.deepEqual(
    lower.map((sku) => sku.code),
    upper.map((sku) => sku.code),
  );
  for (const sku of lower) assert.ok(catalog.isBuyable(sku), sku.code);
  // Kode SKU juga bisa dicari.
  assert.ok(catalog.search('UNL2GB3D').some((sku) => sku.code === 'UNL2GB3D'));
  // Kategori dan subkategori ikut dicari.
  assert.ok(catalog.search('roaming').length > 0);
  assert.ok(catalog.search('international').length > 0);
  // Tidak ada hasil dan kata kunci kosong.
  assert.deepEqual(catalog.search('zzzqqq-tidak-ada'), []);
  assert.deepEqual(catalog.search(''), []);
  assert.deepEqual(catalog.search('   '), []);
  // Hasil urut harga naik.
  for (let i = 1; i < lower.length; i += 1) {
    assert.ok(lower[i - 1].price <= lower[i].price, 'harga harus naik');
  }
});

test('isBuyable mengeluarkan harga 0 dan baris EVO', () => {
  assert.equal(catalog.isBuyable({ price: 0, purchaseModes: 'balance|pulsa' }), false);
  assert.equal(catalog.isBuyable({ price: -1000, purchaseModes: 'balance|pulsa' }), false);
  assert.equal(catalog.isBuyable({ price: 50000, purchaseModes: '' }), false);
  assert.equal(catalog.isBuyable({ price: 5000, purchaseModes: 'balance|pulsa' }), true);
  assert.equal(catalog.isBuyable(null), false);
  for (const code of [
    'EVO_0_49999',
    'EVO_50000_99999',
    'EVO_100000_199999',
    'EVO_200000_100000000',
  ]) {
    assert.equal(catalog.isBuyable(catalog.byCode(code)), false, code);
  }
});

test('canPayPulsa membaca purchaseModes', () => {
  assert.equal(catalog.canPayPulsa({ purchaseModes: 'balance|pulsa' }), true);
  assert.equal(catalog.canPayPulsa({ purchaseModes: 'qris' }), false);
  assert.equal(catalog.canPayPulsa({ purchaseModes: '' }), false);
  assert.equal(catalog.canPayPulsa(null), false);
});

test('byCode dan byIndex menemukan SKU yang sama', () => {
  const sku = catalog.byCode('UNL2GB3D');
  assert.ok(sku);
  assert.equal(sku.name.includes('Unlimited'), true);
  assert.equal(catalog.byCode('unl2gb3d').code, 'UNL2GB3D');
  assert.equal(catalog.byIndex(sku.index).code, 'UNL2GB3D');
  assert.equal(catalog.byCode('KODE-TIDAK-ADA'), null);
  assert.equal(catalog.byCode(''), null);
  assert.equal(catalog.byIndex(-1), null);
  assert.equal(catalog.byIndex(196), null);
  assert.equal(catalog.byIndex('abc'), null);
});

test('paginate menghitung halaman dan menjepit halaman di luar rentang', () => {
  const items = Array.from({ length: 40 }, (_, i) => i);
  assert.deepEqual(catalog.paginate(items, 0, 8), {
    items: [0, 1, 2, 3, 4, 5, 6, 7],
    page: 0,
    pages: 5,
    total: 40,
  });
  assert.deepEqual(catalog.paginate(items, 4, 8).items, [32, 33, 34, 35, 36, 37, 38, 39]);
  assert.equal(catalog.paginate(items, 99, 8).page, 4);
  assert.equal(catalog.paginate(items, -3, 8).page, 0);
  const partial = catalog.paginate(items.slice(0, 26), 3, 8);
  assert.equal(partial.pages, 4);
  assert.deepEqual(partial.items, [24, 25]);
  assert.deepEqual(catalog.paginate([], 0, 8), { items: [], page: 0, pages: 1, total: 0 });
  assert.deepEqual(catalog.paginate([], 5, 8), { items: [], page: 0, pages: 1, total: 0 });
});

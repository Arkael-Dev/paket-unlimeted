'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const catalog = require('../catalog');
const {
  ADMIN_ONLY_SKUS,
  isAdminOnlyCode,
  normalizeSkuInput,
  friendlyQrisError,
  prefixCandidates,
  findSkuSuggestion,
  isUnlimitedPackage,
  mysfDeeplink,
} = require('../botutil');

test('ADMIN_ONLY_SKUS sama seperti web dan isAdminOnlyCode tidak peka huruf', () => {
  assert.deepEqual(ADMIN_ONLY_SKUS, ['UNL40K28D5G_CLM', 'UNL45K28D5G_CLM', 'UNL50K28D5G_CLM', 'UNL55K28D5G_CLM', 'UNL60K28D5G_CLM', 'UNL65K28D5G_CLM', 'UNL70K28D5G_CLM', 'UNL75K28D5G_CLM', 'UNL80K28D5G_CLM', 'UNL85K28D5G_CLM', 'UNL90K28D5G_CLM']);
  assert.equal(isAdminOnlyCode('UNL40K28D5G_CLM'), true);
  assert.equal(isAdminOnlyCode('UNL45K28D5G_CLM'), true);
  assert.equal(isAdminOnlyCode(' unl40k28d5g_clm '), true);
  assert.equal(isAdminOnlyCode('UNL40K28'), false);
  assert.equal(isAdminOnlyCode(''), false);
  assert.equal(isAdminOnlyCode(null), false);
});

test('normalizeSkuInput menerima kode polos apa adanya', () => {
  assert.equal(normalizeSkuInput('UNL40K28D5G_CLM'), 'UNL40K28D5G_CLM');
  assert.equal(normalizeSkuInput('  UNL40K28  '), 'UNL40K28');
  assert.equal(normalizeSkuInput(''), '');
  assert.equal(normalizeSkuInput(null), '');
});

test('normalizeSkuInput mengambil kode dari link checkout yang ditempel', () => {
  assert.equal(
    normalizeSkuInput('sf.2ez.top/checkout?code=UNL40K28'),
    'UNL40K28',
  );
  assert.equal(
    normalizeSkuInput('https://sf.2ez.top/checkout?code=UNL40K28D5G_CLM'),
    'UNL40K28D5G_CLM',
  );
  assert.equal(
    normalizeSkuInput('https://sf.2ez.top/checkout?ref=x&code=UNL40K28D5G_CLM&lang=id'),
    'UNL40K28D5G_CLM',
  );
  assert.equal(normalizeSkuInput('code=UNL40K28'), 'UNL40K28');
  assert.equal(normalizeSkuInput('sf.2ez.top/checkout?code='), '');
  assert.equal(normalizeSkuInput('sf.2ez.top/checkout'), '');
});

test('friendlyQrisError menerjemahkan ER 10 seperti web', () => {
  const expected =
    'QRIS Smartfren menolak paket ini (ER 10), kemungkinan paket ini tidak bisa dibayar QRIS. Coba bayar potong pulsa.';
  assert.equal(friendlyQrisError(new Error('ER 10: paket tidak tersedia')), expected);
  assert.equal(friendlyQrisError(new Error('er10')), expected);
  assert.equal(friendlyQrisError(new Error('Paket tidak tersedia')), expected);
});

test('friendlyQrisError meneruskan error lain apa adanya', () => {
  assert.equal(friendlyQrisError(new Error('Jaringan timeout')), 'Jaringan timeout');
  assert.equal(friendlyQrisError(null), 'Pembelian gagal.');
  assert.equal(friendlyQrisError(new Error('')), 'Pembelian gagal.');
});

test('findSkuSuggestion melengkapi kode parsial yang unik di katalog nyata', () => {
  const suggestion = findSkuSuggestion('UNL40K28', catalog.all());
  assert.ok(suggestion);
  assert.equal(suggestion.code, 'UNL40K28D5G_CLM');
  assert.equal(findSkuSuggestion('unl40k28', catalog.all()).code, 'UNL40K28D5G_CLM');
});

test('findSkuSuggestion menolak kode persis, ambigu, dan yang tidak ada', () => {
  const skus = catalog.all();
  assert.equal(findSkuSuggestion('UNL40K28D5G_CLM', skus), null);
  assert.equal(findSkuSuggestion('UNL', skus), null);
  assert.ok(prefixCandidates('UNL', skus).length > 1);
  assert.equal(findSkuSuggestion('KODETIDAKADA123', skus), null);
  assert.deepEqual(prefixCandidates('KODETIDAKADA123', skus), []);
  assert.equal(findSkuSuggestion('', skus), null);
  assert.equal(findSkuSuggestion('UNL40K28', null), null);
});

test('tombol mySF bot lewat halaman web admin, bukan langsung mysf.id yang 404 dari Telegram', () => {
  assert.equal(isUnlimitedPackage({ name: 'Unlimited 5G - 28 Hari', subcategory: '' }), true);
  assert.equal(isUnlimitedPackage({ name: 'Paket Lain', subcategory: 'Unlimited' }), true);
  assert.equal(isUnlimitedPackage({ name: 'Nonstop 8GB', subcategory: 'Nonstop' }), false);
  assert.equal(isUnlimitedPackage(null), false);
  assert.equal(
    mysfDeeplink({ code: 'UNL40K28D5G_CLM' }),
    'https://arkaelpaket.us.ci/mysf/UNL40K28D5G_CLM',
  );
});

test('tombol Buka di mySF bot khusus owner, tidak untuk user biasa', () => {
  const bot = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  assert.ok(bot.includes('isOwnerCtx(ctx) && isUnlimitedPackage(pkg)'));
  // Hanya satu tombol mySF tersisa (jalur owner); jalur gated user biasa bersih.
  assert.equal((bot.match(/Buka di mySF/g) || []).length, 1);
});

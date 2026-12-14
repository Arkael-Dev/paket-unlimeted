'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const catalog = require('../catalog');
const {
  ADMIN_ONLY_SKUS,
  isAdminOnlyCode,
  normalizeSkuInput,
  friendlyQrisError,
  prefixCandidates,
  findSkuSuggestion,
} = require('../botutil');

test('ADMIN_ONLY_SKUS sama seperti web dan isAdminOnlyCode tidak peka huruf', () => {
  assert.deepEqual(ADMIN_ONLY_SKUS, ['UNL40K28D5G_CLM', 'UNL50K28D5G_CLM']);
  assert.equal(isAdminOnlyCode('UNL40K28D5G_CLM'), true);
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

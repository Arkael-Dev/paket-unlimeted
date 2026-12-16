const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createXlHandler } = require('../xl');

test('Axis: menu terpisah berlabel Axis, callback axis:, sesi sendiri', async () => {
  const sent = [];
  const sessions = { get: () => null, set() {}, delete() {} };
  const axis = createXlHandler({
    operator: 'axis',
    sendMessage: async (chatId, text, extra) => sent.push({ text, extra }),
    answerCallback: async () => {},
    sessions,
  });
  await axis.handleCallback({ id: '1', data: 'axis:menu', from: { id: 7 }, message: { chat: { id: 7, type: 'private' } } });
  assert.match(sent[0].text, /Axis/);
  assert.match(sent[0].text, /Login Axis/);
  const buttons = sent[0].extra.reply_markup.inline_keyboard.flat();
  assert.ok(buttons.some((b) => b.callback_data === 'axis:login'));
  assert.ok(!buttons.some((b) => String(b.callback_data).startsWith('xl:')));
  const bot = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  assert.match(bot, /Menu Axis/);
  assert.match(bot, /axis-sessions\.enc/);
  assert.match(bot, /operator: 'axis'/);
});

test('Axis: label percobaan di tombol menu utama dan teks menu Axis, XL tidak', async () => {
  const bot = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  assert.match(bot, /text: 'Menu Axis \(Percobaan\)', callback_data: 'axis:menu'/);
  assert.doesNotMatch(bot, /text: 'Menu XL \(Percobaan\)'/);

  const sessions = { get: () => null, set() {}, delete() {} };
  const sentAxis = [];
  const axis = createXlHandler({
    operator: 'axis',
    sendMessage: async (chatId, text, extra) => sentAxis.push({ text, extra }),
    answerCallback: async () => {},
    sessions,
  });
  await axis.handleCallback({ id: '1', data: 'axis:menu', from: { id: 7 }, message: { chat: { id: 7, type: 'private' } } });
  assert.match(sentAxis[0].text, /tahap percobaan/);

  const sentXl = [];
  const xl = createXlHandler({
    sendMessage: async (chatId, text, extra) => sentXl.push({ text, extra }),
    answerCallback: async () => {},
    sessions,
  });
  await xl.handleCallback({ id: '2', data: 'xl:menu', from: { id: 7 }, message: { chat: { id: 7, type: 'private' } } });
  assert.doesNotMatch(sentXl[0].text, /percobaan/i);
  assert.match(sentXl[0].text, /Login XL/);
});

test('Axis: store kosong tampilkan alternatif, bukan Gagal; XL tetap error lama', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'xl.js'), 'utf8');
  assert.match(src, /Paket di Toko untuk nomor Axis kamu lagi kosong/);
  assert.match(src, /callback_data: 'xl:segments'/);
  assert.match(src, /callback_data: 'xl:family'/);
  assert.match(src, /callback_data: 'xl:hot'/);
  assert.match(src, /throw new Error\('Tidak ada paket di store\.'\)/);
  // Gabung results + results_price_only dan retry text_search Axis saja.
  assert.match(src, /data\.results_price_only/);
  assert.match(src, /operator === 'axis'\) packages = await search\('Internet'\)/);
  assert.match(src, /\[xl\] store operator=/);
});

test('Axis login: menu tanpa katalog XL, XL tetap lengkap', async () => {
  const sessions = { get: () => ({ phone: '083100000000' }), set() {}, delete() {} };
  async function menu(operator) {
    const sent = [];
    const h = createXlHandler({ operator, sendMessage: async (c, text, extra) => sent.push({ text, extra }), answerCallback: async () => {}, sessions });
    await h.handleCallback({ id: '1', data: operator + ':menu', from: { id: 7 }, message: { chat: { id: 7, type: 'private' } } });
    return sent[0];
  }
  const axis = await menu('axis');
  assert.match(axis.text, /Katalog paket Axis belum tersedia/);
  const ab = axis.extra.reply_markup.inline_keyboard.flat().map((b) => b.text);
  assert.ok(ab.includes('Profil & Pulsa'));
  assert.ok(!ab.some((t) => /Promo|Paket di Toko|Daftar Family|Tukar Bonus|Paket HOT|Paket Tersimpan/.test(t)));
  const xl = await menu('xl');
  const xb = xl.extra.reply_markup.inline_keyboard.flat().map((b) => b.text);
  assert.ok(xb.includes('Paket di Toko') && xb.includes('Paket HOT'));
});

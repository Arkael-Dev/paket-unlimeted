'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createOrdersStore } = require('../orders');
const { createBuyerHandler, createBuyerSessionsStore } = require('../buyer');
const { createStore } = require('../store');
const { formatRp, normalizeMdn, validateMdn } = require('../smartfren');

const OWNER_ID = '111222333';
const BUYER = { id: 998877, username: 'pembeli', first_name: 'Pembeli' };
const OTHER = { id: 776655, username: 'oranglain', first_name: 'Orang' };
const MDN = '6288800000002';
const SKU = 'UNL40K28D5G_CLM';
const PRICE = 40000;

function setup(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arkael-buyer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const orders = createOrdersStore({ file: path.join(dir, 'orders.json') });
  const sessions = createBuyerSessionsStore({
    file: path.join(dir, 'buyer-sessions.enc'),
    secret: 'secret-tes-buyer-123456',
  });
  const calls = {
    messages: [],
    answers: [],
    requestOtp: [],
    verifyOtp: [],
    refreshAuth: [],
    buy: [],
  };
  const sfStub = {
    formatRp,
    normalizeMdn,
    validateMdn,
    async requestOtp(mdn) {
      calls.requestOtp.push(mdn);
    },
    async verifyOtp(mdn, otp) {
      calls.verifyOtp.push({ mdn, otp });
      if (otp !== '123456') throw new Error('Kode OTP salah.');
      return {
        sessionId: 'sesi-pembeli',
        sessionExp: Math.floor(Date.now() / 1000) + 3600,
        mdn,
        refreshToken: 'refresh-pembeli-rahasia',
      };
    },
    async refreshAuth(refreshToken, mdn) {
      calls.refreshAuth.push({ refreshToken, mdn });
      if (options.refreshFails) throw new Error('Sesi berakhir.');
      return {
        sessionId: 'sesi-pembeli-refresh',
        sessionExp: Math.floor(Date.now() / 1000) + 3600,
        mdn,
        refreshToken,
      };
    },
    async getAccount() {
      return {
        mdn: MDN,
        balance: options.balance ?? 100000,
        validUntil: '',
        locationName: 'Jakarta',
      };
    },
    async getPackageDetail(sessionId, code) {
      return { code, name: 'Unlimited 5G - 28 Hari', price: PRICE, validity: '28 Hari' };
    },
    async buyWithBalance(sessionId, pkg, locationName) {
      calls.buy.push({ sessionId, pkg, locationName });
      if (options.buyFails) {
        return { success: false, message: 'Paket tidak tersedia untuk nomor ini.', status: '0' };
      }
      return { success: true, message: 'Paket berhasil diaktifkan.', status: '1' };
    },
  };
  const handler = createBuyerHandler({
    orders,
    ownerId: OWNER_ID,
    sf: sfStub,
    findPackage: (code) =>
      code === SKU
        ? { code: SKU, name: 'Unlimited 5G - 28 Hari', price: PRICE, validity: '28 Hari' }
        : null,
    sessions,
    formatRp,
    async sendMessage(chatId, text, extra) {
      calls.messages.push({ chatId, text, extra });
      return { message_id: calls.messages.length };
    },
    async answerCallback(id, text, showAlert) {
      calls.answers.push({ id, text, showAlert });
    },
  });
  return { orders, sessions, handler, calls, dir };
}

function approvedOrder(orders, buyer = BUYER) {
  const order = orders.create({ mdn: MDN, sku: SKU, fee: 5000 });
  return orders.update(order.id, {
    status: 'approved',
    telegramChatId: buyer.id,
    telegramUserId: buyer.id,
    decidedAt: new Date().toISOString(),
  });
}

function textMessage(text, from = BUYER) {
  return { message_id: 1, chat: { id: from.id }, from, text };
}

function callback(action, orderId, from = BUYER) {
  return {
    id: 'cb-' + action + '-' + Math.random(),
    from,
    data: `buy1:${action}:${orderId}`,
    message: { message_id: 9, chat: { id: from.id } },
  };
}

function buttonsOf(call) {
  return (call.extra?.reply_markup?.inline_keyboard || []).flat();
}

/** Jalankan alur sampai layar konfirmasi (nomor benar + OTP benar). */
async function loginToConfirm(handler, order) {
  await handler.handleCallback(callback('start', order.id));
  await handler.handleMessage(textMessage('088800000002'));
  await handler.handleMessage(textMessage('123456'));
}

test('/start pembeli approved ditawari tombol aktivasi; tanpa order approved tidak', async (t) => {
  const { orders, handler, calls } = setup(t);
  assert.equal(await handler.offerActivation(BUYER.id, BUYER.id), false);
  assert.equal(calls.messages.length, 0);

  const order = approvedOrder(orders);
  assert.equal(await handler.offerActivation(BUYER.id, BUYER.id), true);
  const offer = calls.messages.at(-1);
  assert.match(offer.text, /sudah disetujui/);
  assert.match(offer.text, /sekali pakai/);
  const buttons = buttonsOf(offer);
  assert.equal(buttons.length, 1);
  assert.equal(buttons[0].text, 'Aktifkan Paket (Potong Pulsa)');
  assert.equal(buttons[0].callback_data, `buy1:start:${order.id}`);
});

test('alur penuh: nomor beda ditolak, OTP benar, konfirmasi, beli sukses, order used, owner dinotifikasi', async (t) => {
  const { orders, sessions, handler, calls } = setup(t);
  const order = approvedOrder(orders);

  await handler.handleCallback(callback('start', order.id));
  assert.match(calls.messages.at(-1).text, /Login dulu dengan nomor Smartfren/);

  // Nomor beda dari order: ditolak, OTP tidak dikirim.
  await handler.handleMessage(textMessage('088123456789'));
  assert.match(calls.messages.at(-1).text, /Nomor ditolak/);
  assert.equal(calls.requestOtp.length, 0);

  // Nomor sama (format 08): OTP dikirim.
  await handler.handleMessage(textMessage('088800000002'));
  assert.deepEqual(calls.requestOtp, [MDN]);
  assert.match(calls.messages.at(-1).text, /Kode OTP sudah dikirim/);

  // OTP salah sekali, lalu benar.
  await handler.handleMessage(textMessage('000000'));
  assert.match(calls.messages.at(-1).text, /OTP ditolak/);
  await handler.handleMessage(textMessage('123456'));

  // Sesi pembeli tersimpan terenkripsi per pengguna.
  assert.equal(sessions.get(BUYER.id).mdn, MDN);
  assert.equal(sessions.get(BUYER.id).refreshToken, 'refresh-pembeli-rahasia');

  // Layar konfirmasi: paket, harga, pulsa, tombol eksplisit.
  const confirm = calls.messages.at(-1);
  assert.match(confirm.text, /Unlimited 5G - 28 Hari/);
  assert.match(confirm.text, /Harga: Rp 40\.000/);
  assert.match(confirm.text, /Pulsa kamu: Rp 100\.000/);
  const buttons = buttonsOf(confirm);
  assert.equal(buttons[0].text, 'Ya, Potong Pulsa Rp 40.000');
  assert.equal(buttons[0].callback_data, `buy1:confirm:${order.id}`);
  assert.equal(buttons[1].text, 'Batal');

  // Konfirmasi: beli sukses, order used, pembeli + owner diberi tahu.
  await handler.handleCallback(callback('confirm', order.id));
  assert.equal(calls.buy.length, 1);
  assert.equal(calls.buy[0].pkg.code, SKU);
  assert.equal(calls.buy[0].pkg.price, PRICE);
  const after = orders.get(order.id);
  assert.equal(after.status, 'used');
  assert.ok(after.usedAt);

  const buyerMsg = calls.messages.find(
    (m) => m.chatId === BUYER.id && /sudah aktif/.test(m.text),
  );
  assert.ok(buyerMsg);
  assert.match(buyerMsg.text, /sekali pakai/);
  const ownerMsg = calls.messages.find((m) => String(m.chatId) === OWNER_ID);
  assert.ok(ownerMsg);
  assert.match(ownerMsg.text, new RegExp(order.id));
  assert.match(ownerMsg.text, new RegExp(MDN));
  assert.match(ownerMsg.text, new RegExp(SKU));
});

test('sekali pakai: aktivasi kedua order sama ditolak dan /start tidak ditawari lagi', async (t) => {
  const { orders, handler, calls } = setup(t);
  const order = approvedOrder(orders);
  await loginToConfirm(handler, order);
  await handler.handleCallback(callback('confirm', order.id));
  assert.equal(orders.get(order.id).status, 'used');
  assert.equal(calls.buy.length, 1);

  // Tombol aktivasi lama ditekan lagi: ditolak, tidak beli lagi.
  await handler.handleCallback(callback('start', order.id));
  assert.match(calls.answers.at(-1).text, /sudah dipakai/);
  assert.match(calls.answers.at(-1).text, /bayar biaya admin lagi/);
  await handler.handleCallback(callback('confirm', order.id));
  assert.match(calls.answers.at(-1).text, /sudah dipakai/);
  assert.equal(calls.buy.length, 1);

  // /start sesudah used: tidak ada tawaran aktivasi.
  const before = calls.messages.length;
  assert.equal(await handler.offerActivation(BUYER.id, BUYER.id), false);
  assert.equal(calls.messages.length, before);
});

test('OTP salah 3 kali: alur dimulai ulang, order tetap approved', async (t) => {
  const { orders, handler, calls } = setup(t);
  const order = approvedOrder(orders);
  await handler.handleCallback(callback('start', order.id));
  await handler.handleMessage(textMessage('088800000002'));
  await handler.handleMessage(textMessage('000001'));
  await handler.handleMessage(textMessage('000002'));
  await handler.handleMessage(textMessage('000003'));
  assert.match(calls.messages.at(-1).text, /dimulai ulang/);
  assert.equal(buttonsOf(calls.messages.at(-1))[0].callback_data, `buy1:start:${order.id}`);
  assert.equal(orders.get(order.id).status, 'approved');
  // Pesan berikutnya bukan lagi input OTP.
  assert.equal(await handler.handleMessage(textMessage('123456')), false);
});

test('beli gagal upstream: order tetap approved, error jelas, bisa coba lagi sampai sukses', async (t) => {
  const options = { buyFails: true };
  const { orders, handler, calls } = setup(t, options);
  const order = approvedOrder(orders);
  await loginToConfirm(handler, order);
  await handler.handleCallback(callback('confirm', order.id));

  assert.equal(orders.get(order.id).status, 'approved');
  const failMsg = calls.messages.at(-1);
  assert.match(failMsg.text, /Gagal mengaktifkan paket: Paket tidak tersedia/);
  assert.match(failMsg.text, /tidak hangus/);
  assert.equal(buttonsOf(failMsg)[0].callback_data, `buy1:start:${order.id}`);

  // Coba lagi: sesi tersimpan dipakai, tanpa OTP ulang.
  options.buyFails = false;
  const otpCalls = calls.requestOtp.length;
  await handler.handleCallback(callback('start', order.id));
  assert.equal(calls.requestOtp.length, otpCalls);
  assert.equal(calls.refreshAuth.length, 1);
  assert.match(calls.messages.at(-1).text, /Konfirmasi aktivasi paket/);
  await handler.handleCallback(callback('confirm', order.id));
  assert.equal(orders.get(order.id).status, 'used');
});

test('pulsa kurang: tidak ada tombol potong pulsa, order tetap approved', async (t) => {
  const { orders, handler, calls } = setup(t, { balance: 10000 });
  const order = approvedOrder(orders);
  await loginToConfirm(handler, order);
  const confirm = calls.messages.at(-1);
  assert.match(confirm.text, /Pulsa tidak cukup, kurang Rp 30\.000/);
  const buttons = buttonsOf(confirm);
  assert.ok(!buttons.some((b) => b.callback_data.startsWith('buy1:confirm:')));
  assert.equal(buttons[0].text, 'Cek Lagi');
  assert.equal(orders.get(order.id).status, 'approved');
  assert.equal(calls.buy.length, 0);
});

test('orang lain tidak bisa aktivasi; order rejected/expired/used ditolak', async (t) => {
  const { orders, handler, calls } = setup(t);
  const order = approvedOrder(orders);

  await handler.handleCallback(callback('start', order.id, OTHER));
  assert.match(calls.answers.at(-1).text, /bukan milik kamu/);
  await handler.handleCallback(callback('confirm', order.id, OTHER));
  assert.match(calls.answers.at(-1).text, /bukan milik kamu/);
  assert.equal(calls.buy.length, 0);
  assert.equal(orders.get(order.id).status, 'approved');

  for (const status of ['rejected', 'expired', 'used', 'proof_received']) {
    const o = orders.create({ mdn: MDN, sku: SKU, fee: 5000 });
    orders.update(o.id, { status, telegramChatId: BUYER.id, telegramUserId: BUYER.id });
    await handler.handleCallback(callback('start', o.id));
    assert.equal(calls.answers.at(-1).showAlert, true, status);
    assert.equal(orders.get(o.id).status, status);
  }
  assert.equal(calls.buy.length, 0);
});

test('sesi pembeli: file terpisah terenkripsi mode 600, sesi owner tidak tersentuh', async (t) => {
  const { sessions, dir } = setup(t);
  const ownerStore = createStore({ dataDir: dir, secret: 'secret-tes-buyer-123456' });
  ownerStore.save({ mdn: '6288800000001', refreshToken: 'refresh-owner' });
  const ownerFile = path.join(dir, 'session.enc');
  const ownerBefore = fs.readFileSync(ownerFile, 'utf8');

  sessions.set(BUYER.id, { mdn: MDN, refreshToken: 'refresh-pembeli-rahasia' });
  sessions.set(OTHER.id, { mdn: '6288800000003', refreshToken: 'refresh-lain' });

  const buyerFile = path.join(dir, 'buyer-sessions.enc');
  assert.ok(fs.existsSync(buyerFile));
  const raw = fs.readFileSync(buyerFile, 'utf8');
  assert.ok(!raw.includes('refresh-pembeli-rahasia'));
  assert.ok(!raw.includes(MDN));
  assert.equal(fs.statSync(buyerFile).mode & 0o777, 0o600);

  assert.equal(sessions.get(BUYER.id).refreshToken, 'refresh-pembeli-rahasia');
  assert.equal(sessions.get(OTHER.id).mdn, '6288800000003');
  sessions.clear(BUYER.id);
  assert.equal(sessions.get(BUYER.id), null);
  assert.equal(sessions.get(OTHER.id).refreshToken, 'refresh-lain');

  // File sesi owner utuh persis seperti sebelum sesi pembeli ditulis.
  assert.equal(fs.readFileSync(ownerFile, 'utf8'), ownerBefore);
  assert.equal(ownerStore.load().refreshToken, 'refresh-owner');
});

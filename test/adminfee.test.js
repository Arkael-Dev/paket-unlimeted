'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createOrdersStore } = require('../orders');
const { createAdminFeeHandler } = require('../adminfee');
const { formatRp } = require('../smartfren');

const OWNER_ID = '111222333';
const USER = { id: 998877, username: 'pembeli', first_name: 'Pembeli' };
const USER_CHAT = 998877;
const MDN = '6288800000002';
const SKU = 'UNL40K28D5G_CLM';

function setup(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arkael-adminfee-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'orders.json');
  const orders = createOrdersStore({ file, ...(options.store || {}) });
  const calls = { messages: [], photos: [], answers: [], edits: [] };
  const handler = createAdminFeeHandler({
    orders,
    ownerId: OWNER_ID,
    formatRp,
    async sendMessage(chatId, text, extra) {
      calls.messages.push({ chatId, text, extra });
      return { message_id: calls.messages.length };
    },
    async sendPhoto(chatId, photo, caption, extra) {
      if (options.failForward) throw new Error('jaringan putus');
      calls.photos.push({ chatId, photo, caption, extra });
      return { message_id: 555 };
    },
    async answerCallback(id, text, showAlert) {
      calls.answers.push({ id, text, showAlert });
    },
    async editCaption(chatId, messageId, caption) {
      calls.edits.push({ chatId, messageId, caption });
    },
  });
  return { orders, handler, calls, file };
}

function photoMessage(caption, from = USER) {
  return {
    message_id: 10,
    chat: { id: from.id },
    from,
    caption,
    photo: [
      { file_id: 'foto-kecil', width: 90, height: 90 },
      { file_id: 'foto-besar', width: 800, height: 800 },
    ],
  };
}

function decisionCallback(action, orderId, fromId = OWNER_ID) {
  return {
    id: 'cb-' + action,
    from: { id: Number(fromId) },
    data: `fee:${action}:${orderId}`,
    message: { message_id: 555, chat: { id: Number(OWNER_ID) } },
  };
}

test('non-owner teks /start dan /menu: hanya instruksi bukti, tanpa menu', async (t) => {
  const { handler, calls } = setup(t);
  await handler.handleNonOwnerMessage({
    message_id: 1,
    chat: { id: USER_CHAT },
    from: USER,
    text: '/start',
  });
  await handler.handleNonOwnerMessage({
    message_id: 2,
    chat: { id: USER_CHAT },
    from: USER,
    text: '/menu',
  });
  assert.equal(calls.messages.length, 2);
  for (const call of calls.messages) {
    assert.equal(call.chatId, USER_CHAT);
    assert.match(call.text, /bukti pembayaran biaya admin/i);
    assert.match(call.text, /arkaelpaket\.us\.ci/);
    assert.equal(call.extra, undefined); // tidak ada keyboard menu owner
  }
  assert.equal(calls.photos.length, 0);
});

test('foto + kode valid: diteruskan ke owner dengan tombol, status proof_received', async (t) => {
  const { orders, handler, calls } = setup(t);
  const order = orders.create({ mdn: MDN, sku: SKU, fee: 5000 });
  await handler.handleNonOwnerMessage(photoMessage('bukti bayar ' + order.id.toLowerCase()));

  const after = orders.get(order.id);
  assert.equal(after.status, 'proof_received');
  assert.ok(after.proofAt);
  assert.equal(after.telegramChatId, USER_CHAT);
  assert.equal(after.telegramUserId, USER.id);

  assert.equal(calls.photos.length, 1);
  const forwarded = calls.photos[0];
  assert.equal(String(forwarded.chatId), OWNER_ID);
  assert.equal(forwarded.photo, 'foto-besar'); // ukuran terbesar
  assert.match(forwarded.caption, new RegExp(order.id));
  assert.match(forwarded.caption, new RegExp(MDN));
  assert.match(forwarded.caption, new RegExp(SKU));
  assert.match(forwarded.caption, /5\.000/);
  assert.match(forwarded.caption, /@pembeli/);
  const buttons = forwarded.extra.reply_markup.inline_keyboard[0];
  assert.deepEqual(
    buttons.map((b) => b.callback_data),
    [`fee:approve:${order.id}`, `fee:reject:${order.id}`],
  );

  assert.equal(calls.messages.length, 1);
  assert.equal(calls.messages[0].chatId, USER_CHAT);
  assert.match(calls.messages[0].text, /diterima/);
  assert.match(calls.messages[0].text, /persetujuan admin/);
});

test('foto tanpa kode / kode salah / kedaluwarsa: ditolak jelas, tidak diteruskan', async (t) => {
  const { orders, handler, calls } = setup(t);
  await handler.handleNonOwnerMessage(photoMessage('ini buktinya kak'));
  assert.match(calls.messages.at(-1).text, /kode order tidak terbaca/i);

  await handler.handleNonOwnerMessage(photoMessage('AP-ABC234'));
  assert.match(calls.messages.at(-1).text, /tidak ditemukan/i);

  const staleStore = createOrdersStore({
    file: orders.file,
    now: () => Date.now() - 3 * 60 * 60 * 1000,
  });
  const stale = staleStore.create({ mdn: MDN, sku: SKU, fee: 5000 });
  await handler.handleNonOwnerMessage(photoMessage(stale.id));
  assert.match(calls.messages.at(-1).text, /kedaluwarsa/i);
  assert.equal(orders.get(stale.id).status, 'expired');

  assert.equal(calls.photos.length, 0);
});

test('bukti duplikat dan order sudah diproses: tidak diteruskan lagi', async (t) => {
  const { orders, handler, calls } = setup(t);
  const order = orders.create({ mdn: MDN, sku: SKU, fee: 5000 });
  await handler.handleNonOwnerMessage(photoMessage(order.id));
  await handler.handleNonOwnerMessage(photoMessage(order.id));
  assert.equal(calls.photos.length, 1);
  assert.match(calls.messages.at(-1).text, /sudah diterima/);

  orders.update(order.id, { status: 'approved' });
  await handler.handleNonOwnerMessage(photoMessage(order.id));
  assert.equal(calls.photos.length, 1);
  assert.match(calls.messages.at(-1).text, /sudah disetujui/);
});

test('gagal meneruskan ke owner: status kembali pending_proof, pengguna diminta kirim ulang', async (t) => {
  const { orders, handler, calls } = setup(t, { failForward: true });
  const order = orders.create({ mdn: MDN, sku: SKU, fee: 5000 });
  await handler.handleNonOwnerMessage(photoMessage(order.id));
  assert.equal(orders.get(order.id).status, 'pending_proof');
  assert.match(calls.messages.at(-1).text, /kirim ulang/i);
});

test('owner approve: status approved, pengguna diberi tahu, pesan owner diubah', async (t) => {
  const { orders, handler, calls } = setup(t);
  const order = orders.create({ mdn: MDN, sku: SKU, fee: 5000 });
  await handler.handleNonOwnerMessage(photoMessage(order.id));
  calls.messages.length = 0;

  const handled = await handler.handleDecisionCallback(decisionCallback('approve', order.id));
  assert.equal(handled, true);
  const after = orders.get(order.id);
  assert.equal(after.status, 'approved');
  assert.ok(after.decidedAt);

  assert.equal(calls.answers.at(-1).text, 'Disetujui.');
  assert.equal(calls.edits.length, 1);
  assert.match(calls.edits[0].caption, /DISETUJUI/);
  assert.match(calls.edits[0].caption, new RegExp(order.id));

  assert.equal(calls.messages.length, 1);
  assert.equal(calls.messages[0].chatId, USER_CHAT);
  assert.match(calls.messages[0].text, /disetujui/);
  assert.match(calls.messages[0].text, /Bayar Potong Pulsa/);
  assert.match(calls.messages[0].text, /sekali pakai/);
  const activateButtons = calls.messages[0].extra.reply_markup.inline_keyboard[0];
  assert.equal(activateButtons.length, 1);
  assert.equal(activateButtons[0].text, 'Aktifkan Paket (Potong Pulsa)');
  assert.equal(activateButtons[0].callback_data, `buy1:start:${order.id}`);
});

test('owner reject: status rejected, pengguna diberi tahu buat order baru', async (t) => {
  const { orders, handler, calls } = setup(t);
  const order = orders.create({ mdn: MDN, sku: SKU, fee: 5000 });
  await handler.handleNonOwnerMessage(photoMessage(order.id));
  calls.messages.length = 0;

  await handler.handleDecisionCallback(decisionCallback('reject', order.id));
  assert.equal(orders.get(order.id).status, 'rejected');
  assert.equal(calls.answers.at(-1).text, 'Ditolak.');
  assert.match(calls.edits[0].caption, /DITOLAK/);
  assert.equal(calls.messages[0].chatId, USER_CHAT);
  assert.match(calls.messages[0].text, /ditolak/);
  assert.match(calls.messages[0].text, /order baru/);
});

test('non-owner tidak bisa approve; callback basi aman; callback lain bukan urusan handler', async (t) => {
  const { orders, handler, calls } = setup(t);
  const order = orders.create({ mdn: MDN, sku: SKU, fee: 5000 });
  await handler.handleNonOwnerMessage(photoMessage(order.id));

  // Pengguna mencoba menekan tombol Setujui sendiri.
  const handled = await handler.handleDecisionCallback(
    decisionCallback('approve', order.id, USER.id),
  );
  assert.equal(handled, true);
  assert.equal(orders.get(order.id).status, 'proof_received');
  assert.match(calls.answers.at(-1).text, /hanya untuk admin/);

  // Owner approve, lalu callback yang sama ditekan lagi (basi).
  await handler.handleDecisionCallback(decisionCallback('approve', order.id));
  assert.equal(orders.get(order.id).status, 'approved');
  await handler.handleDecisionCallback(decisionCallback('reject', order.id));
  assert.equal(orders.get(order.id).status, 'approved'); // tidak berubah
  assert.match(calls.answers.at(-1).text, /sudah diproses/);

  // Callback bukan biaya admin: handler mengembalikan false.
  const other = await handler.handleDecisionCallback({
    id: 'cb-menu',
    from: { id: Number(OWNER_ID) },
    data: 'menu',
    message: { message_id: 1, chat: { id: Number(OWNER_ID) } },
  });
  assert.equal(other, false);
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  createComplaintHandler,
  MAX_COMPLAINT_LENGTH,
  MAX_REPLY_LENGTH,
  AWAITING_TTL_MS,
  REPLY_TTL_MS,
} = require('../complaint');

const OWNER_ID = '999';
const user = { id: 111, first_name: 'Budi', last_name: 'Santoso', username: 'budi_s' };
const owner = { id: 999, first_name: 'Admin' };

function harness(extraDeps = {}) {
  const sent = [];
  const answers = [];
  const flowStarts = [];
  let clock = 1_700_000_000_000;
  const handler = createComplaintHandler({
    ownerId: OWNER_ID,
    sendMessage: async (chatId, text, extra) => {
      sent.push({ chatId: String(chatId), text, extra });
    },
    answerCallback: async (id, text, showAlert) => {
      answers.push({ id, text, showAlert });
    },
    menuKeyboard: () => ({ inline_keyboard: [[{ text: 'Menu Utama', callback_data: 'menu' }]] }),
    onFlowStart: (userId) => flowStarts.push(String(userId)),
    now: () => clock,
    ...extraDeps,
  });
  return {
    handler,
    sent,
    answers,
    flowStarts,
    advance: (ms) => { clock += ms; },
    to: (chatId) => sent.filter((m) => m.chatId === String(chatId)),
  };
}

function privateMsg(from, text) {
  return { from, chat: { id: from.id, type: 'private' }, text };
}

async function submitComplaint(h, from = user, text = 'Paket saya belum aktif') {
  await h.handler.startComplaint(privateMsg(from, '/komplain'));
  assert.equal(await h.handler.handleMessage(privateMsg(from, text)), true);
  const ownerMsg = h.to(OWNER_ID).at(-1);
  const button = ownerMsg.extra.reply_markup.inline_keyboard.flat()[0];
  return { ownerMsg, button };
}

test('komplain: menu/perintah meminta keluhan, diteruskan ke owner dengan identitas + tombol Balas', async () => {
  const h = harness();
  await h.handler.startComplaint(privateMsg(user, '/komplain'));
  assert.match(h.to(user.id)[0].text, /Komplain ke admin/);
  assert.match(h.to(user.id)[0].text, /Jangan kirim kode OTP/);
  assert.deepEqual(h.flowStarts, ['111']);

  assert.equal(await h.handler.handleMessage(privateMsg(user, 'Paket saya belum aktif')), true);
  const ownerMsg = h.to(OWNER_ID)[0];
  assert.match(ownerMsg.text, /Komplain baru/);
  assert.match(ownerMsg.text, /Nama: Budi Santoso/);
  assert.match(ownerMsg.text, /Username: @budi_s/);
  assert.match(ownerMsg.text, /ID Telegram: 111/);
  assert.match(ownerMsg.text, /Paket saya belum aktif/);
  const button = ownerMsg.extra.reply_markup.inline_keyboard.flat()[0];
  assert.equal(button.text, 'Balas');
  // Callback hanya token buram, bukan ID pengguna target.
  assert.match(button.callback_data, /^komplain:balas:[a-f0-9]{18}$/);
  assert.doesNotMatch(button.callback_data, /111/);
  assert.match(h.to(user.id).at(-1).text, /Komplain terkirim ke admin/);
  // State menunggu keluhan selesai: pesan berikutnya bukan komplain lagi.
  assert.equal(await h.handler.handleMessage(privateMsg(user, 'halo lagi')), false);
});

test('komplain: /komplain <isi> langsung terkirim; callback menu Komplain membuka prompt', async () => {
  const h = harness();
  await h.handler.startComplaint(privateMsg(user, '/komplain pulsa terpotong'), 'pulsa terpotong');
  assert.match(h.to(OWNER_ID)[0].text, /pulsa terpotong/);

  const h2 = harness();
  assert.equal(await h2.handler.handleCallback({
    id: 'cb1',
    data: 'komplain:start',
    from: user,
    message: { chat: { id: user.id, type: 'private' } },
  }), true);
  assert.match(h2.to(user.id)[0].text, /Komplain ke admin/);
  assert.equal(h2.handler.hasActive(user.id), true);
});

test('balas: owner tekan Balas lalu ketik, terkirim ke user dengan label balasan admin', async () => {
  const h = harness();
  const { button } = await submitComplaint(h);
  assert.equal(await h.handler.handleCallback({
    id: 'cb2',
    data: button.callback_data,
    from: owner,
    message: { chat: { id: owner.id, type: 'private' } },
  }), true);
  assert.match(h.to(OWNER_ID).at(-1).text, /Membalas komplain dari Budi Santoso \(@budi_s\) \(ID 111\)/);
  assert.match(h.to(OWNER_ID).at(-1).text, /\/batal/);
  assert.equal(h.handler.hasActive(owner.id), true);

  assert.equal(await h.handler.handleMessage(privateMsg(owner, 'Sudah kami cek, paket aktif ya.')), true);
  const reply = h.to(user.id).at(-1);
  assert.match(reply.text, /^Balasan admin:/);
  assert.match(reply.text, /Sudah kami cek, paket aktif ya\./);
  assert.match(h.to(OWNER_ID).at(-1).text, /Balasan terkirim ke Budi Santoso/);
  // Pending selesai: pesan owner berikutnya tidak terkirim ke user.
  assert.equal(await h.handler.handleMessage(privateMsg(owner, 'pesan biasa')), false);
  assert.equal(h.to(user.id).filter((m) => /pesan biasa/.test(m.text)).length, 0);
});

test('balas: hanya owner, token palsu/kedaluwarsa ditolak, target tidak bisa diarahkan callback', async () => {
  const h = harness();
  const { button } = await submitComplaint(h);

  // Non-owner menekan Balas (mis. meneruskan tombolnya) ditolak.
  await h.handler.handleCallback({
    id: 'cb3', data: button.callback_data, from: user,
    message: { chat: { id: user.id, type: 'private' } },
  });
  assert.match(h.answers.at(-1).text, /hanya untuk admin/);
  assert.equal(h.handler.hasActive(owner.id), false);

  // Token karangan dari owner pun tidak mengarah ke siapa pun.
  await h.handler.handleCallback({
    id: 'cb4', data: 'komplain:balas:0123456789abcdef01', from: owner,
    message: { chat: { id: owner.id, type: 'private' } },
  });
  assert.match(h.answers.at(-1).text, /kedaluwarsa atau tidak berlaku/);
  assert.equal(h.handler.hasActive(owner.id), false);

  // Callback berisi ID pengguna mentah tidak diterima sebagai target.
  await h.handler.handleCallback({
    id: 'cb5', data: 'komplain:balas:111', from: owner,
    message: { chat: { id: owner.id, type: 'private' } },
  });
  assert.match(h.answers.at(-1).text, /kedaluwarsa atau tidak berlaku/);
  assert.equal(await h.handler.handleMessage(privateMsg(owner, 'tidak ke mana-mana')), false);
});

test('balas: /batal (cancel) owner membatalkan pending reply', async () => {
  const h = harness();
  const { button } = await submitComplaint(h);
  await h.handler.handleCallback({
    id: 'cb6', data: button.callback_data, from: owner,
    message: { chat: { id: owner.id, type: 'private' } },
  });
  assert.equal(h.handler.cancel(owner.id), true);
  assert.equal(await h.handler.handleMessage(privateMsg(owner, 'batal terkirim')), false);
  assert.equal(h.to(user.id).filter((m) => /batal terkirim/.test(m.text)).length, 0);
});

test('kedaluwarsa: menunggu keluhan dan menunggu balasan owner', async () => {
  const h = harness();
  await h.handler.startComplaint(privateMsg(user, '/komplain'));
  h.advance(AWAITING_TTL_MS + 1);
  assert.equal(await h.handler.handleMessage(privateMsg(user, 'keluhan telat')), true);
  assert.match(h.to(user.id).at(-1).text, /kedaluwarsa/);
  assert.equal(h.to(OWNER_ID).length, 0);

  const h2 = harness();
  const { button } = await submitComplaint(h2);
  await h2.handler.handleCallback({
    id: 'cb7', data: button.callback_data, from: owner,
    message: { chat: { id: owner.id, type: 'private' } },
  });
  h2.advance(REPLY_TTL_MS + 1);
  assert.equal(await h2.handler.handleMessage(privateMsg(owner, 'balasan telat')), true);
  assert.match(h2.to(OWNER_ID).at(-1).text, /kedaluwarsa/);
  assert.equal(h2.to(user.id).filter((m) => /balasan telat/.test(m.text)).length, 0);
});

test('grup ditolak: komplain dan tombol Balas hanya chat pribadi', async () => {
  const h = harness();
  const groupMsg = { from: user, chat: { id: -100123, type: 'supergroup' }, text: '/komplain' };
  assert.equal(await h.handler.startComplaint(groupMsg, 'keluhan grup'), false);
  assert.equal(await h.handler.handleMessage({ ...groupMsg, text: 'keluhan grup' }), false);
  assert.equal(h.sent.length, 0);

  const { button } = await submitComplaint(h);
  await h.handler.handleCallback({
    id: 'cb8', data: button.callback_data, from: owner,
    message: { chat: { id: -100123, type: 'supergroup' } },
  });
  assert.match(h.answers.at(-1).text, /chat pribadi/);
  assert.equal(h.handler.hasActive(owner.id), false);
});

test('batas panjang: keluhan dan balasan terlalu panjang ditolak, state tetap jalan', async () => {
  const h = harness();
  await h.handler.startComplaint(privateMsg(user, '/komplain'));
  assert.equal(
    await h.handler.handleMessage(privateMsg(user, 'x'.repeat(MAX_COMPLAINT_LENGTH + 1))),
    true,
  );
  assert.match(h.to(user.id).at(-1).text, /terlalu panjang/);
  assert.equal(h.to(OWNER_ID).length, 0);
  // Masih bisa kirim versi pendek sesudahnya.
  assert.equal(await h.handler.handleMessage(privateMsg(user, 'versi pendek')), true);
  assert.match(h.to(OWNER_ID)[0].text, /versi pendek/);

  const button = h.to(OWNER_ID)[0].extra.reply_markup.inline_keyboard.flat()[0];
  await h.handler.handleCallback({
    id: 'cb9', data: button.callback_data, from: owner,
    message: { chat: { id: owner.id, type: 'private' } },
  });
  assert.equal(
    await h.handler.handleMessage(privateMsg(owner, 'y'.repeat(MAX_REPLY_LENGTH + 1))),
    true,
  );
  assert.match(h.to(OWNER_ID).at(-1).text, /terlalu panjang/);
  assert.equal(h.handler.hasActive(owner.id), true);
  assert.equal(await h.handler.handleMessage(privateMsg(owner, 'balasan pendek')), true);
  assert.match(h.to(user.id).at(-1).text, /balasan pendek/);
});

test('gagal kirim ke owner: pengguna diberi tahu, tidak ada pemetaan tersisa', async () => {
  const sent = [];
  const handler = createComplaintHandler({
    ownerId: OWNER_ID,
    sendMessage: async (chatId, text, extra) => {
      if (String(chatId) === OWNER_ID) throw new Error('blocked');
      sent.push({ chatId: String(chatId), text, extra });
    },
    answerCallback: async () => {},
  });
  await handler.startComplaint(privateMsg(user, '/komplain'), 'keluhan');
  assert.match(sent.at(-1).text, /gagal terkirim/);
  assert.equal(handler.hasActive(user.id), false);
});

test('routing bot.js: menu Komplain semua user, /komplain, callback, /batal membatalkan', () => {
  const bot = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  assert.match(bot, /require\('\.\/complaint'\)/);
  assert.match(bot, /ownerId: OWNER_ID,\s+sendMessage,\s+answerCallback,\s+menuKeyboard/);
  assert.match(bot, /text: 'Komplain', callback_data: 'komplain:start'/);
  assert.match(bot, /cmd === '\/komplain'[\s\S]*?complaint\.startComplaint\(msg/);
  assert.match(bot, /data === 'komplain:start' \|\| data\.startsWith\('komplain:balas:'\)[\s\S]*?complaint\.handleCallback\(cb\)/);
  // Perintah selain /komplain (termasuk /batal) dan tombol lain
  // mengakhiri alur komplain/balas; keluhan/balasan didahulukan dari
  // alur aktivasi pembeli.
  assert.match(bot, /peekCmd !== '\/komplain'\) complaint\.cancel\(ctx\.userId\)/);
  assert.match(bot, /complaint\.cancel\(cb\.from\.id\)/);
  assert.ok(
    bot.indexOf('await complaint.handleMessage(msg)')
      < bot.indexOf('await buyer.handleMessage(msg)'),
  );
  // Memulai komplain/balas mengakhiri alur Smartfren/XL/Axis/pembeli.
  assert.match(bot, /onFlowStart: \(userId\) => \{[\s\S]*?xl\.reset\(userId\);[\s\S]*?axis\.reset\(userId\);[\s\S]*?buyer\.reset\(userId\);/);
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createXlHandler, createXlSessionsStore, _internals } = require('../xl');

test('normalizePhone menerima format 08 dan 62', () => {
  assert.deepEqual(_internals.normalizePhone('087731992088'), {
    national: '087731992088',
    international: '6287731992088',
    valid: true,
  });
  assert.equal(_internals.normalizePhone('6287731992088').valid, true);
  assert.equal(_internals.normalizePhone('123').valid, false);
});

test('xdata encrypt/decrypt roundtrip dan padding dipertahankan', () => {
  const plain = JSON.stringify({ is_enterprise: false, lang: 'en' });
  const encrypted = _internals.encryptXdata(plain, 1766000000000);
  assert.equal(_internals.decryptXdata(encrypted, 1766000000000), plain);
});

test('resolveAmount fork: overwrite menang, tanpa indeks harga item terakhir', () => {
  const items = [{ item_price: 10000 }, { item_price: 2500 }];
  assert.equal(_internals.resolveAmount(items, -1, -1), 2500);
  assert.equal(_internals.resolveAmount(items, 7000, -1), 7000);
  assert.equal(_internals.resolveAmount(items, -1, 0), 0);
});

test('timestamp GMT+7 format fork', () => {
  assert.match(_internals.tsGmt7WithoutColon(new Date()), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}\+0700$/);
  assert.match(_internals.javaLikeTimestamp(new Date()), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{2}\+07:00$/);
});

test('sesi XL terenkripsi per Telegram ID', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xl-sessions-'));
  const file = path.join(dir, 'xl-sessions.enc');
  const store = createXlSessionsStore({ file, secret: 'test-secret' });
  store.set(111, { phone: '0877', refreshToken: 'token-rahasia' });
  assert.equal(store.get(111).phone, '0877');
  assert.equal(store.get(222), null);
  assert.equal(fs.readFileSync(file, 'utf8').includes('token-rahasia'), false);
  store.delete(111);
  assert.equal(store.get(111), null);
});

test('handler XL terbuka untuk semua pengguna di chat pribadi', async () => {
  const sent = [];
  const answers = [];
  const sessions = {
    get: () => null,
    set: () => {},
    delete: () => {},
  };
  const handler = createXlHandler({
    ownerId: '111',
    sendMessage: async (chatId, text) => { sent.push({ chatId, text }); },
    answerCallback: async (id, text, alert) => { answers.push({ id, text, alert }); },
    sessions,
    formatRp: (n) => `Rp${n}`,
  });
  assert.equal(await handler.showMenu({ chatId: 222, userId: 222 }), true);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Belum login/);
  const handled = await handler.handleCallback({
    id: 'cb1',
    from: { id: 222 },
    data: 'xl:menu',
    message: { chat: { id: 222, type: 'private' } },
  });
  assert.equal(handled, true);
  assert.equal(sent.length, 2);
  const groupHandled = await handler.handleCallback({
    id: 'cb2',
    from: { id: 222 },
    data: 'xl:menu',
    message: { chat: { id: -100, type: 'supergroup' } },
  });
  assert.equal(groupHandled, true);
  assert.equal(answers.at(-1).alert, true);
  assert.equal(sent.length, 2);
});

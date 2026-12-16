'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createTriHandler, normalizePhone } = require('../tri');

function harness() {
  const sent = [];
  const store = new Map();
  const api = {
    guest: async () => ({ deviceId: 'dev', cookies: '', authToken: 'guest' }),
    sendOtp: async () => ({ transId: 't1', cookies: '' }),
    validateOtp: async (s, t, otp) => {
      if (otp !== '123456') throw new Error('Kode OTP salah');
      return { authToken: 'tok', cookies: '' };
    },
    profile: async () => ({
      name: 'Tes', balance: 50000, activeUntil: '2027-01-01', points: 10, tier: 'Regular',
      packages: [{ ServiceName: 'Happy', EndDate: '2026-12-20', Quotas: [{ name: 'Utama', remainingQuota: 5, quotaUnit: 'GB' }] }],
    }),
    catalog: async () => [{ id: 'p1', name: 'Happy 10GB', price: 25000, quota: '10GB', validity: 30, category: 'Freedom', description: '' }],
    buyBalance: async () => ({ ok: true }),
  };
  const handler = createTriHandler({
    sendMessage: async (chatId, text, opts) => sent.push({ text, opts }),
    answerCallback: async () => {},
    sessions: {
      get: (id) => store.get(String(id)) || null,
      set: (id, v) => store.set(String(id), v),
      delete: (id) => store.delete(String(id)),
    },
    formatRp: (v) => `Rp ${Number(v).toLocaleString('id-ID')}`,
    api,
  });
  const cb = (data) => ({ id: '1', data, from: { id: 7 }, message: { chat: { id: 7, type: 'private' } } });
  const msg = (text) => ({ text, from: { id: 7 }, chat: { id: 7, type: 'private' } });
  return { sent, store, handler, cb, msg };
}

test('normalizePhone Tri', () => {
  assert.deepEqual(normalizePhone('089512345678'), { national: '089512345678', international: '6289512345678' });
  assert.equal(normalizePhone('123'), null);
});

test('login OTP, profil, katalog, beli pulsa', async () => {
  const h = harness();
  await h.handler.handleCallback(h.cb('tri:login'));
  await h.handler.handleMessage(h.msg('089512345678'));
  await h.handler.handleMessage(h.msg('000000'));
  assert.equal(h.store.size, 0);
  await h.handler.handleMessage(h.msg('123456'));
  assert.equal(h.store.get('7').msisdn, '6289512345678');
  await h.handler.handleCallback(h.cb('tri:profil'));
  assert.match(h.sent.at(-1).text, /Pulsa: Rp 50\.000/);
  await h.handler.handleCallback(h.cb('tri:katalog'));
  assert.match(h.sent.at(-1).text, /1 paket/);
  await h.handler.handleCallback(h.cb('tri:paket:0'));
  assert.match(h.sent.at(-1).text, /Happy 10GB/);
  await h.handler.handleCallback(h.cb('tri:beli:0'));
  assert.match(h.sent.at(-1).text, /berhasil/);
  await h.handler.handleCallback(h.cb('tri:logout'));
  assert.equal(h.store.size, 0);
});

test('grup ditolak', async () => {
  const h = harness();
  await h.handler.handleCallback({
    id: '1', data: 'tri:menu', from: { id: 7 },
    message: { chat: { id: -1, type: 'group' } },
  });
  assert.match(h.sent.at(-1).text, /chat pribadi/);
});

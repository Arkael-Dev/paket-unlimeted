'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const sf = require('../smartfren');

test('normalizeReward membaca hadiah dan ketersediaan', () => {
  const item = sf.normalizeReward({ id: 7, name: '1GB 1 Hari', price: 150, rewardCategoryName: ['Paket'], status: 1, stockPercentage: 50 });
  assert.equal(item.points, 150);
  assert.equal(item.category, 'Paket');
  assert.equal(item.available, true);
  assert.equal(sf.normalizeReward({ id: 8, name: 'X', price: 0, stockPercentage: 0 }).available, false);
  assert.equal(sf.normalizeReward({ name: 'tanpa id' }), null);
});

test('normalizeDaily menentukan hari berikutnya dan bisa klaim', () => {
  const daily = sf.normalizeDaily({
    isActive: true, isCheckin: false,
    dailyCheckin: [
      { day: 1, smartpoin: 50, checkinDate: '2026-12-13' },
      { day: 2, smartpoin: 75 },
      { day: 3, smartpoin: 100 },
    ],
  });
  assert.equal(daily.canClaim, true);
  assert.equal(daily.day, 2);
  assert.equal(daily.nextPoints, 75);
  const done = sf.normalizeDaily({ isCheckin: true, dailyCheckin: [{ day: 1, smartpoin: 50 }] });
  assert.equal(done.canClaim, false);
  assert.equal(done.claimedToday, true);
});

test('riwayat diklasifikasi paket/pulsa/poin dan statusnya', () => {
  assert.equal(sf.normalizeHistoryItem({ title: 'Tukar Poin 1GB', amount: 0 }).kind, 'poin');
  assert.equal(sf.normalizeHistoryItem({ title: 'Pulsa', amount: 50000 }).kind, 'pulsa');
  assert.equal(sf.normalizeHistoryItem({ title: 'Unlimited 5G', status: 'success' }).kind, 'paket');
  assert.equal(sf.normalizeHistoryItem({ title: 'X', status: 'gagal' }).status, 'failed');
  assert.equal(sf.normalizeHistoryItem({ title: 'X' }).status, 'unknown');
});

test('sanitizeRaw menyembunyikan token dan session', () => {
  const raw = sf.sanitizeRaw({ status: '0', token: 'abc', nested: { session_id: 'xyz', msg: 'ok' } });
  assert.equal(raw.token, '[disembunyikan]');
  assert.equal(raw.nested.session_id, '[disembunyikan]');
  assert.equal(raw.nested.msg, 'ok');
  assert.equal(sf.pointsLabel(2171), '2.171 poin');
});

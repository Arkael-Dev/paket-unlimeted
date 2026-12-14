'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createOrdersStore, generateOrderId, extractOrderId } = require('../orders');

const MDN = '6288800000002';
const SKU = 'UNL40K28D5G_CLM';

function tempStore(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arkael-orders-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'data', 'orders.json');
  let nowMs = options.startMs || Date.parse('2026-12-14T03:00:00.000Z');
  const store = createOrdersStore({ file, now: () => nowMs, ...options.store });
  return {
    store,
    file,
    dir,
    advance(ms) {
      nowMs += ms;
    },
    setNow(ms) {
      nowMs = ms;
    },
  };
}

test('create + get: record lengkap, id AP-XXXXXX tanpa karakter ambigu', (t) => {
  const { store } = tempStore(t);
  const order = store.create({ mdn: MDN, sku: SKU, fee: 5000 });
  assert.match(order.id, /^AP-[A-HJ-KM-NP-Z2-9]{6}$/);
  assert.equal(order.mdn, MDN);
  assert.equal(order.sku, SKU);
  assert.equal(order.fee, 5000);
  assert.equal(order.status, 'pending_proof');
  assert.equal(order.createdAt, '2026-12-14T03:00:00.000Z');
  assert.equal(order.expiresAt, '2026-12-14T05:00:00.000Z'); // +2 jam
  assert.equal(order.proofAt, null);
  assert.equal(order.decidedAt, null);
  assert.equal(order.telegramChatId, null);
  assert.equal(order.telegramUserId, null);
  assert.equal(order.usedAt, null);
  assert.deepEqual(store.get(order.id), order);
  assert.deepEqual(store.get(order.id.toLowerCase()), order);
  assert.equal(store.get('AP-TIDAK1'), null);
  assert.equal(store.get(''), null);
});

test('generateOrderId unik dan extractOrderId dari caption', () => {
  const ids = new Set();
  for (let i = 0; i < 200; i += 1) {
    const id = generateOrderId(ids);
    assert.match(id, /^AP-[A-HJ-KM-NP-Z2-9]{6}$/);
    assert.ok(!ids.has(id));
    ids.add(id);
  }
  assert.equal(extractOrderId('AP-ABC234'), 'AP-ABC234');
  assert.equal(extractOrderId('bukti bayar ap-abc234 ya kak'), 'AP-ABC234');
  assert.equal(extractOrderId('kode: AP ABC234'), 'AP-ABC234');
  assert.equal(extractOrderId('APABC234'), 'AP-ABC234');
  assert.equal(extractOrderId('sudah bayar, ini buktinya'), null);
  assert.equal(extractOrderId('aplikasi sudah dibuka'), null);
  assert.equal(extractOrderId('AP-ABC23'), null); // kependekan
  assert.equal(extractOrderId('AP-ABC2345'), null); // kepanjangan, jangan dipotong
  assert.equal(extractOrderId(''), null);
  assert.equal(extractOrderId(null), null);
});

test('update: status dan field keputusan, id/createdAt tidak bisa diubah', (t) => {
  const { store } = tempStore(t);
  const order = store.create({ mdn: MDN, sku: SKU, fee: 5000 });
  const updated = store.update(order.id, {
    status: 'proof_received',
    proofAt: '2026-12-14T03:30:00.000Z',
    telegramChatId: 998877,
    telegramUserId: 665544,
    id: 'AP-HACKED',
    createdAt: '2000-01-01T00:00:00.000Z',
  });
  assert.equal(updated.status, 'proof_received');
  assert.equal(updated.proofAt, '2026-12-14T03:30:00.000Z');
  assert.equal(updated.telegramChatId, 998877);
  assert.equal(updated.telegramUserId, 665544);
  assert.equal(updated.id, order.id);
  assert.equal(updated.createdAt, order.createdAt);
  assert.equal(store.update('AP-TIDAK1', { status: 'approved' }), null);
  assert.throws(() => store.update(order.id, { status: 'ngawur' }), TypeError);
});

test('expired: pending_proof lewat 2 jam ditandai saat dibaca dan tersimpan', (t) => {
  const { store, file, advance } = tempStore(t);
  const order = store.create({ mdn: MDN, sku: SKU, fee: 5000 });
  advance(2 * 60 * 60 * 1000 - 1000);
  assert.equal(store.get(order.id).status, 'pending_proof');
  advance(2000);
  assert.equal(store.get(order.id).status, 'expired');
  // Tersimpan di file, bukan hanya di memori.
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(onDisk.orders[0].status, 'expired');
  // Order expired tidak lagi aktif.
  assert.equal(store.findActive(MDN, SKU), null);
});

test('proof_received tidak kedaluwarsa oleh expiresAt (menunggu owner)', (t) => {
  const { store, advance } = tempStore(t);
  const order = store.create({ mdn: MDN, sku: SKU, fee: 5000 });
  store.update(order.id, { status: 'proof_received' });
  advance(24 * 60 * 60 * 1000);
  assert.equal(store.get(order.id).status, 'proof_received');
  assert.equal(store.findActive(MDN, SKU).id, order.id);
});

test('findActive + findApprovedUnused + markUsed (satu kali pakai)', (t) => {
  const { store } = tempStore(t);
  const first = store.create({ mdn: MDN, sku: SKU, fee: 5000 });
  assert.equal(store.findActive(MDN, SKU).id, first.id);
  assert.equal(store.findActive('088800000002', SKU).id, first.id); // format 08 sama
  assert.equal(store.findActive(MDN, 'SKU_LAIN'), null);
  assert.equal(store.findApprovedUnused(MDN, SKU), null);
  assert.equal(store.markUsed(first.id), null); // belum approved

  store.update(first.id, { status: 'approved', decidedAt: '2026-12-14T04:00:00.000Z' });
  assert.equal(store.findApprovedUnused(MDN, SKU).id, first.id);
  const used = store.markUsed(first.id);
  assert.equal(used.status, 'used');
  assert.ok(used.usedAt);
  assert.equal(store.findApprovedUnused(MDN, SKU), null);
  assert.equal(store.findActive(MDN, SKU), null);
  assert.equal(store.markUsed(first.id), null); // tidak bisa dipakai dua kali
});

test('order rejected tidak aktif, bisa buat order baru', (t) => {
  const { store } = tempStore(t);
  const first = store.create({ mdn: MDN, sku: SKU, fee: 5000 });
  store.update(first.id, { status: 'rejected' });
  assert.equal(store.findActive(MDN, SKU), null);
  const second = store.create({ mdn: MDN, sku: SKU, fee: 5000 });
  assert.notEqual(second.id, first.id);
  assert.equal(store.findActive(MDN, SKU).id, second.id);
});

test('persisten antar instance + baca segar sebelum mutasi', (t) => {
  const { store, file } = tempStore(t);
  const order = store.create({ mdn: MDN, sku: SKU, fee: 5000 });
  // Instance lain (proses bot) mengubah file yang sama.
  const other = createOrdersStore({ file });
  other.update(order.id, { status: 'proof_received', telegramChatId: 123 });
  // Instance pertama membaca ulang, tidak menimpa perubahan instance lain.
  assert.equal(store.get(order.id).status, 'proof_received');
  const second = store.create({ mdn: '6288800000003', sku: SKU, fee: 5000 });
  const all = other.all();
  assert.equal(all.length, 2);
  assert.equal(all.find((o) => o.id === order.id).telegramChatId, 123);
  assert.ok(all.some((o) => o.id === second.id));
  // Tidak ada file tmp tertinggal dari tulis atomik.
  const leftovers = fs
    .readdirSync(path.dirname(file))
    .filter((name) => name.includes('.tmp-'));
  assert.deepEqual(leftovers, []);
});

test('file belum ada / rusak: mulai kosong, file rusak disimpan sebagai backup', (t) => {
  const { store, file } = tempStore(t);
  assert.deepEqual(store.all(), []);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{bukan json');
  assert.deepEqual(store.all(), []);
  const backups = fs
    .readdirSync(path.dirname(file))
    .filter((name) => name.includes('.corrupt-'));
  assert.equal(backups.length, 1);
  const order = store.create({ mdn: MDN, sku: SKU, fee: 5000 });
  assert.equal(store.get(order.id).status, 'pending_proof');
});

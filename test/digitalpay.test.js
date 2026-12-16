'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createOrdersStore } = require('../orders');
const {
  DIGITAL_MARKUP, digitalTotal, createDigitalOrder, digitalCaption,
  freePayAmounts, evaluateProof,
} = require('../digitalpay');
const { merchantsFromEnv, crc16 } = require('../qrisdyn');

function tempOrders(t, nowMs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'digital-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return createOrdersStore({
    file: path.join(dir, 'orders.json'),
    now: () => nowMs,
  });
}
function tlv(tag, value) { return tag + String(value.length).padStart(2, '0') + value; }
function gopayMerchant() {
  const body = [
    tlv('00', '01'), tlv('01', '11'),
    tlv('26', tlv('00', 'COM.GO-JEK.WWW') + tlv('01', '936009143304573764')),
    tlv('53', '360'), tlv('58', 'ID'), tlv('59', 'Toko Tes'), tlv('60', 'KOTA'),
  ].join('') + '6304';
  return merchantsFromEnv({ QRIS_GOPAY: body + crc16(body) }).gopay;
}

test('markup digital 1500', () => {
  assert.equal(DIGITAL_MARKUP, 1500);
  assert.equal(digitalTotal(25000), 26500);
  assert.equal(digitalTotal(5000), 6500);
});

test('order digital: payAmount unik total+1..99, merchant, kedaluwarsa 15 menit', (t) => {
  const nowMs = Date.parse('2026-12-16T11:00:00.000Z');
  const orders = tempOrders(t, nowMs);
  const order = createDigitalOrder(orders, {
    operator: 'xl', mdn: '0812', sku: 'XL1', name: 'Paket XL', price: 25000,
    merchant: 'shopee', telegramChatId: 42, telegramUserId: 42,
    xlBuy: { items: [{ item_code: 'XL1' }], paymentFor: 'BUY_PACKAGE' },
  }, () => 36); // pilih nominal bebas ke-37 -> total+37
  assert.equal(order.kind, 'digital');
  assert.equal(order.total, 26500);
  assert.equal(order.payAmount, 26537);
  assert.equal(order.merchant, 'shopee');
  assert.equal(order.telegramUserId, 42);
  assert.deepEqual(order.xlBuy.items, [{ item_code: 'XL1' }]);
  assert.equal(Date.parse(order.expiresAt) - Date.parse(order.createdAt), 15 * 60 * 1000);
  const caption = digitalCaption(order, (n) => 'Rp' + n);
  assert.match(caption, /Bayar tepat Rp26537 \(berlaku 15 menit\)/);
  assert.match(caption, /QRIS: ShopeePay/);
  assert.match(caption, /scan dari aplikasi apa saja/i);
  assert.match(caption, /digit terakhir/);
  assert.match(caption, /Kode order: AP-/);
});

test('nominal unik menghindari bentrok order pending; penuh = null', (t) => {
  const nowMs = Date.parse('2026-12-16T11:00:00.000Z');
  const orders = tempOrders(t, nowMs);
  const info = { operator: 'smartfren', mdn: '0881', sku: 'SF1', name: 'Paket', price: 5000, merchant: 'gopay' };
  const first = createDigitalOrder(orders, info, () => 0);
  const second = createDigitalOrder(orders, info, () => 0);
  assert.equal(first.payAmount, 6501);
  assert.equal(second.payAmount, 6502); // 6501 sudah dipakai pending
  assert.deepEqual(freePayAmounts(6500, new Set([6501, 6502])).slice(0, 2), [6503, 6504]);
  // Isi semua 99 nominal pending -> order berikutnya null (antrean penuh).
  for (let n = 3; n <= 99; n += 1) createDigitalOrder(orders, info, () => 0);
  assert.equal(createDigitalOrder(orders, info, () => 0), null);
});

test('evaluateProof: cocok persis lolos, selain itu alasan untuk admin', (t) => {
  // Dibuat 18:00 WIB, bukti 18:05 WIB, dinilai 18:06 WIB.
  const createdMs = Date.parse('2026-12-16T11:00:00.000Z');
  const orders = tempOrders(t, createdMs);
  const order = createDigitalOrder(orders, {
    operator: 'smartfren', mdn: '0881', sku: 'SF1', name: 'Paket', price: 25000, merchant: 'gopay',
  }, () => 36);
  const merchant = gopayMerchant();
  const nowMs = createdMs + 6 * 60 * 1000;
  const good = {
    payment_proof: true, status: 'success', amount: 26537, total: 26537,
    merchant: 'Toko Tes', datetime: '2026-12-16T18:05', ref: 'REF123456', suspicious: false,
  };
  assert.equal(evaluateProof(order, good, merchant, nowMs).ok, true);
  // Nominal di total saja (ada biaya) tetap dikenali seperti Clipper.
  assert.equal(evaluateProof(order, { ...good, amount: 26000 }, merchant, nowMs).ok, true);

  const cases = [
    [{ ...good, amount: 26500, total: 26500 }, /tidak sama dengan nominal unik/],
    [{ ...good, status: 'pending' }, /bukan berhasil/],
    [{ ...good, merchant: 'Orang Lain' }, /bukan merchant tujuan/],
    [{ ...good, datetime: '2026-12-15T18:05' }, /di luar jendela/],
    [{ ...good, datetime: null }, /waktu transaksi tidak terbaca/],
    [{ ...good, payment_proof: false }, /bukan bukti|tidak terbaca sebagai bukti/],
    [{ ...good, suspicious: true }, /mencurigakan/],
    [{ ...good, amount: null, total: null }, /nominal.*tidak terbaca/],
  ];
  for (const [vision, pattern] of cases) {
    const result = evaluateProof(order, vision, merchant, nowMs);
    assert.equal(result.ok, false);
    assert.match(result.reasons.join('; '), pattern);
  }
  // Lewat 15 menit: tidak otomatis walau semua lain cocok.
  const late = evaluateProof(order, good, merchant, createdMs + 16 * 60 * 1000);
  assert.equal(late.ok, false);
  assert.match(late.reasons.join('; '), /kedaluwarsa/);
});

test('orders.transition satu kali pakai + hash bukti anti pakai ulang', (t) => {
  const nowMs = Date.parse('2026-12-16T11:00:00.000Z');
  const orders = tempOrders(t, nowMs);
  const order = createDigitalOrder(orders, {
    operator: 'smartfren', mdn: '0881', sku: 'SF1', name: 'Paket', price: 5000, merchant: 'gopay',
  }, () => 0);
  const approved = orders.transition(order.id, ['pending_proof'], {
    status: 'approved', proofHash: 'abc123', decidedBy: 'vision',
  });
  assert.equal(approved.status, 'approved');
  // Balapan kedua (admin/vision lain) kalah: null, status tidak berubah.
  assert.equal(orders.transition(order.id, ['pending_proof'], { status: 'approved' }), null);
  assert.equal(orders.transition(order.id, ['proof_received'], { status: 'rejected' }), null);
  assert.equal(orders.findByProofHash('abc123').id, order.id);
  assert.equal(orders.findByProofHash('lain'), null);
  assert.equal(orders.markUsed(order.id).status, 'used');
  assert.equal(orders.markUsed(order.id), null);
});

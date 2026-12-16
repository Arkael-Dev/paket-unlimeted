'use strict';
/* Bayar digital markup admin: harga asli + Rp1.500 dibayar ke QRIS
 * dinamis merchant admin (GoPay/ShopeePay, pola Clipper) dengan
 * nominal unik total+1..99 dan QR berlaku 15 menit. Pembeli kirim
 * screenshot bukti; bila vision cocok persis (nominal unik, merchant
 * tujuan, status berhasil, waktu di jendela order) order otomatis
 * disetujui lalu QRIS paket operator dibuatkan dari sesi pembeli
 * untuk dibayar admin dari uang pembeli (bukan potong pulsa pembeli,
 * bukan pembeli bayar dua kali). Ragu/tidak cocok diteruskan ke
 * admin. Pulsa tetap harga asli langsung operator. Paket khusus
 * admin Smartfren TIDAK lewat sini (biaya adminnya beda, alur lama). */
const crypto = require('node:crypto');
const { QR_TTL_MS, merchantMatches } = require('./qrisdyn');

const DIGITAL_MARKUP = 1500;

function digitalTotal(price) { return Number(price || 0) + DIGITAL_MARKUP; }

/** Nominal unik yang masih bebas: total+1..99 di luar nominal pending. */
function freePayAmounts(total, takenAmounts) {
  const taken = takenAmounts instanceof Set ? takenAmounts : new Set(takenAmounts || []);
  const free = [];
  for (let n = 1; n <= 99; n += 1) {
    if (!taken.has(total + n)) free.push(total + n);
  }
  return free;
}

/** Nominal payAmount order digital yang masih menunggu (anti bentrok). */
function pendingPayAmounts(orders) {
  return new Set(
    orders.all()
      .filter((o) => o.kind === 'digital'
        && (o.status === 'pending_proof' || o.status === 'proof_received')
        && Number(o.payAmount) > 0)
      .map((o) => Number(o.payAmount)),
  );
}

/**
 * Buat order digital QRIS dinamis. Mengembalikan order, atau null bila
 * semua nominal unik total+1..99 sedang dipakai order pending lain.
 * randomInt disuntik untuk tes.
 */
function createDigitalOrder(orders, info, randomInt) {
  const {
    operator, mdn, sku, name, price, merchant,
    telegramChatId, telegramUserId, xlBuy,
  } = info || {};
  const total = digitalTotal(price);
  const free = freePayAmounts(total, pendingPayAmounts(orders));
  if (!free.length) return null;
  const pick = typeof randomInt === 'function' ? randomInt : crypto.randomInt;
  const payAmount = free[pick(free.length)];
  return orders.create({
    mdn,
    sku,
    fee: total,
    kind: 'digital',
    operator,
    name,
    price: Number(price || 0),
    markup: DIGITAL_MARKUP,
    total,
    payAmount,
    merchant: merchant || '',
    telegramChatId: telegramChatId ?? null,
    telegramUserId: telegramUserId ?? null,
    xlBuy: xlBuy || null,
    ttlMs: QR_TTL_MS,
  });
}

function merchantLabel(order) {
  return order && order.merchant === 'shopee' ? 'ShopeePay' : 'GoPay';
}

function digitalCaption(order, formatRp) {
  const payAmount = Number(order.payAmount) || order.total;
  return [
    `Bayar Digital Admin ${order.operator === 'axis' ? 'Axis' : order.operator === 'xl' ? 'XL' : 'Smartfren'}`,
    '',
    `Paket: ${order.name || order.sku}`,
    `Harga paket: ${formatRp(order.price)}`,
    `Biaya layanan: ${formatRp(order.markup)}`,
    `Total: ${formatRp(order.total)}`,
    `Kode order: ${order.id}`,
    '',
    `Bayar tepat ${formatRp(payAmount)} (berlaku 15 menit)`,
    `QRIS: ${merchantLabel(order)}`,
    'Scan dari aplikasi apa saja (GoPay, ShopeePay, DANA, OVO, m-banking).',
    'Nominal harus pas sampai digit terakhir, ada tambahan unik 1-99 rupiah agar pesananmu dikenali.',
    '',
    `Sesudah bayar, kirim screenshot bukti ke bot ini dengan caption kode order ${order.id}.`,
    'Bukti dicek otomatis dari nominal, merchant tujuan, status berhasil, dan waktunya; bila cocok paket langsung dibelikan ke nomor kamu. Jangan bayar dua kali.',
  ].join('\n');
}

/** Angka rupiah dari hasil vision (angka atau teks "Rp26.537"). */
function visionAmount(value) {
  if (value == null || value === '') return 0;
  if (typeof value === 'number') return Math.round(value) || 0;
  return Number(String(value).replace(/[^\d,.]/g, '').replace(/[.,]\d{1,2}$/, '').replace(/[.,]/g, '')) || 0;
}

/**
 * Waktu transaksi vision (YYYY-MM-DDTHH:mm, jam tertulis di screenshot)
 * di dalam jendela order? Zona dicoba WIB/WITA/WIT seperti Clipper:
 * cukup salah satu yang masuk jendela [dibuat-5mnt, sekarang+10mnt].
 * null = tidak terbaca, false = di luar jendela.
 */
function proofTimeOk(datetime, order, nowMs) {
  const text = String(datetime || '');
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(text)) return null;
  const createdMs = Date.parse(order.createdAt || '');
  if (Number.isNaN(createdMs)) return null;
  for (const zone of ['07', '08', '09']) {
    const t = Date.parse(`${text.slice(0, 16)}:00+${zone}:00`);
    if (!Number.isNaN(t) && t >= createdMs - 5 * 60 * 1000 && t <= nowMs + 10 * 60 * 1000) {
      return true;
    }
  }
  return false;
}

/**
 * Nilai hasil vision terhadap order. Otomatis setujui HANYA bila semua
 * lolos: bukti pembayaran, status berhasil, nominal persis payAmount
 * unik (amount atau total), merchant tujuan cocok, waktu di jendela,
 * order belum kedaluwarsa, tidak mencurigakan. Selain itu reasons
 * berisi alasan untuk diteruskan ke admin (bukan penolakan sepihak).
 */
function evaluateProof(order, vision, merchant, nowMs = Date.now()) {
  const reasons = [];
  const v = vision && typeof vision === 'object' ? vision : {};
  const amount = visionAmount(v.amount);
  const total = visionAmount(v.total);
  const candidates = [amount, total].filter(Boolean);
  const payAmount = Number(order.payAmount) || 0;

  if (!payAmount) reasons.push('order tidak punya nominal unik QRIS dinamis');
  if (order.status !== 'pending_proof') reasons.push(`status order ${order.status}`);
  const expiresMs = Date.parse(order.expiresAt || '');
  if (!Number.isNaN(expiresMs) && expiresMs <= nowMs) reasons.push('QR/order sudah kedaluwarsa (15 menit)');
  if (v.payment_proof !== true) reasons.push('gambar tidak terbaca sebagai bukti pembayaran');
  if (String(v.status || '').toLowerCase() !== 'success') {
    reasons.push(`status transaksi ${v.status || 'tidak terbaca'}, bukan berhasil`);
  }
  if (!candidates.length) reasons.push('nominal di screenshot tidak terbaca');
  else if (payAmount && !candidates.includes(payAmount)) {
    reasons.push(`nominal terbaca ${candidates[0]} tidak sama dengan nominal unik ${payAmount}`);
  }
  if (!merchantMatches(v.merchant, merchant)) {
    reasons.push(`penerima "${String(v.merchant || '?').slice(0, 40)}" bukan merchant tujuan ${merchantLabel(order)}`);
  }
  const timeOk = proofTimeOk(v.datetime, order, nowMs);
  if (timeOk !== true) {
    reasons.push(timeOk === null ? 'waktu transaksi tidak terbaca' : 'waktu transaksi di luar jendela order');
  }
  if (v.suspicious === true) reasons.push('gambar terlihat mencurigakan atau diedit');
  return { ok: reasons.length === 0, reasons, amount, total, candidates };
}

module.exports = {
  DIGITAL_MARKUP,
  digitalTotal,
  freePayAmounts,
  pendingPayAmounts,
  createDigitalOrder,
  digitalCaption,
  merchantLabel,
  visionAmount,
  proofTimeOk,
  evaluateProof,
};

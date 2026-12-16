'use strict';

/**
 * Order biaya admin + bayar digital markup — modul bersama web Arkael Paket
 * dan bot Telegram @unlimitedpaket_bot. Salinan file ini di folder web
 * dan folder bot harus identik, sama seperti smartfren.js.
 *
 * Alur: pengguna membuat order di web, membayar biaya admin ke QRIS
 * merchant owner, lalu mengirim screenshot bukti + kode order ke bot.
 * Owner menyetujui/menolak dari bot. Order yang disetujui memberi hak
 * satu kali beli paket khusus admin itu dengan potong pulsa di web.
 *
 * Penyimpanan: satu file JSON bersama (env ORDERS_FILE, default
 * data/orders.json relatif folder aplikasi). Di VPS, bot diarahkan ke
 * file orders milik web lewat ORDERS_FILE. Tulis atomik (tmp + rename),
 * dan setiap operasi membaca ulang file dari disk sebelum mutasi supaya
 * perubahan dari proses lain (web/bot) tidak tertimpa data basi.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const STATUSES = [
  'pending_proof',
  'proof_received',
  'approved',
  'rejected',
  'used',
  'expired',
];

/** Order yang masih "hidup" untuk mdn+sku yang sama (anti duplikat). */
const ACTIVE_STATUSES = ['pending_proof', 'proof_received', 'approved'];

/** Batas waktu mengirim bukti pembayaran sejak order dibuat: 2 jam. */
const DEFAULT_TTL_MS = 2 * 60 * 60 * 1000;

/** Huruf/angka tanpa karakter ambigu (tanpa 0, O, 1, I, L). */
const ID_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const ID_PATTERN = /\bAP[-\s]?([A-HJ-KM-NP-Z2-9]{6})\b/i;

function generateOrderId(existingIds) {
  const taken = existingIds instanceof Set ? existingIds : new Set(existingIds || []);
  for (;;) {
    let suffix = '';
    for (let i = 0; i < 6; i += 1) {
      suffix += ID_ALPHABET[crypto.randomInt(ID_ALPHABET.length)];
    }
    const id = 'AP-' + suffix;
    if (!taken.has(id)) return id;
  }
}

/**
 * Ambil kode order dari teks bebas (caption foto bukti).
 * Menerima "AP-XXXXXX", "ap-xxxxxx", "AP XXXXXX", atau tanpa pemisah.
 * Mengembalikan kode ternormalisasi huruf besar, atau null.
 */
function extractOrderId(text) {
  const match = String(text || '').match(ID_PATTERN);
  return match ? 'AP-' + match[1].toUpperCase() : null;
}

/** Kunci banding nomor: hanya digit, awalan 0 disamakan ke 62. */
function mdnKey(mdn) {
  let digits = String(mdn || '').replace(/\D/g, '');
  if (digits.startsWith('0')) digits = '62' + digits.slice(1);
  return digits;
}

function sameMdn(a, b) {
  const keyA = mdnKey(a);
  return keyA !== '' && keyA === mdnKey(b);
}

function sameSku(a, b) {
  return String(a || '').trim().toUpperCase() === String(b || '').trim().toUpperCase();
}

/**
 * Samakan alias field bot vs web supaya satu file order dibaca sama
 * di kedua proses: name=packageName, price=basePrice. Untuk order
 * digital, fee = payAmount (nominal unik persis yang harus masuk ke
 * merchant admin); order biaya admin lama fee = biaya adminnya.
 * uniqueCode diturunkan dari payAmount-total bila belum tersimpan.
 */
function normalize(order) {
  if (!order || typeof order !== 'object') return order;
  order.name = order.name || order.packageName || '';
  order.packageName = order.packageName || order.name || '';
  order.price = Number(order.price) || Number(order.basePrice) || 0;
  order.basePrice = Number(order.basePrice) || order.price || 0;
  order.markup = Number(order.markup) || 0;
  order.total = Number(order.total) || Number(order.fee) || 0;
  order.payAmount = Number(order.payAmount) || 0;
  if (order.kind === 'digital' && order.payAmount > 0) order.fee = order.payAmount;
  else order.fee = Number(order.fee) || 0;
  order.uniqueCode = Number(order.uniqueCode)
    || (order.payAmount > order.total ? order.payAmount - order.total : 0);
  order.merchant = order.merchant || '';
  if (order.xlBuy === undefined) order.xlBuy = null;
  if (order.proofHash === undefined) order.proofHash = null;
  if (order.telegramChatId === undefined) order.telegramChatId = null;
  if (order.telegramUserId === undefined) order.telegramUserId = null;
  if (order.reissuedAt === undefined) order.reissuedAt = null;
  return order;
}

function clone(order) {
  return order ? normalize(JSON.parse(JSON.stringify(order))) : null;
}

function createOrdersStore(options = {}) {
  const rawFile =
    options.file || process.env.ORDERS_FILE || path.join(__dirname, 'data', 'orders.json');
  const file = path.isAbsolute(rawFile) ? rawFile : path.join(__dirname, rawFile);
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const ttlMs = Number(options.ttlMs) > 0 ? Number(options.ttlMs) : DEFAULT_TTL_MS;

  function readAll() {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return [];
      throw err;
    }
    try {
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed) ? parsed : parsed && parsed.orders;
      return Array.isArray(list) ? list.filter((o) => o && typeof o === 'object' && o.id) : [];
    } catch {
      // File rusak tidak boleh menghapus riwayat diam-diam: simpan salinan
      // rusaknya di samping, lalu mulai dari daftar kosong.
      try {
        fs.renameSync(file, `${file}.corrupt-${now()}`);
      } catch {
        /* abaikan; daftar kosong tetap dipakai */
      }
      return [];
    }
  }

  function writeAll(orders) {
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify({ orders }, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* abaikan bila filesystem tidak mendukung chmod */
    }
  }

  /**
   * Baca segar dari disk + tandai order pending_proof yang lewat
   * expiresAt menjadi expired (lalu simpan bila ada yang berubah).
   * Order proof_received menunggu keputusan owner, tidak ikut kedaluwarsa
   * oleh expiresAt (batas 2 jam hanya untuk mengirim bukti).
   */
  function load() {
    const orders = readAll();
    const nowMs = now();
    let changed = false;
    for (const order of orders) {
      if (order.status === 'pending_proof') {
        const expires = Date.parse(order.expiresAt || '');
        if (!Number.isNaN(expires) && expires <= nowMs) {
          order.status = 'expired';
          changed = true;
        }
      }
    }
    if (changed) writeAll(orders);
    return orders;
  }

  function create(input = {}) {
    const {
      mdn, sku, fee, kind, operator, name, price, markup, total,
      payAmount, merchant, telegramChatId, telegramUserId, xlBuy,
    } = input;
    const orders = load();
    const createdMs = now();
    // ttlMs per order (QRIS dinamis digital: 15 menit) menang atas default.
    const orderTtlMs = Number(input.ttlMs) > 0 ? Number(input.ttlMs) : ttlMs;
    const order = {
      id: generateOrderId(new Set(orders.map((o) => o.id))),
      mdn: String(mdn || ''),
      sku: String(sku || ''),
      // Digital: fee = payAmount (lihat normalize). Adminfee: biaya admin.
      fee: kind === 'digital' && Number(payAmount) > 0 ? Number(payAmount) : Number(fee) || 0,
      kind: kind || 'adminfee',
      operator: operator || 'smartfren',
      name: name || input.packageName || '',
      packageName: input.packageName || name || '',
      price: Number(price) || Number(input.basePrice) || 0,
      basePrice: Number(input.basePrice) || Number(price) || 0,
      markup: Number(markup) || 0,
      total: Number(total) || Number(fee) || 0,
      uniqueCode: Number(input.uniqueCode)
        || (Number(payAmount) > (Number(total) || Number(fee) || 0)
          ? Number(payAmount) - (Number(total) || Number(fee) || 0) : 0),
      // QRIS dinamis digital: nominal persis yang harus dibayar
      // (total + unik 1..99) dan merchant tujuannya. Order lama/web
      // tanpa field ini tetap terbaca (payAmount 0, merchant '').
      payAmount: Number(payAmount) || 0,
      merchant: merchant || '',
      // Snapshot beli XL tanpa token (item_code saja); token segar
      // diambil ulang saat paket dibelikan. Null untuk Smartfren.
      xlBuy: xlBuy && typeof xlBuy === 'object' ? xlBuy : null,
      status: 'pending_proof',
      createdAt: new Date(createdMs).toISOString(),
      expiresAt: new Date(createdMs + orderTtlMs).toISOString(),
      proofAt: null,
      proofHash: null,
      proofRef: null,
      decidedAt: null,
      decidedBy: null,
      buyState: null,
      telegramChatId: telegramChatId ?? null,
      telegramUserId: telegramUserId ?? null,
      usedAt: null,
      reissuedAt: null,
    };
    orders.push(order);
    writeAll(orders);
    return clone(order);
  }

  function get(id) {
    const wanted = String(id || '').trim().toUpperCase();
    if (!wanted) return null;
    const order = load().find((o) => String(o.id).toUpperCase() === wanted);
    return clone(order || null);
  }

  const PATCHABLE = [
    'status',
    'fee',
    'name',
    'packageName',
    'price',
    'basePrice',
    'markup',
    'total',
    'payAmount',
    'uniqueCode',
    'merchant',
    'expiresAt',
    'reissuedAt',
    'xlBuy',
    'proofAt',
    'proofHash',
    'proofRef',
    'decidedAt',
    'decidedBy',
    'buyState',
    'telegramChatId',
    'telegramUserId',
    'usedAt',
  ];

  /**
   * Update patchable fields. options.ifStatus (string/array): hanya
   * bila status sekarang cocok, selain itu null tanpa mengubah apa
   * pun — dipakai web menerbitkan ulang QR pending tanpa menimpa
   * order yang baru saja bukti masuk/disetujui admin di bot.
   */
  function update(id, patch, options = {}) {
    if (patch && patch.status !== undefined && !STATUSES.includes(patch.status)) {
      throw new TypeError(`Status order tidak dikenal: ${patch.status}`);
    }
    const wanted = String(id || '').trim().toUpperCase();
    const orders = load();
    const order = orders.find((o) => String(o.id).toUpperCase() === wanted);
    if (!order) return null;
    if (options && options.ifStatus !== undefined) {
      const allowed = Array.isArray(options.ifStatus) ? options.ifStatus : [options.ifStatus];
      if (!allowed.includes(order.status)) return null;
    }
    for (const key of PATCHABLE) {
      if (patch && patch[key] !== undefined) order[key] = patch[key];
    }
    normalize(order);
    writeAll(orders);
    return clone(order);
  }

  function latestMatching(orders, mdn, sku, statuses) {
    const matches = orders.filter(
      (o) => statuses.includes(o.status) && sameMdn(o.mdn, mdn) && sameSku(o.sku, sku),
    );
    if (!matches.length) return null;
    matches.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return clone(matches[0]);
  }

  /** Order aktif (pending_proof/proof_received/approved) untuk mdn+sku. */
  function findActive(mdn, sku) {
    return latestMatching(load(), mdn, sku, ACTIVE_STATUSES);
  }

  /** Order approved yang belum dipakai untuk mdn+sku, atau null. */
  function findApprovedUnused(mdn, sku) {
    return latestMatching(load(), mdn, sku, ['approved']);
  }

  /** Tandai order approved sebagai used (satu kali pakai). */
  function markUsed(id) {
    const order = get(id);
    if (!order || order.status !== 'approved') return null;
    return update(id, { status: 'used', usedAt: new Date(now()).toISOString() });
  }

  /**
   * Pindah status hanya bila status sekarang termasuk fromStatuses.
   * Ini kunci satu-order-satu-kali-pakai untuk persetujuan otomatis
   * screenshot vs tombol admin yang bisa balapan: yang kalah dapat
   * null dan tidak boleh memproses order yang sama dua kali.
   */
  function transition(id, fromStatuses, patch) {
    if (patch && patch.status !== undefined && !STATUSES.includes(patch.status)) {
      throw new TypeError(`Status order tidak dikenal: ${patch.status}`);
    }
    const wanted = String(id || '').trim().toUpperCase();
    const orders = load();
    const order = orders.find((o) => String(o.id).toUpperCase() === wanted);
    if (!order || !fromStatuses.includes(order.status)) return null;
    for (const key of PATCHABLE) {
      if (patch && patch[key] !== undefined) order[key] = patch[key];
    }
    normalize(order);
    writeAll(orders);
    return clone(order);
  }

  /** Order yang sudah memakai hash screenshot ini (anti pakai ulang). */
  function findByProofHash(hash) {
    if (!hash) return null;
    const order = load().find((o) => o.proofHash && o.proofHash === hash);
    return clone(order || null);
  }

  function all() {
    return load().map(clone);
  }

  return {
    file, create, get, update, transition, findByProofHash,
    findActive, findApprovedUnused, markUsed, all,
  };
}

module.exports = {
  createOrdersStore,
  generateOrderId,
  extractOrderId,
  STATUSES,
  ACTIVE_STATUSES,
  DEFAULT_TTL_MS,
};

'use strict';

/**
 * Order biaya admin paket khusus admin — modul bersama web Arkael Paket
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

function clone(order) {
  return order ? JSON.parse(JSON.stringify(order)) : null;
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

  function create({ mdn, sku, fee, kind, operator, name, price, markup, total }) {
    const orders = load();
    const createdMs = now();
    const order = {
      id: generateOrderId(new Set(orders.map((o) => o.id))),
      mdn: String(mdn || ''),
      sku: String(sku || ''),
      fee: Number(fee) || 0,
      kind: kind || 'adminfee',
      operator: operator || 'smartfren',
      name: name || '',
      price: Number(price) || 0,
      markup: Number(markup) || 0,
      total: Number(total) || Number(fee) || 0,
      status: 'pending_proof',
      createdAt: new Date(createdMs).toISOString(),
      expiresAt: new Date(createdMs + ttlMs).toISOString(),
      proofAt: null,
      decidedAt: null,
      telegramChatId: null,
      telegramUserId: null,
      usedAt: null,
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
    'proofAt',
    'decidedAt',
    'telegramChatId',
    'telegramUserId',
    'usedAt',
  ];

  function update(id, patch) {
    if (patch && patch.status !== undefined && !STATUSES.includes(patch.status)) {
      throw new TypeError(`Status order tidak dikenal: ${patch.status}`);
    }
    const wanted = String(id || '').trim().toUpperCase();
    const orders = load();
    const order = orders.find((o) => String(o.id).toUpperCase() === wanted);
    if (!order) return null;
    for (const key of PATCHABLE) {
      if (patch && patch[key] !== undefined) order[key] = patch[key];
    }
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

  function all() {
    return load().map(clone);
  }

  return { file, create, get, update, findActive, findApprovedUnused, markUsed, all };
}

module.exports = {
  createOrdersStore,
  generateOrderId,
  extractOrderId,
  STATUSES,
  ACTIVE_STATUSES,
  DEFAULT_TTL_MS,
};

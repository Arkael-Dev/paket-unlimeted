'use strict';

/**
 * Bot Telegram paket-unlimeted (@unlimitedpaket_bot).
 * Bot tembak paket Smartfren (beli/aktifkan paket, terutama perpanjang
 * masa aktif unlimited) langsung dari Telegram untuk owner dan pengguna
 * biasa. Setiap pengguna Telegram login nomor Smartfren-nya sendiri
 * (OTP) dan sesinya tersimpan terpisah per pengguna; menu tembak paket,
 * paket aktif, poin, klaim poin harian, dan riwayat sama untuk semua.
 * Paket khusus admin tetap lewat alur bukti biaya admin: pengguna
 * mengirim screenshot bukti + kode order, owner menyetujui/menolak dari
 * bot ini, lalu pembeli yang disetujui bisa mengaktifkan paketnya
 * sendiri dari bot dengan potong pulsa (sekali pakai, lihat buyer.js).
 * Hanya tombol Setujui/Tolak biaya admin yang khusus OWNER_ID.
 * Node >= 18, tanpa dependensi. Long polling Telegram Bot API.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const sf = require('./smartfren');
const catalog = require('./catalog');
const {
  isAdminOnlyCode,
  normalizeSkuInput,
  friendlyQrisError,
  prefixCandidates,
  findSkuSuggestion,
  isUnlimitedPackage,
  mysfDeeplink,
} = require('./botutil');
const { createStore } = require('./store');
const { createOrdersStore, extractOrderId } = require('./orders');
const { createAdminFeeHandler, INSTRUCTIONS: ADMIN_FEE_INSTRUCTIONS } = require('./adminfee');
const { createBuyerHandler, createBuyerSessionsStore } = require('./buyer');
const { detectOperator } = require('./operator');
const { createXlHandler, createXlSessionsStore, xlApi } = require('./xl');
const {
  createDigitalOrder, digitalCaption, digitalTotal, merchantLabel, evaluateProof,
} = require('./digitalpay');
const { merchantsFromEnv, dynamicPayload } = require('./qrisdyn');
const { readProof } = require('./proofvision');
const { aiConfig, askAi, pendingDigitalOrders, pendingSummaryText } = require('./arkaelai');
const { createComplaintHandler } = require('./complaint');
const { createIndosatHandler } = require('./indosat');
const { createTriHandler } = require('./tri');

const PAGE_SIZE = 8; // paket per halaman saat browsing katalog
const WELCOME_IMAGE_PATH = path.join(__dirname, 'assets', 'welcome.jpg');

/* ---------------- konfigurasi ---------------- */

function parseDotEnv(file) {
  const out = {};
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return out;
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key) out[key] = value;
  }
  return out;
}

// Nilai dari environment asli (mis. systemd EnvironmentFile) menang atas .env.
const env = Object.assign({}, parseDotEnv(path.join(__dirname, '.env')), process.env);
const BOT_TOKEN = (env.BOT_TOKEN || '').trim();
const OWNER_ID = (env.OWNER_ID || '').trim();
const SESSION_SECRET = env.SESSION_SECRET || '';

if (!BOT_TOKEN || !OWNER_ID || !SESSION_SECRET) {
  console.error(
    'Konfigurasi belum lengkap. Isi BOT_TOKEN, OWNER_ID, dan SESSION_SECRET di file .env (lihat .env.example).',
  );
  process.exit(1);
}
if (SESSION_SECRET.length < 16) {
  console.error('SESSION_SECRET terlalu pendek, minimal 16 karakter.');
  process.exit(1);
}

sf.setLang(env.SF_LANG || 'id');
const store = createStore({ secret: SESSION_SECRET });
// Order biaya admin dipakai bersama web Arkael Paket. Di VPS, ORDERS_FILE
// di .env bot harus menunjuk file orders milik web.
const orders = createOrdersStore({ file: env.ORDERS_FILE || undefined });

/* ---------------- util ---------------- */

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function truncate(text, max) {
  const value = String(text || '');
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** Error jaringan mentah (fetch failed) tidak ditampilkan ke user. */
function friendlyErrorMessage(err) {
  const message = err && err.message ? String(err.message) : '';
  if ((err && err.code === 'SF_NETWORK') || /fetch failed|network|timed out|timeout|ECONN|ENOTFOUND|EAI_AGAIN/i.test(message)) {
    return 'Koneksi ke server sedang terganggu. Coba lagi beberapa saat lagi.';
  }
  return message || 'Terjadi gangguan. Coba lagi beberapa saat lagi.';
}

const MONTHS = [
  'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
  'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember',
];

function formatDate(value) {
  if (value === undefined || value === null || value === '') return '-';
  const raw = String(value).trim();
  const isoDate = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (isoDate) return `${Number(isoDate[3])} ${MONTHS[Number(isoDate[2]) - 1]} ${isoDate[1]}`;
  const dmyDate = raw.match(/^(\d{2})[-/](\d{2})[-/](\d{4})$/);
  if (dmyDate) return `${Number(dmyDate[1])} ${MONTHS[Number(dmyDate[2]) - 1]} ${dmyDate[3]}`;
  let ms = null;
  if (/^\d{10}$/.test(raw)) ms = Number(raw) * 1000;
  else if (/^\d{13}$/.test(raw)) ms = Number(raw);
  else {
    const naive = raw.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2})?)$/);
    const parsed = naive
      ? Date.parse(`${naive[1]}T${naive[2]}+07:00`)
      : Date.parse(raw);
    if (!Number.isNaN(parsed)) ms = parsed;
  }
  if (ms === null) return raw;
  try {
    const formatted = new Intl.DateTimeFormat('id-ID', {
      timeZone: 'Asia/Jakarta',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(ms));
    return `${formatted} WIB`;
  } catch {
    return raw;
  }
}

/* ---------------- Telegram API ---------------- */

async function tg(method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload || {}),
    signal: AbortSignal.timeout(40000),
  });
  const json = await res.json().catch(() => null);
  if (!json || !json.ok) {
    const description = (json && json.description) || `HTTP ${res.status}`;
    const err = new Error(`Telegram: ${description}`);
    err.telegramStatus = res.status;
    throw err;
  }
  return json.result;
}

async function tgForm(method, form) {
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(60000),
  });
  const json = await res.json().catch(() => null);
  if (!json || !json.ok) {
    const description = (json && json.description) || `HTTP ${res.status}`;
    throw new Error(`Telegram: ${description}`);
  }
  return json.result;
}

function sendMessage(chatId, text, extra = {}) {
  return tg('sendMessage', {
    chat_id: chatId,
    text: truncate(text, 4000),
    disable_web_page_preview: true,
    ...extra,
  });
}

async function sendPhotoBuffer(chatId, buffer, caption, mime, extra = {}, filename) {
  const isSvg = mime && mime.includes('svg');
  const form = new FormData();
  form.append('chat_id', String(chatId));
  if (caption) form.append('caption', truncate(caption, 1000));
  if (extra.reply_markup) {
    form.append('reply_markup', JSON.stringify(extra.reply_markup));
  }
  if (isSvg) {
    form.append('document', new Blob([buffer], { type: 'image/svg+xml' }), filename || 'qris.svg');
    return tgForm('sendDocument', form);
  }
  const extension = mime === 'image/jpeg' ? 'jpg' : mime === 'image/webp' ? 'webp' : 'png';
  form.append(
    'photo',
    new Blob([buffer], { type: mime || 'image/png' }),
    filename || `qris.${extension}`,
  );
  return tgForm('sendPhoto', form);
}

let welcomeImageBuffer = null;

async function sendWelcomePhoto(chatId, caption, extra = {}) {
  if (!welcomeImageBuffer) {
    welcomeImageBuffer = await fs.promises.readFile(WELCOME_IMAGE_PATH);
  }
  return sendPhotoBuffer(
    chatId,
    welcomeImageBuffer,
    caption,
    'image/jpeg',
    extra,
    'welcome.jpg',
  );
}

async function sendQrPhoto(chatId, qrImage, caption) {
  const dataUri = String(qrImage).match(/^data:([^;]+);base64,(.+)$/s);
  if (dataUri) {
    await sendPhotoBuffer(chatId, Buffer.from(dataUri[2], 'base64'), caption, dataUri[1]);
  } else {
    await tg('sendPhoto', { chat_id: chatId, photo: qrImage, caption: truncate(caption, 1000) });
  }
}

/** Kirim foto yang sudah ada di Telegram (file_id), mis. teruskan bukti. */
function sendPhotoById(chatId, photoFileId, caption, extra = {}) {
  return tg('sendPhoto', {
    chat_id: chatId,
    photo: photoFileId,
    caption: truncate(caption, 1000),
    ...extra,
  });
}

function answerCallback(callbackQueryId, text, showAlert) {
  return tg('answerCallbackQuery', {
    callback_query_id: callbackQueryId,
    text,
    show_alert: Boolean(showAlert),
  });
}

function editCaption(chatId, messageId, caption) {
  return tg('editMessageCaption', {
    chat_id: chatId,
    message_id: messageId,
    caption: truncate(caption, 1000),
  });
}

/* Alur bukti biaya admin untuk pengguna non-owner (lihat adminfee.js). */
const adminFee = createAdminFeeHandler({
  orders,
  ownerId: OWNER_ID,
  sendMessage,
  sendPhoto: sendPhotoById,
  answerCallback,
  editCaption,
  formatRp: sf.formatRp,
  // Digital QRIS dinamis: bukti dicek vision otomatis, ragu ke admin;
  // persetujuan manual admin juga langsung membelikan paketnya.
  onDigitalProof: (msg, order) => handleDigitalProof(msg, order),
  onDigitalApproved: (order) => buyDigitalPackage(order),
});

/* Sesi pengguna biasa tersimpan terenkripsi per pengguna Telegram di
 * data/buyer-sessions.enc (file yang sama dengan sesi aktivasi pembeli
 * di buyer.js, supaya login menu dan login aktivasi adalah sesi yang
 * sama). Sesi owner tetap di file lamanya data/session.enc (store.js)
 * supaya login owner yang sudah ada tidak hilang. */
const userSessions = createBuyerSessionsStore({ secret: SESSION_SECRET });

/* Aktivasi paket khusus admin oleh pembeli yang disetujui (buyer.js). */
const buyer = createBuyerHandler({
  orders,
  ownerId: OWNER_ID,
  sendMessage,
  answerCallback,
  sf,
  findPackage: catalog.byCode,
  sessions: userSessions,
  formatRp: sf.formatRp,
});


/* Bayar Digital Admin: pembeli memilih merchant QRIS dinamis
 * (GoPay/ShopeePay dari env, pola Clipper), order dibuat dengan
 * nominal unik total+1..99 berlaku 15 menit, QR PNG dinamis dikirim.
 * Env payload kosong = pesan jujur belum diaktifkan, TIDAK fallback
 * diam-diam ke foto QRIS statis. */
async function sendDigitalOrder(ctx, info) {
  const merchants = merchantsFromEnv(env);
  const keys = Object.keys(merchants);
  if (!keys.length) {
    await sendMessage(
      ctx.chatId,
      'QRIS dinamis belum diaktifkan admin. Bayar Digital Admin belum bisa dipakai sekarang, pakai potong pulsa atau hubungi admin.',
      { reply_markup: backToMenuKeyboard() },
    );
    return null;
  }
  stateFor(ctx.userId).pendingDigital = { ...info, at: Date.now() };
  const total = digitalTotal(info.price);
  await sendMessage(
    ctx.chatId,
    [
      `Bayar Digital Admin ${info.operator === 'axis' ? 'Axis' : info.operator === 'xl' ? 'XL' : 'Smartfren'}`,
      '',
      `Paket: ${info.name || info.sku}`,
      `Harga paket: ${sf.formatRp(info.price)}`,
      `Biaya layanan: ${sf.formatRp(total - Number(info.price || 0))}`,
      `Total: ${sf.formatRp(total)} (ditambah nominal unik 1-99 rupiah)`,
      '',
      'Pilih QRIS pembayaran. Keduanya bisa discan dari aplikasi apa saja (GoPay, ShopeePay, DANA, OVO, m-banking). QR berlaku 15 menit.',
    ].join('\n'),
    {
      reply_markup: {
        inline_keyboard: [
          ...keys.map((key) => [{
            text: `QRIS ${merchants[key].label}${merchants[key].merchantName ? ` (${merchants[key].merchantName})` : ''}`,
            callback_data: `digital_merchant:${key}`,
          }]),
          [{ text: 'Batal', callback_data: 'batal' }],
        ],
      },
    },
  );
  return null;
}

async function createAndSendDigitalOrder(ctx, merchantKey) {
  const st = stateFor(ctx.userId);
  const info = st.pendingDigital;
  if (!info || Date.now() - info.at > 15 * 60 * 1000) {
    st.pendingDigital = null;
    await sendMessage(ctx.chatId, 'Pilihan paket sudah kedaluwarsa. Pilih paketnya lagi dari menu.', {
      reply_markup: backToMenuKeyboard(),
    });
    return null;
  }
  const merchant = merchantsFromEnv(env)[merchantKey];
  if (!merchant) {
    await sendMessage(
      ctx.chatId,
      'QRIS dinamis belum diaktifkan admin untuk merchant itu. Pilih merchant lain atau hubungi admin.',
      { reply_markup: backToMenuKeyboard() },
    );
    return null;
  }
  const order = createDigitalOrder(orders, {
    ...info,
    merchant: merchantKey,
    telegramChatId: ctx.chatId,
    telegramUserId: ctx.userId,
  });
  if (!order) {
    await sendMessage(ctx.chatId, 'Antrean pembayaran penuh, coba lagi sebentar.', {
      reply_markup: backToMenuKeyboard(),
    });
    return null;
  }
  st.pendingDigital = null;
  const png = xlApi.qrPngBuffer(dynamicPayload(merchant.payload, order.payAmount));
  await sendPhotoBuffer(
    ctx.chatId,
    png,
    digitalCaption(order, sf.formatRp),
    'image/png',
    {},
    'qris-dinamis.png',
  );
  return order;
}

/* Modul XL (xl.js) mengikuti alur fork Ah-Si-Ata, khusus owner
 * untuk tes. Pengguna lain tidak bisa memakai XL.
 * Smartfren tidak disentuh. */
const xlSessions = createXlSessionsStore({ secret: SESSION_SECRET });
const xl = createXlHandler({
  ownerId: OWNER_ID,
  sendMessage,
  sendPhoto: sendQrPhoto,
  answerCallback,
  sessions: xlSessions,
  formatRp: sf.formatRp,
  onDigitalBuy: (ctx, info) => sendDigitalOrder(ctx, { operator: 'xl', ...info }),
});
/* Axis: mesin XL Axiata yang sama, sesi terpisah dari XL. */
const axisSessions = createXlSessionsStore({
  secret: SESSION_SECRET,
  file: require('node:path').join(__dirname, 'data', 'axis-sessions.enc'),
});
const axis = createXlHandler({
  ownerId: OWNER_ID,
  operator: 'axis',
  sendMessage,
  sendPhoto: sendQrPhoto,
  answerCallback,
  sessions: axisSessions,
  formatRp: sf.formatRp,
  onDigitalBuy: (ctx, info) => sendDigitalOrder(ctx, { operator: 'axis', ...info }),
});

/* Indosat/IM3 (percobaan): jalur myIM3 dari referensi EnQuota,
 * sesi terenkripsi terpisah. Smartfren/XL/Axis tidak disentuh. */
const indosatSessions = createXlSessionsStore({
  secret: SESSION_SECRET,
  file: require('node:path').join(__dirname, 'data', 'indosat-sessions.enc'),
});
const indosat = createIndosatHandler({
  sendMessage,
  answerCallback,
  sessions: indosatSessions,
  formatRp: sf.formatRp,
});

/* Tri/3 (percobaan): jalur bima+ dari referensi EnQuota,
 * sesi terenkripsi terpisah. Operator lain tidak disentuh. */
const triSessions = createXlSessionsStore({
  secret: SESSION_SECRET,
  file: require('node:path').join(__dirname, 'data', 'tri-sessions.enc'),
});
const tri = createTriHandler({
  sendMessage,
  answerCallback,
  sessions: triSessions,
  formatRp: sf.formatRp,
});

/* Komplain semua pengguna chat pribadi -> owner, owner membalas lewat
 * bot (complaint.js). Memulai komplain/balasan mengakhiri alur lain
 * pengguna itu supaya teks berikutnya tidak nyasar ke alur yang salah
 * (mis. OTP Smartfren/XL/Axis terkirim sebagai balasan komplain). */
const complaint = createComplaintHandler({
  ownerId: OWNER_ID,
  sendMessage,
  answerCallback,
  menuKeyboard: () => backToMenuKeyboard(),
  onFlowStart: (userId) => {
    stateFor(userId).step = null;
    xl.reset(userId);
    axis.reset(userId);
    indosat.reset(userId);
    tri.reset(userId);
    buyer.reset(userId);
  },
});

/* ---------------- bukti digital otomatis (vision) ---------------- */

const digitalProofHits = new Map();
const digitalBuyLocks = new Set();

function digitalProofRateOk(userId) {
  const now = Date.now();
  const hits = (digitalProofHits.get(String(userId)) || []).filter((t) => now - t < 60000);
  if (hits.length >= 4) return false;
  hits.push(now);
  digitalProofHits.set(String(userId), hits);
  return true;
}

async function downloadTelegramPhoto(msg) {
  const photos = Array.isArray(msg.photo) ? msg.photo : [];
  const largest = photos[photos.length - 1];
  if (!largest) return null;
  const file = await tg('getFile', { file_id: largest.file_id });
  if (!file || !file.file_path || (file.file_size || 0) > 5 * 1024 * 1024) return null;
  const res = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${file.file_path}`, {
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) return null;
  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.length > 4 * 1024 * 1024) return null;
  const ext = String(file.file_path.split('.').pop() || '').toLowerCase();
  const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
  return { buffer, mime, fileId: largest.file_id };
}

function visionSummary(vision, evaluation) {
  if (!vision) return 'Vision: tidak terbaca / belum aktif.';
  return [
    `Vision: status=${vision.status || '?'}`,
    `nominal=${evaluation.amount || '?'}`,
    evaluation.total && evaluation.total !== evaluation.amount ? `total=${evaluation.total}` : '',
    `penerima=${String(vision.merchant || '?').slice(0, 40)}`,
    `waktu=${vision.datetime || '?'}`,
    `ref=${String(vision.ref || '?').slice(0, 40)}`,
  ].filter(Boolean).join(', ');
}

/**
 * Screenshot bukti order digital. Cocok persis (nominal unik +
 * merchant tujuan + berhasil + waktu + belum kedaluwarsa + hash
 * belum pernah dipakai) = otomatis disetujui dan paket dibelikan.
 * Selain itu diteruskan ke admin dengan tombol Setujui/Tolak.
 * Mengembalikan true bila foto ditangani di sini.
 */
async function handleDigitalProof(msg, orderArg) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  let order = orderArg || null;
  if (!order) {
    const candidates = orders.all().filter((o) => o.kind === 'digital'
      && o.status === 'pending_proof'
      && String(o.telegramUserId) === String(userId));
    if (!candidates.length) return false;
    order = candidates.length === 1 ? candidates[0] : null;
    if (!order) {
      // Banyak order pending: tentukan dari nominal vision di bawah.
      order = { __candidates: candidates };
    }
  }
  if (!order.__candidates) {
    if (order.telegramUserId != null && String(order.telegramUserId) !== String(userId)) {
      await sendMessage(chatId, 'Order ini bukan milik kamu, bukti ditolak.');
      return true;
    }
    if (order.status === 'proof_received') {
      await sendMessage(chatId, `Bukti untuk kode order ${order.id} sudah diterima dan sedang dicek admin. Tidak perlu kirim ulang, jangan bayar ulang.`);
      return true;
    }
    if (order.status === 'approved') {
      await sendMessage(chatId, `Kode order ${order.id} sudah disetujui. Paket sedang dibelikan ke nomor kamu, tunggu konfirmasinya.`);
      return true;
    }
    if (order.status === 'used') {
      await sendMessage(chatId, `Kode order ${order.id} sudah dipakai untuk pembelian paket.`);
      return true;
    }
    if (order.status === 'rejected') {
      await sendMessage(chatId, `Kode order ${order.id} sudah ditolak admin. Buat order baru bila ingin membeli lagi.`);
      return true;
    }
  }
  if (!digitalProofRateOk(userId)) {
    await sendMessage(chatId, 'Terlalu sering mengirim bukti, tunggu semenit lalu coba lagi.');
    return true;
  }
  const photo = await downloadTelegramPhoto(msg).catch(() => null);
  if (!photo) {
    await sendMessage(chatId, 'Gambar bukti tidak bisa diambil (maksimal 5 MB). Kirim ulang sebagai foto atau screenshot.');
    return true;
  }
  const proofHash = crypto.createHash('sha256').update(photo.buffer).digest('hex');
  const reused = orders.findByProofHash(proofHash);
  if (reused) {
    await sendMessage(chatId, 'Gambar bukti ini sudah pernah dipakai. Kirim screenshot bukti pembayaran yang asli untuk order ini.');
    return true;
  }
  await sendMessage(chatId, 'Bukti diterima, sedang dicek otomatis. Tunggu sebentar, jangan bayar ulang.').catch(() => {});
  let vision = null;
  let visionFailed = false;
  try {
    vision = await readProof(env, photo.buffer, photo.mime);
  } catch {
    visionFailed = true;
  }
  if (order.__candidates) {
    const amounts = vision
      ? [vision.amount, vision.total].map((v) => Number(v) || 0).filter(Boolean)
      : [];
    order = order.__candidates.find((o) => amounts.includes(Number(o.payAmount)))
      || order.__candidates[0];
  }
  const merchant = merchantsFromEnv(env)[order.merchant] || null;
  const evaluation = vision
    ? evaluateProof(order, vision, merchant)
    : {
      ok: false,
      amount: 0,
      total: 0,
      reasons: [visionFailed
        ? 'vision gagal membaca screenshot'
        : 'cek bukti otomatis belum diaktifkan admin (env Arkael AI kosong)'],
    };
  const proofRef = vision && vision.ref
    ? String(vision.ref).replace(/\s/g, '').slice(0, 60)
    : null;
  if (proofRef && proofRef.length >= 6
    && orders.all().some((o) => o.id !== order.id && o.proofRef === proofRef)) {
    evaluation.ok = false;
    evaluation.reasons.push('nomor referensi sudah pernah dipakai');
  }
  const nowIso = new Date().toISOString();
  if (evaluation.ok) {
    const approved = orders.transition(order.id, ['pending_proof'], {
      status: 'approved',
      proofAt: nowIso,
      proofHash,
      proofRef,
      decidedAt: nowIso,
      decidedBy: 'vision',
      telegramChatId: chatId,
      telegramUserId: userId,
    });
    if (!approved) {
      await sendMessage(chatId, 'Order ini sudah diproses. Jangan bayar ulang, tunggu konfirmasi paketnya.');
      return true;
    }
    await sendMessage(
      chatId,
      `Pembayaran ${sf.formatRp(approved.payAmount)} cocok dan disetujui otomatis. Paket ${approved.name || approved.sku} sedang dibelikan ke nomor ${approved.mdn}.`,
    ).catch(() => {});
    await sendPhotoById(OWNER_ID, photo.fileId, [
      'Bukti bayar digital lunas otomatis (vision)',
      '',
      `Kode order: ${approved.id}`,
      `Operator: ${approved.operator === 'axis' ? 'Axis' : approved.operator === 'xl' ? 'XL' : 'Smartfren'}`,
      `Nomor: ${approved.mdn}`,
      `Paket: ${approved.name || approved.sku}`,
      `Nominal unik: ${sf.formatRp(approved.payAmount)} via QRIS ${merchantLabel(approved)}`,
      visionSummary(vision, evaluation),
    ].join('\n')).catch(() => {});
    await buyDigitalPackage(approved);
    return true;
  }
  // Ragu / tidak cocok / kedaluwarsa: admin yang memutuskan.
  const updated = orders.transition(order.id, ['pending_proof', 'expired'], {
    status: 'proof_received',
    proofAt: nowIso,
    proofHash,
    proofRef,
    telegramChatId: chatId,
    telegramUserId: userId,
  });
  if (!updated) {
    await sendMessage(chatId, 'Order ini sudah diproses admin/sistem. Jangan bayar ulang.');
    return true;
  }
  const caption = [
    'Bukti bayar digital perlu dicek admin',
    '',
    `Kode order: ${updated.id}`,
    `Operator: ${updated.operator === 'axis' ? 'Axis' : updated.operator === 'xl' ? 'XL' : 'Smartfren'}`,
    `Nomor: ${updated.mdn}`,
    `Paket: ${updated.name || updated.sku}`,
    `Nominal unik: ${sf.formatRp(updated.payAmount || updated.total)} via QRIS ${merchantLabel(updated)}`,
    visionSummary(vision, evaluation),
    `Alasan belum otomatis: ${evaluation.reasons.join('; ')}`,
    '',
    'Periksa bukti, lalu setujui atau tolak. Sesudah disetujui bot membuatkan QRIS paket operator untuk dibayar admin dari uang pembeli.',
  ].join('\n');
  try {
    await sendPhotoById(OWNER_ID, photo.fileId, caption, {
      reply_markup: {
        inline_keyboard: [[
          { text: 'Setujui', callback_data: `fee:approve:${updated.id}` },
          { text: 'Tolak', callback_data: `fee:reject:${updated.id}` },
        ]],
      },
    });
  } catch {
    await sendMessage(OWNER_ID, caption).catch(() => {});
  }
  await sendMessage(
    chatId,
    `Bukti diterima tapi belum bisa dipastikan otomatis (${evaluation.reasons[0]}). Admin sudah diberi tahu dan akan mengecek. Jangan bayar ulang.`,
  );
  return true;
}

/* Belikan paket order digital yang sudah disetujui: QRIS paket
 * operator dibuat dari sesi pembeli (Smartfren createQrisOrder /
 * XL settle QRIS), QR-nya dikirim ke ADMIN untuk dibayar dari uang
 * pembeli yang sudah masuk. Pulsa pembeli TIDAK dipotong dan
 * pembeli tidak bayar dua kali. Order ditandai used sekali pakai
 * sesudah QRIS operator berhasil dibuat (pola web Arkael Paket). */
async function buyDigitalPackage(orderArg) {
  const order = orderArg && orders.get(orderArg.id);
  if (!order || order.kind !== 'digital' || order.status !== 'approved') return false;
  if (digitalBuyLocks.has(order.id)) return false;
  digitalBuyLocks.add(order.id);
  try {
    const result = (order.operator === 'xl' || order.operator === 'axis')
      ? await buyXlDigitalPackage(order)
      : await buySmartfrenDigitalPackage(order);
    orders.markUsed(order.id);
    orders.update(order.id, { buyState: 'qris_operator_dibuat' });
    const ownerCaption = [
      'QRIS paket operator untuk dibayar admin',
      '',
      `Kode order: ${order.id}`,
      `Operator: ${order.operator === 'axis' ? 'Axis' : order.operator === 'xl' ? 'XL' : 'Smartfren'}`,
      `Nomor pembeli: ${order.mdn}`,
      `Paket: ${order.name || order.sku}`,
      `Bayar tepat ${sf.formatRp(result.amount)} dari uang pembeli yang sudah masuk ke QRIS ${merchantLabel(order)}.`,
      'Paket aktif otomatis ke nomor pembeli setelah QR ini dibayar. Jangan kirim QR ini ke pembeli, pembeli sudah bayar.',
    ].join('\n');
    if (result.qrBuffer) {
      await sendPhotoBuffer(OWNER_ID, result.qrBuffer, ownerCaption, 'image/png', {}, 'qris-operator.png');
    } else {
      await sendQrPhoto(OWNER_ID, result.qrImage, ownerCaption);
    }
    if (order.telegramChatId) {
      await sendMessage(
        order.telegramChatId,
        `Paket ${order.name || order.sku} sedang dibelikan ke nomor ${order.mdn}. Paket aktif otomatis setelah pembayaran paketnya selesai diproses admin, tunggu konfirmasi berikutnya.`,
      ).catch(() => {});
    }
    if (result.reference && order.telegramChatId) {
      pollQris(
        { chatId: order.telegramChatId, userId: order.telegramUserId },
        { reference: result.reference, expiresAt: result.expiresAt || null },
      ).catch(() => {});
    }
    return true;
  } catch (err) {
    const message = String((err && err.message) || err).slice(0, 200);
    orders.update(order.id, { buyState: `gagal: ${message}` });
    await sendMessage(OWNER_ID, [
      'Pembelian paket digital gagal dibuatkan otomatis',
      '',
      `Kode order: ${order.id}`,
      `Operator: ${order.operator === 'axis' ? 'Axis' : order.operator === 'xl' ? 'XL' : 'Smartfren'}`,
      `Nomor pembeli: ${order.mdn}`,
      `Paket: ${order.name || order.sku}`,
      `Sebab: ${message}`,
      '',
      'Order tetap disetujui (belum used). Tekan Coba Lagi atau belikan manual, jangan minta pembeli bayar ulang.',
    ].join('\n'), {
      reply_markup: {
        inline_keyboard: [[{ text: 'Coba Lagi Belikan Paket', callback_data: `digital_retry:${order.id}` }]],
      },
    }).catch(() => {});
    if (order.telegramChatId) {
      await sendMessage(
        order.telegramChatId,
        'Pembayaranmu sudah disetujui, tapi pembelian paketnya belum berhasil dibuatkan otomatis. Admin menangani manual, jangan bayar ulang.',
      ).catch(() => {});
    }
    return false;
  } finally {
    digitalBuyLocks.delete(order.id);
  }
}

async function buySmartfrenDigitalPackage(order) {
  const ctx = { chatId: order.telegramChatId, userId: order.telegramUserId };
  const sess = await getSession(ctx);
  if (sf.normalizeMdn(sess.mdn) !== sf.normalizeMdn(order.mdn)) {
    throw new Error('Sesi Smartfren pembeli tidak sama dengan nomor order.');
  }
  const code = String(order.sku || '').replace(/^DIGITAL-SF-/, '');
  const detail = await sf.getPackageDetail(sess.sessionId, code);
  if (Number(detail.price) !== Number(order.price)) {
    throw new Error(`Harga paket berubah (${sf.formatRp(order.price)} menjadi ${sf.formatRp(detail.price)}), perlu keputusan admin.`);
  }
  const account = await sf.getAccount(sess.sessionId, sess.mdn).catch(() => ({ locationName: '' }));
  const qris = await sf.createQrisOrder(
    sess.sessionId,
    { code, name: detail.name || order.name, price: detail.price, productType: detail.productType },
    sf.normalizeMdn(order.mdn),
    account.locationName || '',
  );
  if (!qris.qrImage) throw new Error('QRIS paket Smartfren tidak mengembalikan gambar QR.');
  return { qrImage: qris.qrImage, amount: qris.total, reference: qris.reference, expiresAt: qris.expiresAt };
}

async function buyXlDigitalPackage(order) {
  const opSessions = order.operator === 'axis' ? axisSessions : xlSessions;
  const opLabel = order.operator === 'axis' ? 'Axis' : 'XL';
  const session = opSessions.get(order.telegramUserId);
  if (!session) throw new Error(`Sesi ${opLabel} pembeli tidak ada, pembeli perlu login ${opLabel} lagi.`);
  const digits = (v) => String(v || '').replace(/\D/g, '').replace(/^0/, '62');
  if (digits(session.phone || session.msisdn) !== digits(order.mdn)) {
    throw new Error(`Sesi ${opLabel} pembeli tidak sama dengan nomor order.`);
  }
  const xlBuy = order.xlBuy;
  if (!xlBuy || !Array.isArray(xlBuy.items) || !xlBuy.items.length) {
    throw new Error('Data item XL order ini tidak tersimpan (order lama/web), belikan manual.');
  }
  const items = [];
  for (const item of xlBuy.items) {
    const pkg = await xlApi.getPackage(session, opSessions, order.telegramUserId, item.item_code);
    const option = pkg.package_option || {};
    items.push({
      item_code: option.package_option_code || item.item_code,
      product_type: '',
      item_price: Number(option.price || 0),
      item_name: option.name || order.name || '',
      tax: 0,
      token_confirmation: pkg.token_confirmation || '',
    });
  }
  const amount = xlApi.resolveAmount(items, xlBuy.overwriteAmount ?? -1, xlBuy.amountIdx ?? -1);
  if (amount !== Number(order.price)) {
    throw new Error(`Harga paket XL berubah (${sf.formatRp(order.price)} menjadi ${sf.formatRp(amount)}), perlu keputusan admin.`);
  }
  const res = await xlApi.settle(session, opSessions, order.telegramUserId, {
    items,
    paymentFor: xlBuy.paymentFor || 'BUY_PACKAGE',
    method: 'QRIS',
    overwriteAmount: xlBuy.overwriteAmount ?? -1,
    tokenConfirmationIdx: xlBuy.tokenConfirmationIdx ?? 0,
    amountIdx: xlBuy.amountIdx ?? -1,
  });
  if (!res || res.status !== 'SUCCESS') {
    throw new Error('Settlement QRIS XL ditolak server.');
  }
  const transactionCode = res.data && res.data.transaction_code;
  if (!transactionCode) throw new Error('Transaksi QRIS XL dibuat tapi kodenya kosong dari server.');
  const qrCode = await xlApi.getQrisCode(session, opSessions, order.telegramUserId, transactionCode);
  return { qrBuffer: xlApi.qrPngBuffer(qrCode), amount };
}

/* ---------------- state & sesi ---------------- */

const states = new Map();

/** State alur per pengguna Telegram (bukan per chat), supaya pengguna
 *  biasa tidak saling menimpa langkah login/pembelian. */
function stateFor(userId) {
  const key = String(userId);
  let st = states.get(key);
  if (!st) {
    st = {
      step: null,
      mdn: null,
      pkg: null,
      catalog: null,
      search: null,
      busy: false,
      qrisToken: null,
    };
    states.set(key, st);
  }
  return st;
}

function isOwnerCtx(ctx) {
  return String(ctx.userId) === OWNER_ID;
}

/** Sesi tersimpan milik pengguna ini saja: owner di store lama,
 *  pengguna biasa di userSessions per pengguna Telegram. */
function loadSaved(ctx) {
  return isOwnerCtx(ctx) ? store.load() : userSessions.get(ctx.userId);
}

function saveSaved(ctx, entry) {
  if (isOwnerCtx(ctx)) store.save(entry);
  else userSessions.set(ctx.userId, entry);
}

function clearSaved(ctx) {
  if (isOwnerCtx(ctx)) store.clear();
  else userSessions.clear(ctx.userId);
}

// Cache sesi hidup per pengguna Telegram: userId -> { sessionId, sessionExp, mdn }
const sessionCaches = new Map();

class SessionError extends Error {
  constructor(message) {
    super(message);
    this.code = 'SESSION';
  }
}

async function getSession(ctx) {
  const key = String(ctx.userId);
  const now = Math.floor(Date.now() / 1000);
  const cached = sessionCaches.get(key);
  if (cached && cached.sessionExp - now > 120) return cached;
  const saved = loadSaved(ctx);
  if (!saved || !saved.refreshToken) {
    sessionCaches.delete(key);
    throw new SessionError('Belum ada nomor Smartfren yang terhubung.');
  }
  let login;
  try {
    login = await sf.refreshAuth(saved.refreshToken, saved.mdn || '');
  } catch (err) {
    if (err && err.code === 'SF_NETWORK') {
      // Gangguan jaringan bukan sesi habis: sesi tersimpan jangan dihapus.
      const network = new SessionError(
        'Koneksi ke server Smartfren sedang terganggu. Sesi kamu tetap tersimpan, coba lagi beberapa saat lagi.',
      );
      network.code = 'SF_NETWORK';
      throw network;
    }
    clearSaved(ctx);
    sessionCaches.delete(key);
    throw new SessionError('Sesi Smartfren berakhir, perlu login ulang dengan OTP.');
  }
  const sess = {
    sessionId: login.sessionId,
    sessionExp: login.sessionExp,
    mdn: login.mdn || saved.mdn || '',
  };
  sessionCaches.set(key, sess);
  if (login.refreshToken && login.refreshToken !== saved.refreshToken) {
    saveSaved(ctx, { mdn: sess.mdn, refreshToken: login.refreshToken });
  }
  return sess;
}

/** Ambil sesi; bila belum login / sesi habis, mulai alur login dan kembalikan null. */
async function ensureSession(ctx) {
  const chatId = ctx.chatId;
  try {
    return await getSession(ctx);
  } catch (err) {
    await sendMessage(chatId, friendlyErrorMessage(err), {
      reply_markup: err && err.code === 'SF_NETWORK' ? backToMenuKeyboard() : undefined,
    });
    if (!(err && err.code === 'SF_NETWORK')) await startLogin(ctx);
    return null;
  }
}

/* ---------------- menu ---------------- */

function mainMenuKeyboard(loggedIn = false, isOwner = false) {
  const rows = [
    [{ text: 'Login Smartfren', callback_data: 'login' }],
    [{ text: 'Menu XL', callback_data: 'xl:menu' }],
    [{ text: 'Menu Axis (Percobaan)', callback_data: 'axis:menu' }],
    [{ text: 'Menu Indosat (Percobaan)', callback_data: 'im3:menu' }],
    [{ text: 'Menu Tri (Percobaan)', callback_data: 'tri:menu' }],
  ];
  if (loggedIn) {
    rows.push(
      [{ text: 'Tembak Paket Smartfren', callback_data: 'tembak' }],
      [{ text: 'Paket Aktif Smartfren', callback_data: 'paket_aktif' }],
      [
        { text: 'Poin Smartfren', callback_data: 'poin' },
        { text: 'Klaim Poin Harian', callback_data: 'klaim' },
      ],
      [{ text: 'Riwayat Smartfren', callback_data: 'riwayat' }],
      [{ text: 'Keluar Login Smartfren', callback_data: 'logout' }],
    );
  }
  rows.push([{ text: 'Tanya AI', callback_data: 'ai:tanya' }]);
  if (isOwner) rows.push([{ text: 'Pantau AI', callback_data: 'ai:pantau' }]);
  rows.push([
    { text: 'Komplain', callback_data: 'komplain:start' },
    { text: 'Bantuan', callback_data: 'bantuan' },
  ]);
  if (isOwner) {
    rows.push([{ text: 'Pengguna Bot', callback_data: 'dev:users' }]);
  }
  return { inline_keyboard: rows };
}

function backToMenuKeyboard() {
  return { inline_keyboard: [[{ text: 'Menu Utama', callback_data: 'menu' }]] };
}

async function showMenu(ctx, prefix, options = {}) {
  const chatId = ctx.chatId;
  const saved = loadSaved(ctx);
  const lines = [];
  if (prefix) lines.push(prefix, '');
  lines.push('Bot Tembak Paket All Operator');
  lines.push(
    saved && saved.mdn
      ? `Nomor terhubung: ${saved.mdn}`
      : 'Pilih operator: Smartfren, XL, Axis, Indosat, atau Tri (percobaan).',
  );
  lines.push('', 'Pilih menu di bawah ini:');
  const text = lines.join('\n');
  const keyboard = mainMenuKeyboard(Boolean(saved && saved.mdn), isOwnerCtx(ctx));
  if (!isOwnerCtx(ctx)) {
    // Alur bukti biaya admin tetap tersedia dari menu pengguna biasa,
    // dan order yang sudah disetujui langsung dapat tombol aktivasi.
    for (const order of buyer.approvedOrdersFor(ctx.userId, chatId)) {
      keyboard.inline_keyboard.push([
        {
          text: `Aktifkan Paket Khusus Admin (${order.id})`,
          callback_data: `buy1:start:${order.id}`,
        },
      ]);
    }
    keyboard.inline_keyboard.push([
      { text: 'Kirim Bukti Biaya Admin', callback_data: 'bukti' },
    ]);
  }
  const extra = { reply_markup: keyboard };
  if (options.welcome) {
    try {
      await sendWelcomePhoto(chatId, text, extra);
      return;
    } catch (err) {
      if (err.code !== 'ENOENT') console.error(`Gagal mengirim gambar welcome: ${err.message}`);
    }
  }
  await sendMessage(chatId, text, extra);
}

/* ---------------- keluar login ---------------- */

async function handleLogoutConfirm(ctx) {
  const chatId = ctx.chatId;
  const saved = loadSaved(ctx);
  if (!saved || !saved.mdn) {
    await showMenu(ctx, 'Belum ada nomor yang terhubung, tidak ada sesi yang perlu dihapus.');
    return;
  }
  await sendMessage(
    chatId,
    [
      `Keluar login dari nomor ${saved.mdn}?`,
      '',
      'Sesi nomor terhubung akan dihapus dari bot. Untuk memakai bot lagi kamu harus login ulang dengan OTP lewat SMS.',
    ].join('\n'),
    {
      reply_markup: {
        inline_keyboard: [
          [{ text: 'Ya, Keluar Login', callback_data: 'logout_go' }],
          [{ text: 'Batal', callback_data: 'menu' }],
        ],
      },
    },
  );
}

async function handleLogout(ctx) {
  const chatId = ctx.chatId;
  const saved = loadSaved(ctx);
  const mdn = saved && saved.mdn ? saved.mdn : null;
  // Hapus sesi tersimpan pengguna ini saja (refresh token) dan cache
  // sesinya di memori, supaya tidak ada sisa login nomor lama yang bisa
  // dipakai lagi dan sesi pengguna lain tidak ikut terhapus.
  clearSaved(ctx);
  sessionCaches.delete(String(ctx.userId));
  const st = stateFor(ctx.userId);
  st.step = null;
  st.mdn = null;
  st.pkg = null;
  st.catalog = null;
  st.search = null;
  st.qrisToken = null;
  st.history = null;
  await showMenu(
    ctx,
    mdn
      ? `Sudah keluar login. Nomor ${mdn} tidak terhubung lagi. Tekan Login / Ganti Nomor untuk login lagi.`
      : 'Sudah keluar login. Tekan Login / Ganti Nomor untuk login lagi.',
  );
}


async function handleAiTanya(ctx) {
  if (!aiConfig(env).enabled) {
    await sendMessage(ctx.chatId, 'Tanya AI belum diaktifkan admin. Pakai menu Bantuan dulu, atau chat admin.', { reply_markup: backToMenuKeyboard() });
    return;
  }
  stateFor(ctx.userId).step = 'await_ai';
  await sendMessage(ctx.chatId, 'Tulis pertanyaanmu soal paket Smartfren atau XL. Contoh: paket murah XL gimana cara belinya? Ketik /batal untuk batal.', { reply_markup: backToMenuKeyboard() });
}
async function handleAiPantau(ctx) {
  if (!isOwnerCtx(ctx)) { await showMenu(ctx); return; }
  const list = pendingDigitalOrders(orders);
  const summary = pendingSummaryText(list, sf.formatRp);
  if (!aiConfig(env).enabled) {
    await sendMessage(ctx.chatId, summary + '\n\nPantau AI belum diaktifkan (env Arkael AI kosong), ringkasan di atas dari data order langsung.', { reply_markup: backToMenuKeyboard() });
    return;
  }
  try {
    const answer = await askAi(env, 'Ringkas order digital menunggu ini untuk admin, sebut yang bukti sudah masuk dan harus diputuskan. Jangan menyetujui apa pun.', summary);
    await sendMessage(ctx.chatId, summary + '\n\nRingkasan AI:\n' + answer, { reply_markup: backToMenuKeyboard() });
  } catch {
    await sendMessage(ctx.chatId, summary + '\n\nAI gagal merespons, ringkasan data order di atas tetap berlaku.', { reply_markup: backToMenuKeyboard() });
  }
}

async function handleBantuan(ctx) {
  const chatId = ctx.chatId;
  await sendMessage(
    chatId,
    [
      'Bot Tembak Paket All Operator by Arkael',
      '',
      'Bot dan web Arkael Paket dibuat untuk membeli paket data operator dengan nomor sendiri: login OTP, lihat katalog dan harga asli dari operator, lalu bayar potong pulsa, QRIS, atau e-wallet sesuai operator. Bukan asal tembak: setiap pembelian minta konfirmasi dulu, harga dan masa aktif tampil sebelum bayar, dan paket aktif ke nomor yang login.',
      '',
      'Syarat dan ketentuan:',
      '1. Gunakan nomor milik sendiri. OTP hanya untuk kamu, jangan berikan ke siapa pun termasuk admin.',
      '2. Pulsa/saldo yang sudah terpotong mengikuti ketentuan operator, tidak bisa dibatalkan dari bot.',
      '3. Paket khusus admin mengikuti alur bukti biaya admin dan persetujuan admin.',
      '4. Harga, kuota, dan masa aktif mengikuti data operator saat pembelian.',
      '5. Penyalahgunaan bot dapat membuat akses dibatasi.',
      '',
      'Perintah:',
      '/menu - menu utama',
      '/cek - cek pulsa, masa aktif, dan paket aktif Smartfren',
      '/poin - saldo SmartPoin dan katalog hadiah Smartfren',
      '/klaim - klaim poin harian Smartfren',
      '/riwayat - riwayat transaksi Smartfren',
      '/tembak - tembak paket Smartfren dari katalog lengkap (Hot SKU, kategori, cari paket), rekomendasi live, atau ketik kode SKU / tempel link checkout, lalu bayar potong pulsa / QRIS',
      '/xl - menu XL: login OTP, profil dan pulsa, Paket di Toko, Promo, Daftar Family, Tukar Bonus, Paket HOT, Paket Saya, riwayat, dan notifikasi; bayar pulsa / QRIS / e-wallet',
      '/login - login atau ganti nomor Smartfren (OTP lewat SMS)',
      '/logout - keluar login Smartfren, hapus sesi nomor terhubung (keluar XL dari Menu XL)',
      '/ai - Tanya AI soal paket Smartfren dan XL',
      '/komplain - kirim keluhan ke admin, balasan admin dikirim lewat bot ini (bisa juga dari menu Komplain)',
      '/batal - batalkan proses yang sedang jalan',
      '',
      'Semua pengguna bisa memakai menu bot ini dengan nomor Smartfren atau XL miliknya sendiri: login OTP dulu sesuai operator, sesi tiap pengguna terpisah. Paket khusus admin Smartfren tidak bisa langsung dibeli dari menu; buat order di web Arkael Paket, bayar biaya admin, lalu kirim screenshot bukti + kode order ke bot ini (tombol Kirim Bukti Biaya Admin). Sesudah admin menyetujui, tombol aktivasi potong pulsa muncul di bot ini (persetujuan sekali pakai). Pembelian potong pulsa selalu minta konfirmasi dulu sebelum pulsa dipotong.',
    ].join('\n'),
    { reply_markup: backToMenuKeyboard() },
  );
}

/* ---------------- login OTP ---------------- */

async function startLogin(ctx) {
  const chatId = ctx.chatId;
  const st = stateFor(ctx.userId);
  st.step = 'await_mdn';
  st.pkg = null;
  await sendMessage(
    chatId,
    'Kirim nomor Smartfren kamu (contoh: 088123456789).\nKode OTP akan dikirim lewat SMS ke nomor itu.\nKetik /batal untuk membatalkan.',
  );
}

async function handleLoginInput(ctx, text) {
  const chatId = ctx.chatId;
  const st = stateFor(ctx.userId);
  if (st.step === 'await_mdn') {
    const detected = detectOperator(text);
    if (detected && detected.operator && detected.operator !== 'smartfren') {
      st.step = null;
      await showMenu(
        ctx,
        `Nomor itu terdeteksi ${detected.label}. Operator itu belum dibuka; bot ini baru melayani Smartfren.`,
      );
      return;
    }
    if (!sf.validateMdn(text)) {
      await sendMessage(
        chatId,
        'Nomor tidak valid. Kirim nomor Smartfren yang benar (contoh: 088123456789), atau ketik /batal.',
      );
      return;
    }
    const mdn = sf.normalizeMdn(text);
    await sendMessage(chatId, `Mengirim OTP ke ${mdn}...`);
    await sf.requestOtp(mdn);
    st.mdn = mdn;
    st.step = 'await_otp';
    await sendMessage(
      chatId,
      'Kode OTP sudah dikirim lewat SMS. Kirim kode OTP-nya ke sini (4-8 digit).\nKetik /batal untuk membatalkan.',
    );
    return;
  }
  if (st.step === 'await_otp') {
    const otp = text.trim();
    if (!/^\d{4,8}$/.test(otp)) {
      await sendMessage(chatId, 'Kode OTP harus 4-8 digit angka. Coba lagi, atau ketik /batal.');
      return;
    }
    let login;
    try {
      login = await sf.verifyOtp(st.mdn, otp);
    } catch (err) {
      await sendMessage(
        chatId,
        `OTP ditolak: ${err.message}\nCoba kirim lagi kode yang benar. Kalau OTP sudah kedaluwarsa, ketik /batal lalu Login lagi untuk minta OTP baru.`,
      );
      return;
    }
    const mdn = sf.normalizeMdn(login.mdn || st.mdn);
    saveSaved(ctx, { mdn, refreshToken: login.refreshToken });
    sessionCaches.set(String(ctx.userId), {
      sessionId: login.sessionId,
        sessionExp: login.sessionExp,
      mdn,
    });
    st.step = null;
    st.mdn = null;
    // Ganti nomor: cache nomor lama tidak boleh terbawa ke nomor baru.
    st.pkg = null;
    st.catalog = null;
    st.search = null;
    st.history = null;
    st.reward = null;
    await showMenu(ctx, `Login berhasil. Nomor terhubung: ${mdn}`);
  }
}

/* ---------------- cek & paket aktif ---------------- */

function packageLine(pkg) {
  const expiry = pkg.expiresLabel || (pkg.expires ? formatDate(pkg.expires) : '');
  return `- ${pkg.name}${expiry ? ` (berlaku s.d. ${expiry})` : ''}`;
}

async function handleCek(ctx) {
  const chatId = ctx.chatId;
  const sess = await ensureSession(ctx);
  if (!sess) return;
  await sendMessage(chatId, 'Mengecek pulsa dan masa aktif...');
  const account = await sf.getAccount(sess.sessionId, sess.mdn);
  let plan = { packages: [], benefits: [] };
  try {
    plan = await sf.getActivePlan(sess.sessionId);
  } catch {
    /* bagian paket aktif boleh kosong bila server tidak mengirimnya */
  }
  const lines = [
    `Nomor: ${account.mdn}`,
    `Status: ${account.statusLabel}`,
    `Pulsa: ${sf.formatRp(account.balance)}`,
    `Masa aktif: ${formatDate(account.validUntil)}`,
  ];
  if (account.offerName) lines.push(`Penawaran: ${account.offerName}`);
  if (plan.packages.length) {
    lines.push('', 'Paket aktif:');
    for (const pkg of plan.packages) lines.push(packageLine(pkg));
  }
  await sendMessage(chatId, lines.join('\n'), { reply_markup: backToMenuKeyboard() });
}

async function handlePaketAktif(ctx) {
  const chatId = ctx.chatId;
  const sess = await ensureSession(ctx);
  if (!sess) return;
  await sendMessage(chatId, 'Mengambil paket aktif...');
  const account = await sf.getAccount(sess.sessionId, sess.mdn).catch(() => null);
  const plan = await sf.getActivePlan(sess.sessionId);
  if (!plan.packages.length && !plan.benefits.length) {
    await sendMessage(chatId, 'Tidak ada paket aktif yang terbaca dari server.', {
      reply_markup: backToMenuKeyboard(),
    });
    return;
  }
  const lines = [];
  if (account) {
    lines.push(
      `Nomor: ${account.mdn}`,
      `Status: ${account.statusLabel}`,
      `Pulsa: ${sf.formatRp(account.balance)}`,
      `Masa aktif: ${formatDate(account.validUntil)}`,
    );
    if (account.offerName) lines.push(`Penawaran: ${account.offerName}`);
    lines.push('');
  }
  lines.push('Paket aktif saya:');
  for (const pkg of plan.packages) {
    const expiry = pkg.expiresLabel || (pkg.expires ? formatDate(pkg.expires) : '');
    lines.push(
      `- ${pkg.name}${pkg.code ? ` (${pkg.code})` : ''}${expiry ? `, berlaku s.d. ${expiry}` : ''}`,
    );
  }
  if (plan.benefits.length) {
    lines.push('', 'Sisa manfaat:');
    for (const benefit of plan.benefits) {
      lines.push(
        `- ${benefit.label}${benefit.amount ? `: ${benefit.amount}` : ''}${
          benefit.expires ? ` (s.d. ${formatDate(benefit.expires)})` : ''
        }`,
      );
    }
  }
  await sendMessage(chatId, lines.join('\n'), { reply_markup: backToMenuKeyboard() });
}

/* ---------------- tembak paket ---------------- */

function tembakMenuKeyboard() {
  return {
    inline_keyboard: [
      [{ text: 'Perpanjang Masa Aktif', callback_data: 't:unl:0' }],
      [
        { text: 'Hot SKU', callback_data: 't:hot' },
        { text: 'Semua Kategori', callback_data: 't:cats' },
      ],
      [
        { text: 'Cari Paket', callback_data: 't:search' },
        { text: 'Ketik Kode SKU', callback_data: 'sku_input' },
      ],
      [{ text: 'Paket Rekomendasi Live', callback_data: 't:live' }],
      [{ text: 'Menu Utama', callback_data: 'menu' }],
    ],
  };
}

async function handleTembak(ctx) {
  const chatId = ctx.chatId;
  await sendMessage(
    chatId,
    [
      'Tembak Paket',
      '',
      'Perpanjang Masa Aktif: daftar paket Unlimited otomatis, tinggal tap paketnya.',
      'Atau jelajahi katalog lengkap lewat Hot SKU, Semua Kategori, dan Cari Paket.',
    ].join('\n'),
    { reply_markup: tembakMenuKeyboard() },
  );
}

async function staleCallback(ctx) {
  const chatId = ctx.chatId;
  await sendMessage(
    chatId,
    'Pilihan itu sudah tidak tersedia. Mulai lagi dari menu Tembak Paket ya.',
    { reply_markup: tembakMenuKeyboard() },
  );
}

function skuButton(sku) {
  return [
    {
      text: truncate(
        `${isAdminOnlyCode(sku.code) ? '[Khusus Admin] ' : ''}${sku.name} — ${sf.formatRp(sku.price)}${sku.validity ? ` — ${sku.validity}` : ''}`,
        60,
      ),
      callback_data: `t:sku:${sku.index}`,
    },
  ];
}

function paginationRow(page, pages, dataForPage) {
  if (pages <= 1) return null;
  const row = [];
  if (page > 0) row.push({ text: 'Sebelumnya', callback_data: dataForPage(page - 1) });
  row.push({ text: `${page + 1}/${pages}`, callback_data: 't:noop' });
  if (page < pages - 1) row.push({ text: 'Berikutnya', callback_data: dataForPage(page + 1) });
  return row;
}

/** Tampilkan satu halaman daftar paket katalog, satu tombol per paket. */
async function showSkuList(ctx, { title, items, page, dataForPage, backData }) {
  const chatId = ctx.chatId;
  const result = catalog.paginate(items, page, PAGE_SIZE);
  const rows = result.items.map(skuButton);
  const nav = paginationRow(result.page, result.pages, dataForPage);
  if (nav) rows.push(nav);
  rows.push([
    { text: 'Kembali', callback_data: backData },
    { text: 'Menu Utama', callback_data: 'menu' },
  ]);
  await sendMessage(chatId, title, { reply_markup: { inline_keyboard: rows } });
}

async function handleUnlimited(ctx, page) {
  const chatId = ctx.chatId;
  const items = catalog.unlimitedSkus();
  await showSkuList(ctx, {
    title: `Perpanjang Masa Aktif — pilih paket Unlimited (${items.length} paket, termurah dulu):`,
    items,
    page,
    dataForPage: (p) => `t:unl:${p}`,
    backData: 'tembak',
  });
}

async function handleHot(ctx, page) {
  const chatId = ctx.chatId;
  await showSkuList(ctx, {
    title: 'Hot SKU — paket paling dicari:',
    items: catalog.hotSkus(),
    page,
    dataForPage: (p) => `t:hot:${p}`,
    backData: 'tembak',
  });
}

async function handleCategories(ctx) {
  const chatId = ctx.chatId;
  const rows = catalog
    .categories()
    .map((cat) => [{ text: `${cat.name} (${cat.count})`, callback_data: `t:cat:${cat.index}` }]);
  rows.push([
    { text: 'Kembali', callback_data: 'tembak' },
    { text: 'Menu Utama', callback_data: 'menu' },
  ]);
  await sendMessage(chatId, 'Pilih kategori paket:', {
    reply_markup: { inline_keyboard: rows },
  });
}

async function handleSubcategories(ctx, catIndex) {
  const chatId = ctx.chatId;
  const cat = catalog.categoryByIndex(catIndex);
  if (!cat) {
    await staleCallback(ctx);
    return;
  }
  const rows = catalog
    .subcategories(cat.name)
    .map((sub) => [
      {
        text: `${sub.name || cat.name} (${sub.count})`,
        callback_data: `t:sub:${cat.index}:${sub.index}:0`,
      },
    ]);
  rows.push([
    { text: 'Kembali', callback_data: 't:cats' },
    { text: 'Menu Utama', callback_data: 'menu' },
  ]);
  await sendMessage(chatId, `Kategori ${cat.name} — pilih subkategori:`, {
    reply_markup: { inline_keyboard: rows },
  });
}

async function handleSubList(ctx, catIndex, subIndex, page) {
  const chatId = ctx.chatId;
  const cat = catalog.categoryByIndex(catIndex);
  const sub = cat ? catalog.subcategoryByIndex(cat.name, subIndex) : null;
  if (!cat || !sub) {
    await staleCallback(ctx);
    return;
  }
  const items = catalog.listBySubcategory(cat.name, sub.name);
  await showSkuList(ctx, {
    title: `${cat.name} — ${sub.name || cat.name} (${items.length} paket):`,
    items,
    page,
    dataForPage: (p) => `t:sub:${cat.index}:${sub.index}:${p}`,
    backData: `t:cat:${cat.index}`,
  });
}

async function handleSearchPrompt(ctx) {
  const chatId = ctx.chatId;
  const st = stateFor(ctx.userId);
  st.step = 'await_search';
  await sendMessage(
    chatId,
    'Ketik kata kunci paket yang dicari (contoh: unlimited, nonstop, tiktok).\nKetik /batal untuk membatalkan.',
  );
}

async function showSearchResults(ctx, page) {
  const chatId = ctx.chatId;
  const st = stateFor(ctx.userId);
  if (!st.search || !st.search.items.length) {
    await staleCallback(ctx);
    return;
  }
  await showSkuList(ctx, {
    title: `Hasil cari "${st.search.keyword}": ${st.search.items.length} paket`,
    items: st.search.items,
    page,
    dataForPage: (p) => `t:sres:${p}`,
    backData: 'tembak',
  });
}

async function handleSearchInput(ctx, text) {
  const chatId = ctx.chatId;
  const st = stateFor(ctx.userId);
  const keyword = text.trim();
  st.step = null;
  if (!keyword) {
    await sendMessage(chatId, 'Kata kunci kosong.', { reply_markup: tembakMenuKeyboard() });
    return;
  }
  const items = catalog.search(keyword);
  if (!items.length) {
    st.search = null;
    await sendMessage(chatId, `Tidak ada paket yang cocok dengan "${keyword}".`, {
      reply_markup: {
        inline_keyboard: [
          [{ text: 'Cari Lagi', callback_data: 't:search' }],
          [
            { text: 'Kembali', callback_data: 'tembak' },
            { text: 'Menu Utama', callback_data: 'menu' },
          ],
        ],
      },
    });
    return;
  }
  st.search = { keyword, items };
  await showSearchResults(ctx, 0);
}

async function handleLive(ctx) {
  const chatId = ctx.chatId;
  const sess = await ensureSession(ctx);
  if (!sess) return;
  await sendMessage(chatId, 'Mengambil rekomendasi paket dari server...');
  const liveCatalog = await sf.getCatalog(sess.sessionId);
  const st = stateFor(ctx.userId);
  st.catalog = new Map(liveCatalog.map((pkg) => [pkg.code, pkg]));
  const cheapest = liveCatalog
    .filter((pkg) => Buffer.byteLength(`pkg:${pkg.code}`) <= 64)
    .slice(0, 10);
  const rows = cheapest.map((pkg) => [
    {
      text: truncate(
        `${isAdminOnlyCode(pkg.code) ? '[Khusus Admin] ' : ''}${pkg.name} — ${sf.formatRp(pkg.price)}${pkg.validity ? ` — ${pkg.validity}` : ''}`,
        60,
      ),
      callback_data: `pkg:${pkg.code}`,
    },
  ]);
  rows.push([{ text: 'Ketik kode SKU', callback_data: 'sku_input' }]);
  rows.push([
    { text: 'Kembali', callback_data: 'tembak' },
    { text: 'Menu Utama', callback_data: 'menu' },
  ]);
  await sendMessage(chatId, 'Paket rekomendasi live dari server (10 termurah):', {
    reply_markup: { inline_keyboard: rows },
  });
}

function seedFallbackPkg(seed) {
  return {
    code: seed.code,
    name: seed.name,
    category: seed.category,
    subcategory: seed.subcategory,
    price: seed.price,
    validity: seed.validity,
    quota: seed.quota,
    description: '',
    benefits: [],
    tncUrl: null,
    recurring: Boolean(seed.recurring),
    productType: seed.packType && seed.packType !== '0' ? seed.packType : 'PACKAGE',
    purchaseModes: seed.purchaseModes,
  };
}

/**
 * Detail paket + pilihan pembayaran. pkg.purchaseModes (dari katalog)
 * menentukan tombol potong pulsa; paket live/manual tanpa info mode
 * dianggap bisa potong pulsa seperti sebelumnya.
 */
/**
 * Paket khusus admin untuk pengguna biasa tidak boleh langsung dibeli
 * dari menu (itu melewati biaya admin). Jalurnya tetap: order di web,
 * bayar biaya admin, kirim bukti ke bot, disetujui, lalu aktivasi
 * sekali pakai lewat buyer.js. Owner bebas membeli langsung.
 */
function adminGateBlocked(ctx, pkg) {
  return Boolean(pkg) && isAdminOnlyCode(pkg.code) && !isOwnerCtx(ctx);
}

async function sendAdminGate(ctx) {
  await sendMessage(
    ctx.chatId,
    [
      'Paket ini khusus admin, tidak bisa langsung dibeli dari menu bot.',
      '',
      'Buat order paket ini di web Arkael Paket (arkaelpaket.us.ci), bayar biaya adminnya, lalu kirim screenshot bukti pembayaran beserta kode order ke bot ini. Sesudah admin menyetujui, tombol aktivasi potong pulsa muncul di menu bot ini.',
    ].join('\n'),
    {
      reply_markup: {
        inline_keyboard: [
          [{ text: 'Kirim Bukti Biaya Admin', callback_data: 'bukti' }],
          [{ text: 'Menu Utama', callback_data: 'menu' }],
        ],
      },
    },
  );
}

async function showPackageDetail(ctx, sess, pkg, note) {
  const chatId = ctx.chatId;
  const st = stateFor(ctx.userId);
  let account = null;
  try {
    if (sess && sess.sessionId) account = await sf.getAccount(sess.sessionId, sess.mdn);
  } catch {
    account = null; // detail katalog tetap ditampilkan, pulsa dicek ulang saat konfirmasi beli
  }
  const gated = adminGateBlocked(ctx, pkg);
  st.pkg = gated ? null : pkg;
  const modesKnown = typeof pkg.purchaseModes === 'string' && pkg.purchaseModes !== '';
  const pulsaMode = !modesKnown || catalog.canPayPulsa(pkg);
  const enough = Boolean(account) && account.balance >= pkg.price;
  const lines = [pkg.name, `Kode: ${pkg.code}`];
  if (isAdminOnlyCode(pkg.code)) lines.push('Khusus Admin');
  if (pkg.category) {
    lines.push(
      `Kategori: ${pkg.category}${pkg.subcategory ? ` — ${pkg.subcategory}` : ''}`,
    );
  }
  lines.push(`Harga: ${sf.formatRp(pkg.price)}`);
  if (pkg.validity) lines.push(`Masa berlaku: ${pkg.validity}`);
  const quota =
    pkg.quota ||
    (Array.isArray(pkg.benefits) && pkg.benefits[0] ? pkg.benefits[0].value : '');
  if (quota) lines.push(`Kuota: ${quota}`);
  const description = typeof pkg.description === 'string' ? pkg.description.trim() : '';
  const benefits = Array.isArray(pkg.benefits)
    ? pkg.benefits.filter((benefit) => benefit && benefit.label && benefit.value)
    : [];
  if (description) {
    lines.push(
      '',
      'Deskripsi:',
      description.length > 500 ? `${description.slice(0, 497).trimEnd()}...` : description,
    );
  }
  if (benefits.length) {
    lines.push('', 'Benefit Paket:');
    for (const benefit of benefits) lines.push(`- ${benefit.label}: ${benefit.value}`);
  }
  if (!description && !benefits.length) {
    lines.push('', 'Deskripsi lengkap paket tidak tersedia dari server Smartfren saat ini.');
  }
  if (pkg.recurring) {
    lines.push('', 'Paket ini berlangganan otomatis. Periksa syaratnya sebelum membeli.');
  }
  if (pkg.tncUrl && /^https?:\/\//i.test(pkg.tncUrl)) {
    lines.push('', `Syarat & Ketentuan: ${pkg.tncUrl}`);
  }
  if (note) lines.push('', note);
  // Paket khusus admin ditolak QRIS Smartfren (ER 10, terbukti live):
  // jangan tawarkan QRIS, hanya potong pulsa.
  const qrisBlocked = isAdminOnlyCode(pkg.code);
  if (account) {
    lines.push('', `Pulsa kamu: ${sf.formatRp(account.balance)}`);
  } else {
    lines.push(
      '',
      'Pulsa belum bisa dicek karena server Smartfren sedang terganggu. Detail di atas dari katalog; pulsa dan harga dicek ulang sebelum pembelian diproses.',
    );
  }
  if (!pulsaMode) {
    lines.push('Paket ini tidak bisa dibayar potong pulsa. Pakai Bayar Digital Admin.');
  } else if (!account) {
    // pulsa tidak diketahui: jangan klaim cukup/kurang
  } else if (enough) {
    lines.push(`Pulsa setelah beli: ${sf.formatRp(account.balance - pkg.price)}`);
  } else if (qrisBlocked) {
    lines.push(
      `Pulsa tidak cukup untuk potong pulsa (kurang ${sf.formatRp(pkg.price - account.balance)}). Isi pulsa dulu, paket ini tidak bisa dibayar QRIS.`,
    );
  } else {
    lines.push(
      `Pulsa tidak cukup untuk potong pulsa (kurang ${sf.formatRp(pkg.price - account.balance)}). Pakai Bayar Digital Admin.`,
    );
  }
  if (qrisBlocked) {
    lines.push('', 'Paket ini hanya bisa dibayar potong pulsa, QRIS Smartfren menolaknya.');
  }
  if (gated) {
    lines.push(
      '',
      'Paket khusus admin tidak bisa langsung dibeli dari menu bot. Buat order di web Arkael Paket, bayar biaya admin, lalu kirim bukti pembayaran beserta kode order ke bot ini. Sesudah disetujui admin, tombol aktivasi potong pulsa muncul di menu.',
    );
    await sendMessage(chatId, lines.join('\n'), {
      reply_markup: {
        inline_keyboard: [
          // Deeplink mySF TIDAK ditampilkan ke user biasa: bisa bypass biaya admin.
          [{ text: 'Kirim Bukti Biaya Admin', callback_data: 'bukti' }],
          [
            { text: 'Tembak Paket', callback_data: 'tembak' },
            { text: 'Menu Utama', callback_data: 'menu' },
          ],
        ],
      },
    });
    return;
  }
  lines.push('', 'Bayar pakai apa?');
  const rows = [];
  if (pulsaMode && (enough || !account)) {
    rows.push([{
      text: account ? 'Bayar Potong Pulsa' : 'Bayar Potong Pulsa (cek pulsa dulu)',
      callback_data: 'buy_pulsa',
    }]);
  } else if (!pulsaMode) {
    rows.push([{ text: 'Potong Pulsa (tidak tersedia)', callback_data: 'pulsa_na' }]);
  } else {
    rows.push([{ text: 'Potong Pulsa (pulsa tidak cukup)', callback_data: 'pulsa_kurang' }]);
  }
  if (!qrisBlocked) rows.push([{ text: `Bayar Digital Admin ${sf.formatRp(digitalTotal(pkg.price))}`, callback_data: 'buy_digital' }]);
  // Deeplink mySF khusus owner: user biasa bisa bypass biaya admin lewat tautan ini.
  if (isOwnerCtx(ctx) && isUnlimitedPackage(pkg)) {
    rows.push([{ text: 'Buka di mySF', url: mysfDeeplink(pkg) }]);
  }
  rows.push([{ text: 'Batal', callback_data: 'batal' }]);
  await sendMessage(chatId, lines.join('\n'), { reply_markup: { inline_keyboard: rows } });
}

/** Pilih paket dari katalog (Hot/kategori/cari/Unlimited): harga live dari server. */
async function handleSelectSeedSku(ctx, index, extraNote) {
  const chatId = ctx.chatId;
  const seed = catalog.byIndex(index);
  if (!seed || !catalog.isBuyable(seed)) {
    await staleCallback(ctx);
    return;
  }
  const sess = await ensureSession(ctx);
  if (!sess) return;
  await sendMessage(chatId, `Mengambil harga terbaru ${seed.name}...`);
  let pkg;
  let note = null;
  try {
    const live = await sf.getPackageDetail(sess.sessionId, seed.code);
    pkg = {
      code: seed.code,
      name: live.name || seed.name,
      category: seed.category,
      subcategory: seed.subcategory,
      price: live.price,
      validity: live.validity || seed.validity,
      quota: live.quota || seed.quota,
      description: live.description || '',
      benefits: Array.isArray(live.benefits) ? live.benefits : [],
      tncUrl: live.tncUrl || null,
      recurring: Boolean(live.recurring || seed.recurring),
      productType: live.productType || 'PACKAGE',
      purchaseModes: seed.purchaseModes,
    };
  } catch {
    pkg = seedFallbackPkg(seed);
    note = 'Harga dari katalog; harga server bisa berbeda.';
  }
  await showPackageDetail(ctx, sess, pkg, [extraNote, note].filter(Boolean).join('\n'));
}

/** Kode SKU manual tidak ketemu: pesan jelas + arahkan ke katalog, bukan error mentah. */
async function sendSkuNotFound(ctx, code) {
  const chatId = ctx.chatId;
  const candidates = prefixCandidates(code, catalog.all());
  const lines = [`Kode paket "${code}" tidak ditemukan.`];
  if (candidates.length > 1) {
    lines.push(
      `Ada ${candidates.length} paket yang kodenya diawali "${code}", jadi bot tidak berani menebak. Ketik kode lengkapnya, atau pilih paketnya dari katalog.`,
    );
  } else {
    lines.push(
      'Periksa lagi kodenya, atau pilih paketnya lewat menu Perpanjang Masa Aktif / katalog di Tembak Paket.',
    );
  }
  await sendMessage(chatId, lines.join('\n'), {
    reply_markup: {
      inline_keyboard: [
        [{ text: 'Perpanjang Masa Aktif', callback_data: 't:unl:0' }],
        [
          { text: 'Ketik Kode SKU Lagi', callback_data: 'sku_input' },
          { text: 'Tembak Paket', callback_data: 'tembak' },
        ],
        [{ text: 'Menu Utama', callback_data: 'menu' }],
      ],
    },
  });
}

/**
 * Pilih paket dari rekomendasi live atau ketik kode SKU manual.
 * Input manual boleh kode polos atau link checkout berparameter code=.
 * Kode parsial yang unik di katalog (mis. UNL40K28) dilengkapi otomatis
 * lalu detailnya ditampilkan untuk dikonfirmasi, tidak langsung dibeli.
 */
async function handleSelectPackage(ctx, rawCode) {
  const chatId = ctx.chatId;
  const code = normalizeSkuInput(rawCode);
  if (!code) {
    await sendMessage(
      chatId,
      'Kode SKU tidak terbaca. Ketik kode paketnya, atau tempel link checkout yang ada parameter code-nya.',
      { reply_markup: tembakMenuKeyboard() },
    );
    return;
  }
  const seed = catalog.byCode(code);
  let sess;
  try {
    sess = await getSession(ctx);
  } catch (err) {
    if (err && err.code === 'SF_NETWORK' && seed && catalog.isBuyable(seed)) {
      await showPackageDetail(
        ctx,
        { sessionId: '', mdn: '' },
        seedFallbackPkg(seed),
        'Server Smartfren sedang terganggu, detail ini dari katalog. Harga server bisa berbeda dan dicek ulang sebelum pembelian diproses.',
      );
      return;
    }
    sess = await ensureSession(ctx);
    if (!sess) return;
  }
  const st = stateFor(ctx.userId);
  let pkg = st.catalog ? st.catalog.get(code) : null;
  let note = null;
  if (pkg) {
    if (seed) pkg = { ...pkg, purchaseModes: seed.purchaseModes, recurring: Boolean(pkg.recurring || seed.recurring) };
  } else {
    try {
      const live = await sf.getPackageDetail(sess.sessionId, code);
      pkg = seed ? { ...live, purchaseModes: seed.purchaseModes, recurring: Boolean(live.recurring || seed.recurring) } : live;
    } catch (err) {
      if (seed && catalog.isBuyable(seed)) {
        pkg = seedFallbackPkg(seed);
        note = 'Harga dari katalog; harga server bisa berbeda.';
      } else {
        const suggestion = findSkuSuggestion(code, catalog.all());
        if (suggestion) {
          await handleSelectSeedSku(
            ctx,
            suggestion.index,
            `Kode "${code}" dilengkapi otomatis menjadi ${suggestion.code}. Periksa detailnya dulu sebelum bayar.`,
          );
          return;
        }
        await sendSkuNotFound(ctx, code);
        return;
      }
    }
  }
  await showPackageDetail(ctx, sess, pkg, note);
}

async function handleBuyPulsaConfirm(ctx) {
  const chatId = ctx.chatId;
  const st = stateFor(ctx.userId);
  if (adminGateBlocked(ctx, st.pkg)) {
    st.pkg = null;
    await sendAdminGate(ctx);
    return;
  }
  if (!st.pkg) {
    await showMenu(ctx, 'Tidak ada paket yang dipilih.');
    return;
  }
  const pkg = st.pkg;
  await sendMessage(
    chatId,
    `Yakin tembak paket ini?\n\n${pkg.name}\nHarga: ${sf.formatRp(pkg.price)} (potong pulsa)`,
    {
      reply_markup: {
        inline_keyboard: [
          [{ text: `Ya, potong pulsa ${sf.formatRp(pkg.price)}`, callback_data: 'confirm_pulsa' }],
          [{ text: 'Batal', callback_data: 'batal' }],
        ],
      },
    },
  );
}

async function reportAfterBuy(ctx, headline) {
  const chatId = ctx.chatId;
  const lines = [headline];
  try {
    const sess = await getSession(ctx);
    const after = await sf.getAccount(sess.sessionId, sess.mdn);
    lines.push(
      '',
      `Pulsa sekarang: ${sf.formatRp(after.balance)}`,
      `Masa aktif: ${formatDate(after.validUntil)}`,
    );
  } catch {
    /* laporan utama tetap dikirim walau cek ulang gagal */
  }
  await sendMessage(chatId, lines.join('\n'), { reply_markup: backToMenuKeyboard() });
}

async function handleConfirmPulsa(ctx) {
  const chatId = ctx.chatId;
  const st = stateFor(ctx.userId);
  if (adminGateBlocked(ctx, st.pkg)) {
    st.pkg = null;
    await sendAdminGate(ctx);
    return;
  }
  if (!st.pkg) {
    await showMenu(ctx, 'Tidak ada paket yang dipilih.');
    return;
  }
  if (st.busy) return; // cegah tap ganda membeli dua kali
  st.busy = true;
  const pkg = st.pkg;
  try {
    const sess = await ensureSession(ctx);
    if (!sess) return;
    const account = await sf.getAccount(sess.sessionId, sess.mdn);
    if (account.balance < pkg.price) {
      await sendMessage(
        chatId,
        `Pulsa tidak cukup. Pulsa kamu ${sf.formatRp(account.balance)}, harga paket ${sf.formatRp(pkg.price)}.`,
        { reply_markup: backToMenuKeyboard() },
      );
      return;
    }
    await sendMessage(chatId, `Menembak paket ${pkg.name}...`);
    const result = await sf.buyWithBalance(sess.sessionId, pkg, account.locationName || '');
    st.pkg = null;
    const rawText = result.raw ? `\n\nRespons Smartfren:\n${truncate(JSON.stringify(result.raw), 1200)}` : '';
    if (result.success) {
      await reportAfterBuy(ctx, `Berhasil. ${result.message || 'Paket aktif.'}${rawText}`);
    } else {
      await sendMessage(chatId, `Gagal menembak paket: ${result.message}${rawText}`, {
        reply_markup: backToMenuKeyboard(),
      });
    }
  } finally {
    st.busy = false;
  }
}

async function pollQris(ctx, order) {
  const chatId = ctx.chatId;
  const st = stateFor(ctx.userId);
  const token = Symbol('qris');
  st.qrisToken = token;
  let deadline = Date.now() + 5 * 60 * 1000;
  if (order.expiresAt) {
    const exp = Date.parse(order.expiresAt);
    if (!Number.isNaN(exp)) deadline = Math.min(deadline, exp);
  }
  while (Date.now() < deadline && st.qrisToken === token) {
    await sleep(5000);
    let status;
    try {
      const sess = await getSession(ctx);
      status = await sf.getPaymentStatus(sess.sessionId, order.reference);
    } catch {
      continue; // coba lagi sampai batas waktu
    }
    if (status === 'paid') {
      await reportAfterBuy(ctx, 'Pembayaran QRIS berhasil. Paket sudah ditembak.');
      return;
    }
    if (status === 'failed' || status === 'expired') {
      await sendMessage(
        chatId,
        `Pembayaran QRIS ${status === 'expired' ? 'kedaluwarsa' : 'gagal'}. Paket belum ditembak.`,
        { reply_markup: backToMenuKeyboard() },
      );
      return;
    }
  }
  if (st.qrisToken === token) {
    await sendMessage(
      chatId,
      'QRIS belum terbayar sampai batas waktu. Kalau kamu sudah bayar, cek lewat menu Cek Pulsa & Masa Aktif.',
      { reply_markup: backToMenuKeyboard() },
    );
  }
}

async function handleBuyQris(ctx) {
  const chatId = ctx.chatId;
  const st = stateFor(ctx.userId);
  if (adminGateBlocked(ctx, st.pkg)) {
    st.pkg = null;
    await sendAdminGate(ctx);
    return;
  }
  if (!st.pkg) {
    await showMenu(ctx, 'Tidak ada paket yang dipilih.');
    return;
  }
  if (st.busy) return;
  st.busy = true;
  const pkg = st.pkg;
  try {
    const sess = await ensureSession(ctx);
    if (!sess) return;
    await sendMessage(chatId, 'Membuat QRIS...');
    const account = await sf.getAccount(sess.sessionId, sess.mdn);
    let order;
    try {
      order = await sf.createQrisOrder(
        sess.sessionId,
        pkg,
        account.mdn || sess.mdn,
        account.locationName || '',
      );
    } catch (err) {
      const modesKnown = typeof pkg.purchaseModes === 'string' && pkg.purchaseModes !== '';
      const pulsaMode = !modesKnown || catalog.canPayPulsa(pkg);
      const rows = [];
      if (pulsaMode && account.balance >= pkg.price) {
        rows.push([{ text: 'Bayar Potong Pulsa', callback_data: 'buy_pulsa' }]);
      }
      rows.push([
        { text: 'Tembak Paket', callback_data: 'tembak' },
        { text: 'Menu Utama', callback_data: 'menu' },
      ]);
      await sendMessage(chatId, friendlyQrisError(err), {
        reply_markup: { inline_keyboard: rows },
      });
      return;
    }
    st.pkg = null;
    if (!order.qrImage) {
      await sendMessage(
        chatId,
        'QRIS gagal dibuat (gambar QR tidak diterima dari server). Coba lagi atau bayar potong pulsa.',
        { reply_markup: backToMenuKeyboard() },
      );
      return;
    }
    const caption = [
      `QRIS ${pkg.name}`,
      `Total: ${sf.formatRp(order.total)}`,
      order.expiresAt ? `Berlaku s.d. ${formatDate(order.expiresAt)}` : '',
      '',
      'Scan dan bayar. Bot akan memberi tahu kalau pembayaran masuk.',
    ]
      .filter(Boolean)
      .join('\n');
    await sendQrPhoto(chatId, order.qrImage, caption);
    pollQris(ctx, order).catch((err) => console.error('pollQris error:', err.message));
  } finally {
    st.busy = false;
  }
}

/* ---------------- poin, klaim harian, riwayat ---------------- */

async function handlePoin(ctx, page = 1, categoryId = null) {
  const chatId = ctx.chatId;
  const sess = await ensureSession(ctx);
  if (!sess) return;
  await sendMessage(chatId, 'Mengambil SmartPoin dan katalog hadiah...');
  const data = await sf.getRewards(sess.sessionId, { page, pageSize: PAGE_SIZE, categoryId });
  const st = stateFor(ctx.userId);
  st.rewardCat = categoryId;
  const lines = [
    `SmartPoin: ${data.pointsLabel}${data.tier ? ` (level ${data.tier})` : ''}`,
    '',
    `Katalog hadiah (${data.total} hadiah), halaman ${data.page}/${data.totalPages}:`,
    'Tap hadiah untuk detail dan tukar poin.',
  ];
  const rows = data.items.map((item) => [
    {
      text: truncate(`${item.name} — ${item.pointsLabel}${item.available ? '' : ' (habis)'}`, 60),
      callback_data: `rw:${item.id}`,
    },
  ]);
  if (data.categories.length) {
    rows.push([{ text: 'Semua Kategori', callback_data: 'poin:1:0' }]);
    for (let i = 0; i < data.categories.length; i += 2) {
      rows.push(
        data.categories.slice(i, i + 2).map((cat) => ({
          text: truncate(cat.name, 28),
          callback_data: `poin:1:${cat.id}`,
        })),
      );
    }
  }
  const nav = paginationRow(data.page - 1, data.totalPages, (p) => `poin:${p + 1}:${categoryId || 0}`);
  if (nav) rows.push(nav);
  rows.push([
    { text: 'Klaim Poin Harian', callback_data: 'klaim' },
    { text: 'Menu Utama', callback_data: 'menu' },
  ]);
  await sendMessage(chatId, lines.join('\n'), { reply_markup: { inline_keyboard: rows } });
}

async function handleRewardDetail(ctx, id) {
  const chatId = ctx.chatId;
  const sess = await ensureSession(ctx);
  if (!sess) return;
  await sendMessage(chatId, 'Mengambil detail hadiah...');
  const detail = await sf.getRewardDetail(sess.sessionId, id);
  const st = stateFor(ctx.userId);
  st.reward = detail;
  const lines = [
    detail.name,
    `Kategori: ${detail.category}`,
    `Biaya: ${detail.pointsLabel}`,
    `SmartPoin kamu: ${sf.pointsLabel(detail.pointsBalance)}${detail.tier ? ` (level ${detail.tier})` : ''}`,
  ];
  if (detail.expiresAt) lines.push(`Berlaku s.d. ${formatDate(detail.expiresAt)}`);
  if (detail.maxPerAccount) lines.push(`Maksimal ${detail.maxPerAccount}x per nomor`);
  if (detail.description) lines.push('', detail.description);
  if (detail.terms) lines.push('', 'Syarat:', detail.terms);
  if (!detail.eligible && detail.reason) lines.push('', detail.reason);
  const rows = [];
  if (detail.eligible) rows.push([{ text: `Tukar ${detail.pointsLabel}`, callback_data: `rwok:${detail.id}` }]);
  rows.push([
    { text: 'Kembali ke Poin', callback_data: 'poin' },
    { text: 'Menu Utama', callback_data: 'menu' },
  ]);
  await sendMessage(chatId, lines.join('\n'), { reply_markup: { inline_keyboard: rows } });
}

async function handleRewardConfirm(ctx, id) {
  const chatId = ctx.chatId;
  const st = stateFor(ctx.userId);
  const detail = st.reward;
  if (!detail || detail.id !== id) {
    await handleRewardDetail(ctx, id);
    return;
  }
  await sendMessage(
    chatId,
    `Yakin tukar poin?\n\n${detail.name}\nBiaya: ${detail.pointsLabel}\nPenukaran bersifat final, poin langsung berkurang.`,
    {
      reply_markup: {
        inline_keyboard: [
          [{ text: 'Ya, tukar poin', callback_data: `rwgo:${id}` }],
          [{ text: 'Batal', callback_data: 'poin' }],
        ],
      },
    },
  );
}

async function handleRewardGo(ctx, id) {
  const chatId = ctx.chatId;
  const st = stateFor(ctx.userId);
  if (st.busy) return;
  st.busy = true;
  try {
    const sess = await ensureSession(ctx);
    if (!sess) return;
    await sendMessage(chatId, 'Menukar poin...');
    const result = await sf.redeemReward(sess.sessionId, id);
    st.reward = null;
    const lines = [result.message];
    if (result.pointsRemainingLabel) lines.push(`Sisa SmartPoin: ${result.pointsRemainingLabel}`);
    for (const voucher of result.vouchers) lines.push(`Kode voucher ${voucher.label}: ${voucher.code}`);
    await sendMessage(chatId, lines.join('\n'), {
      reply_markup: {
        inline_keyboard: [
          [{ text: 'Poin', callback_data: 'poin' }],
          [{ text: 'Menu Utama', callback_data: 'menu' }],
        ],
      },
    });
  } finally {
    st.busy = false;
  }
}

function dailyLines(daily) {
  const lines = ['Klaim Poin Harian', '', daily.message];
  if (daily.days.length) {
    lines.push('');
    for (const day of daily.days) {
      const mark = day.checked ? '[sudah]' : daily.day === day.day ? '[hari ini]' : '[belum]';
      lines.push(`Hari ${day.day}: ${day.points} poin${day.rewardName ? ` + ${day.rewardName}` : ''} ${mark}`);
    }
  }
  return lines;
}

async function handleKlaim(ctx) {
  const chatId = ctx.chatId;
  const sess = await ensureSession(ctx);
  if (!sess) return;
  await sendMessage(chatId, 'Mengecek klaim poin harian...');
  const daily = await sf.getDailyCheckIn(sess.sessionId);
  const cachedSess = sessionCaches.get(String(ctx.userId));
  const summary = await sf.getPointSummary((cachedSess && cachedSess.sessionId) || sess.sessionId).catch(() => null);
  const lines = dailyLines(daily);
  if (summary) lines.splice(2, 0, `SmartPoin: ${summary.pointsLabel}${summary.tier ? ` (level ${summary.tier})` : ''}`, '');
  const rows = [];
  if (daily.canClaim) {
    rows.push([{ text: `Klaim ${daily.nextPoints} poin`, callback_data: 'klaimgo' }]);
  }
  rows.push([
    { text: 'Poin', callback_data: 'poin' },
    { text: 'Menu Utama', callback_data: 'menu' },
  ]);
  await sendMessage(chatId, lines.join('\n'), { reply_markup: { inline_keyboard: rows } });
}

async function handleKlaimGo(ctx) {
  const chatId = ctx.chatId;
  const st = stateFor(ctx.userId);
  if (st.busy) return;
  st.busy = true;
  try {
    const sess = await ensureSession(ctx);
    if (!sess) return;
    await sendMessage(chatId, 'Mengklaim poin harian...');
    const result = await sf.claimDailyCheckIn(sess.sessionId);
    const lines = [result.message];
    if (result.pointsRemaining !== null) lines.push(`SmartPoin sekarang: ${sf.pointsLabel(result.pointsRemaining)}`);
    await sendMessage(chatId, lines.join('\n'), {
      reply_markup: {
        inline_keyboard: [
          [{ text: 'Poin', callback_data: 'poin' }],
          [{ text: 'Menu Utama', callback_data: 'menu' }],
        ],
      },
    });
  } finally {
    st.busy = false;
  }
}

const HISTORY_FILTERS = [
  ['semua', 'Semua'],
  ['paket', 'Paket'],
  ['pulsa', 'Pulsa'],
  ['poin', 'Poin'],
];

async function handleRiwayat(ctx, filter = 'semua', page = 0) {
  const chatId = ctx.chatId;
  const sess = await ensureSession(ctx);
  if (!sess) return;
  const st = stateFor(ctx.userId);
  if (!st.history) {
    await sendMessage(chatId, 'Mengambil riwayat transaksi...');
    st.history = await sf.getHistory(sess.sessionId);
  }
  const items = filter === 'semua' ? st.history : st.history.filter((item) => item.kind === filter);
  const result = catalog.paginate(items, page, PAGE_SIZE);
  const statusLabel = { success: 'Berhasil', failed: 'Gagal', pending: 'Proses', unknown: 'Tanpa status' };
  const lines = [`Riwayat transaksi — ${filter} (${items.length})`];
  if (!result.items.length) lines.push('', 'Tidak ada transaksi pada filter ini.');
  for (const item of result.items) {
    lines.push(
      '',
      `${item.title}${item.amountLabel ? ` — ${item.amountLabel}` : ''}`,
      [item.date ? formatDate(item.date) : '', statusLabel[item.status], item.subtitle]
        .filter(Boolean)
        .join(' - '),
    );
  }
  const rows = [
    HISTORY_FILTERS.map(([key, label]) => ({
      text: key === filter ? `[${label}]` : label,
      callback_data: `rw2:${key}:0`,
    })),
  ];
  const nav = paginationRow(result.page, result.pages, (p) => `rw2:${filter}:${p}`);
  if (nav) rows.push(nav);
  rows.push([{ text: 'Menu Utama', callback_data: 'menu' }]);
  await sendMessage(chatId, lines.join('\n'), { reply_markup: { inline_keyboard: rows } });
}

/* ---------------- routing update ---------------- */

function recordUser(from) {
  try {
    const file = path.join(__dirname, 'data', 'bot-users.json');
    const users = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    users[String(from.id)] = { id: from.id, username: from.username || '', name: [from.first_name, from.last_name].filter(Boolean).join(' ') };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(users, null, 2));
  } catch {}
}

async function handleMessage(msg) {
  if (msg.from) recordUser(msg.from);
  if (!msg || !msg.from || !msg.chat) return;
  const ctx = { chatId: msg.chat.id, userId: msg.from.id };
  const chatId = ctx.chatId;
  // Login OTP dan sesi nomor hanya aman di chat pribadi; di grup sesi
  // per pengguna juga tidak bisa dipisahkan dengan aman.
  if (msg.chat.type && msg.chat.type !== 'private') {
    await sendMessage(
      chatId,
      'Bot ini dipakai lewat chat pribadi ya. Buka chat pribadi dengan bot ini lalu ketik /start.',
    );
    return;
  }
  const peekText = (msg.text || '').trim();
  const hasPhotoMsg = Array.isArray(msg.photo) && msg.photo.length > 0;
  if (hasPhotoMsg) {
    // Beralih ke alur foto bukti mengakhiri alur komplain/balas yang
    // jalan, supaya teks sesudahnya tidak nyasar jadi keluhan/balasan.
    complaint.cancel(ctx.userId);
  } else if (peekText.startsWith('/')) {
    // Perintah apa pun selain /komplain (termasuk /batal owner saat
    // membalas komplain) mengakhiri alur komplain/balas yang jalan.
    const peekCmd = peekText.split(/\s+/)[0].split('@')[0].toLowerCase();
    if (peekCmd !== '/komplain') complaint.cancel(ctx.userId);
  } else if (await complaint.handleMessage(msg)) {
    // Keluhan pengguna yang sedang di alur Komplain, atau balasan
    // owner sesudah menekan Balas. Didahulukan dari alur aktivasi
    // pembeli/Smartfren/XL/Axis; memulai alur komplain sudah
    // mengakhiri alur-alur itu (onFlowStart).
    return;
  }
  if (!isOwnerCtx(ctx)) {
    // Pengguna biasa: alur aktivasi pembeli yang sedang jalan
    // (nomor/OTP paket khusus admin) didahulukan, foto selalu masuk
    // alur bukti (biaya admin / digital QRIS dinamis), sisanya menu
    // yang sama seperti owner dengan sesi nomornya sendiri.
    if (await buyer.handleMessage(msg)) return;
    const hasPhoto = Array.isArray(msg.photo) && msg.photo.length > 0;
    if (hasPhoto) {
      await adminFee.handleNonOwnerMessage(msg);
      return;
    }
  } else if (Array.isArray(msg.photo) && msg.photo.length > 0
    && extractOrderId(msg.caption || '')) {
    // Owner mengirim screenshot bukti berkode order (mis. tes alur
    // digital sendiri): masuk alur bukti yang sama.
    await adminFee.handleNonOwnerMessage(msg);
    return;
  }
  const text = (msg.text || '').trim();
  const st = stateFor(ctx.userId);
  if (text.startsWith('/')) {
    const cmd = text.split(/\s+/)[0].split('@')[0].toLowerCase();
    if (cmd === '/start') {
      st.step = null;
      xl.reset(ctx.userId);
      axis.reset(ctx.userId);
      indosat.reset(ctx.userId);
      tri.reset(ctx.userId);
      await showMenu(ctx, null, { welcome: true });
    } else if (cmd === '/menu') {
      st.step = null;
      xl.reset(ctx.userId);
      axis.reset(ctx.userId);
      indosat.reset(ctx.userId);
      tri.reset(ctx.userId);
      await showMenu(ctx);
    } else if (cmd === '/batal') {
      st.step = null;
      xl.reset(ctx.userId);
      axis.reset(ctx.userId);
      indosat.reset(ctx.userId);
      tri.reset(ctx.userId);
      st.pkg = null;
      st.search = null;
      await showMenu(ctx, 'Dibatalkan.');
    } else if (cmd === '/cek') {
      await handleCek(ctx);
    } else if (cmd === '/poin') {
      await handlePoin(ctx);
    } else if (cmd === '/klaim') {
      await handleKlaim(ctx);
    } else if (cmd === '/riwayat') {
      stateFor(ctx.userId).history = null;
      await handleRiwayat(ctx);
    } else if (cmd === '/tembak') {
      await handleTembak(ctx);
    } else if (cmd === '/xl') {
      st.step = null;
      await xl.showMenu(ctx);
    } else if (cmd === '/login') {
      await startLogin(ctx);
    } else if (cmd === '/logout' || cmd === '/keluar') {
      st.step = null;
      await handleLogoutConfirm(ctx);
    } else if (cmd === '/bukti') {
      st.step = null;
      await sendMessage(chatId, ADMIN_FEE_INSTRUCTIONS, {
        reply_markup: backToMenuKeyboard(),
      });
    } else if (cmd === '/komplain') {
      st.step = null;
      // "/komplain <isi>" langsung terkirim; "/komplain" saja meminta
      // keluhan di pesan berikutnya (complaint.js).
      await complaint.startComplaint(msg, text.replace(/^\/komplain(@\S+)?\s*/i, ''));
    } else if (cmd === '/ai') {
      await handleAiTanya(ctx);
    } else if (cmd === '/pantau') {
      await handleAiPantau(ctx);
    } else if (cmd === '/bantuan' || cmd === '/help') {
      await handleBantuan(ctx);
    } else {
      await showMenu(ctx, 'Perintah tidak dikenal.');
    }
    return;
  }
  if (st.step === 'await_ai') {
    st.step = null;
    try {
      const answer = await askAi(env, text);
      await sendMessage(chatId, answer || 'Tanya AI belum diaktifkan admin.', { reply_markup: backToMenuKeyboard() });
    } catch {
      await sendMessage(chatId, 'AI gagal merespons. Coba lagi nanti atau pakai menu Bantuan.', { reply_markup: backToMenuKeyboard() });
    }
    return;
  }
  /* Input alur XL (nomor, OTP, nomor wallet), chat pribadi saja. */
  if (await xl.handleMessage(msg)) return;
  if (await axis.handleMessage(msg)) return;
  if (await indosat.handleMessage(msg)) return;
  if (await tri.handleMessage(msg)) return;
  if (!isOwnerCtx(ctx) && !st.step && /\bAP-[A-Z0-9]{6}\b/i.test(text)) {
    // Kode order dikirim sebagai teks: arahkan ke kirim foto bukti.
    await sendMessage(chatId, ADMIN_FEE_INSTRUCTIONS, {
      reply_markup: backToMenuKeyboard(),
    });
    return;
  }
  if (st.step === 'await_mdn' || st.step === 'await_otp') {
    await handleLoginInput(ctx, text);
    return;
  }
  if (st.step === 'await_sku') {
    st.step = null;
    if (!text) {
      await sendMessage(chatId, 'Kode SKU kosong. Ketik /tembak untuk memilih paket.');
      return;
    }
    await handleSelectPackage(ctx, text);
    return;
  }
  if (st.step === 'await_search') {
    await handleSearchInput(ctx, text);
    return;
  }
  await showMenu(ctx);
}

async function handleCallback(cb) {
  if (!cb || !cb.from) return;
  const data = cb.data || '';
  if (data === 'komplain:start' || data.startsWith('komplain:balas:')) {
    // Menu Komplain semua pengguna; tombol Balas khusus owner dan
    // targetnya divalidasi dari pemetaan token di complaint.js.
    await complaint.handleCallback(cb);
    return;
  }
  // Tombol lain apa pun berarti beralih alur: akhiri state
  // komplain/balas pengguna itu supaya teks berikutnya tidak nyasar.
  complaint.cancel(cb.from.id);
  if (data.startsWith('fee:')) {
    // Tombol Setujui/Tolak biaya admin; handler menolak non-owner.
    await adminFee.handleDecisionCallback(cb);
    return;
  }
  if (data.startsWith('tri:')) {
    try {
      await tri.handleCallback(cb);
    } catch (err) {
      const chatId = cb.message && cb.message.chat ? cb.message.chat.id : cb.from.id;
      await sendMessage(chatId, `Gagal: ${friendlyErrorMessage(err)}`, {
        reply_markup: backToMenuKeyboard(),
      }).catch(() => {});
    }
    return;
  }
  if (data.startsWith('im3:')) {
    try {
      await indosat.handleCallback(cb);
    } catch (err) {
      const chatId = cb.message && cb.message.chat ? cb.message.chat.id : cb.from.id;
      await sendMessage(chatId, `Gagal: ${friendlyErrorMessage(err)}`, {
        reply_markup: backToMenuKeyboard(),
      }).catch(() => {});
    }
    return;
  }
  if (data.startsWith('xl:') || data.startsWith('axis:')) {
    try {
      await (data.startsWith('axis:') ? axis : xl).handleCallback(cb);
    } catch (err) {
      const chatId = cb.message && cb.message.chat ? cb.message.chat.id : cb.from.id;
      await sendMessage(chatId, `Gagal: ${friendlyErrorMessage(err)}`, {
        reply_markup: backToMenuKeyboard(),
      }).catch(() => {});
    }
    return;
  }
  if (data.startsWith('buy1:')) {
    // Tombol aktivasi pembeli; handler memvalidasi kepemilikan order
    // dan status approved (sekali pakai) sebelum apa pun.
    await buyer.handleCallback(cb);
    return;
  }
  // Tombol menu berlaku untuk owner dan pengguna biasa; yang khusus
  // owner hanya fee: (Setujui/Tolak) di atas, dan buy1: divalidasi
  // kepemilikan ordernya di buyer.js.
  const chatId = cb.message && cb.message.chat ? cb.message.chat.id : cb.from.id;
  const ctx = { chatId, userId: cb.from.id };
  const chatType = cb.message && cb.message.chat ? cb.message.chat.type : null;
  if (chatType && chatType !== 'private') {
    await tg('answerCallbackQuery', {
      callback_query_id: cb.id,
      text: 'Bot ini dipakai lewat chat pribadi.',
      show_alert: true,
    }).catch(() => {});
    return;
  }
  const st = stateFor(ctx.userId);
  try {
    if (data === 'pulsa_kurang' || data === 'pulsa_na') {
      await tg('answerCallbackQuery', {
        callback_query_id: cb.id,
        text:
          data === 'pulsa_kurang'
            ? 'Pulsa tidak cukup untuk potong pulsa. Pakai QRIS.'
            : 'Paket ini tidak bisa dibayar potong pulsa. Pakai QRIS.',
        show_alert: true,
      });
      return;
    }
    await tg('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
    let m;
    if (data === 'menu') {
      st.step = null;
      await showMenu(ctx);
    } else if (data === 'cek') {
      await handleCek(ctx);
    } else if (data === 'tembak') {
      st.step = null;
      await handleTembak(ctx);
    } else if (data === 'paket_aktif') {
      await handlePaketAktif(ctx);
    } else if (data === 'poin' || (m = data.match(/^poin:(\d+):(\d+)$/))) {
      await handlePoin(ctx, m ? Number(m[1]) : 1, m && Number(m[2]) ? Number(m[2]) : null);
    } else if ((m = data.match(/^rw:(\d+)$/))) {
      await handleRewardDetail(ctx, Number(m[1]));
    } else if ((m = data.match(/^rwok:(\d+)$/))) {
      await handleRewardConfirm(ctx, Number(m[1]));
    } else if ((m = data.match(/^rwgo:(\d+)$/))) {
      await handleRewardGo(ctx, Number(m[1]));
    } else if (data === 'klaim') {
      await handleKlaim(ctx);
    } else if (data === 'klaimgo') {
      await handleKlaimGo(ctx);
    } else if (data === 'riwayat' || (m = data.match(/^rw2:(semua|paket|pulsa|poin):(\d+)$/))) {
      if (data === 'riwayat') st.history = null;
      await handleRiwayat(ctx, m ? m[1] : 'semua', m ? Number(m[2]) : 0);
    } else if (data === 'login') {
      await startLogin(ctx);
    } else if (data === 'logout') {
      st.step = null;
      await handleLogoutConfirm(ctx);
    } else if (data === 'logout_go') {
      await handleLogout(ctx);
    } else if (data === 'bukti') {
      st.step = null;
      await sendMessage(chatId, ADMIN_FEE_INSTRUCTIONS, {
        reply_markup: backToMenuKeyboard(),
      });
    } else if (data === 'dev:users') {
      if (!isOwnerCtx(ctx)) { await showMenu(ctx); return; }
      const file = path.join(__dirname, 'data', 'bot-users.json');
      const users = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
      const list = Object.values(users);
      await sendMessage(chatId, list.length ? list.map((u, i) => `${i + 1}. ${u.id} @${u.username || '-'} ${u.name || ''}`).join('\n') : 'Belum ada pengguna tercatat.', { reply_markup: backToMenuKeyboard() });
    } else if (data === 'ai:tanya') {
      await handleAiTanya(ctx);
    } else if (data === 'ai:pantau') {
      await handleAiPantau(ctx);
    } else if (data === 'bantuan') {
      await handleBantuan(ctx);
    } else if (data === 't:noop') {
      // indikator halaman, tidak melakukan apa-apa
    } else if ((m = data.match(/^t:unl:(\d+)$/))) {
      await handleUnlimited(ctx, Number(m[1]));
    } else if (data === 't:hot' || (m = data.match(/^t:hot:(\d+)$/))) {
      await handleHot(ctx, m ? Number(m[1]) : 0);
    } else if (data === 't:cats') {
      await handleCategories(ctx);
    } else if ((m = data.match(/^t:cat:(\d+)$/))) {
      await handleSubcategories(ctx, Number(m[1]));
    } else if ((m = data.match(/^t:sub:(\d+):(\d+):(\d+)$/))) {
      await handleSubList(ctx, Number(m[1]), Number(m[2]), Number(m[3]));
    } else if (data === 't:search') {
      await handleSearchPrompt(ctx);
    } else if ((m = data.match(/^t:sres:(\d+)$/))) {
      await showSearchResults(ctx, Number(m[1]));
    } else if (data === 't:live') {
      await handleLive(ctx);
    } else if ((m = data.match(/^t:sku:(\d+)$/))) {
      await handleSelectSeedSku(ctx, Number(m[1]));
    } else if (data === 'sku_input') {
      st.step = 'await_sku';
      await sendMessage(
        chatId,
        'Ketik kode SKU paketnya, atau tempel link checkout yang ada parameter code-nya (contoh: arkaelpaket.us.ci/?code=UNL40K28D5G_CLM).\nKetik /batal untuk membatalkan.',
      );
    } else if (data.startsWith('pkg:')) {
      await handleSelectPackage(ctx, data.slice(4));
    } else if (data === 'buy_pulsa') {
      await handleBuyPulsaConfirm(ctx);
    } else if (data === 'confirm_pulsa') {
      await handleConfirmPulsa(ctx);
    } else if ((m = data.match(/^digital_merchant:(gopay|shopee)$/))) {
      await createAndSendDigitalOrder(ctx, m[1]);
    } else if ((m = data.match(/^digital_retry:(AP-[A-Z0-9]{6})$/))) {
      if (!isOwnerCtx(ctx)) {
        await sendMessage(chatId, 'Tombol coba lagi ini khusus admin.');
      } else {
        await buyDigitalPackage(orders.get(m[1]));
      }
    } else if (data === 'buy_digital') {
      const sess = await ensureSession(ctx);
      if (sess && st.pkg && !adminGateBlocked(ctx, st.pkg)) {
        await sendDigitalOrder(ctx, { operator: 'smartfren', mdn: sess.mdn, sku: st.pkg.code, name: st.pkg.name, price: st.pkg.price });
      }
    } else if (data === 'buy_qris') {
      await handleBuyQris(ctx);
    } else if (data === 'batal') {
      st.step = null;
      st.pkg = null;
      st.search = null;
      await showMenu(ctx, 'Dibatalkan.');
    } else {
      await sendMessage(chatId, 'Tombol itu sudah tidak berlaku.', {
        reply_markup: backToMenuKeyboard(),
      });
    }
  } catch (err) {
    await sendMessage(chatId, `Gagal: ${friendlyErrorMessage(err)}`, {
      reply_markup: backToMenuKeyboard(),
    }).catch(() => {});
  }
}

async function handleUpdate(update) {
  try {
    if (update.message) await handleMessage(update.message);
    else if (update.callback_query) await handleCallback(update.callback_query);
  } catch (err) {
    console.error('Error menangani update:', err.message);
    const chatId = update.message
      ? update.message.chat.id
      : update.callback_query && update.callback_query.message
        ? update.callback_query.message.chat.id
        : null;
    if (chatId) {
      await sendMessage(chatId, `Gagal: ${friendlyErrorMessage(err)}`, {
        reply_markup: backToMenuKeyboard(),
      }).catch(() => {});
    }
  }
}

/* ---------------- polling ---------------- */

async function main() {
  console.log('Bot paket-unlimeted berjalan (polling).');
  let offset = 0;
  for (;;) {
    try {
      const updates = await tg('getUpdates', {
        offset,
        timeout: 30,
        allowed_updates: ['message', 'callback_query'],
      });
      for (const update of updates) {
        offset = update.update_id + 1;
        handleUpdate(update).catch((err) => console.error('Error update:', err.message));
      }
    } catch (err) {
      if (err.telegramStatus === 401) {
        console.error('BOT_TOKEN tidak valid (Telegram menolak). Periksa file .env.');
        process.exit(1);
      }
      console.error('getUpdates gagal:', err.message);
      await sleep(3000);
    }
  }
}

process.on('unhandledRejection', (err) => {
  console.error('unhandledRejection:', err && err.message ? err.message : err);
});

main();

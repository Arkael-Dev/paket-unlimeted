'use strict';

/**
 * Bot Telegram paket-unlimeted.
 * Bot pribadi untuk tembak paket Smartfren (beli/aktifkan paket,
 * terutama perpanjang masa aktif unlimited) langsung dari Telegram.
 * Node >= 18, tanpa dependensi. Long polling Telegram Bot API.
 * Hanya OWNER_ID yang bisa memakai bot ini.
 */

const fs = require('fs');
const path = require('path');
const sf = require('./smartfren');
const { createStore } = require('./store');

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

/* ---------------- util ---------------- */

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function truncate(text, max) {
  const value = String(text || '');
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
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

async function sendPhotoBuffer(chatId, buffer, caption, mime) {
  const isSvg = mime && mime.includes('svg');
  const form = new FormData();
  form.append('chat_id', String(chatId));
  if (caption) form.append('caption', truncate(caption, 1000));
  if (isSvg) {
    form.append('document', new Blob([buffer], { type: 'image/svg+xml' }), 'qris.svg');
    return tgForm('sendDocument', form);
  }
  form.append('photo', new Blob([buffer], { type: mime || 'image/png' }), 'qris.png');
  return tgForm('sendPhoto', form);
}

async function sendQrPhoto(chatId, qrImage, caption) {
  const dataUri = String(qrImage).match(/^data:([^;]+);base64,(.+)$/s);
  if (dataUri) {
    await sendPhotoBuffer(chatId, Buffer.from(dataUri[2], 'base64'), caption, dataUri[1]);
  } else {
    await tg('sendPhoto', { chat_id: chatId, photo: qrImage, caption: truncate(caption, 1000) });
  }
}

/* ---------------- state & sesi ---------------- */

const states = new Map();

function stateFor(chatId) {
  let st = states.get(chatId);
  if (!st) {
    st = { step: null, mdn: null, pkg: null, catalog: null, busy: false, qrisToken: null };
    states.set(chatId, st);
  }
  return st;
}

let sessionCache = null; // { sessionId, sessionExp, mdn }

class SessionError extends Error {
  constructor(message) {
    super(message);
    this.code = 'SESSION';
  }
}

async function getSession() {
  const now = Math.floor(Date.now() / 1000);
  if (sessionCache && sessionCache.sessionExp - now > 120) return sessionCache;
  const saved = store.load();
  if (!saved || !saved.refreshToken) {
    sessionCache = null;
    throw new SessionError('Belum ada nomor Smartfren yang terhubung.');
  }
  let login;
  try {
    login = await sf.refreshAuth(saved.refreshToken, saved.mdn || '');
  } catch {
    store.clear();
    sessionCache = null;
    throw new SessionError('Sesi Smartfren berakhir, perlu login ulang dengan OTP.');
  }
  sessionCache = {
    sessionId: login.sessionId,
    sessionExp: login.sessionExp,
    mdn: login.mdn || saved.mdn || '',
  };
  if (login.refreshToken && login.refreshToken !== saved.refreshToken) {
    store.save({ mdn: sessionCache.mdn, refreshToken: login.refreshToken });
  }
  return sessionCache;
}

/** Ambil sesi; bila belum login / sesi habis, mulai alur login dan kembalikan null. */
async function ensureSession(chatId) {
  try {
    return await getSession();
  } catch (err) {
    await sendMessage(chatId, err.message);
    await startLogin(chatId);
    return null;
  }
}

/* ---------------- menu ---------------- */

function mainMenuKeyboard() {
  return {
    inline_keyboard: [
      [{ text: 'Cek Pulsa & Masa Aktif', callback_data: 'cek' }],
      [{ text: 'Tembak Paket', callback_data: 'tembak' }],
      [{ text: 'Paket Aktif Saya', callback_data: 'paket_aktif' }],
      [
        { text: 'Login / Ganti Nomor', callback_data: 'login' },
        { text: 'Bantuan', callback_data: 'bantuan' },
      ],
    ],
  };
}

function backToMenuKeyboard() {
  return { inline_keyboard: [[{ text: 'Menu Utama', callback_data: 'menu' }]] };
}

async function showMenu(chatId, prefix) {
  const saved = store.load();
  const lines = [];
  if (prefix) lines.push(prefix, '');
  lines.push('Bot Tembak Paket Smartfren');
  lines.push(
    saved && saved.mdn
      ? `Nomor terhubung: ${saved.mdn}`
      : 'Belum login. Tekan Login / Ganti Nomor untuk menghubungkan nomor Smartfren.',
  );
  lines.push('', 'Pilih menu di bawah ini:');
  await sendMessage(chatId, lines.join('\n'), { reply_markup: mainMenuKeyboard() });
}

async function handleBantuan(chatId) {
  await sendMessage(
    chatId,
    [
      'Bantuan Bot Tembak Paket Smartfren',
      '',
      '/menu - menu utama',
      '/cek - cek pulsa, masa aktif, dan paket aktif',
      '/tembak - pilih paket termurah atau ketik kode SKU, lalu bayar potong pulsa / QRIS',
      '/login - login atau ganti nomor Smartfren (OTP lewat SMS)',
      '/batal - batalkan proses yang sedang jalan',
      '',
      'Bot ini pribadi, hanya pemilik yang bisa memakai. Pembelian potong pulsa selalu minta konfirmasi dulu sebelum pulsa dipotong.',
    ].join('\n'),
    { reply_markup: backToMenuKeyboard() },
  );
}

/* ---------------- login OTP ---------------- */

async function startLogin(chatId) {
  const st = stateFor(chatId);
  st.step = 'await_mdn';
  st.pkg = null;
  await sendMessage(
    chatId,
    'Kirim nomor Smartfren kamu (contoh: 088123456789).\nKode OTP akan dikirim lewat SMS ke nomor itu.\nKetik /batal untuk membatalkan.',
  );
}

async function handleLoginInput(chatId, text) {
  const st = stateFor(chatId);
  if (st.step === 'await_mdn') {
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
    const mdn = login.mdn || st.mdn;
    store.save({ mdn, refreshToken: login.refreshToken });
    sessionCache = { sessionId: login.sessionId, sessionExp: login.sessionExp, mdn };
    st.step = null;
    st.mdn = null;
    await showMenu(chatId, `Login berhasil. Nomor terhubung: ${mdn}`);
  }
}

/* ---------------- cek & paket aktif ---------------- */

function packageLine(pkg) {
  const expiry = pkg.expiresLabel || (pkg.expires ? formatDate(pkg.expires) : '');
  return `- ${pkg.name}${expiry ? ` (berlaku s.d. ${expiry})` : ''}`;
}

async function handleCek(chatId) {
  const sess = await ensureSession(chatId);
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

async function handlePaketAktif(chatId) {
  const sess = await ensureSession(chatId);
  if (!sess) return;
  await sendMessage(chatId, 'Mengambil paket aktif...');
  const plan = await sf.getActivePlan(sess.sessionId);
  if (!plan.packages.length && !plan.benefits.length) {
    await sendMessage(chatId, 'Tidak ada paket aktif yang terbaca dari server.', {
      reply_markup: backToMenuKeyboard(),
    });
    return;
  }
  const lines = ['Paket aktif saya:'];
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

async function handleTembak(chatId) {
  const sess = await ensureSession(chatId);
  if (!sess) return;
  await sendMessage(chatId, 'Mengambil daftar paket termurah...');
  const catalog = await sf.getCatalog(sess.sessionId);
  const st = stateFor(chatId);
  st.catalog = new Map(catalog.map((pkg) => [pkg.code, pkg]));
  const cheapest = catalog
    .filter((pkg) => Buffer.byteLength(`pkg:${pkg.code}`) <= 64)
    .slice(0, 10);
  const rows = cheapest.map((pkg) => [
    {
      text: truncate(
        `${pkg.name} — ${sf.formatRp(pkg.price)}${pkg.validity ? ` — ${pkg.validity}` : ''}`,
        60,
      ),
      callback_data: `pkg:${pkg.code}`,
    },
  ]);
  rows.push([{ text: 'Ketik kode SKU', callback_data: 'sku_input' }]);
  rows.push([{ text: 'Menu Utama', callback_data: 'menu' }]);
  await sendMessage(chatId, 'Pilih paket yang mau ditembak (10 termurah):', {
    reply_markup: { inline_keyboard: rows },
  });
}

async function handleSelectPackage(chatId, code) {
  const sess = await ensureSession(chatId);
  if (!sess) return;
  const st = stateFor(chatId);
  let pkg = st.catalog ? st.catalog.get(code) : null;
  if (!pkg) pkg = await sf.getPackageDetail(sess.sessionId, code);
  const account = await sf.getAccount(sess.sessionId, sess.mdn);
  st.pkg = pkg;
  const enough = account.balance >= pkg.price;
  const lines = [pkg.name, `Kode: ${pkg.code}`, `Harga: ${sf.formatRp(pkg.price)}`];
  if (pkg.validity) lines.push(`Masa berlaku: ${pkg.validity}`);
  if (pkg.quota) lines.push(`Kuota: ${pkg.quota}`);
  lines.push('', `Pulsa kamu: ${sf.formatRp(account.balance)}`);
  if (enough) {
    lines.push(`Pulsa setelah beli: ${sf.formatRp(account.balance - pkg.price)}`);
  } else {
    lines.push(
      `Pulsa tidak cukup untuk potong pulsa (kurang ${sf.formatRp(pkg.price - account.balance)}). Pakai QRIS saja.`,
    );
  }
  lines.push('', 'Bayar pakai apa?');
  const rows = [];
  if (enough) rows.push([{ text: 'Bayar Potong Pulsa', callback_data: 'buy_pulsa' }]);
  else rows.push([{ text: 'Potong Pulsa (pulsa tidak cukup)', callback_data: 'pulsa_kurang' }]);
  rows.push([{ text: 'Bayar QRIS', callback_data: 'buy_qris' }]);
  rows.push([{ text: 'Batal', callback_data: 'batal' }]);
  await sendMessage(chatId, lines.join('\n'), { reply_markup: { inline_keyboard: rows } });
}

async function handleBuyPulsaConfirm(chatId) {
  const st = stateFor(chatId);
  if (!st.pkg) {
    await showMenu(chatId, 'Tidak ada paket yang dipilih.');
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

async function reportAfterBuy(chatId, headline) {
  const lines = [headline];
  try {
    const sess = await getSession();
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

async function handleConfirmPulsa(chatId) {
  const st = stateFor(chatId);
  if (!st.pkg) {
    await showMenu(chatId, 'Tidak ada paket yang dipilih.');
    return;
  }
  if (st.busy) return; // cegah tap ganda membeli dua kali
  st.busy = true;
  const pkg = st.pkg;
  try {
    const sess = await ensureSession(chatId);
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
    if (result.success) {
      await reportAfterBuy(chatId, `Berhasil. ${result.message || 'Paket aktif.'}`);
    } else {
      await sendMessage(chatId, `Gagal menembak paket: ${result.message}`, {
        reply_markup: backToMenuKeyboard(),
      });
    }
  } finally {
    st.busy = false;
  }
}

async function pollQris(chatId, order) {
  const st = stateFor(chatId);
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
      const sess = await getSession();
      status = await sf.getPaymentStatus(sess.sessionId, order.reference);
    } catch {
      continue; // coba lagi sampai batas waktu
    }
    if (status === 'paid') {
      await reportAfterBuy(chatId, 'Pembayaran QRIS berhasil. Paket sudah ditembak.');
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

async function handleBuyQris(chatId) {
  const st = stateFor(chatId);
  if (!st.pkg) {
    await showMenu(chatId, 'Tidak ada paket yang dipilih.');
    return;
  }
  if (st.busy) return;
  st.busy = true;
  const pkg = st.pkg;
  try {
    const sess = await ensureSession(chatId);
    if (!sess) return;
    await sendMessage(chatId, 'Membuat QRIS...');
    const account = await sf.getAccount(sess.sessionId, sess.mdn);
    const order = await sf.createQrisOrder(
      sess.sessionId,
      pkg,
      account.mdn || sess.mdn,
      account.locationName || '',
    );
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
    pollQris(chatId, order).catch((err) => console.error('pollQris error:', err.message));
  } finally {
    st.busy = false;
  }
}

/* ---------------- routing update ---------------- */

async function handleMessage(msg) {
  if (!msg || !msg.from || String(msg.from.id) !== OWNER_ID) return; // bot pribadi, diam saja
  const chatId = msg.chat.id;
  const text = (msg.text || '').trim();
  const st = stateFor(chatId);
  if (text.startsWith('/')) {
    const cmd = text.split(/\s+/)[0].split('@')[0].toLowerCase();
    if (cmd === '/start' || cmd === '/menu') {
      st.step = null;
      await showMenu(chatId);
    } else if (cmd === '/batal') {
      st.step = null;
      st.pkg = null;
      await showMenu(chatId, 'Dibatalkan.');
    } else if (cmd === '/cek') {
      await handleCek(chatId);
    } else if (cmd === '/tembak') {
      await handleTembak(chatId);
    } else if (cmd === '/login') {
      await startLogin(chatId);
    } else if (cmd === '/bantuan' || cmd === '/help') {
      await handleBantuan(chatId);
    } else {
      await showMenu(chatId, 'Perintah tidak dikenal.');
    }
    return;
  }
  if (st.step === 'await_mdn' || st.step === 'await_otp') {
    await handleLoginInput(chatId, text);
    return;
  }
  if (st.step === 'await_sku') {
    st.step = null;
    if (!text) {
      await sendMessage(chatId, 'Kode SKU kosong. Ketik /tembak untuk memilih paket.');
      return;
    }
    await handleSelectPackage(chatId, text);
    return;
  }
  await showMenu(chatId);
}

async function handleCallback(cb) {
  if (!cb || !cb.from || String(cb.from.id) !== OWNER_ID) return; // bot pribadi, diam saja
  const chatId = cb.message && cb.message.chat ? cb.message.chat.id : cb.from.id;
  const data = cb.data || '';
  const st = stateFor(chatId);
  try {
    if (data === 'pulsa_kurang') {
      await tg('answerCallbackQuery', {
        callback_query_id: cb.id,
        text: 'Pulsa tidak cukup untuk potong pulsa. Pakai QRIS.',
        show_alert: true,
      });
      return;
    }
    await tg('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
    if (data === 'menu') {
      st.step = null;
      await showMenu(chatId);
    } else if (data === 'cek') {
      await handleCek(chatId);
    } else if (data === 'tembak') {
      await handleTembak(chatId);
    } else if (data === 'paket_aktif') {
      await handlePaketAktif(chatId);
    } else if (data === 'login') {
      await startLogin(chatId);
    } else if (data === 'bantuan') {
      await handleBantuan(chatId);
    } else if (data === 'sku_input') {
      st.step = 'await_sku';
      await sendMessage(
        chatId,
        'Ketik kode SKU paketnya.\nKetik /batal untuk membatalkan.',
      );
    } else if (data.startsWith('pkg:')) {
      await handleSelectPackage(chatId, data.slice(4));
    } else if (data === 'buy_pulsa') {
      await handleBuyPulsaConfirm(chatId);
    } else if (data === 'confirm_pulsa') {
      await handleConfirmPulsa(chatId);
    } else if (data === 'buy_qris') {
      await handleBuyQris(chatId);
    } else if (data === 'batal') {
      st.step = null;
      st.pkg = null;
      await showMenu(chatId, 'Dibatalkan.');
    }
  } catch (err) {
    await sendMessage(chatId, `Gagal: ${err.message}`, {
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
      await sendMessage(chatId, `Gagal: ${err.message}`, {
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

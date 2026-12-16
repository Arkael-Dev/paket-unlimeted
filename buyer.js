'use strict';

/**
 * Aktivasi paket khusus admin lewat bot untuk pembeli yang biaya
 * adminnya sudah disetujui owner (order status approved di orders.js).
 *
 * Pembeli menekan tombol "Aktifkan Paket (Potong Pulsa)", login nomor
 * Smartfren-nya sendiri (harus sama dengan nomor di order) lewat OTP,
 * lalu konfirmasi potong pulsa untuk SKU order-nya saja. Persetujuan
 * sekali pakai: aktivasi sukses menandai order used, tombol aktivasi
 * tidak ditawarkan lagi, dan aktivasi kedua dengan order yang sama
 * ditolak. Mau beli lagi harus bayar biaya admin lagi dan disetujui lagi.
 *
 * Sesi Smartfren pembeli disimpan terenkripsi per pengguna Telegram di
 * data/buyer-sessions.enc (AES-256-GCM, SESSION_SECRET yang sama dengan
 * sesi owner, file terpisah supaya sesi owner tidak pernah tertimpa).
 * File yang sama juga menyimpan sesi menu pengguna biasa di bot.js,
 * jadi login aktivasi dan login menu adalah sesi yang sama per pengguna.
 * OTP dan token sesi tidak pernah dicetak ke log.
 *
 * Dependensi Telegram + Smartfren disuntik dari bot.js supaya alur ini
 * bisa dites dengan stub tanpa jaringan, sama seperti adminfee.js.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_OTP_ATTEMPTS = 3;
const ACTIVATION_CALLBACK = /^buy1:(start|confirm|cancel):(AP-[A-Z0-9]{6})$/;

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

/** Tombol aktivasi untuk satu order (dipakai juga notifikasi approve). */
function activationKeyboardFor(order) {
  return {
    inline_keyboard: [
      [{ text: 'Aktifkan Paket (Potong Pulsa)', callback_data: `buy1:start:${order.id}` }],
    ],
  };
}

/* ---------------- penyimpanan sesi pembeli ---------------- */

function createBuyerSessionsStore(options = {}) {
  const dataDir = options.dataDir || path.join(__dirname, 'data');
  const file = options.file || path.join(dataDir, 'buyer-sessions.enc');
  const secret = options.secret || process.env.SESSION_SECRET;

  function key() {
    if (!secret) throw new Error('SESSION_SECRET belum diatur.');
    return crypto.createHash('sha256').update(String(secret)).digest();
  }

  function loadAll() {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return {};
      throw err;
    }
    try {
      const parsed = JSON.parse(raw);
      const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        key(),
        Buffer.from(parsed.iv, 'base64'),
      );
      decipher.setAuthTag(Buffer.from(parsed.tag, 'base64'));
      const plaintext = Buffer.concat([
        decipher.update(Buffer.from(parsed.data, 'base64')),
        decipher.final(),
      ]);
      const obj = JSON.parse(plaintext.toString('utf8'));
      return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
    } catch {
      // File rusak / secret berganti: simpan salinannya, mulai kosong.
      // Pembeli tinggal login OTP lagi; sesi owner tidak tersentuh.
      try {
        fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
      } catch {
        /* abaikan */
      }
      return {};
    }
  }

  function saveAll(map) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
    const data = Buffer.concat([
      cipher.update(Buffer.from(JSON.stringify(map), 'utf8')),
      cipher.final(),
    ]);
    const payload = JSON.stringify({
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: data.toString('base64'),
    });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, payload, { mode: 0o600 });
    fs.renameSync(tmp, file);
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* abaikan bila filesystem tidak mendukung chmod */
    }
  }

  return {
    file,
    get(userId) {
      const entry = loadAll()[String(userId)];
      return entry && typeof entry === 'object' ? entry : null;
    },
    set(userId, entry) {
      const map = loadAll();
      map[String(userId)] = {
        mdn: String(entry.mdn || ''),
        refreshToken: String(entry.refreshToken || ''),
        updatedAt: new Date().toISOString(),
      };
      saveAll(map);
    },
    clear(userId) {
      const map = loadAll();
      if (!(String(userId) in map)) return;
      delete map[String(userId)];
      saveAll(map);
    },
  };
}

/* ---------------- handler aktivasi pembeli ---------------- */

function createBuyerHandler(deps) {
  const {
    orders,
    ownerId,
    sendMessage,
    answerCallback,
    sf,
    findPackage,
    sessions,
  } = deps;
  const formatRp = deps.formatRp || sf.formatRp;

  // State alur per pengguna Telegram (memori saja; sesi Smartfren yang
  // persisten ada di buyer-sessions.enc).
  const states = new Map();

  function approvedOrdersFor(userId, chatId) {
    return orders
      .all()
      .filter(
        (order) =>
          order.status === 'approved' &&
          (String(order.telegramUserId) === String(userId) ||
            String(order.telegramChatId) === String(chatId)),
      )
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  /**
   * Tawarkan tombol aktivasi bila pembeli punya order approved belum
   * used. Order used tidak pernah ditawarkan lagi (sekali pakai).
   * Mengembalikan true bila tawaran dikirim.
   */
  async function offerActivation(chatId, userId) {
    const approved = approvedOrdersFor(userId, chatId);
    if (!approved.length) return false;
    const rows = approved.map((order) => [
      {
        text:
          approved.length > 1
            ? `Aktifkan Paket (Potong Pulsa) ${order.id}`
            : 'Aktifkan Paket (Potong Pulsa)',
        callback_data: `buy1:start:${order.id}`,
      },
    ]);
    const lines = [
      'Biaya admin kamu sudah disetujui. Kamu bisa mengaktifkan paketnya langsung dari bot ini dengan potong pulsa nomor Smartfren kamu sendiri, atau lewat web Arkael Paket.',
      '',
      ...approved.map(
        (order) => `Kode order: ${order.id}\nPaket: ${order.sku}\nNomor: ${order.mdn}`,
      ),
      '',
      'Persetujuan ini sekali pakai. Tekan tombol di bawah untuk mulai.',
    ];
    await sendMessage(chatId, lines.join('\n'), {
      reply_markup: { inline_keyboard: rows },
    });
    return true;
  }

  /** Validasi order untuk aktivasi oleh pengguna ini. */
  function validateOrder(orderId, userId) {
    const order = orders.get(orderId);
    if (!order) return { error: 'Kode order tidak ditemukan.' };
    if (String(order.telegramUserId) !== String(userId)) {
      return { error: 'Order ini bukan milik kamu, aktivasi ditolak.' };
    }
    if (order.status === 'used') {
      return {
        error:
          'Persetujuan biaya admin ini sudah dipakai dan tidak bisa digunakan lagi. Untuk membeli lagi, buat order baru di web Arkael Paket, bayar biaya admin lagi, dan tunggu persetujuan admin.',
      };
    }
    if (order.status === 'rejected') {
      return { error: 'Order ini sudah ditolak admin dan tidak bisa diaktifkan.' };
    }
    if (order.status === 'expired') {
      return { error: 'Order ini sudah kedaluwarsa dan tidak bisa diaktifkan.' };
    }
    if (order.status !== 'approved') {
      return {
        error: 'Order ini belum disetujui admin. Kirim bukti pembayaran biaya admin dulu, lalu tunggu persetujuan.',
      };
    }
    return { order };
  }

  async function askMdn(chatId, userId, order) {
    states.set(String(userId), {
      step: 'await_mdn',
      orderId: order.id,
      mdn: null,
      attempts: 0,
      busy: false,
      pkg: null,
      sessionId: null,
    });
    await sendMessage(
      chatId,
      [
        `Aktivasi paket ${order.sku} untuk kode order ${order.id}.`,
        '',
        `Login dulu dengan nomor Smartfren kamu sendiri. Nomornya harus sama dengan nomor di order: ${order.mdn}.`,
        'Kirim nomor Smartfren kamu (contoh: 088123456789). Kode OTP akan dikirim lewat SMS ke nomor itu.',
        'Ketik /batal untuk membatalkan.',
      ].join('\n'),
    );
  }

  /** Layar konfirmasi: paket, harga, pulsa, tombol potong pulsa eksplisit. */
  async function showConfirm(chatId, userId, order) {
    const st = states.get(String(userId));
    let pkg = null;
    try {
      const live = await sf.getPackageDetail(st.sessionId, order.sku);
      pkg = {
        code: order.sku,
        name: live.name || order.sku,
        price: live.price,
        validity: live.validity || '',
      };
    } catch {
      const seed = typeof findPackage === 'function' ? findPackage(order.sku) : null;
      if (seed) {
        pkg = {
          code: seed.code,
          name: seed.name,
          price: seed.price,
          validity: seed.validity || '',
        };
      }
    }
    if (!pkg || !(pkg.price > 0)) {
      states.delete(String(userId));
      await sendMessage(
        chatId,
        'Harga paket tidak bisa diambil dari server Smartfren saat ini. Persetujuan biaya admin kamu masih berlaku, coba lagi nanti dengan tombol aktivasi.',
        { reply_markup: activationKeyboardFor(order) },
      );
      return;
    }
    const account = await sf.getAccount(st.sessionId, st.mdn);
    st.step = 'confirm';
    st.pkg = pkg;
    const enough = account.balance >= pkg.price;
    const lines = [
      'Konfirmasi aktivasi paket',
      '',
      `Paket: ${pkg.name}`,
      `Kode: ${pkg.code}`,
    ];
    if (pkg.validity) lines.push(`Masa berlaku: ${pkg.validity}`);
    lines.push(
      `Harga: ${formatRp(pkg.price)} (potong pulsa)`,
      `Nomor: ${st.mdn}`,
      `Pulsa kamu: ${formatRp(account.balance)}`,
    );
    if (enough) {
      lines.push(`Pulsa setelah beli: ${formatRp(account.balance - pkg.price)}`);
    } else {
      lines.push(
        '',
        `Pulsa tidak cukup, kurang ${formatRp(pkg.price - account.balance)}. Isi pulsa dulu, lalu tekan Cek Lagi. Persetujuan biaya admin kamu masih berlaku dan tidak hangus.`,
      );
    }
    const rows = [];
    if (enough) {
      rows.push([
        {
          text: `Ya, Potong Pulsa ${formatRp(pkg.price)}`,
          callback_data: `buy1:confirm:${order.id}`,
        },
      ]);
    } else {
      rows.push([{ text: 'Cek Lagi', callback_data: `buy1:start:${order.id}` }]);
    }
    rows.push([{ text: 'Batal', callback_data: `buy1:cancel:${order.id}` }]);
    await sendMessage(chatId, lines.join('\n'), {
      reply_markup: { inline_keyboard: rows },
    });
  }

  /** Mulai aktivasi: pakai sesi tersimpan bila masih valid, else OTP. */
  async function beginActivation(chatId, userId, order) {
    const saved = sessions.get(userId);
    if (saved && saved.refreshToken && sameMdn(saved.mdn, order.mdn)) {
      try {
        const login = await sf.refreshAuth(saved.refreshToken, saved.mdn);
        const mdn = login.mdn || saved.mdn;
        if (sameMdn(mdn, order.mdn)) {
          if (login.refreshToken && login.refreshToken !== saved.refreshToken) {
            sessions.set(userId, { mdn, refreshToken: login.refreshToken });
          }
          states.set(String(userId), {
            step: 'confirm',
            orderId: order.id,
            mdn,
            attempts: 0,
            busy: false,
            pkg: null,
            sessionId: login.sessionId,
          });
          await showConfirm(chatId, userId, order);
          return;
        }
      } catch {
        sessions.clear(userId);
      }
    }
    await askMdn(chatId, userId, order);
  }

  async function doBuy(chatId, userId, order) {
    const st = states.get(String(userId));
    if (!st || st.step !== 'confirm' || st.orderId !== order.id || !st.pkg) {
      await sendMessage(
        chatId,
        'Sesi aktivasi tidak aktif. Tekan tombol aktivasi untuk mulai lagi.',
        { reply_markup: activationKeyboardFor(order) },
      );
      return;
    }
    if (st.busy) return; // anti tap-ganda
    st.busy = true;
    try {
      const account = await sf.getAccount(st.sessionId, st.mdn);
      if (account.balance < st.pkg.price) {
        await sendMessage(
          chatId,
          `Pulsa tidak cukup. Pulsa kamu ${formatRp(account.balance)}, harga paket ${formatRp(st.pkg.price)}. Isi pulsa dulu, persetujuan biaya admin kamu masih berlaku.`,
          { reply_markup: activationKeyboardFor(order) },
        );
        states.delete(String(userId));
        return;
      }
      await sendMessage(chatId, `Mengaktifkan paket ${st.pkg.name}...`);
      const result = await sf.buyWithBalance(
        st.sessionId,
        st.pkg,
        account.locationName || '',
      );
      if (!result.success) {
        // Gagal upstream: order tetap approved, pembeli bisa coba lagi.
        states.delete(String(userId));
        await sendMessage(
          chatId,
          `Gagal mengaktifkan paket: ${result.message}\nPersetujuan biaya admin kamu masih berlaku dan tidak hangus. Periksa pulsa kamu, lalu coba lagi.`,
          { reply_markup: activationKeyboardFor(order) },
        );
        return;
      }
      // Sukses: persetujuan sekali pakai langsung ditandai used.
      const used = orders.markUsed(order.id);
      const pkgName = st.pkg.name;
      const mdn = st.mdn;
      states.delete(String(userId));
      await sendMessage(
        chatId,
        [
          `Berhasil. Paket ${pkgName} sudah aktif di nomor ${mdn}.`,
          result.message ? `Info Smartfren: ${result.message}` : '',
          '',
          `Kode order ${order.id} sudah terpakai. Persetujuan biaya admin hanya sekali pakai; untuk membeli lagi, bayar biaya admin lagi di web Arkael Paket dan tunggu persetujuan admin.`,
        ]
          .filter(Boolean)
          .join('\n'),
      );
      await sendMessage(
        ownerId,
        [
          'Paket pembeli berhasil diaktifkan lewat bot.',
          '',
          `Kode order: ${order.id}`,
          `Nomor Smartfren: ${mdn}`,
          `Paket: ${order.sku} (${pkgName})`,
          used
            ? 'Order ditandai used (persetujuan sekali pakai sudah terpakai).'
            : 'Catatan: order tidak bisa ditandai used karena statusnya berubah; periksa order ini.',
        ].join('\n'),
      ).catch(() => {});
    } finally {
      const current = states.get(String(userId));
      if (current) current.busy = false;
    }
  }

  /**
   * Callback tombol aktivasi/konfirmasi/batal pembeli.
   * Mengembalikan true bila callback ini memang callback aktivasi.
   */
  async function handleCallback(cb) {
    const match = String((cb && cb.data) || '').match(ACTIVATION_CALLBACK);
    if (!match) return false;
    const action = match[1];
    const orderId = match[2];
    const userId = cb.from.id;
    const chatId = cb.message && cb.message.chat ? cb.message.chat.id : userId;

    const { order, error } = validateOrder(orderId, userId);
    if (error) {
      await answerCallback(cb.id, error, true).catch(() => {});
      return true;
    }
    await answerCallback(cb.id).catch(() => {});

    if (action === 'cancel') {
      states.delete(String(userId));
      await sendMessage(
        chatId,
        'Aktivasi dibatalkan. Persetujuan biaya admin kamu masih berlaku, tekan tombol di bawah bila ingin mengaktifkan lagi.',
        { reply_markup: activationKeyboardFor(order) },
      );
      return true;
    }
    if (action === 'start') {
      await beginActivation(chatId, userId, order);
      return true;
    }
    // confirm
    await doBuy(chatId, userId, order);
    return true;
  }

  /**
   * Pesan teks pembeli yang sedang dalam alur aktivasi (nomor / OTP).
   * Mengembalikan true bila pesan dikonsumsi alur ini; false bila bukan
   * (routing bot lanjut ke tawaran aktivasi / instruksi bukti).
   */
  async function handleMessage(msg) {
    if (!msg || !msg.from || (Array.isArray(msg.photo) && msg.photo.length)) {
      return false;
    }
    const userId = msg.from.id;
    const chatId = msg.chat.id;
    const st = states.get(String(userId));
    if (!st || !st.step || st.step === 'confirm') return false;
    const text = String(msg.text || '').trim();

    if (/^\/batal\b/i.test(text)) {
      const order = orders.get(st.orderId);
      states.delete(String(userId));
      const extra =
        order && order.status === 'approved'
          ? { reply_markup: activationKeyboardFor(order) }
          : {};
      await sendMessage(
        chatId,
        'Aktivasi dibatalkan. Persetujuan biaya admin kamu masih berlaku.',
        extra,
      );
      return true;
    }
    if (text.startsWith('/')) {
      // Perintah lain (mis. /start): akhiri alur, routing bot yang urus.
      states.delete(String(userId));
      return false;
    }

    const { order, error } = validateOrder(st.orderId, userId);
    if (error) {
      states.delete(String(userId));
      await sendMessage(chatId, error);
      return true;
    }

    if (st.step === 'await_mdn') {
      if (!sf.validateMdn(text)) {
        await sendMessage(
          chatId,
          'Nomor tidak valid. Kirim nomor Smartfren yang benar (contoh: 088123456789), atau ketik /batal.',
        );
        return true;
      }
      const mdn = sf.normalizeMdn(text);
      if (!sameMdn(mdn, order.mdn)) {
        await sendMessage(
          chatId,
          `Nomor ditolak. Aktivasi ini hanya untuk nomor di order kamu: ${order.mdn}. Kirim nomor yang sama, atau ketik /batal.`,
        );
        return true;
      }
      await sendMessage(chatId, `Mengirim OTP ke ${mdn}...`);
      try {
        await sf.requestOtp(mdn);
      } catch (err) {
        await sendMessage(
          chatId,
          `OTP gagal dikirim: ${err.message}\nCoba kirim lagi nomornya, atau ketik /batal.`,
        );
        return true;
      }
      st.mdn = mdn;
      st.step = 'await_otp';
      st.attempts = 0;
      await sendMessage(
        chatId,
        'Kode OTP sudah dikirim lewat SMS. Kirim kode OTP-nya ke sini (4-8 digit).\nKetik /batal untuk membatalkan.',
      );
      return true;
    }

    if (st.step === 'await_otp') {
      if (!/^\d{4,8}$/.test(text)) {
        await sendMessage(
          chatId,
          'Kode OTP harus 4-8 digit angka. Coba lagi, atau ketik /batal.',
        );
        return true;
      }
      let login;
      try {
        login = await sf.verifyOtp(st.mdn, text);
      } catch (err) {
        st.attempts += 1;
        if (st.attempts >= MAX_OTP_ATTEMPTS) {
          states.delete(String(userId));
          await sendMessage(
            chatId,
            `OTP salah ${MAX_OTP_ATTEMPTS} kali, aktivasi dimulai ulang demi keamanan. Persetujuan biaya admin kamu masih berlaku, tekan tombol aktivasi untuk mencoba lagi.`,
            { reply_markup: activationKeyboardFor(order) },
          );
        } else {
          await sendMessage(
            chatId,
            `OTP ditolak: ${err.message}\nCoba kirim lagi kode yang benar (kesempatan ${st.attempts} dari ${MAX_OTP_ATTEMPTS}). Kalau OTP sudah kedaluwarsa, ketik /batal lalu tekan tombol aktivasi lagi untuk minta OTP baru.`,
          );
        }
        return true;
      }
      const mdn = login.mdn || st.mdn;
      if (!sameMdn(mdn, order.mdn)) {
        states.delete(String(userId));
        await sendMessage(
          chatId,
          `Login ditolak. Nomor yang login (${mdn}) berbeda dengan nomor di order (${order.mdn}).`,
        );
        return true;
      }
      sessions.set(userId, { mdn, refreshToken: login.refreshToken });
      st.mdn = mdn;
      st.sessionId = login.sessionId;
      st.step = 'confirm';
      await sendMessage(chatId, `Login berhasil. Nomor terhubung: ${mdn}`);
      await showConfirm(chatId, userId, order);
      return true;
    }

    return false;
  }

  return {
    handleMessage,
    handleCallback,
    offerActivation,
    approvedOrdersFor,
    activationKeyboardFor,
    // Akhiri alur aktivasi yang sedang jalan (mis. pengguna beralih ke
    // menu Komplain), tanpa menyentuh order/sesi tersimpan.
    reset(userId) {
      states.delete(String(userId));
    },
  };
}

module.exports = {
  createBuyerHandler,
  createBuyerSessionsStore,
  activationKeyboardFor,
  MAX_OTP_ATTEMPTS,
};

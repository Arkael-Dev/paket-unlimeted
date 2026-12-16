'use strict';

/**
 * Fitur Komplain di bot Telegram paket-unlimeted.
 *
 * Semua pengguna di chat pribadi bisa membuka menu Komplain atau
 * mengetik /komplain, lalu menulis keluhannya dalam satu pesan.
 * Keluhan diteruskan ke owner (OWNER_ID) beserta nama, username, dan
 * ID Telegram pengirim, dengan tombol Balas. Owner menekan Balas lalu
 * mengetik balasan di bot; balasan terkirim ke pengguna itu lewat bot
 * dengan label "Balasan admin". Owner bisa membatalkan dengan /batal
 * (bot.js yang menangani perintahnya, modul ini menyediakan cancel()).
 *
 * Keamanan pemetaan balasan:
 * - Callback tombol Balas hanya membawa token acak buram, bukan ID
 *   pengguna. Target balasan diambil dari pemetaan di memori server
 *   yang dibuat saat komplain masuk, jadi callback palsu tidak bisa
 *   mengarahkan balasan ke pengguna sembarangan.
 * - Hanya owner yang bisa memakai tombol Balas dan mengirim balasan.
 * - Pemetaan komplain kedaluwarsa (7 hari) dan state menunggu balasan
 *   owner kedaluwarsa (30 menit); state menunggu keluhan pengguna
 *   kedaluwarsa 10 menit.
 * - Komplain hanya diterima dari chat pribadi, bukan grup.
 * - Panjang teks dibatasi; yang diteruskan hanya nama/username/ID
 *   Telegram dan isi keluhan, tanpa nomor, sesi, atau data lain.
 *   Pengguna juga diperingatkan jangan mengirim OTP/password/token.
 *
 * Dependensi Telegram disuntik dari bot.js supaya alur ini bisa dites
 * dengan stub tanpa jaringan, mengikuti pola adminfee.js/buyer.js.
 */

const crypto = require('crypto');

const MAX_COMPLAINT_LENGTH = 2000;
const MAX_REPLY_LENGTH = 3000;
const AWAITING_TTL_MS = 10 * 60 * 1000;
const REPLY_TTL_MS = 30 * 60 * 1000;
const COMPLAINT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_STORED_COMPLAINTS = 500;

const PROMPT_TEXT = [
  'Komplain ke admin',
  '',
  'Tulis keluhanmu dalam satu pesan, lalu kirim ke sini. Keluhanmu diteruskan ke admin dan balasannya akan dikirim lewat bot ini.',
  '',
  'Jangan kirim kode OTP, password, token, atau data sensitif lain.',
  'Ketik /batal untuk membatalkan.',
].join('\n');

function createComplaintHandler(deps) {
  const {
    ownerId,
    sendMessage,
    answerCallback,
    // Keyboard "Menu Utama" dari bot.js (opsional).
    menuKeyboard,
    // Dipanggil saat alur komplain/balas dimulai supaya bot.js bisa
    // mengakhiri alur lain pengguna itu (login OTP Smartfren/XL/Axis,
    // aktivasi pembeli, dll). Penting untuk owner: teks OTP yang
    // diketik sesudah menekan Balas tidak boleh terkirim ke pengguna.
    onFlowStart,
  } = deps;
  const now = typeof deps.now === 'function' ? deps.now : Date.now;

  // userId -> { chatId, expiresAt } pengguna yang sedang menulis keluhan.
  const awaiting = new Map();
  // token acak -> { userId, chatId, name, username, expiresAt }
  const complaints = new Map();
  // ownerId -> { token, userId, chatId, name, username, expiresAt }
  const pendingReplies = new Map();

  function isOwner(userId) {
    return String(userId) === String(ownerId);
  }

  function menuExtra() {
    return typeof menuKeyboard === 'function' ? { reply_markup: menuKeyboard() } : {};
  }

  async function safeAnswer(callbackQueryId, text, showAlert) {
    if (typeof answerCallback !== 'function') return;
    await answerCallback(callbackQueryId, text, showAlert).catch(() => {});
  }

  function cleanLabel(value, max) {
    return String(value || '')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, max);
  }

  function senderInfo(from) {
    const name = cleanLabel(
      [from && from.first_name, from && from.last_name].filter(Boolean).join(' '),
      64,
    ) || 'Pengguna';
    const username = cleanLabel(from && from.username, 64).replace(/^@+/, '');
    return { name, username };
  }

  function prune() {
    const t = now();
    for (const [key, entry] of awaiting) {
      if (entry.expiresAt <= t) awaiting.delete(key);
    }
    for (const [key, entry] of complaints) {
      if (entry.expiresAt <= t) complaints.delete(key);
    }
    for (const [key, entry] of pendingReplies) {
      if (entry.expiresAt <= t) pendingReplies.delete(key);
    }
  }

  /** Akhiri state komplain/balas pengguna ini. Mengembalikan true bila ada. */
  function cancel(userId) {
    const key = String(userId);
    const hadAwaiting = awaiting.delete(key);
    const hadPending = isOwner(key) ? pendingReplies.delete(key) : false;
    return hadAwaiting || hadPending;
  }

  function hasActive(userId) {
    prune();
    const key = String(userId);
    return awaiting.has(key) || (isOwner(key) && pendingReplies.has(key));
  }

  async function submitComplaint(from, chat, rawText) {
    const chatId = chat.id;
    const text = String(rawText || '').trim();
    if (!text) {
      await sendMessage(chatId, 'Keluhannya masih kosong. Tulis keluhanmu, atau ketik /batal.');
      return true;
    }
    if (text.length > MAX_COMPLAINT_LENGTH) {
      await sendMessage(
        chatId,
        `Keluhan terlalu panjang (maksimal ${MAX_COMPLAINT_LENGTH} karakter). Persingkat lalu kirim lagi, atau ketik /batal.`,
      );
      return true;
    }
    // ID Telegram chat pribadi selalu angka positif; selain itu jangan
    // jadikan target balasan.
    if (!/^\d+$/.test(String(from.id)) || !/^\d+$/.test(String(chatId))) {
      await sendMessage(chatId, 'Komplain tidak bisa dikirim dari chat ini. Pakai chat pribadi dengan bot.');
      return true;
    }
    prune();
    const { name, username } = senderInfo(from);
    let token = crypto.randomBytes(9).toString('hex');
    while (complaints.has(token)) token = crypto.randomBytes(9).toString('hex');
    complaints.set(token, {
      userId: String(from.id),
      chatId,
      name,
      username,
      expiresAt: now() + COMPLAINT_TTL_MS,
    });
    while (complaints.size > MAX_STORED_COMPLAINTS) {
      complaints.delete(complaints.keys().next().value);
    }
    try {
      await sendMessage(
        ownerId,
        [
          'Komplain baru',
          '',
          `Nama: ${name}`,
          `Username: ${username ? '@' + username : '-'}`,
          `ID Telegram: ${from.id}`,
          '',
          'Isi komplain:',
          text,
          '',
          'Tekan Balas untuk membalas pengguna ini lewat bot.',
        ].join('\n'),
        {
          reply_markup: {
            inline_keyboard: [[{ text: 'Balas', callback_data: `komplain:balas:${token}` }]],
          },
        },
      );
    } catch {
      complaints.delete(token);
      await sendMessage(chatId, 'Komplain gagal terkirim ke admin. Coba lagi beberapa saat lagi.');
      return true;
    }
    awaiting.delete(String(from.id));
    await sendMessage(
      chatId,
      'Komplain terkirim ke admin. Balasan admin akan dikirim lewat bot ini.',
      menuExtra(),
    );
    return true;
  }

  /**
   * Mulai alur komplain untuk pengguna di chat pribadi. Bila inlineText
   * terisi (mis. "/komplain paket saya belum aktif"), keluhan langsung
   * dikirim tanpa menunggu pesan berikutnya.
   */
  async function startComplaint(msg, inlineText) {
    if (!msg || !msg.from || !msg.chat) return false;
    if (msg.chat.type && msg.chat.type !== 'private') return false;
    if (typeof onFlowStart === 'function') onFlowStart(msg.from.id);
    // Beralih ke alur komplain mengakhiri state balas owner yang jalan.
    if (isOwner(msg.from.id)) pendingReplies.delete(String(msg.from.id));
    const inline = String(inlineText || '').trim();
    if (inline) return submitComplaint(msg.from, msg.chat, inline);
    awaiting.set(String(msg.from.id), {
      chatId: msg.chat.id,
      expiresAt: now() + AWAITING_TTL_MS,
    });
    await sendMessage(msg.chat.id, PROMPT_TEXT, menuExtra());
    return true;
  }

  async function handleOwnerReplyText(msg, text) {
    const key = String(msg.from.id);
    const pending = pendingReplies.get(key);
    if (!pending) return false;
    if (pending.expiresAt <= now()) {
      pendingReplies.delete(key);
      await sendMessage(
        msg.chat.id,
        'Sesi balas komplain sudah kedaluwarsa, pesanmu tidak terkirim. Tekan tombol Balas pada komplain itu lagi untuk membalas.',
        menuExtra(),
      );
      return true;
    }
    if (text.length > MAX_REPLY_LENGTH) {
      await sendMessage(
        msg.chat.id,
        `Balasan terlalu panjang (maksimal ${MAX_REPLY_LENGTH} karakter). Persingkat lalu kirim lagi, atau ketik /batal.`,
      );
      return true;
    }
    try {
      await sendMessage(
        pending.chatId,
        [
          'Balasan admin:',
          '',
          text,
          '',
          'Untuk membalas lagi, pakai menu Komplain atau ketik /komplain.',
        ].join('\n'),
        menuExtra(),
      );
    } catch {
      await sendMessage(
        msg.chat.id,
        'Balasan gagal terkirim ke pengguna (mungkin bot diblokir). Ketik ulang balasannya untuk mencoba lagi, atau ketik /batal.',
      );
      return true;
    }
    pendingReplies.delete(key);
    await sendMessage(
      msg.chat.id,
      `Balasan terkirim ke ${pending.name}${pending.username ? ' (@' + pending.username + ')' : ''} (ID ${pending.userId}). Tekan Balas pada komplain itu lagi bila perlu membalas lagi.`,
      menuExtra(),
    );
    return true;
  }

  /**
   * Tangani pesan teks yang merupakan keluhan (pengguna sedang di alur
   * komplain) atau balasan owner (sesudah menekan Balas). Mengembalikan
   * false bila pesan bukan bagian alur ini, supaya routing bot.js
   * (Smartfren/XL/Axis/dll) berjalan seperti biasa.
   */
  async function handleMessage(msg) {
    if (!msg || !msg.from || !msg.chat) return false;
    if (msg.chat.type && msg.chat.type !== 'private') return false;
    const text = String(msg.text || '').trim();
    if (!text || text.startsWith('/')) return false;

    if (isOwner(msg.from.id) && pendingReplies.has(String(msg.from.id))) {
      return handleOwnerReplyText(msg, text);
    }
    const key = String(msg.from.id);
    const waiting = awaiting.get(key);
    if (!waiting) return false;
    if (waiting.expiresAt <= now()) {
      awaiting.delete(key);
      await sendMessage(
        msg.chat.id,
        'Sesi komplain sudah kedaluwarsa, pesanmu tidak terkirim. Ketik /komplain atau buka menu Komplain untuk menulis lagi.',
        menuExtra(),
      );
      return true;
    }
    // Keluhan hanya dari chat pribadi yang sama dengan saat alur dimulai.
    if (String(waiting.chatId) !== String(msg.chat.id)) return false;
    return submitComplaint(msg.from, msg.chat, text);
  }

  async function handleCallback(cb) {
    if (!cb || !cb.from) return false;
    const data = String(cb.data || '');
    if (data !== 'komplain:start' && !data.startsWith('komplain:balas:')) return false;
    const chat = cb.message && cb.message.chat ? cb.message.chat : { id: cb.from.id, type: 'private' };
    if (chat.type && chat.type !== 'private') {
      await safeAnswer(cb.id, 'Komplain hanya lewat chat pribadi bot, bukan di grup.', true);
      return true;
    }

    if (data === 'komplain:start') {
      await safeAnswer(cb.id);
      await startComplaint({ from: cb.from, chat });
      return true;
    }

    // Tombol Balas: khusus owner, target dari pemetaan token server.
    if (!isOwner(cb.from.id)) {
      await safeAnswer(cb.id, 'Tombol Balas ini hanya untuk admin.', true);
      return true;
    }
    const match = data.match(/^komplain:balas:([a-f0-9]{18})$/);
    prune();
    const entry = match ? complaints.get(match[1]) : null;
    if (!entry) {
      await safeAnswer(
        cb.id,
        'Komplain ini sudah kedaluwarsa atau tidak berlaku. Minta pengguna mengirim komplain baru.',
        true,
      );
      return true;
    }
    if (typeof onFlowStart === 'function') onFlowStart(cb.from.id);
    awaiting.delete(String(cb.from.id));
    pendingReplies.set(String(cb.from.id), {
      token: match[1],
      userId: entry.userId,
      chatId: entry.chatId,
      name: entry.name,
      username: entry.username,
      expiresAt: now() + REPLY_TTL_MS,
    });
    await safeAnswer(cb.id);
    await sendMessage(
      chat.id,
      [
        `Membalas komplain dari ${entry.name}${entry.username ? ' (@' + entry.username + ')' : ''} (ID ${entry.userId}).`,
        '',
        'Ketik balasanmu dalam satu pesan, balasan itu terkirim ke pengguna tersebut lewat bot dengan label balasan admin.',
        'Ketik /batal untuk membatalkan.',
      ].join('\n'),
      menuExtra(),
    );
    return true;
  }

  return { startComplaint, handleMessage, handleCallback, cancel, hasActive, isOwner };
}

module.exports = {
  createComplaintHandler,
  MAX_COMPLAINT_LENGTH,
  MAX_REPLY_LENGTH,
  AWAITING_TTL_MS,
  REPLY_TTL_MS,
  COMPLAINT_TTL_MS,
  PROMPT_TEXT,
};

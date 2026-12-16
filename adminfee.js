'use strict';

/**
 * Alur bukti biaya admin paket khusus admin di bot Telegram.
 *
 * Pengguna biasa memakai menu bot yang sama seperti owner (di bot.js),
 * tetapi paket khusus admin tetap lewat alur ini: pengguna mengirim
 * screenshot bukti pembayaran biaya admin beserta kode order (dibuat di
 * web Arkael Paket) sebagai caption foto. Bukti diteruskan ke owner
 * dengan tombol Setujui/Tolak. Sesudah disetujui, pembeli diberi tombol
 * aktivasi potong pulsa di bot (alur login OTP + beli ada di buyer.js,
 * sekali pakai).
 *
 * Dependensi Telegram disuntik dari bot.js supaya alur ini bisa dites
 * dengan stub tanpa jaringan.
 */

const { extractOrderId } = require('./orders');

const INSTRUCTIONS = [
  'Kirim bukti pembayaran biaya admin paket khusus admin Arkael Paket ke bot ini.',
  '',
  'Admin tidak memotong pulsa kalian. Biaya admin Rp5.000 dibayar ke QRIS admin sebagai biaya jasa membuka akses paket. Harga paket dipotong dari pulsa nomor kamu sendiri saat kamu mengaktifkan paket, bukan oleh admin. Pastikan pulsa kamu cukup sebelum aktivasi.',
  '',
  'Caranya:',
  '1. Buka web Arkael Paket (arkaelpaket.us.ci), login nomor Smartfren, lalu buka detail paket khusus admin.',
  '2. Bayar biaya admin ke QRIS yang tampil di web.',
  '3. Kirim screenshot bukti pembayaran ke bot ini dengan kode order (contoh AP-ABC234) sebagai caption foto.',
  '',
  'Setelah admin menyetujui, tombol aktivasi potong pulsa muncul di bot ini dan kamu juga bisa bayar potong pulsa di web. Persetujuan hanya sekali pakai.',
].join('\n');

function createAdminFeeHandler(deps) {
  const {
    orders,
    ownerId,
    sendMessage,
    sendPhoto,
    answerCallback,
    editCaption,
    formatRp,
    // Alur digital QRIS dinamis (bot.js): onDigitalProof(msg, order|null)
    // mengembalikan true bila foto ditangani (cek vision otomatis /
    // diteruskan admin). onDigitalApproved(order) dipanggil sesudah
    // admin menyetujui manual supaya paket langsung dibelikan.
    onDigitalProof,
    onDigitalApproved,
  } = deps;

  function isDigital(order) { return order && order.kind === 'digital'; }
  function proofCaption(order, from) {
    if (isDigital(order)) {
      const username = from && from.username ? '@' + from.username : (from && from.first_name) || 'Pengguna';
      return ['Bukti bayar digital admin ' + (order.operator === 'axis' ? 'Axis' : order.operator === 'xl' ? 'XL' : 'Smartfren'), '', `Kode order: ${order.id}`, `Nomor: ${order.mdn}`, `Paket: ${order.name || order.sku}`, `Harga paket: ${formatRp(order.price)}`, `Total: ${formatRp(order.total)}`, `Nominal unik QRIS ${order.merchant === 'shopee' ? 'ShopeePay' : 'GoPay'}: ${formatRp(order.payAmount || order.total)}`, `Pengirim: ${username} (ID ${from ? from.id : '-'})`, '', 'Periksa bukti, lalu setujui atau tolak. Sesudah disetujui bot membuatkan QRIS paket operator untuk dibayar admin dari uang pembeli.'].join('\n');
    }
    const username = from && from.username ? '@' + from.username : (from && from.first_name) || 'Pengguna';
    return [
      'Bukti biaya admin paket khusus admin',
      '',
      `Kode order: ${order.id}`,
      `Nomor Smartfren: ${order.mdn}`,
      `Paket: ${order.sku}`,
      `Biaya admin: ${formatRp(order.fee)}`,
      `Pengirim: ${username} (ID ${from ? from.id : '-'})`,
      '',
      'Periksa bukti pembayaran, lalu setujui atau tolak.',
    ].join('\n');
  }

  function decisionCaption(order, approved) {
    if (isDigital(order)) {
      return ['Bukti bayar digital admin', '', `Kode order: ${order.id}`, `Nomor: ${order.mdn}`, `Paket: ${order.name || order.sku}`, `Nominal unik: ${formatRp(order.payAmount || order.total)}`, '', approved ? 'Keputusan: DISETUJUI. Bot membuatkan QRIS paket operatornya.' : 'Keputusan: DITOLAK.'].join('\n');
    }
    return [
      'Bukti biaya admin paket khusus admin',
      '',
      `Kode order: ${order.id}`,
      `Nomor Smartfren: ${order.mdn}`,
      `Paket: ${order.sku}`,
      `Biaya admin: ${formatRp(order.fee)}`,
      '',
      approved
        ? 'Keputusan: DISETUJUI. Pengguna sudah diberi tahu dan diberi tombol aktivasi potong pulsa di bot (bisa juga di web).'
        : 'Keputusan: DITOLAK. Pengguna sudah diberi tahu untuk membuat order baru.',
    ].join('\n');
  }

  /** Foto bukti dari pengguna biasa (bot.js yang mengarahkan foto ke sini;
   *  pesan tanpa foto dibalas instruksi kirim bukti). */
  async function handleNonOwnerMessage(msg) {
    const chatId = msg.chat.id;
    const photos = Array.isArray(msg.photo) ? msg.photo : null;
    if (!photos || !photos.length) {
      await sendMessage(chatId, INSTRUCTIONS);
      return;
    }
    const orderId = extractOrderId(msg.caption || '');
    if (!orderId && typeof onDigitalProof === 'function') {
      // Screenshot tanpa caption kode: cocokkan dari nominal unik
      // order digital pending milik pengirim (pola Clipper).
      if (await onDigitalProof(msg, null)) return;
    }
    if (!orderId) {
      await sendMessage(
        chatId,
        'Foto diterima, tapi kode order tidak terbaca di caption. Kirim ulang screenshot bukti pembayaran dengan kode order (contoh AP-ABC234) sebagai caption foto.',
      );
      return;
    }
    const order = orders.get(orderId);
    if (order && isDigital(order) && typeof onDigitalProof === 'function') {
      await onDigitalProof(msg, order);
      return;
    }
    if (!order) {
      await sendMessage(
        chatId,
        `Kode order ${orderId} tidak ditemukan. Periksa lagi kodenya di web Arkael Paket, lalu kirim ulang bukti dengan kode yang benar.`,
      );
      return;
    }
    if (order.status === 'expired') {
      await sendMessage(
        chatId,
        `Kode order ${order.id} sudah kedaluwarsa. Buat order baru di web Arkael Paket, bayar biaya adminnya, lalu kirim bukti dengan kode order yang baru.`,
      );
      return;
    }
    if (order.status === 'proof_received') {
      await sendMessage(
        chatId,
        `Bukti untuk kode order ${order.id} sudah diterima dan sedang menunggu persetujuan admin. Tidak perlu kirim ulang.`,
      );
      return;
    }
    if (order.status === 'approved' && isDigital(order)) {
      await sendMessage(chatId, `Kode order ${order.id} sudah disetujui admin. Paket sedang dibelikan admin ke nomor kamu, tunggu konfirmasinya.`);
      return;
    }
    if (order.status === 'approved') {
      // Sudah disetujui: beri tombol aktivasi langsung di bot
      // (callback buy1:start:<id> ditangani buyer.js, sekali pakai).
      await sendMessage(
        chatId,
        `Kode order ${order.id} sudah disetujui admin. Tekan tombol di bawah untuk mengaktifkan paket dengan potong pulsa dari bot ini, atau kembali ke web Arkael Paket dan tekan Bayar Potong Pulsa. Persetujuan ini sekali pakai.`,
        {
          reply_markup: {
            inline_keyboard: [
              [{ text: 'Aktifkan Paket (Potong Pulsa)', callback_data: `buy1:start:${order.id}` }],
            ],
          },
        },
      );
      return;
    }
    if (order.status === 'rejected') {
      await sendMessage(
        chatId,
        `Kode order ${order.id} sudah ditolak admin. Buat order baru di web Arkael Paket dan kirim bukti pembayaran yang jelas.`,
      );
      return;
    }
    if (order.status === 'used') {
      await sendMessage(
        chatId,
        `Kode order ${order.id} sudah dipakai untuk pembelian. Buat order baru di web Arkael Paket bila ingin membeli lagi.`,
      );
      return;
    }

    // status pending_proof: simpan pengirim, tandai bukti diterima,
    // lalu teruskan foto ke owner dengan tombol keputusan.
    const updated = orders.update(order.id, {
      status: 'proof_received',
      proofAt: new Date().toISOString(),
      telegramChatId: chatId,
      telegramUserId: msg.from.id,
    });
    const largest = photos[photos.length - 1];
    try {
      await sendPhoto(ownerId, largest.file_id, proofCaption(updated, msg.from), {
        reply_markup: {
          inline_keyboard: [
            [
              { text: 'Setujui', callback_data: `fee:approve:${updated.id}` },
              { text: 'Tolak', callback_data: `fee:reject:${updated.id}` },
            ],
          ],
        },
      });
    } catch {
      // Gagal meneruskan ke owner: kembalikan ke pending_proof supaya
      // pengguna bisa mengirim ulang, bukti tidak hilang diam-diam.
      orders.update(order.id, { status: 'pending_proof', proofAt: null });
      await sendMessage(
        chatId,
        'Bukti gagal diteruskan ke admin. Coba kirim ulang screenshot bukti beserta kode ordernya.',
      );
      return;
    }
    await sendMessage(
      chatId,
      `Bukti pembayaran untuk kode order ${updated.id} diterima. Tunggu persetujuan admin. Setelah disetujui, tombol aktivasi potong pulsa muncul di bot ini dan kamu juga bisa bayar potong pulsa di web Arkael Paket.`,
    );
  }

  /**
   * Callback tombol Setujui/Tolak. Hanya owner yang boleh memutuskan.
   * Mengembalikan true bila callback ini memang callback biaya admin.
   */
  async function handleDecisionCallback(cb) {
    const match = String((cb && cb.data) || '').match(/^fee:(approve|reject):(AP-[A-Z0-9]{6})$/);
    if (!match) return false;
    const action = match[1];
    const orderId = match[2];
    if (String(cb.from.id) !== String(ownerId)) {
      await answerCallback(cb.id, 'Tombol ini hanya untuk admin.', true).catch(() => {});
      return true;
    }
    const order = orders.get(orderId);
    if (order && isDigital(order) && typeof onDigitalProof === 'function') {
      await onDigitalProof(msg, order);
      return;
    }
    if (!order) {
      await answerCallback(cb.id, 'Order tidak ditemukan.', true).catch(() => {});
      return true;
    }
    if (order.status !== 'proof_received') {
      await answerCallback(
        cb.id,
        `Order sudah diproses (status: ${order.status}).`,
        true,
      ).catch(() => {});
      return true;
    }
    const approved = action === 'approve';
    // transition: hanya dari proof_received, anti keputusan ganda.
    const updated = orders.transition
      ? orders.transition(order.id, ['proof_received'], {
        status: approved ? 'approved' : 'rejected',
        decidedAt: new Date().toISOString(),
        decidedBy: 'admin',
      })
      : orders.update(order.id, {
        status: approved ? 'approved' : 'rejected',
        decidedAt: new Date().toISOString(),
      });
    if (!updated) {
      await answerCallback(cb.id, 'Order sudah diproses.', true).catch(() => {});
      return true;
    }
    await answerCallback(cb.id, approved ? 'Disetujui.' : 'Ditolak.').catch(() => {});
    const chatId = cb.message && cb.message.chat ? cb.message.chat.id : null;
    const messageId = cb.message ? cb.message.message_id : null;
    if (chatId && messageId) {
      await editCaption(chatId, messageId, decisionCaption(updated, approved)).catch(() => {});
    }
    if (updated.telegramChatId) {
      const text = isDigital(updated)
        ? (approved
          ? `Pembayaran digital untuk kode order ${updated.id} disetujui. Paket ${updated.name || updated.sku} sedang dibelikan ke nomor kamu. Tunggu konfirmasi paket aktif.`
          : `Pembayaran digital untuk kode order ${updated.id} ditolak admin. Periksa bukti pembayaranmu dan buat order baru bila perlu.`)
        : approved
        ? `Pembayaran biaya admin untuk kode order ${updated.id} disetujui. Tekan tombol Aktifkan Paket (Potong Pulsa) di bawah untuk mengaktifkan paket langsung dari bot ini, atau kembali ke web Arkael Paket (arkaelpaket.us.ci), buka detail paketnya, lalu tekan Bayar Potong Pulsa. Persetujuan ini hanya sekali pakai; sesudah paket aktif, membeli lagi harus bayar biaya admin lagi.`
        : `Pembayaran biaya admin untuk kode order ${updated.id} ditolak admin. Periksa bukti pembayaranmu. Bila merasa sudah bayar dengan benar, buat order baru di web Arkael Paket dan kirim bukti yang jelas.`;
      const extra = approved && !isDigital(updated)
        ? {
            reply_markup: {
              inline_keyboard: [
                [{ text: 'Aktifkan Paket (Potong Pulsa)', callback_data: `buy1:start:${updated.id}` }],
              ],
            },
          }
        : {};
      await sendMessage(updated.telegramChatId, text, extra).catch(() => {});
    }
    if (approved && isDigital(updated) && typeof onDigitalApproved === 'function') {
      // Paket dibelikan sekarang juga (QRIS operator ke admin), bukan
      // menunggu admin ingat. Gagal di sini tidak membatalkan persetujuan.
      await onDigitalApproved(updated).catch(() => {});
    }
    return true;
  }

  return { handleNonOwnerMessage, handleDecisionCallback };
}

module.exports = { createAdminFeeHandler, INSTRUCTIONS };

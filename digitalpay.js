'use strict';
/* Bayar digital markup admin: harga asli + Rp1.500 ke QRIS admin,
 * bukti dikirim ke bot, admin setujui, baru paket dibelikan admin.
 * Pulsa tetap harga asli langsung operator. Paket khusus admin
 * Smartfren TIDAK lewat sini (biaya adminnya beda, alur lama). */
const DIGITAL_MARKUP = 1500;
const QRIS_ADMIN_URL = 'https://arkaelpaket.us.ci/qris-admin.png';
function digitalTotal(price) { return Number(price || 0) + DIGITAL_MARKUP; }
function createDigitalOrder(orders, { operator, mdn, sku, name, price }) {
  const total = digitalTotal(price);
  return orders.create({ mdn, sku, fee: total, kind: 'digital', operator, name, price: Number(price || 0), markup: DIGITAL_MARKUP, total });
}
function digitalCaption(order, formatRp) {
  return [
    `Bayar Digital Admin ${order.operator === 'xl' ? 'XL' : 'Smartfren'}`,
    '',
    `Paket: ${order.name || order.sku}`,
    `Harga paket: ${formatRp(order.price)}`,
    `Biaya layanan: ${formatRp(order.markup)}`,
    `Total bayar: ${formatRp(order.total)}`,
    `Kode order: ${order.id}`,
    '',
    'Scan QRIS admin ini, bayar tepat total di atas pakai QRIS, DANA, GoPay, OVO, ShopeePay, atau bank.',
    `Sesudah bayar, kirim screenshot bukti ke bot ini dengan caption kode order ${order.id}.`,
    'Admin memeriksa dan menyetujui dulu, baru paket dibelikan ke nomor kamu. Jangan bayar dua kali.',
  ].join('\n');
}
module.exports = { DIGITAL_MARKUP, QRIS_ADMIN_URL, digitalTotal, createDigitalOrder, digitalCaption };

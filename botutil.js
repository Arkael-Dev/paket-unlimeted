'use strict';

/**
 * Util murni bot paket-unlimeted, disamakan dengan web Arkael Paket
 * (paketan-arkael/server.js): label SKU khusus admin, pesan error QRIS
 * yang ramah, dan input kode SKU manual yang tahan banting.
 * Tanpa efek samping supaya mudah dites; bot.js yang memakai hasilnya.
 */

/** SKU yang hanya boleh dilihat & dibeli admin. Sama seperti di web. */
const ADMIN_ONLY_SKUS = ['UNL40K28D5G_CLM', 'UNL45K28D5G_CLM', 'UNL50K28D5G_CLM', 'UNL55K28D5G_CLM', 'UNL60K28D5G_CLM', 'UNL65K28D5G_CLM', 'UNL70K28D5G_CLM', 'UNL75K28D5G_CLM', 'UNL80K28D5G_CLM', 'UNL85K28D5G_CLM', 'UNL90K28D5G_CLM'];

function isAdminOnlyCode(code) {
  const wanted = String(code || '').trim().toUpperCase();
  return ADMIN_ONLY_SKUS.some((sku) => sku.toUpperCase() === wanted);
}

/**
 * Normalisasi input kode SKU manual.
 * Menerima kode polos ("UNL40K28D5G_CLM") maupun link yang ditempel
 * apa adanya, mis. "arkaelpaket.us.ci/?code=UNL40K28D5G_CLM" atau URL
 * penuh dengan parameter lain: yang diambil nilai parameter code-nya.
 * Mengembalikan '' bila tidak ada kode yang terbaca.
 */
function normalizeSkuInput(input) {
  const text = String(input || '').trim();
  if (!text) return '';
  const fromLink = text.match(/(?:^|[?&#])code=([^&#\s"'<>]+)/i);
  if (fromLink) {
    let code = fromLink[1];
    try {
      code = decodeURIComponent(code);
    } catch {
      /* nilai apa adanya bila bukan URL-encoding yang valid */
    }
    return code.trim();
  }
  // Link checkout tanpa parameter code bukan kode SKU.
  if (/^[^\s]+\/[^\s]*$/.test(text) && text.includes('.')) return '';
  return text.split(/\s+/)[0];
}

/**
 * Pesan error buat QRIS yang ramah, sama seperti friendlyBuyError di web.
 * Saran potong pulsa selalu ikut untuk paket yang boleh dibeli langsung.
 * Error lain diteruskan apa adanya.
 */
function friendlyQrisError(err) {
  const message = (err && err.message) || 'Pembelian gagal.';
  if (/ER\s*10|tidak tersedia/i.test(message)) {
    return 'QRIS Smartfren menolak paket ini (ER 10), kemungkinan paket ini tidak bisa dibayar QRIS. Coba bayar potong pulsa.';
  }
  return message;
}

/**
 * SKU katalog yang kodenya diawali kode yang diketik (tidak peka huruf
 * besar/kecil), di luar kecocokan persis. Dipakai untuk melengkapi kode
 * parsial, mis. "UNL40K28" -> "UNL40K28D5G_CLM".
 */
function prefixCandidates(code, skus) {
  const wanted = String(code || '').trim().toUpperCase();
  if (!wanted || !Array.isArray(skus)) return [];
  return skus.filter((sku) => {
    const candidate = String((sku && sku.code) || '').toUpperCase();
    return candidate.startsWith(wanted) && candidate !== wanted;
  });
}

/**
 * Saran satu-satunya SKU untuk kode parsial, atau null bila tidak ada
 * kandidat / kandidatnya lebih dari satu (ambigu, jangan menebak).
 */
function findSkuSuggestion(code, skus) {
  const candidates = prefixCandidates(code, skus);
  return candidates.length === 1 ? candidates[0] : null;
}

/**
 * Paket Unlimited: nama mengandung "Unlimited" atau subkategori
 * "Unlimited" (sama seperti katalog unlimited di web/bot).
 */
function isUnlimitedPackage(pkg) {
  return (
    /unlimited/i.test(String((pkg && pkg.name) || '')) ||
    String((pkg && pkg.subcategory) || '').toLowerCase() === 'unlimited'
  );
}

/**
 * Jalur tombol Buka di mySF dari bot. KHUSUS OWNER: user biasa tidak
 * boleh melihat tautan ini karena bisa bypass biaya admin.
 *
 * Tombol TIDAK langsung ke mysf.id: tautan itu App Link Android
 * (assetlinks com.smartfren) dan server mysf.id sendiri membalas 404
 * untuk jalur web-nya. Dari web Arkael Paket tautan yang sama bisa
 * karena klik anchor di Chrome memicu App Link ke aplikasi mySF,
 * sedangkan tombol URL Telegram dibuka browser bawaan Telegram yang
 * memuat halaman web-nya langsung sehingga kena 404.
 * Jadi bot diarahkan ke halaman web Arkael Paket /mysf/<kode> yang
 * khusus sesi admin; di sana anchor deeplink mySF yang sama persis
 * seperti detail paket web ditekan dari browser.
 */
function mysfDeeplink(pkg) {
  const code = String((pkg && pkg.code) || '').trim();
  return 'https://arkaelpaket.us.ci/mysf/' + encodeURIComponent(code);
}

module.exports = {
  ADMIN_ONLY_SKUS,
  isAdminOnlyCode,
  normalizeSkuInput,
  friendlyQrisError,
  prefixCandidates,
  findSkuSuggestion,
  isUnlimitedPackage,
  mysfDeeplink,
};

'use strict';
/* QRIS dinamis pola Clipper (pay.js): payload statis merchant di-parse
 * TLV, tag 01 (point of initiation) jadi 12 (dinamis), tag 54 nominal
 * disisipkan sebelum tag 58, tag 63 CRC16-CCITT dihitung ulang.
 * Payload statis HANYA dari env (QRIS_GOPAY / QRIS_SHOPEE, QRIS_STATIC
 * lama dikenali dan diarahkan ke provider-nya). Tidak ada payload
 * hardcoded di repo ini; env kosong = merchant itu tidak aktif. */

const QR_TTL_MS = 15 * 60 * 1000;

const MERCHANTS = {
  gopay: { key: 'gopay', label: 'GoPay', envName: 'QRIS_GOPAY' },
  shopee: { key: 'shopee', label: 'ShopeePay', envName: 'QRIS_SHOPEE' },
};

function normName(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** Parse TLV EMVCo: [{tag, value}]. Lempar Error bila struktur rusak. */
function parseTlv(payload) {
  const text = String(payload || '').trim();
  const out = [];
  let i = 0;
  while (i < text.length) {
    if (i + 4 > text.length) throw new Error('Payload QRIS terpotong.');
    const tag = text.slice(i, i + 2);
    const lenText = text.slice(i + 2, i + 4);
    if (!/^\d{2}$/.test(tag) || !/^\d{2}$/.test(lenText)) {
      throw new Error('Payload QRIS tidak valid (tag/panjang bukan angka).');
    }
    const len = Number(lenText);
    const value = text.slice(i + 4, i + 4 + len);
    if (value.length !== len) throw new Error('Payload QRIS terpotong di tag ' + tag + '.');
    out.push({ tag, value });
    i += 4 + len;
  }
  return out;
}

function tagValue(tags, tag) {
  const found = tags.find((t) => t.tag === tag);
  return found ? found.value : '';
}

/** CRC16-CCITT (poly 0x1021, init 0xFFFF) seperti tag 63 QRIS. */
function crc16(text) {
  let crc = 0xffff;
  for (let i = 0; i < text.length; i += 1) {
    crc ^= text.charCodeAt(i) << 8;
    for (let k = 0; k < 8; k += 1) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

/** Provider dari sub-tag merchant account (tag 26): 'gopay' | 'shopee' | ''. */
function providerOf(payload) {
  try {
    const account = tagValue(parseTlv(payload), '26').toUpperCase();
    if (account.includes('SHOPEE')) return 'shopee';
    if (account.includes('GO-JEK') || account.includes('GOPAY')) return 'gopay';
  } catch {
    return '';
  }
  return '';
}

/**
 * Payload statis layak dipakai: struktur TLV utuh, tag wajib ada
 * (00, 01, 26, 53, 58, 59, 63) dan CRC tag 63 cocok. Payload rusak
 * tidak boleh diam-diam dipakai untuk menerima uang.
 */
function isValidStaticPayload(payload) {
  const text = String(payload || '').trim();
  if (!text.startsWith('000201')) return false;
  let tags;
  try {
    tags = parseTlv(text);
  } catch {
    return false;
  }
  for (const required of ['00', '01', '26', '53', '58', '59', '63']) {
    if (!tagValue(tags, required)) return false;
  }
  const crcTag = tags[tags.length - 1];
  if (!crcTag || crcTag.tag !== '63' || crcTag.value.length !== 4) return false;
  return crc16(text.slice(0, -4)) === crcTag.value.toUpperCase();
}

/** Nama merchant tampil (tag 59) dari payload statis. */
function merchantNameOf(payload) {
  try {
    return tagValue(parseTlv(payload), '59');
  } catch {
    return '';
  }
}

/**
 * Ubah payload statis jadi dinamis bernominal persis `amount` rupiah.
 * Tag 54 lama (bila ada) dibuang, 01 -> 12, 54 disisipkan sebelum 58,
 * CRC dihitung ulang. Nominal harus bilangan bulat positif.
 */
function dynamicPayload(staticPayload, amount) {
  const nominal = Number(amount);
  if (!Number.isInteger(nominal) || nominal <= 0) {
    throw new Error('Nominal QRIS dinamis harus bilangan bulat positif.');
  }
  if (!isValidStaticPayload(staticPayload)) {
    throw new Error('Payload QRIS statis tidak valid.');
  }
  const tags = parseTlv(staticPayload)
    .filter((t) => t.tag !== '63' && t.tag !== '54')
    .map((t) => (t.tag === '01' ? { tag: '01', value: '12' } : t));
  const at58 = tags.findIndex((t) => t.tag === '58');
  tags.splice(at58 < 0 ? tags.length : at58, 0, { tag: '54', value: String(nominal) });
  const body = tags
    .map((t) => t.tag + String(t.value.length).padStart(2, '0') + t.value)
    .join('') + '6304';
  return body + crc16(body);
}

/**
 * Merchant aktif dari env. Mengembalikan { gopay?, shopee? } berisi
 * { key, label, payload, merchantName, matchKeys }. Merchant yang env
 * payload-nya kosong/rusak TIDAK dimasukkan (tidak ada fallback statis
 * diam-diam). QRIS_MERCHANTS (pisah koma) menambah nama penerima yang
 * dikenali saat mencocokkan screenshot, seperti Clipper.
 */
function merchantsFromEnv(env) {
  const source = env || {};
  const payloads = {
    gopay: String(source.QRIS_GOPAY || '').trim(),
    shopee: String(source.QRIS_SHOPEE || '').trim(),
  };
  const legacy = String(source.QRIS_STATIC || '').trim();
  if (legacy) {
    const provider = providerOf(legacy) || 'gopay';
    if (!payloads[provider]) payloads[provider] = legacy;
  }
  const extraKeys = String(source.QRIS_MERCHANTS || '')
    .split(',')
    .map(normName)
    .filter((k) => k.length >= 4);
  const out = {};
  for (const key of Object.keys(MERCHANTS)) {
    const payload = payloads[key];
    if (!payload || !isValidStaticPayload(payload)) continue;
    const merchantName = merchantNameOf(payload);
    const matchKeys = [
      normName(String(merchantName).split(/[,-]/)[0]),
      normName(merchantName),
      ...extraKeys,
    ].filter((k, i, all) => k.length >= 4 && all.indexOf(k) === i);
    out[key] = { ...MERCHANTS[key], payload, merchantName, matchKeys };
  }
  return out;
}

/** Nama penerima di screenshot cocok dengan merchant tujuan order? */
function merchantMatches(merchantText, merchant) {
  if (!merchant || !Array.isArray(merchant.matchKeys)) return false;
  const name = normName(merchantText);
  if (name.length < 4) return false;
  return merchant.matchKeys.some(
    (key) => name.includes(key) || (name.length >= 6 && key.includes(name)),
  );
}

module.exports = {
  QR_TTL_MS,
  MERCHANTS,
  parseTlv,
  crc16,
  providerOf,
  isValidStaticPayload,
  merchantNameOf,
  dynamicPayload,
  merchantsFromEnv,
  merchantMatches,
  normName,
};

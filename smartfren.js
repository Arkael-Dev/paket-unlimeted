'use strict';

/**
 * Klien API Smartfren untuk bot paket-unlimeted.
 * Diport dari aplikasi web smatpren (functions/lib): login OTP, cek akun,
 * paket aktif, katalog, beli potong pulsa, dan QRIS (Paggr).
 * Node >= 18, tanpa dependensi (fetch + crypto bawaan).
 */

const crypto = require('crypto');

const HOSTS = {
  legacyRpc: 'https://custinfo.smartfren.com/api/index.php/hot7api',
  sfpasV4: 'https://custinfo.smartfren.com/sfpas/registry/v4',
  info: 'https://transactional-mysf.smartfren.com/info-service/api',
  paggr: 'https://custinfo.smartfren.com/paggr-mysf-services',
  engine: 'https://custinfo.smartfren.com/engine',
  rewardWeb: 'https://sp-web.smartfren.com',
};

// Katalog hadiah menolak header perangkat MySmartfren; pakai header web.
const WEB_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'application/json',
  'Accept-Language': 'id-ID,id;q=0.9',
  Origin: 'https://sp-web.smartfren.com',
  Referer: 'https://sp-web.smartfren.com/',
};

const DEVICE = {
  osVersion: '13',
  manufacturer: 'samsung',
  model: 'SM-G991B',
  deviceOS: 'Android',
  appName: 'MySmartfren',
  appVersion: '7.58.0',
  smsid: '1',
  width: '1080',
  smsNotif: '2935',
  display: 'NYC',
  connectionType: 'mobile',
  network: 'Smartfren',
  buildNumber: '7.58.0.21',
};

let LANG = 'id';

function setLang(value) {
  if (value) LANG = String(value);
}

function deviceHeaders() {
  return {
    'Content-Type': 'application/json',
    'Accept-Encoding': 'gzip',
    'Accept-Language': LANG,
    'Cache-Control': 'no-cache',
    carrierName: DEVICE.network,
    connectionType: DEVICE.connectionType,
    'X-Device-Id': DEVICE.manufacturer,
    'X-Device-Model': DEVICE.model,
    'X-App-Version': DEVICE.appVersion,
    'X-Os-Type': DEVICE.deviceOS,
    'X-Os-Version': DEVICE.osVersion,
    'X-Build-Number': DEVICE.buildNumber,
    'X-Width-Screen': DEVICE.width,
    'X-Network': DEVICE.network,
    'X-Type-Of-Connection': DEVICE.connectionType,
    'User-Agent': `MySmartfren/${DEVICE.appVersion} (Linux; Android 13; ${DEVICE.model})`,
  };
}

/* ---------------- helpers ---------------- */

function asRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {};
}

function pick(value, ...keys) {
  let current = value;
  for (const key of keys) current = asRecord(current)[key];
  return current;
}

function pickString(value, ...keys) {
  const found = pick(value, ...keys);
  if (typeof found === 'string') return found;
  if (typeof found === 'number') return String(found);
  return undefined;
}

function pickNumber(value, ...keys) {
  const found = pick(value, ...keys);
  if (typeof found === 'number' && Number.isFinite(found)) return found;
  if (typeof found === 'string' && found.trim() !== '' && Number.isFinite(Number(found))) {
    return Number(found);
  }
  return undefined;
}

function pickArray(value, ...keys) {
  const found = pick(value, ...keys);
  return Array.isArray(found) ? found : [];
}

function upstreamMessage(value, fallback) {
  return (
    pickString(value, 'message') ||
    pickString(value, 'msg') ||
    pickString(value, 'error', 'message') ||
    fallback
  );
}

function formatRp(value) {
  return `Rp ${Number(value || 0).toLocaleString('id-ID')}`;
}

async function fetchJson(url, spec = {}) {
  const method = (spec.method || 'GET').toUpperCase();
  const headers = spec.web ? { ...(spec.headers || {}) } : { ...deviceHeaders(), ...(spec.headers || {}) };
  const body =
    spec.body === undefined
      ? undefined
      : typeof spec.body === 'string'
        ? spec.body
        : JSON.stringify(spec.body);
  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body,
      redirect: 'follow',
      signal: AbortSignal.timeout(spec.timeoutMs || 20000),
    });
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    throw new Error(`Server Smartfren tidak merespons (${message}).`);
  }
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, ok: response.ok, json, text };
}

/* ---------------- nomor (MDN) ---------------- */

function normalizeMdn(input) {
  let value = String(input || '').trim().replace(/[\s\-()]/g, '');
  if (value.startsWith('+')) value = value.slice(1);
  if (value.startsWith('088') || value.startsWith('88')) {
    value = `6288${value.replace(/^0?88/, '')}`;
  }
  return value;
}

function validateMdn(input) {
  const raw = String(input || '').trim().replace(/[\s\-()]/g, '');
  if (!/^(\+6288|6288|088|88)\d{7,11}$/.test(raw)) return false;
  return /^6288\d{7,11}$/.test(normalizeMdn(raw));
}

function decodeJwtExp(token) {
  if (!token || typeof token !== 'string') return null;
  const payload = token.split('.')[1];
  if (!payload) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return typeof parsed.exp === 'number' ? parsed.exp : null;
  } catch {
    return null;
  }
}

/* ---------------- auth ---------------- */

function parseLogin(json, fallbackMdn) {
  const data = pick(json, 'data') ?? json;
  const result = pick(data, 'result') ?? data;
  const refreshToken =
    pickString(result, 'refresh_token') || pickString(data, 'refresh_token') || '';
  let sessionId =
    pickString(result, 'session_id') ||
    pickString(result, 'sessionId') ||
    pickString(result, 'session') ||
    pickString(data, 'session_id') ||
    pickString(data, 'session');
  const mdn = pickString(result, 'mdn') || pickString(data, 'mdn') || fallbackMdn || '';
  // Respons login bisa membawa sesi per-nomor di child[] yang berbeda dari
  // session_id utama. Endpoint lain jalan dengan sesi utama, tetapi
  // treasurehunt menolaknya "salah format" sesudah validasi sesi lolos,
  // jadi sesi child disimpan untuk dicoba khusus di klaim harian.
  let childSessionId = null;
  const children = pickArray(pick(data, 'result') ?? data, 'child');
  for (const childRaw of children) {
    const child = asRecord(childRaw);
    const childMdn = pickString(child, 'mdn');
    if (!childMdn || !mdn || normalizeMdn(childMdn) === normalizeMdn(mdn)) {
      childSessionId = pickString(child, 'session_id') || pickString(child, 'sessionId') || null;
      if (childSessionId) break;
    }
  }
  if (!sessionId) sessionId = childSessionId;
  if (!sessionId) throw new Error('Server login tidak mengirim session.');
  return {
    mdn,
    email: pickString(result, 'email') || pickString(data, 'email') || null,
    refreshToken,
    sessionId,
    childSessionId: childSessionId && childSessionId !== sessionId ? childSessionId : null,
    sessionExp: decodeJwtExp(sessionId) ?? Math.floor(Date.now() / 1000) + 25 * 60,
  };
}

function ensureAuthSuccess(json, ok, fallback) {
  if (!ok) throw new Error(upstreamMessage(json, fallback));
  const status = pick(json, 'status');
  if (status !== undefined && status !== null && String(status) !== '0' && String(status) !== '00') {
    throw new Error(upstreamMessage(json, fallback));
  }
}

async function requestOtp(mdnInput) {
  if (!validateMdn(mdnInput)) throw new Error('Nomor Smartfren tidak valid.');
  const mdn = normalizeMdn(mdnInput);
  const res = await fetchJson(`${HOSTS.sfpasV4}/signin/mdn/request`, {
    method: 'POST',
    body: { mdn },
  });
  ensureAuthSuccess(res.json, res.ok, 'Gagal mengirim OTP.');
}

async function verifyOtp(mdnInput, otp) {
  if (!validateMdn(mdnInput)) throw new Error('Nomor Smartfren tidak valid.');
  if (!/^\d{4,8}$/.test(String(otp || ''))) throw new Error('Kode OTP harus 4-8 digit.');
  const mdn = normalizeMdn(mdnInput);
  const res = await fetchJson(`${HOSTS.sfpasV4}/signin/mdn/verify`, {
    method: 'POST',
    body: { mdn, otp: String(otp) },
  });
  ensureAuthSuccess(res.json, res.ok, 'Kode OTP ditolak.');
  const parsed = parseLogin(res.json, mdn);
  if (!parsed.refreshToken) throw new Error('Server login tidak mengirim refresh token.');
  try {
    return await refreshAuth(parsed.refreshToken, parsed.mdn);
  } catch {
    return parsed;
  }
}

async function refreshAuth(refreshToken, fallbackMdn = '') {
  const res = await fetchJson(`${HOSTS.sfpasV4}/signin/refresh-token`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${refreshToken}` },
    timeoutMs: 20000,
  });
  if (!res.ok) throw new Error('Sesi berakhir. Masuk lagi dengan OTP.');
  const status = pick(res.json, 'status');
  if (status !== undefined && status !== null && String(status) !== '0') {
    throw new Error(upstreamMessage(res.json, 'Sesi berakhir.'));
  }
  const parsed = parseLogin(res.json, fallbackMdn);
  return { ...parsed, refreshToken: parsed.refreshToken || refreshToken };
}

/* ---------------- JSON-RPC info-service ---------------- */

function rpcParams(session, layout) {
  const params = [
    session,
    DEVICE.deviceOS,
    DEVICE.manufacturer,
    DEVICE.model,
    DEVICE.osVersion,
    DEVICE.appName,
    DEVICE.appVersion,
    DEVICE.smsid,
    DEVICE.width,
    LANG,
    DEVICE.smsNotif,
    DEVICE.display,
  ];
  if (layout === 'A13') params.splice(1, 0, session);
  return params;
}

const OK_STATUSES = ['0', '1', '00', '200'];

async function rpc(session, base, path, method, extra) {
  const res = await fetchJson(`${base}/${path}?${method}`, {
    method: 'POST',
    body: { id: 0, jsonrpc: '2.0', method, params: rpcParams(session), ...(extra || {}) },
  });
  const result = pick(res.json, 'result') ?? res.json;
  const status = pick(result, 'status');
  if (status !== undefined && status !== null && !OK_STATUSES.includes(String(status))) {
    throw new Error(upstreamMessage(result, 'Permintaan ke Smartfren gagal.'));
  }
  return pick(result, 'data') ?? result;
}

async function getSubInfo(session) {
  const data = await rpc(session, HOSTS.info, 'get-sub-info-detail', 'getSubInfoDetailRev', {
    lang: LANG,
  });
  return asRecord(pick(data, 'resultCustinfo') ?? data);
}

async function getStatus(session) {
  try {
    const data = await rpc(session, HOSTS.info, 'get-status-subscriber', 'getStatusSubscriber');
    const status = pick(data, 'status');
    return status === undefined || status === null ? null : String(status);
  } catch {
    return null;
  }
}

async function getAccount(session, mdn) {
  const [info, status] = await Promise.all([getSubInfo(session), getStatus(session)]);
  let statusLabel = '';
  const infoStatus = pickString(info, 'status');
  if (infoStatus) {
    const parts = infoStatus.split('|');
    if (parts[1]) statusLabel = parts[1].split('\n')[0].trim();
  }
  if (!statusLabel) statusLabel = status || 'Tidak diketahui';
  return {
    mdn: pickString(info, 'mobileNo') || mdn || '',
    statusLabel,
    balance: pickNumber(info, 'remBal') ?? pickNumber(info, 'balance') ?? 0,
    validUntil: pickString(info, 'expDate') || '',
    offerName: pickString(info, 'offerName') || '',
    locationName: pickString(info, 'LocationName') || pickString(info, 'locationName') || '',
  };
}

async function getActivePlan(session) {
  const res = await fetchJson(`${HOSTS.info}/get-active-plan-info?getActivePlanInfo`, {
    method: 'POST',
    body: {
      id: 0,
      jsonrpc: '2.0',
      method: 'getActivePlanInfo',
      params: rpcParams(session, 'A13'),
    },
  });
  const result = pick(res.json, 'result') ?? res.json;
  const status = pick(result, 'status');
  if (status !== undefined && status !== null && !OK_STATUSES.includes(String(status))) {
    return { packages: [], benefits: [] };
  }
  const data = asRecord(pick(result, 'data') ?? result);
  const benefitsRoot = asRecord(pick(data, 'benefits') ?? data);

  const packageRows = pickArray(benefitsRoot, 'resultPackages').length
    ? pickArray(benefitsRoot, 'resultPackages')
    : pickArray(data, 'resultPackages');
  const packages = [];
  for (const rowRaw of packageRows) {
    const row = asRecord(rowRaw);
    const name = pickString(row, 'packName') || pickString(row, 'name');
    if (!name) continue;
    packages.push({
      name,
      code: pickString(row, 'packID') || pickString(row, 'partCode') || '',
      expires: pickString(row, 'packExpDate') || '',
      expiresLabel: pickString(row, 'expDateLabel') || '',
    });
  }

  let benefitRows = [
    ...pickArray(benefitsRoot, 'resultMainBenefit'),
    ...pickArray(benefitsRoot, 'resultOtherBenefit'),
  ];
  if (!benefitRows.length) benefitRows = pickArray(data, 'resultRemainingMyActivePlan');
  const benefits = [];
  const seen = new Set();
  for (const rowRaw of benefitRows) {
    const row = asRecord(rowRaw);
    const label =
      pickString(row, 'benName') ||
      pickString(row, 'benLabel') ||
      pickString(row, 'acctResName') ||
      pickString(row, 'label');
    if (!label) continue;
    const amount = pickString(row, 'benAmount') || pickString(row, 'amount') || '';
    const expires = pickString(row, 'benRemExpDate') || pickString(row, 'benExpDate') || '';
    const key = `${label}|${amount}|${expires}`;
    if (seen.has(key)) continue;
    seen.add(key);
    benefits.push({ label, amount, expires });
  }

  return { packages, benefits };
}

/* ---------------- katalog ---------------- */

function decodeBasicEntities(value) {
  const named = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
  };
  return String(value).replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, entity) => {
    const key = entity.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(named, key)) return named[key];
    if (key.startsWith('#x')) {
      const code = Number.parseInt(key.slice(2), 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : whole;
    }
    if (key.startsWith('#')) {
      const code = Number.parseInt(key.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : whole;
    }
    return whole;
  });
}

function stripHtml(value) {
  if (value === undefined || value === null) return '';
  return decodeBasicEntities(
    String(value)
      .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ')
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<\/(?:p|div|li|tr|h[1-6])\s*>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .replace(/\s+([.,;:!?%])/g, '$1')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .trim();
}

function packageBenefits(raw) {
  const benefits = [];
  const seen = new Set();
  for (const item of pickArray(raw, 'benefits')) {
    const rec = asRecord(item);
    const label = stripHtml(rec.benefitName);
    const value = stripHtml(rec.benefitValue);
    if (!label || !value) continue;
    const key = `${label.toLowerCase()}\u0000${value.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    benefits.push({ label, value });
    if (benefits.length >= 6) break;
  }
  return benefits;
}

function packageTncUrl(raw) {
  const candidates = [pickString(raw, 'tncPackage'), pickString(pickArray(raw, 'tnc')[0], 'url')];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const url = new URL(candidate.trim());
      if (url.protocol === 'http:' || url.protocol === 'https:') return url.toString();
    } catch {
      // Abaikan URL ketentuan yang tidak valid.
    }
  }
  return null;
}

function benefitValue(raw, keywords) {
  const lists = [raw.benefits, raw.benefitList, raw.packageBenefits, raw.benefit];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const rec = asRecord(item);
      const label = String(
        rec.label ?? rec.name ?? rec.title ?? rec.benefitName ?? rec.key ?? '',
      ).toLowerCase();
      if (!label) continue;
      if (keywords.some((k) => label.includes(k))) {
        const value = rec.value ?? rec.amount ?? rec.text ?? rec.description ?? rec.benefitValue;
        if (value !== undefined && value !== null && String(value).trim() !== '') {
          return String(value).trim();
        }
      }
    }
  }
  return undefined;
}

function normalizePackage(rawInput, category, subcategory) {
  const raw = asRecord(rawInput);
  const code = pickString(raw, 'PackID') || pickString(raw, 'packID') || pickString(raw, 'code');
  if (!code) return null;
  const price =
    pickNumber(raw, 'price') ?? pickNumber(raw, 'promoPrice') ?? pickNumber(raw, 'basePrice') ?? 0;
  if (!(price > 0)) return null;
  const name = pickString(raw, 'PackName') || pickString(raw, 'PackName1') || code;
  const validity =
    pickString(raw, 'filterValidity') ||
    benefitValue(raw, ['masa berlaku', 'validity', 'masa aktif']) ||
    pickString(raw, 'labelTerm') ||
    pickString(raw, 'validity') ||
    '';
  const quota =
    pickString(raw, 'totalBenefit') ||
    benefitValue(raw, ['internet', 'kuota', 'quota', 'data']) ||
    pickString(raw, 'quota') ||
    '';
  const description = (stripHtml(raw.desc) || stripHtml(raw.descHtml)).slice(0, 600);
  return {
    code,
    name,
    category: category || '',
    subcategory: subcategory || '',
    price,
    validity,
    quota,
    description,
    benefits: packageBenefits(raw),
    tncUrl: packageTncUrl(raw),
    recurring: raw.isRecurringPaggr === true || raw.isRecurringPaggr === 'true',
    productType: pickString(raw, 'productType') || 'PACKAGE',
  };
}

async function getCatalog(session) {
  const data = await rpc(session, HOSTS.info, 'get-avail-package-rev', 'getAvailPackageRev');
  const categories = pickArray(data, 'category');
  const byCode = new Map();
  for (const catRaw of categories) {
    const cat = asRecord(catRaw);
    const catName =
      pickString(cat, 'name') || pickString(cat, 'categoryName') || pickString(cat, 'category') || '';
    let subs = pickArray(cat, 'subCategory');
    if (!subs.length) subs = pickArray(cat, 'subCategories');
    if (!subs.length) subs = pickArray(cat, 'subcategory');
    const subList = subs.length ? subs : [cat];
    for (const subRaw of subList) {
      const sub = asRecord(subRaw);
      const subName =
        pickString(sub, 'name') ||
        pickString(sub, 'subCategoryName') ||
        pickString(sub, 'subcategory') ||
        '';
      let products = pickArray(sub, 'products');
      if (!products.length) products = pickArray(sub, 'product');
      for (const prod of products) {
        const pkg = normalizePackage(prod, catName, subName);
        if (pkg && !byCode.has(pkg.code)) byCode.set(pkg.code, pkg);
      }
    }
  }
  const list = [...byCode.values()].sort(
    (a, b) => a.price - b.price || a.name.localeCompare(b.name),
  );
  if (!list.length) throw new Error('Katalog paket kosong dari server Smartfren.');
  return list;
}

async function getPackageDetail(session, code) {
  const res = await fetchJson(`${HOSTS.legacyRpc}?getPackageDetail`, {
    method: 'POST',
    body: {
      id: 1,
      jsonrpc: '2.0',
      method: 'getPackageDetail',
      params: rpcParams(session),
      packId: code,
    },
  });
  const result = pick(res.json, 'result') ?? res.json;
  const status = pick(result, 'status');
  if (!res.ok || (status !== undefined && status !== null && !OK_STATUSES.includes(String(status)))) {
    throw new Error(upstreamMessage(result, `Paket dengan kode ${code} tidak ditemukan.`));
  }
  let data = pick(result, 'data') ?? result;
  if (Array.isArray(data)) data = data[0];
  let pkg = normalizePackage(data, '', '');
  if (!pkg) {
    const nested = pick(data, 'package') ?? pick(data, 'detail') ?? pick(data, 'product');
    if (nested) pkg = normalizePackage(nested, '', '');
  }
  if (!pkg) throw new Error(`Paket dengan kode ${code} tidak ditemukan.`);
  return pkg;
}

/** Salinan respons upstream yang aman ditampilkan owner: tanpa token/session. */
function sanitizeRaw(value, depth = 0) {
  if (depth > 6) return '[terlalu dalam]';
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => sanitizeRaw(v, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/token|session|otp|authorization|password|jwt|secret/i.test(k)) out[k] = '[disembunyikan]';
      else out[k] = sanitizeRaw(v, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string' && value.length > 500) return `${value.slice(0, 500)}...`;
  return value;
}

/* ---------------- beli potong pulsa ---------------- */

async function buyWithBalance(session, pkg, locationName) {
  const res = await fetchJson(`${HOSTS.legacyRpc}?buyPackageByBalance`, {
    method: 'POST',
    headers: { Authorization: `Session ${session}` },
    body: {
      id: Date.now().toString(),
      jsonrpc: '2.0',
      method: 'buyPackageByBalance',
      params: [session, '', LANG, '', pkg.code, pkg.price, locationName || ''],
    },
  });
  let result = pick(res.json, 'result') ?? res.json;
  if (typeof result === 'string') {
    try {
      result = JSON.parse(result);
    } catch {
      result = { status: '0', msg: result };
    }
  }
  result = asRecord(result);
  const status = String(pick(result, 'status') ?? '');
  const message =
    pickString(result, 'msg') ||
    pickString(result, 'message') ||
    upstreamMessage(result, 'Pembelian tidak berhasil.');
  return { success: status === '1' || status === '00', message, status, raw: sanitizeRaw(res.json) };
}

/* ---------------- QRIS (Paggr) ---------------- */

async function paggrFetch(session, path, init = {}) {
  const res = await fetchJson(`${HOSTS.paggr}${path}`, {
    method: init.method || 'GET',
    body: init.body,
    headers: { Authorization: `Session ${session}` },
    timeoutMs: init.timeoutMs || 80000,
  });
  if (!res.ok) {
    throw new Error(upstreamMessage(res.json, `Pembayaran gagal (HTTP ${res.status}).`));
  }
  return res.json;
}

async function createQrisOrder(session, pkg, mdn, locationName) {
  const reference = crypto
    .createHash('sha256')
    .update(`${mdn}:${Date.now()}:${crypto.randomBytes(8).toString('hex')}`)
    .digest('hex')
    .slice(0, 32);
  const body = await paggrFetch(session, '/order', {
    method: 'POST',
    body: {
      title: `Beli ${pkg.name}`,
      store: 'MYSF',
      reference,
      goods: [
        {
          code: pkg.code,
          price: { currency: 'IDR', value: pkg.price },
          qty: 1,
          extendData: JSON.stringify({ locationName: locationName || '', productType: pkg.productType }),
        },
      ],
      totalPrice: pkg.price,
      payments: [
        {
          method: 'QRIS',
          account: mdn,
          accountName: '',
          accountEmail: '',
          amount: pkg.price,
        },
      ],
      CustomerToken: 'FCM',
      personal: { email: '', fullName: '' },
      guidePackage: '',
      fees: { serviceFee: 0 },
      analytics: { cuid: '', afid: '', appid: '' },
    },
  });
  const payload = asRecord(pick(body, 'data') ?? body);
  const payment = asRecord(pickArray(payload, 'payments')[0]);
  if (!Object.keys(payment).length) {
    throw new Error(upstreamMessage(body, 'QRIS tidak mengembalikan data pembayaran.'));
  }
  let qrImage = null;
  const mime = pickString(payment, 'mimeContent');
  const qrCode = pickString(payment, 'qrCode');
  if (mime) {
    if (/^(data:|https?:\/\/)/i.test(mime)) qrImage = mime;
    else if (/^<svg/i.test(mime)) {
      qrImage = `data:image/svg+xml;base64,${Buffer.from(mime, 'utf8').toString('base64')}`;
    } else qrImage = `data:image/png;base64,${mime}`;
  } else if (qrCode && /^(data:|https?:\/\/)/i.test(qrCode)) {
    qrImage = qrCode;
  }
  let expiresAt = pickString(payment, 'expiresAt') || null;
  if (!expiresAt) {
    const timer = pickNumber(payment, 'timer');
    if (timer !== undefined) expiresAt = new Date(Date.now() + timer * 1000).toISOString();
  }
  return {
    reference: pickString(payload, 'reference') || pickString(body, 'reference') || reference,
    total: pickNumber(payload, 'totalPrice') ?? pkg.price,
    qrImage,
    expiresAt,
  };
}

async function getPaymentStatus(session, reference) {
  const body = await paggrFetch(session, '/v2/status', {
    method: 'POST',
    body: { reference, store: 'MYSF' },
  });
  const data = asRecord(pick(body, 'data') ?? body);
  const result = asRecord(pick(data, 'result'));
  const order = asRecord(pick(data, 'order'));
  const payment = asRecord(pickArray(data, 'payments')[0]);
  const code = pickNumber(result, 'code');
  if (code === 0) return 'paid';
  if (code !== undefined && [72, 93, 408].includes(code)) return 'failed';
  const tokens = [
    pickString(result, 'status'),
    pickString(order, 'status'),
    pickString(payment, 'status'),
    pickString(data, 'status'),
  ]
    .filter(Boolean)
    .map((value) => value.toLowerCase());
  if (tokens.some((t) => /paid|success|sukses|settled|completed|fulfilled/.test(t))) return 'paid';
  if (tokens.some((t) => /fail|gagal|expired|kadaluarsa|cancel|batal/.test(t))) return 'failed';
  if (tokens.some((t) => /pending|new|wait|proses/.test(t))) return 'pending';
  const expiresAt = pickString(payment, 'expiresAt') || pickString(order, 'expiresAt');
  if (expiresAt && Date.parse(expiresAt) < Date.now()) return 'expired';
  return 'pending';
}

/* ---------------- SmartPoin & hadiah ---------------- */

function pointsLabel(points) {
  return `${Number(points || 0).toLocaleString('id-ID')} poin`;
}

function rewardMessage(value, fallback) {
  const first = asRecord(pickArray(value, 'errors')[0]);
  const display = first.displayMessage;
  if (typeof display === 'string' && display.trim()) return display.trim();
  if (display && typeof display === 'object') {
    const localized = pickString(display, 'id') || pickString(display, 'en');
    if (localized) return localized;
  }
  return pickString(first, 'message') || upstreamMessage(value, fallback);
}

const OK_POINT_STATUSES = ['0', '1', '00', '200', 'success', 'ok'];

async function pointSession(session) {
  const res = await fetchJson(`${HOSTS.engine}/v3/smartpoin/status?smartpoin-status`, {
    headers: { Authorization: `Bearer ${session}` },
  });
  if (!res.ok) throw new Error(rewardMessage(res.json, `SmartPoin gagal dimuat (HTTP ${res.status}).`));
  const status = pick(res.json, 'status');
  if (status !== undefined && status !== null && !OK_POINT_STATUSES.includes(String(status).toLowerCase())) {
    throw new Error(rewardMessage(res.json, 'SmartPoin menolak permintaan.'));
  }
  const payload = asRecord(pick(res.json, 'data') ?? res.json);
  const result = asRecord(pick(payload, 'result') ?? payload);
  const token = pickString(result, 'token');
  if (!token) throw new Error('Server tidak mengirim akses SmartPoin.');
  return { token, points: pickNumber(result, 'pointBalance') ?? 0, tier: pickString(result, 'tierLabel') || null };
}

async function getPointSummary(session) {
  const point = await pointSession(session);
  return { points: point.points, pointsLabel: pointsLabel(point.points), tier: point.tier };
}

async function openRewardSession(session) {
  const point = await pointSession(session);
  const res = await fetchJson(`${HOSTS.rewardWeb}/api/v3/authentication/token`, {
    method: 'POST',
    web: true,
    headers: { ...WEB_HEADERS, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token: point.token }).toString(),
  });
  const jwt = pickString(res.json, 'jwt') || pickString(res.json, 'data', 'jwt');
  if (!res.ok || !jwt) throw new Error(rewardMessage(res.json, 'Katalog hadiah tidak bisa dibuka.'));
  const data = asRecord(pick(res.json, 'data') ?? res.json);
  return {
    jwt,
    points: pickNumber(data, 'pointBalance') ?? point.points,
    tier: point.tier || pickString(data, 'tierLabel') || null,
  };
}

async function rewardRequest(jwt, path) {
  const res = await fetchJson(`${HOSTS.rewardWeb}${path}`, {
    web: true,
    headers: { ...WEB_HEADERS, Authorization: `Bearer ${jwt}` },
  });
  if (!res.ok) throw new Error(rewardMessage(res.json, `Katalog hadiah gagal dimuat (HTTP ${res.status}).`));
  return res.json;
}

function normalizeReward(raw) {
  const item = asRecord(raw);
  const id = pickNumber(item, 'id');
  const name = (pickString(item, 'name') || '').trim();
  if (!id || !name) return null;
  const points = pickNumber(item, 'price') ?? 0;
  const category = pickArray(item, 'rewardCategoryName').map(String).find(Boolean) || 'Hadiah';
  const status = pickNumber(item, 'status');
  const stock = pickNumber(item, 'stockPercentage');
  return {
    id, name, category, points, pointsLabel: pointsLabel(points),
    expiresAt: pickString(item, 'endAt') || null,
    available: (status === undefined || status === 1) && (stock === undefined || stock > 0),
  };
}

async function getRewards(session, { page = 1, pageSize = 8, categoryId = null } = {}) {
  const rs = await openRewardSession(session);
  const params = new URLSearchParams({ limit: String(pageSize), page: String(page) });
  if (categoryId) params.set('categoryId', String(categoryId));
  const [list, catBody] = await Promise.all([
    rewardRequest(rs.jwt, `/api/v3/rewards?${params}`),
    rewardRequest(rs.jwt, '/api/v3/reward-categories').catch(() => null),
  ]);
  const items = pickArray(list, 'rewards').map(normalizeReward).filter(Boolean);
  const total = pickNumber(list, 'totalRewards') ?? items.length;
  const categories = [];
  const seen = new Set();
  for (const raw of pickArray(catBody, 'rewardCategories')) {
    const id = pickNumber(raw, 'id');
    const name = (pickString(raw, 'name') || '').trim();
    if (id && name && !seen.has(id)) { seen.add(id); categories.push({ id, name }); }
  }
  return {
    points: rs.points, pointsLabel: pointsLabel(rs.points), tier: rs.tier,
    categories, items, page, pageSize, total,
    totalPages: Math.max(1, pickNumber(list, 'totalPage') ?? Math.ceil(total / pageSize)),
  };
}

async function readRewardDetail(jwt, id, points) {
  const body = await rewardRequest(jwt, `/api/v3/rewards/${id}`);
  const reward = asRecord(pick(body, 'reward') ?? body);
  const item = normalizeReward(reward);
  if (!item) throw new Error('Hadiah tidak ditemukan.');
  let reason = null;
  if (body.isInWaitingTime === true) reason = 'Kamu baru saja menukar poin. Coba lagi setelah 5 menit.';
  else if (!item.available) reason = 'Hadiah ini sedang tidak tersedia.';
  else if (points < item.points) reason = 'Poin kamu belum cukup untuk hadiah ini.';
  else if (body.isEligible === false) reason = 'Hadiah ini belum tersedia untuk akunmu.';
  return {
    ...item,
    description: stripHtml(pickString(reward, 'description') || '').slice(0, 1000),
    terms: stripHtml(pickString(reward, 'tnc') || '').slice(0, 1000),
    eligible: reason === null,
    reason,
    maxPerAccount: pickNumber(reward, 'maxPerAccount') ?? null,
  };
}

async function getRewardDetail(session, id) {
  const rs = await openRewardSession(session);
  const detail = await readRewardDetail(rs.jwt, id, rs.points);
  return { ...detail, pointsBalance: rs.points, tier: rs.tier };
}

async function redeemReward(session, id) {
  const rs = await openRewardSession(session);
  const detail = await readRewardDetail(rs.jwt, id, rs.points);
  if (!detail.eligible) throw new Error(detail.reason || 'Hadiah ini belum bisa ditukar.');
  const now = Date.now();
  const res = await fetchJson(`${HOSTS.rewardWeb}/api/v3/rewards/${id}/redemptions?quantity=1`, {
    method: 'POST',
    web: true,
    headers: { ...WEB_HEADERS, Authorization: `Bearer ${rs.jwt}`, 'Content-Type': 'application/json' },
    body: { externalId: String(now), externalDate: new Date(now).toISOString() },
  });
  const code = pick(res.json, 'code');
  if (!res.ok || (code !== undefined && String(code) !== '200')) {
    throw new Error(rewardMessage(res.json, 'Penukaran poin gagal. Coba lagi.'));
  }
  let remaining = null;
  try { remaining = (await pointSession(session)).points; }
  catch { remaining = Math.max(0, rs.points - detail.points); }
  const vouchers = [];
  const rows = [...pickArray(res.json, 'voucherDetails'), ...pickArray(res.json, 'vouchers'),
    ...pickArray(res.json, 'data', 'voucherDetails'), ...pickArray(res.json, 'data', 'vouchers')];
  for (const raw of rows) {
    const item = asRecord(raw);
    const vcode = pickString(item, 'code') || pickString(item, 'voucherCode') || pickString(item, 'serialNumber') || null;
    if (vcode) vouchers.push({ code: vcode, label: pickString(item, 'name') || 'Voucher' });
  }
  return {
    success: true,
    message: rewardMessage(res.json, 'Poin berhasil ditukar.'),
    pointsRemaining: remaining,
    pointsRemainingLabel: remaining === null ? null : pointsLabel(remaining),
    vouchers,
    raw: sanitizeRaw(res.json),
  };
}

/* ---------------- klaim poin harian ---------------- */

function normalizeDaily(root) {
  const days = pickArray(root, 'dailyCheckin').map((raw, index) => {
    const row = asRecord(raw);
    return {
      day: pickNumber(row, 'day') ?? index + 1,
      points: pickNumber(row, 'smartpoin') ?? 0,
      checked: Boolean(pickString(row, 'checkinDate')) || row.isConsecutive === true,
      current: false,
      rewardName: pickString(row, 'rewardName') || pickString(row, 'reward', 'name') || null,
    };
  });
  const next = days.find((d) => !d.checked) || null;
  if (next) next.current = true;
  const active = root.isActive !== false && root.isActive !== 0 && root.isActive !== '0';
  const claimedToday = root.isCheckin === true;
  return {
    canClaim: active && !claimedToday && next !== null,
    claimedToday, active,
    day: next ? next.day : null,
    nextPoints: next ? next.points : null,
    message: claimedToday
      ? pickString(root, 'alreadyCheckInLabel') || 'Kamu sudah check-in hari ini.'
      : pickString(root, 'description') || 'Belum check-in hari ini.',
    days,
  };
}

function dailyVariants(session, opts = {}) {
  const both = (token) => ({ Authorization: `Bearer ${token}`, sessionId: token, 'Accept-Language': LANG });
  const variants = [{ name: 'referensi', headers: both(session) }];
  if (opts.childSessionId && opts.childSessionId !== session) {
    variants.push({ name: 'child', headers: both(opts.childSessionId) });
  }
  variants.push(
    { name: 'bearer', headers: { Authorization: `Bearer ${session}`, 'Accept-Language': LANG } },
    { name: 'sessionid', headers: { sessionId: session, 'Accept-Language': LANG } },
    // Tanpa header perangkat MySmartfren: sp-web menolak header itu dari
    // egress datacenter, treasurehunt bisa sama.
    { name: 'web', web: true, headers: { ...WEB_HEADERS, ...both(session), 'Accept-Language': LANG } },
    { name: 'web-bearer', web: true, headers: { ...WEB_HEADERS, Authorization: `Bearer ${session}`, 'Accept-Language': LANG } },
  );
  if (opts.mdn) {
    const mdn = normalizeMdn(opts.mdn);
    variants.push({ name: 'mdn', query: `?mdn=${encodeURIComponent(mdn)}`, headers: { ...both(session), mdn } });
  }
  // Bentuk engine lain yang belum pernah dicoba live (semua varian di atas
  // ditolak 400 "salah format" dari VPS, padahal request referensi sudah
  // identik): Accept JSON eksplisit, skema Authorization Session seperti
  // Paggr, query flag seperti smartpoin/status?smartpoin-status, tanpa
  // Content-Type pada GET, dan token SmartPoin sebagai kredensial.
  const noCt = { ...deviceHeaders(), ...both(session), Accept: 'application/json' };
  delete noCt['Content-Type'];
  variants.push(
    { name: 'accept', headers: { ...both(session), Accept: 'application/json', 'Accept-Language': 'id-ID,id;q=0.9' } },
    { name: 'session', headers: { Authorization: `Session ${session}`, sessionId: session, 'Accept-Language': LANG } },
    { name: 'flag', query: '?check-in', headers: both(session) },
    { name: 'no-ct', web: true, headers: noCt },
    { name: 'poin', poinToken: true },
  );
  return variants;
}

async function dailyRequest(session, method, opts = {}, onlyVariant = null) {
  // Probe live: sesi palsu ditolak "Session is invalid or has expired",
  // sesi asli lolos validasi sesi lalu ditolak 400 "Request tidak valid
  // atau salah format". Jadi yang ditolak bentuk request/sesi per-nomor,
  // bukan tokennya. GET mencoba varian berurutan; POST klaim hanya memakai
  // varian yang lolos GET supaya tidak mengklaim berkali-kali.
  let variants = dailyVariants(session, opts);
  if (onlyVariant) variants = variants.filter((v) => v.name === onlyVariant);
  const bad = (v) => v !== undefined && v !== null && !OK_POINT_STATUSES.includes(String(v).toLowerCase());
  const tried = [];
  let lastError = null;
  for (const variant of variants) {
    tried.push(variant.name);
    let headers = variant.headers;
    if (variant.poinToken) {
      try {
        const point = await pointSession(session);
        headers = { Authorization: `Bearer ${point.token}`, sessionId: point.token, 'Accept-Language': LANG };
      } catch {
        continue;
      }
    }
    const res = await fetchJson(`${HOSTS.engine}/v3/treasurehunt/check-in${variant.query || ''}`, {
      method, headers, web: Boolean(variant.web),
    });
    const status = pick(res.json, 'status');
    const code = pick(res.json, 'code');
    if (res.ok && !bad(status) && !(method === 'POST' && bad(code))) {
      return { json: res.json, variant: variant.name };
    }
    const message = rewardMessage(res.json, 'Check-in harian gagal. Coba lagi.');
    const detail = `HTTP ${res.status}${code !== undefined && code !== null ? `, kode ${code}` : ''}; varian: ${tried.join(',')}`;
    lastError = new Error(`${message} (${detail})`);
    if (!/tidak valid|salah format|invalid|session|sesi/i.test(message) && res.status !== 400) break;
  }
  throw lastError;
}

async function getDailyCheckIn(session, opts = {}) {
  const { json, variant } = await dailyRequest(session, 'GET', opts, opts.onlyVariant || null);
  const payload = asRecord(pick(json, 'data') ?? json);
  return { ...normalizeDaily(asRecord(pick(payload, 'result') ?? payload)), variant };
}

async function claimDailyCheckIn(session, opts = {}) {
  const before = await getDailyCheckIn(session, opts);
  if (!before.canClaim) throw new Error(before.message);
  const { json } = await dailyRequest(session, 'POST', opts, before.variant);
  const daily = await getDailyCheckIn(session, { ...opts, onlyVariant: before.variant }).catch(() => {
    const days = before.days.map((d) => ({ ...d, checked: d.day === before.day ? true : d.checked, current: false }));
    const next = days.find((d) => !d.checked) || null;
    if (next) next.current = true;
    return {
      ...before, canClaim: false, claimedToday: true,
      day: next ? next.day : null, nextPoints: next ? next.points : null,
      message: 'Kamu sudah check-in hari ini.', days,
    };
  });
  const summary = await getPointSummary(session).catch(() => null);
  const msg = rewardMessage(json, '');
  return {
    success: true,
    message: msg && !/success|sukses/i.test(msg) ? msg
      : before.nextPoints !== null ? `Check-in berhasil. +${before.nextPoints} poin.` : 'Check-in berhasil.',
    pointsAwarded: before.nextPoints,
    pointsRemaining: summary ? summary.points : null,
    daily,
    raw: sanitizeRaw(json),
  };
}

/* ---------------- riwayat transaksi ---------------- */

function classifyHistory(item) {
  const text = `${item.title} ${item.type} ${item.subtitle}`.toLowerCase();
  if (/poin|point|tukar|redeem|reward|hadiah/.test(text)) return 'poin';
  if (/pulsa|top ?up|isi ulang|recharge/.test(text)) return 'pulsa';
  return 'paket';
}

function normalizeHistoryItem(raw) {
  const item = asRecord(raw);
  const title = pickString(item, 'title') || pickString(item, 'productName') ||
    pickString(item, 'packName') || pickString(item, 'transactionType') || 'Transaksi';
  const amount = pickNumber(item, 'amount') ?? pickNumber(item, 'price') ?? null;
  const statusRaw = ['status', 'transactionStatus', 'state', 'paymentStatus']
    .map((f) => pickString(item, f) || '').join(' ').toLowerCase();
  let status = 'unknown';
  if (/fail|gagal|batal|cancel|expire|kadaluarsa|tolak|reject|error/.test(statusRaw)) status = 'failed';
  else if (/pending|proses|wait|menunggu|unpaid/.test(statusRaw)) status = 'pending';
  else if (/success|sukses|berhasil|paid|lunas|complete|selesai/.test(statusRaw)) status = 'success';
  const validity = pickString(item, 'filterValidity') || '';
  const quota = pickString(item, 'totalBenefit') || '';
  const entry = {
    title,
    subtitle: pickString(item, 'subtitle') || [validity, quota].filter(Boolean).join(' - ') ||
      pickString(item, 'description') || '',
    date: pickString(item, 'date') || pickString(item, 'transactionDate') || pickString(item, 'createdAt') || null,
    amount,
    amountLabel: amount === null ? '' : formatRp(amount),
    status,
    type: pickString(item, 'transactionType') || pickString(item, 'type') || '',
  };
  entry.kind = classifyHistory(entry);
  return entry;
}

async function getHistory(session) {
  const res = await fetchJson(`${HOSTS.legacyRpc}?getTransactionHistoryRev`, {
    method: 'POST',
    body: { id: 1, jsonrpc: '2.0', method: 'getTransactionHistoryRev', params: rpcParams(session), requestType: 'history' },
  });
  if (!res.ok) throw new Error(upstreamMessage(res.json, 'Riwayat tidak bisa dimuat.'));
  const result = pick(res.json, 'result') ?? res.json;
  const data = pick(result, 'data') ?? result;
  const list = Array.isArray(data) ? data
    : pickArray(data, 'transactionHistory').length ? pickArray(data, 'transactionHistory')
    : pickArray(data, 'data');
  return list.map(normalizeHistoryItem).slice(0, 50);
}

module.exports = {
  setLang,
  formatRp,
  normalizeMdn,
  validateMdn,
  decodeJwtExp,
  normalizePackage,
  requestOtp,
  verifyOtp,
  refreshAuth,
  getAccount,
  getActivePlan,
  getCatalog,
  getPackageDetail,
  buyWithBalance,
  createQrisOrder,
  getPaymentStatus,
  sanitizeRaw,
  pointsLabel,
  normalizeReward,
  normalizeDaily,
  normalizeHistoryItem,
  classifyHistory,
  getPointSummary,
  getRewards,
  getRewardDetail,
  redeemReward,
  getDailyCheckIn,
  claimDailyCheckIn,
  getHistory,
};

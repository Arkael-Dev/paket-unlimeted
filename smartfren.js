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
  const headers = { ...deviceHeaders(), ...(spec.headers || {}) };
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
  if (!sessionId) {
    const children = pickArray(pick(data, 'result') ?? data, 'child');
    for (const childRaw of children) {
      const child = asRecord(childRaw);
      const childMdn = pickString(child, 'mdn');
      if (!childMdn || !mdn || normalizeMdn(childMdn) === normalizeMdn(mdn)) {
        sessionId = pickString(child, 'session_id');
        if (sessionId) break;
      }
    }
  }
  if (!sessionId) throw new Error('Server login tidak mengirim session.');
  return {
    mdn,
    email: pickString(result, 'email') || pickString(data, 'email') || null,
    refreshToken,
    sessionId,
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
  return { success: status === '1' || status === '00', message, status };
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
};

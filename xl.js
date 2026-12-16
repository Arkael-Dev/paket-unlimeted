'use strict';

/**
 * Modul XL. Alur login OTP SMS myXL ditulis ulang
 * dari referensi EnQuota (src/providers/xl.ts). Belum terbukti live;
 * login, profil/saldo, kuota, katalog, beli paket.
 * Sesi terenkripsi per Telegram ID di data/xl-sessions.enc.
 * Smartfren tidak disentuh.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const BASE_URL = 'https://api.myxl.xlaxiata.co.id';
const CIAM_BASE = 'https://gede.ciam.xlaxiata.co.id/realms/xl-ciam';
const XDATA_KEY = '5dccbf08920a5527b99e222789c34bb7';
const AX_API_SIG_KEY = '18b4d589826af50241177961590e6693';
const X_API_BASE_SECRET =
  'mU1Y4n1vBjf3M7tMnRkFU08mVyUJHed8B5En3EAniu1mXLixeuASmBmKnkyzVziOye7rG5nIekMdthensbQMcOJ6SLnrkGyfXALD7mrBC6vuWv6G01pmD3XlU5rT7Tzx';
const API_KEY = 'vT8tINqHaOxXbGE7eOWAhA==';
const CIAM_CLIENT_ID = '9fc97ed1-6a30-48d5-9516-60c53ce3a135';
const CIAM_CLIENT_SECRET = 'YDWmF4LJj9XIKwQnzy2e2lb0tJQb29o3';
const AX_DEVICE_ID = '92fb44c0804233eb4d9e29f838223a14';
const AX_FINGERPRINT =
  'YmQLy9ZiLLBFAEVcI4Dnw9+NJWZcdGoQyewxMF/9hbfk/8GbKBgtZxqdiiam8+m2lK31E/zJQ7kjuPXpB3EE8naYL0Q8+0WLhFV1WAPl9Eg=';
const APP_VERSION = '8.9.0';
const API_UA = 'myXL / 8.9.1(1204); com.android.vending; (samsung; SM-N935F; SDK 33; Android 13)';
const CIAM_UA = 'myXL / 8.6.0(1179); com.android.vending; (samsung; SM-N935F; SDK 33; Android 13)';

function normalizePhone(input) {
  let digits = String(input || '').replace(/\D/g, '');
  if (digits.startsWith('62')) digits = digits.slice(2);
  if (digits.startsWith('0')) digits = digits.slice(1);
  return { national: `0${digits}`, international: `62${digits}`, valid: /^8\d{8,12}$/.test(digits) };
}

function formatGmt7(date = new Date(), withoutColon = false, msDigits = 3) {
  const gmt7 = new Date(date.getTime() + (7 * 60 + date.getTimezoneOffset()) * 60000);
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  const ms = String(gmt7.getMilliseconds()).padStart(3, '0').substring(0, msDigits);
  const tz = withoutColon ? '+0700' : '+07:00';
  return `${gmt7.getFullYear()}-${pad(gmt7.getMonth() + 1)}-${pad(gmt7.getDate())}T${pad(gmt7.getHours())}:${pad(gmt7.getMinutes())}:${pad(gmt7.getSeconds())}.${ms}${tz}`;
}

function deriveIv(xtimeMs) {
  return crypto.createHash('sha256').update(String(xtimeMs)).digest('hex').substring(0, 16);
}

function encryptXdata(plaintext, xtimeMs) {
  const cipher = crypto.createCipheriv('aes-256-cbc', Buffer.from(XDATA_KEY, 'utf8'), Buffer.from(deriveIv(xtimeMs), 'utf8'));
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return encrypted.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decryptXdata(xdata, xtimeMs) {
  let b64 = String(xdata).replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4 !== 0) b64 += '=';
  const decipher = crypto.createDecipheriv('aes-256-cbc', Buffer.from(XDATA_KEY, 'utf8'), Buffer.from(deriveIv(xtimeMs), 'utf8'));
  return Buffer.concat([decipher.update(Buffer.from(b64, 'base64')), decipher.final()]).toString('utf8');
}

function makeXSignature(idToken, method, pathName, sigTimeSec) {
  const keyStr = `${X_API_BASE_SECRET};${idToken};${method};${pathName};${sigTimeSec}`;
  const msgStr = `${idToken};${sigTimeSec};`;
  return crypto.createHmac('sha512', Buffer.from(keyStr, 'utf8')).update(Buffer.from(msgStr, 'utf8')).digest('hex');
}

function makeAxApiSignature(tsForSign, contact, code) {
  const preimage = `${tsForSign}passwordSMS${contact}${code}openid`;
  return crypto.createHmac('sha256', Buffer.from(AX_API_SIG_KEY, 'ascii')).update(Buffer.from(preimage, 'utf8')).digest('base64');
}

function ciamBasicAuth() {
  return 'Basic ' + Buffer.from(`${CIAM_CLIENT_ID}:${CIAM_CLIENT_SECRET}`).toString('base64');
}

function ciamHeaders(extra = {}) {
  return {
    Authorization: ciamBasicAuth(),
    'Ax-Device-Id': AX_DEVICE_ID,
    'Ax-Fingerprint': AX_FINGERPRINT,
    'Ax-Request-Device': 'samsung',
    'Ax-Request-Device-Model': 'SM-N935F',
    'Ax-Request-Id': crypto.randomUUID(),
    'Ax-Substype': 'PREPAID',
    'User-Agent': CIAM_UA,
    ...extra,
  };
}

async function requestOtp(phone) {
  const norm = normalizePhone(phone);
  if (!norm.valid) throw new Error('Nomor tidak valid.');
  const url = `${CIAM_BASE}/auth/otp?contact=${norm.international}&contactType=SMS&alternateContact=false`;
  const res = await fetch(url, {
    headers: ciamHeaders({
      'Ax-Request-At': formatGmt7(new Date(), false, 2),
      'Content-Type': 'application/json',
    }),
    signal: AbortSignal.timeout(30000),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 200 && data.subscriber_id) {
    return { phone: norm.national, msisdn: norm.international, subscriberId: data.subscriber_id };
  }
  console.error(`[xl] tahap=minta otp http=${res.status} body=${JSON.stringify(data).slice(0, 300)}`);
  throw new Error(data.error_description || data.message || `Gagal mengirim OTP XL (HTTP ${res.status})`);
}

async function submitOtp(phone, code) {
  const norm = normalizePhone(phone);
  const otp = String(code || '').trim();
  if (!norm.valid || otp.length !== 6) throw new Error('Nomor dan kode OTP 6 digit wajib diisi.');
  const now = new Date();
  const signature = makeAxApiSignature(formatGmt7(now, true, 3), norm.international, otp);
  const res = await fetch(`${CIAM_BASE}/protocol/openid-connect/token`, {
    method: 'POST',
    headers: ciamHeaders({
      'Ax-Api-Signature': signature,
      'Ax-Request-At': formatGmt7(new Date(now.getTime() - 5 * 60000), true, 3),
      'Content-Type': 'application/x-www-form-urlencoded',
    }),
    body: new URLSearchParams({
      contactType: 'SMS',
      code: otp,
      grant_type: 'password',
      contact: norm.international,
      scope: 'openid',
    }).toString(),
    signal: AbortSignal.timeout(30000),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 200 && data.id_token) {
    return {
      phone: norm.national,
      msisdn: norm.international,
      idToken: data.id_token,
      accessToken: data.access_token || '',
      refreshToken: data.refresh_token || '',
      updatedAt: new Date().toISOString(),
    };
  }
  console.error(`[xl] tahap=validasi otp http=${res.status} body=${JSON.stringify(data).slice(0, 300)}`);
  throw new Error(data.error_description || data.error || 'Validasi OTP gagal.');
}

async function extendSession(session) {
  const b64 = Buffer.from(session.subscriberId || '', 'utf8').toString('base64');
  const res = await fetch(`${CIAM_BASE}/auth/extend-session?contact=${encodeURIComponent(b64)}&contactType=DEVICEID`, {
    headers: ciamHeaders({ 'Ax-Request-At': formatGmt7(new Date(), true, 3), 'Content-Type': 'application/json' }),
    signal: AbortSignal.timeout(30000),
  });
  const data = await res.json().catch(() => ({}));
  const code = data && data.data && data.data.exchange_code;
  if (!code) return null;
  const ts = formatGmt7(new Date(), true, 3);
  const sig = crypto.createHmac('sha256', Buffer.from(AX_API_SIG_KEY, 'ascii'))
    .update(Buffer.from(`${ts}passwordDEVICEID${b64}${code}openid`, 'utf8')).digest('base64');
  const res2 = await fetch(`${CIAM_BASE}/protocol/openid-connect/token`, {
    method: 'POST',
    headers: ciamHeaders({
      'Ax-Request-At': formatGmt7(new Date(Date.now() - 5 * 60000), true, 3),
      'Ax-Api-Signature': sig,
      'Content-Type': 'application/x-www-form-urlencoded',
    }),
    body: `contactType=DEVICEID&code=${code}&grant_type=password&contact=${encodeURIComponent(b64)}&scope=openid`,
    signal: AbortSignal.timeout(30000),
  });
  const data2 = await res2.json().catch(() => ({}));
  if (res2.status === 200 && data2.id_token) {
    return { ...session, idToken: data2.id_token, accessToken: data2.access_token || session.accessToken, refreshToken: data2.refresh_token || session.refreshToken, updatedAt: new Date().toISOString() };
  }
  console.error(`[xl] extend gagal http=${res2.status} body=${JSON.stringify(data2).slice(0, 300)}`);
  return null;
}

async function refreshSession(session) {
  if (!session.refreshToken) return null;
  const headers = {};
  for (const [k, v] of Object.entries(ciamHeaders())) headers[k.toLowerCase()] = v;
  headers['ax-request-at'] = formatGmt7(new Date(), true, 3);
  headers['content-type'] = 'application/x-www-form-urlencoded';
  const res = await fetch(`${CIAM_BASE}/protocol/openid-connect/token`, {
    method: 'POST',
    headers,
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: session.refreshToken }).toString(),
    signal: AbortSignal.timeout(30000),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 200 && data.id_token) {
    return { ...session, idToken: data.id_token, accessToken: data.access_token || session.accessToken, refreshToken: data.refresh_token || session.refreshToken, updatedAt: new Date().toISOString() };
  }
  console.error(`[xl] refresh gagal http=${res.status} body=${JSON.stringify(data).slice(0, 300)}`);
  if (data.error_description === 'Session not active' && session.subscriberId) {
    return extendSession(session);
  }
  return null;
}

async function apiRequest(session, pathName, body = {}, sessions, userId) {
  if (sessions && userId && session.updatedAt && Date.now() - Date.parse(session.updatedAt) > 300000) {
    const refreshed = await refreshSession(session);
    if (refreshed) { sessions.set(userId, refreshed); session = refreshed; }
  }
  const xtimeMs = Date.now();
  const sigTimeSec = Math.floor(xtimeMs / 1000);
  const res = await fetch(`${BASE_URL}/${pathName}`, {
    method: 'POST',
    headers: {
      host: 'api.myxl.xlaxiata.co.id',
      'Content-Type': 'application/json; charset=utf-8',
      'x-api-key': API_KEY,
      authorization: `Bearer ${session.idToken}`,
      'x-hv': 'v3',
      'x-signature': makeXSignature(session.idToken, 'POST', pathName, sigTimeSec),
      'x-signature-time': String(sigTimeSec),
      'x-request-id': crypto.randomUUID(),
      'x-request-at': formatGmt7(new Date(), false, 2),
      'x-version-app': APP_VERSION,
      'User-Agent': API_UA,
    },
    body: JSON.stringify({ xdata: encryptXdata(JSON.stringify(body), xtimeMs), xtime: xtimeMs }),
    signal: AbortSignal.timeout(30000),
  });
  const raw = await res.json().catch(() => null);
  if ((res.status === 401 || (raw && raw.code === '132')) && session.refreshToken && sessions && userId) {
    const refreshed = await refreshSession(session);
    if (refreshed) {
      sessions.set(userId, refreshed);
      return apiRequest(refreshed, pathName, body, null, null);
    }
  }
  if (raw && raw.xdata && raw.xtime) {
    try {
      return JSON.parse(decryptXdata(raw.xdata, Number(raw.xtime)));
    } catch {
      return raw;
    }
  }
  if (!res.ok) {
    console.error(`[xl] tahap=api ${pathName} http=${res.status} body=${JSON.stringify(raw).slice(0, 300)}`);
  }
  return raw;
}

async function getProfile(session, sessions, userId) {
  const [profRes, balRes] = await Promise.all([
    apiRequest(session, 'api/v8/profile', {
      access_token: session.accessToken,
      app_version: APP_VERSION,
      is_enterprise: false,
      lang: 'en',
    }, sessions, userId),
    apiRequest(session, 'api/v8/packages/balance-and-credit', {
      is_enterprise: false,
      lang: 'en',
      access_token: session.accessToken,
    }, sessions, userId),
  ]);
  const prof = (profRes && profRes.data) || profRes || {};
  const bal = (balRes && balRes.data && balRes.data.balance) || (balRes && balRes.data) || {};
  return {
    name: prof.name || (prof.profile && prof.profile.name) || '',
    balance: Number(bal.remaining ?? bal.balance ?? 0),
    activeUntil: bal.expired_at ? new Date(bal.expired_at * 1000).toISOString().slice(0, 10) : (bal.expired_date || ''),
    raw: { profRes, balRes },
  };
}

async function getQuota(session, sessions, userId) {
  const res = await apiRequest(session, 'api/v8/packages/quota-details', {
    is_enterprise: false,
    lang: 'en',
  }, sessions, userId);
  console.error(`[xl] quota res=${JSON.stringify(res).slice(0, 600)}`);
  const quotas = (res && res.data && res.data.quotas) || [];
  const items = [];
  for (const q of quotas) {
    const benefits = q.benefits || [];
    if (!benefits.length) items.push({ name: q.name || q.group_name || 'Kuota XL', remaining: '0 MB', validUntil: q.expired_date || '' });
    for (const b of benefits) {
      const rem = Number(b.remaining || 0);
      const total = Number(b.total || 0);
      const fmt = (n) => n >= 1024 * 1024 * 1024 ? `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB` : n >= 1024 * 1024 ? `${(n / (1024 * 1024)).toFixed(0)} MB` : `${n} B`;
      items.push({ name: `${q.name || q.group_name || 'Paket XL'} - ${b.name || 'Kuota'}`, remaining: total ? `${fmt(rem)} / ${fmt(total)}` : fmt(rem), validUntil: q.expired_date || '' });
    }
  }
  return { items, raw: res };
}

async function getSegments(session, sessions, userId) {
  const res = await apiRequest(session, 'api/v8/configs/store/segments', {
    is_enterprise: false,
    lang: 'en',
  }, sessions, userId);
  console.error(`[xl] segments raw=${JSON.stringify(res)}`);
  const segments = (res && res.data && res.data.store_segments) || [];
  return { segments: Array.isArray(segments) ? segments : [], raw: res };
}

async function searchPackages(session, keyword, sessions, userId) {
  const res = await apiRequest(session, 'api/v9/xl-stores/options/search', {
    is_enterprise: false,
    filters: [
      { unit: 'THOUSAND', id: 'FIL_SEL_P', type: 'PRICE', items: [] },
      { unit: 'GB', id: 'FIL_SEL_MQ', type: 'DATA_TYPE', items: [] },
      { unit: 'PACKAGE_NAME', id: 'FIL_PKG_N', type: 'PACKAGE_NAME', items: [{ id: '', label: '' }] },
      { unit: 'DAY', id: 'FIL_SEL_V', type: 'VALIDITY', items: [] },
    ],
    substype: 'PREPAID',
    text_search: keyword && keyword.trim() ? keyword.trim() : 'Internet',
    lang: 'en',
  }, sessions, userId);
  console.error(`[xl] search res=${JSON.stringify(res).slice(0, 600)}`);
  const data = (res && res.data) || {};
  const list = [...(data.results || []), ...(data.results_price_only || [])];
  const packages = [];
  const seen = new Set();
  for (const item of list) {
    const id = item.package_option_code || item.id;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    packages.push({
      id: String(id),
      name: item.title || item.name || item.package_name || 'Paket XL',
      price: Number(item.discounted_price || item.original_price || item.price || 0),
      quota: item.quota || item.total_quota || item.benefit || '',
      validity: item.validity || (item.validity_days ? `${item.validity_days} Hari` : ''),
    });
  }
  return { packages, raw: res };
}

async function packageDetail(session, packageId, sessions, userId) {
  const res = await apiRequest(session, 'api/v8/xl-stores/options/detail', {
    package_option_code: packageId,
    is_enterprise: false,
    is_transaction_routine: false,
    migration_type: 'NONE',
    family_role_hub: '',
    is_autobuy: false,
    is_shareable: false,
    is_migration: false,
    lang: 'en',
    is_upsell_pdp: false,
    package_family_code: '',
    package_variant_code: '',
  }, sessions, userId);
  console.error(`[xl] packageDetail res=${JSON.stringify(res).slice(0, 600)}`);
  const data = (res && res.data) || {};
  const opt = data.package_option || {};
  const fam = data.package_family || {};
  const variant = data.package_detail_variant || {};
  const benefits = (data.package_option && data.package_option.benefits) || data.benefits || [];
  return {
    id: opt.package_option_code || packageId,
    name: [fam.name, variant.name, opt.name].filter(Boolean).join(' - ') || 'Paket XL',
    price: Number(opt.price || 0),
    validity: opt.validity || '',
    benefits: Array.isArray(benefits) ? benefits.map((b) => b.name || b.title || b.description || '').filter(Boolean) : [],
    tnc: data.tnc || opt.tnc || '',
    description: opt.description || data.description || '',
    tokenConfirmation: data.token_confirmation || '',
    raw: res,
  };
}

/* ---------------- sesi terenkripsi ---------------- */

function createXlSessionsStore(options = {}) {
  const file = options.file || path.join(__dirname, 'data', 'xl-sessions.enc');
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
      const decipher = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(parsed.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(parsed.tag, 'base64'));
      const plaintext = Buffer.concat([decipher.update(Buffer.from(parsed.data, 'base64')), decipher.final()]);
      const obj = JSON.parse(plaintext.toString('utf8'));
      return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
    } catch {
      return {};
    }
  }
  function saveAll(map) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
    const data = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(map), 'utf8')), cipher.final()]);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: data.toString('base64'),
    }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  return {
    get(userId) {
      return loadAll()[String(userId)] || null;
    },
    set(userId, session) {
      const map = loadAll();
      map[String(userId)] = session;
      saveAll(map);
    },
    delete(userId) {
      const map = loadAll();
      delete map[String(userId)];
      saveAll(map);
    },
  };
}

function encryptedField() {
  const ivHex = crypto.randomBytes(8).toString('hex');
  const cipher = crypto.createCipheriv('aes-128-cbc', Buffer.from('5dccbf08920a5527', 'ascii'), Buffer.from(ivHex, 'ascii'));
  const ct = Buffer.concat([cipher.update(Buffer.alloc(0)), cipher.final()]);
  return ct.toString('base64').replace(/\+/g, '-').replace(/\//g, '_') + ivHex;
}

async function settleBalance(session, detail, sessions, userId, method = 'BALANCE') {
  await apiRequest(session, 'misc/api/v8/utility/intercept-page', { is_enterprise: false, lang: 'en', package_option_code: detail.id }, sessions, userId).catch(() => null);
  const pm = await apiRequest(session, 'payments/api/v8/payment-methods-option', { payment_type: 'PURCHASE', is_enterprise: false, payment_target: detail.id, lang: 'en', is_referral: false, token_confirmation: detail.tokenConfirmation }, sessions, userId);
  if (!pm || pm.status !== 'SUCCESS') throw new Error((pm && pm.message) || 'Gagal ambil metode pembayaran.');
  const tokenPayment = pm.data.token_payment;
  const ts = Number(pm.data.timestamp);
  const items = [{ item_code: detail.id, product_type: '', item_price: detail.price, item_name: detail.name, tax: 0, token_confirmation: detail.tokenConfirmation }];
  const payload = method === 'BALANCE' ? { total_discount: 0, is_enterprise: false, payment_token: '', token_payment: tokenPayment, activated_autobuy_code: '', cc_payment_type: '', is_myxl_wallet: false, pin: '', ewallet_promo_id: '', members: [], total_fee: 0, fingerprint: '', autobuy_threshold_setting: { label: '', type: '', value: 0 }, is_use_point: false, lang: 'en', payment_method: method, timestamp: ts, points_gained: 0, can_trigger_rating: false, akrab_members: [], akrab_parent_alias: '', referral_unique_code: '', coupon: '', payment_for: 'BUY_PACKAGE', with_upsell: false, topup_number: '', stage_token: '', authentication_id: '', encrypted_payment_token: encryptedField(), token: '', token_confirmation: '', access_token: session.accessToken, wallet_number: '', encrypted_authentication_id: encryptedField(), additional_data: { original_price: detail.price, is_spend_limit_temporary: false, migration_type: '', akrab_m2m_group_id: 'false', spend_limit_amount: 0, is_spend_limit: false, mission_id: '', tax: 0, quota_bonus: 0, cashtag: '', is_family_plan: false, combo_details: [], is_switch_plan: false, discount_recurring: 0, is_akrab_m2m: false, balance_type: 'PREPAID_BALANCE', has_bonus: false, discount_promo: 0 }, total_amount: detail.price, is_using_autobuy: false, items } : { akrab: { akrab_members: [], akrab_parent_alias: '', members: [] }, can_trigger_rating: false, total_discount: 0, coupon: '', payment_for: 'BUY_PACKAGE', topup_number: '', stage_token: '', is_enterprise: false, autobuy: { is_using_autobuy: false, activated_autobuy_code: '', autobuy_threshold_setting: { label: '', type: '', value: 0 } }, access_token: session.accessToken, is_myxl_wallet: false, wallet_number: '', additional_data: method === 'QRIS' ? { original_price: detail.price, is_spend_limit_temporary: false, migration_type: '', spend_limit_amount: 0, is_spend_limit: false, tax: 0, benefit_type: '', quota_bonus: 0, cashtag: '', is_family_plan: false, combo_details: [], is_switch_plan: false, discount_recurring: 0, has_bonus: false, discount_promo: 0 } : {}, total_amount: detail.price, total_fee: 0, is_use_point: false, lang: 'en', items, verification_token: tokenPayment, payment_method: method, timestamp: ts };
  const pathName = method === 'QRIS' ? 'payments/api/v8/settlement-multipayment/qris' : method === 'BALANCE' ? 'payments/api/v8/settlement-multipayment' : 'payments/api/v8/settlement-multipayment/ewallet';
  const key = `${X_API_BASE_SECRET};${ts}#ae-hei_9Tee6he+Ik3Gais5=;POST;${pathName};${ts}`;
  const msg = `${session.accessToken};${tokenPayment};${ts};BUY_PACKAGE;${method};${detail.id};`;
  const sig = crypto.createHmac('sha512', Buffer.from(key, 'utf8')).update(Buffer.from(msg, 'utf8')).digest('hex');
  const xtimeMs = Date.now();
  const res = await fetch(`${BASE_URL}/${pathName}`, { method: 'POST', headers: { host: 'api.myxl.xlaxiata.co.id', 'Content-Type': 'application/json; charset=utf-8', 'x-api-key': API_KEY, authorization: `Bearer ${session.idToken}`, 'x-hv': 'v3', 'x-signature': sig, 'x-signature-time': String(Math.floor(xtimeMs / 1000)), 'x-request-id': crypto.randomUUID(), 'x-request-at': formatGmt7(new Date(), false, 2), 'x-version-app': APP_VERSION, 'User-Agent': API_UA }, body: JSON.stringify({ xdata: encryptXdata(JSON.stringify(payload), xtimeMs), xtime: xtimeMs }), signal: AbortSignal.timeout(30000) });
  const raw = await res.json().catch(() => null);
  if (raw && raw.xdata && raw.xtime) { try { return JSON.parse(decryptXdata(raw.xdata, Number(raw.xtime))); } catch { return raw; } }
  return raw;
}

/* ---------------- handler bot (owner saja) ---------------- */

function createXlHandler(deps) {
  const { ownerId, sendMessage, answerCallback, sessions, formatRp } = deps;
  const states = new Map();
  const fmtRp = typeof formatRp === 'function'
    ? formatRp
    : (n) => `Rp${Number(n || 0).toLocaleString('id-ID')}`;

  function isOwner(userId) {
    return String(userId) === String(ownerId);
  }
  function stateFor(userId) {
    if (!states.has(String(userId))) states.set(String(userId), {});
    return states.get(String(userId));
  }
  function reset(userId) {
    states.delete(String(userId));
  }

  async function showMenu(ctx) {
    const session = sessions.get(ctx.userId);
    const lines = ['XL'];
    if (session) {
      lines.push(`Sudah login: ${session.phone}`);
    } else {
      lines.push('Belum login. Tekan Login XL, OTP dikirim lewat SMS.');
    }
    lines.push('', 'Login nomor XL kamu untuk beli paket.');
    const rows = [];
    if (!session) rows.push([{ text: 'Login XL', callback_data: 'xl:login' }]);
    if (session) {
      rows.push([{ text: 'Profil & Pulsa', callback_data: 'xl:profile' }]);
      rows.push([{ text: 'Kuota Saya', callback_data: 'xl:quota' }]);
      rows.push([{ text: 'Katalog Paket XL', callback_data: 'xl:catalog' }]);
      rows.push([{ text: 'Semua Paket XL', callback_data: 'xl:store' }]);
      rows.push([{ text: 'Poin & Tier', callback_data: 'xl:tier' }]);
      rows.push([{ text: 'Riwayat Transaksi', callback_data: 'xl:history' }]);
      rows.push([{ text: 'Family List', callback_data: 'xl:family' }]);
      rows.push([{ text: 'Paket HOT', callback_data: 'xl:hot' }]);
      rows.push([{ text: 'Paket Unlimited', callback_data: 'xl:unlimited' }]);
      rows.push([{ text: 'Bookmark Saya', callback_data: 'xl:bookmark' }]);
      rows.push([{ text: 'Keluar Login XL', callback_data: 'xl:logout' }]);
    }
    rows.push([{ text: 'Menu Utama', callback_data: 'menu' }]);
    await sendMessage(ctx.chatId, lines.join('\n'), { reply_markup: { inline_keyboard: rows } });
  }

  async function showCatalog(ctx) {
    const session = sessions.get(ctx.userId);
    if (!session) {
      await showMenu(ctx);
      return;
    }
    try {
      const { segments, raw } = await getSegments(session, sessions, ctx.userId);
      const packages = [];
      const lines = ['Katalog Paket XL', 'Tekan paket untuk lihat detail. Pembelian belum dibuka.'];
      for (const seg of segments) {
        const banners = Array.isArray(seg.banners) ? seg.banners : [];
        if (!banners.length) continue;
        lines.push('', seg.title || 'Paket');
        for (const banner of banners) {
          if (!banner.action_param) continue;
          const pkg = {
            id: String(banner.action_param),
            name: banner.title || 'Paket XL',
            price: Number(banner.discounted_price || banner.price || 0),
            quota: '',
            validity: '',
          };
          packages.push(pkg);
          lines.push(`${packages.length}. ${pkg.name}${pkg.price ? ` - ${fmtRp(pkg.price)}` : ''}`);
          if (packages.length >= 30) break;
        }
        if (packages.length >= 30) break;
      }
      if (!packages.length) {
        console.error(`[xl] segments kosong res=${JSON.stringify(raw).slice(0, 400)}`);
        await sendMessage(ctx.chatId, 'Katalog XL kosong dari server. Coba lagi nanti.');
        await showMenu(ctx);
        return;
      }
      const st = stateFor(ctx.userId);
      st.catalog = packages;
      const rows = packages.slice(0, 15).map((pkg, i) => [
        { text: `${i + 1}. ${pkg.name.slice(0, 40)}${pkg.price ? ` - ${fmtRp(pkg.price)}` : ''}`, callback_data: `xl:pkg:${i}` },
      ]);
      rows.push([{ text: 'Menu XL', callback_data: 'xl:menu' }]);
      await sendMessage(ctx.chatId, lines.join('\n').slice(0, 3900), { reply_markup: { inline_keyboard: rows } });
    } catch (err) {
      await sendMessage(ctx.chatId, `Gagal ambil katalog: ${err.message}`);
      await showMenu(ctx);
    }
  }

  async function handleMessage(msg) {
    if (!msg || !msg.from || !msg.chat) return false;
    if (msg.chat.type && msg.chat.type !== 'private') return false;
    const text = (msg.text || '').trim();
    if (!text || text.startsWith('/')) return false;
    const st = stateFor(msg.from.id);
    const ctx = { chatId: msg.chat.id, userId: msg.from.id };
    if (st.step === 'xl_await_number') {
      const norm = normalizePhone(text);
      if (!norm.valid) {
        await sendMessage(ctx.chatId, 'Nomor tidak valid. Kirim nomor XL yang benar, atau ketik /batal.');
        return true;
      }
      st.pendingPhone = norm.national;
      st.step = null;
      await sendMessage(ctx.chatId, `Mengirim OTP ke ${norm.national}...`);
      try {
        await requestOtp(norm.national);
        st.step = 'xl_await_otp';
        st.otpAttempts = 0;
        await sendMessage(ctx.chatId, 'OTP terkirim lewat SMS. Kirim kode OTP 6 digit ke sini. Jangan kirim ke grup atau chat lain.');
      } catch (err) {
        await sendMessage(ctx.chatId, `Gagal kirim OTP: ${err.message}`);
        await showMenu(ctx);
      }
      return true;
    }
    if (st.step === 'xl_await_search') {
      st.step = null;
      await showCatalog(ctx, text);
      return true;
    }
    if (st.step === 'xl_await_otp') {
      const code = text.replace(/\D/g, '');
      if (code.length !== 6) {
        await sendMessage(ctx.chatId, 'Kode OTP harus 6 digit. Kirim ulang, atau ketik /batal.');
        return true;
      }
      try {
        const session = await submitOtp(st.pendingPhone, code);
        sessions.set(ctx.userId, session);
        st.step = null;
        st.pendingPhone = null;
        await sendMessage(ctx.chatId, `Login XL berhasil: ${session.phone}`);
        await showMenu(ctx);
      } catch (err) {
        st.otpAttempts = (st.otpAttempts || 0) + 1;
        if (st.otpAttempts >= 3) {
          st.step = null;
          await sendMessage(ctx.chatId, `Login gagal: ${err.message}\nCoba lagi dari menu Login XL untuk OTP baru.`);
          await showMenu(ctx);
        } else {
          await sendMessage(ctx.chatId, `Login gagal: ${err.message}\nKirim OTP yang benar, atau ketik /batal.`);
        }
      }
      return true;
    }
    return false;
  }

  async function handleCallback(cb) {
    if (!cb || !cb.from) return false;
    const data = cb.data || '';
    if (!data.startsWith('xl:')) return false;
    const ctx = { chatId: cb.message && cb.message.chat ? cb.message.chat.id : cb.from.id, userId: cb.from.id };
    if (typeof answerCallback === 'function') await answerCallback(cb.id).catch(() => {});
    const st = stateFor(cb.from.id);
    if (data === 'xl:menu') {
      await showMenu(ctx);
    } else if (data === 'xl:login') {
      st.step = 'xl_await_number';
      await sendMessage(ctx.chatId, 'Kirim nomor XL kamu (contoh: 087731992088). Ketik /batal untuk membatalkan.');
    } else if (data === 'xl:profile') {
      const session = sessions.get(ctx.userId);
      if (!session) {
        await showMenu(ctx);
        return true;
      }
      try {
        const profile = await getProfile(session, sessions, ctx.userId);
        const lines = [`Nomor: ${session.phone}`];
        if (profile.name) lines.push(`Nama: ${profile.name}`);
        lines.push(`Pulsa: ${fmtRp(profile.balance)}`);
        if (profile.activeUntil) lines.push(`Masa aktif: ${profile.activeUntil}`);
        await sendMessage(ctx.chatId, lines.join('\n'));
      } catch (err) {
        await sendMessage(ctx.chatId, `Gagal ambil profil: ${err.message}`);
      }
      await showMenu(ctx);
    } else if (data === 'xl:quota') {
      const session = sessions.get(ctx.userId);
      if (!session) {
        await showMenu(ctx);
        return true;
      }
      try {
        const quota = await getQuota(session, sessions, ctx.userId);
        const lines = quota.items.length
          ? quota.items.map((i) => `${i.name}: ${i.remaining}${i.validUntil ? ` (s/d ${i.validUntil})` : ''}`)
          : ['Tidak ada kuota aktif terbaca.'];
        await sendMessage(ctx.chatId, lines.join('\n'));
      } catch (err) {
        await sendMessage(ctx.chatId, `Gagal ambil kuota: ${err.message}`);
      }
      await showMenu(ctx);
    } else if (data === 'xl:store' || data === 'xl:tier' || data === 'xl:history') {
      const session = sessions.get(ctx.userId);
      if (!session) { await showMenu(ctx); return true; }
      try {
        if (data === 'xl:store') {
          const res = await apiRequest(session, 'api/v9/xl-stores/options/search', { is_enterprise: false, filters: [{ unit: 'THOUSAND', id: 'FIL_SEL_P', type: 'PRICE', items: [] }, { unit: 'GB', id: 'FIL_SEL_MQ', type: 'DATA_TYPE', items: [] }, { unit: 'PACKAGE_NAME', id: 'FIL_PKG_N', type: 'PACKAGE_NAME', items: [{ id: '', label: '' }] }, { unit: 'DAY', id: 'FIL_SEL_V', type: 'VALIDITY', items: [] }], substype: 'PREPAID', text_search: 'Internet', lang: 'en' }, sessions, ctx.userId);
          console.error(`[xl] store res=${JSON.stringify(res).slice(0, 500)}`);
          const items = (res && res.data && (res.data.results_price_only || res.data.results || [])) || [];
          const lines = items.length ? items.slice(0, 20).map((i, n) => `${n + 1}. ${i.title || i.name || 'Paket'}${(i.discounted_price || i.price) ? ` - ${fmtRp(i.discounted_price || i.price)}` : ''}`) : ['Semua Paket kosong dari server, log dicatat.'];
          await sendMessage(ctx.chatId, lines.join('\n'));
        } else if (data === 'xl:tier') {
          const res = await apiRequest(session, 'gamification/api/v8/loyalties/tiering/info', { is_enterprise: false, lang: 'en' }, sessions, ctx.userId);
          console.error(`[xl] tier res=${JSON.stringify(res).slice(0, 500)}`);
          const d = (res && res.data) || {};
          await sendMessage(ctx.chatId, `Poin: ${d.current_point ?? '-'}\nTier: ${d.tier ?? '-'}\nPengeluaran: ${fmtRp(d.current_spending || 0)}`);
        } else {
          const res = await apiRequest(session, 'payments/api/v8/transaction-history', { is_enterprise: false, lang: 'en' }, sessions, ctx.userId);
          console.error(`[xl] history res=${JSON.stringify(res).slice(0, 500)}`);
          const items = (res && res.data && (res.data.list || res.data.transactions || res.data.history)) || [];
          const lines = items.length ? items.slice(0, 10).map((i) => `${i.date || i.created_at || ''} ${i.name || i.title || ''} ${i.amount ? fmtRp(i.amount) : ''}`) : ['Belum ada riwayat transaksi terbaca.'];
          await sendMessage(ctx.chatId, lines.join('\n'));
        }
      } catch (err) { await sendMessage(ctx.chatId, `Gagal: ${err.message}`); }
      await showMenu(ctx);
    } else if (data === 'xl:unlimited') {
      const session = sessions.get(ctx.userId);
      if (!session) { await showMenu(ctx); return true; }
      try {
        const res = await apiRequest(session, 'api/v9/xl-stores/options/search', { is_enterprise: false, filters: [{ unit: 'THOUSAND', id: 'FIL_SEL_P', type: 'PRICE', items: [] }, { unit: 'GB', id: 'FIL_SEL_MQ', type: 'DATA_TYPE', items: [] }, { unit: 'PACKAGE_NAME', id: 'FIL_PKG_N', type: 'PACKAGE_NAME', items: [{ id: '', label: '' }] }, { unit: 'DAY', id: 'FIL_SEL_V', type: 'VALIDITY', items: [] }], substype: 'PREPAID', text_search: 'Unlimited', lang: 'en' }, sessions, ctx.userId);
        const all = (res && res.data && (res.data.results_price_only || [])) || [];
        const items = all.filter((i) => /unlimited/i.test(`${i.title} ${i.family_name}`) && !/call|nelpon|voice/i.test(i.title));
        console.error(`[xl] unlimited jumlah=${items.length} dari=${all.length}`);
        st.catalog = items.map((i) => ({ id: String(i.package_option_code || ''), name: i.title || 'Paket XL', price: Number(i.discounted_price || i.price || 0), quota: '', validity: i.validity || '' }));
        const rows = st.catalog.slice(0, 15).map((pkg, i) => [{ text: `${i + 1}. ${pkg.name.slice(0, 40)} - ${fmtRp(pkg.price)}`, callback_data: `xl:pkg:${i}` }]);
        rows.push([{ text: 'Menu XL', callback_data: 'xl:menu' }]);
        await sendMessage(ctx.chatId, (items.length ? items.slice(0, 15).map((i, n) => `${n + 1}. ${i.title} - ${fmtRp(i.discounted_price || i.price)}`).join('\n') : 'Paket Unlimited kosong dari server.') + '\n\nDari Paket HOT fork: Unlimited Turbo, Pros Champion 20GB + Unlimited, Shopeefood 12GB + Unlimited. Buka menu Paket HOT.', { reply_markup: { inline_keyboard: rows } });
      } catch (err) { await sendMessage(ctx.chatId, `Gagal: ${err.message}`); await showMenu(ctx); }
    } else if (data === 'xl:family' || data === 'xl:hot' || data === 'xl:bookmark') {
      const session = sessions.get(ctx.userId);
      if (!session) { await showMenu(ctx); return true; }
      try {
        if (data === 'xl:family') {
          const res = await apiRequest(session, 'api/v9/xl-stores/options/search', { is_enterprise: false, filters: [{ unit: 'THOUSAND', id: 'FIL_SEL_P', type: 'PRICE', items: [] }, { unit: 'GB', id: 'FIL_SEL_MQ', type: 'DATA_TYPE', items: [] }, { unit: 'PACKAGE_NAME', id: 'FIL_PKG_N', type: 'PACKAGE_NAME', items: [{ id: '', label: '' }] }, { unit: 'DAY', id: 'FIL_SEL_V', type: 'VALIDITY', items: [] }], substype: 'PREPAID', text_search: 'Internet', lang: 'en' }, sessions, ctx.userId);
          const items = (res && res.data && (res.data.results_price_only || [])) || [];
          const fams = [...new Set(items.map((i) => i.family_name).filter(Boolean))];
          console.error(`[xl] family dari store jumlah=${fams.length}`);
          st.familyItems = items;
          st.families = fams;
          const rows = fams.slice(0, 15).map((f, i) => [{ text: `${i + 1}. ${f}`, callback_data: `xl:fam:${i}` }]);
          rows.push([{ text: 'Menu XL', callback_data: 'xl:menu' }]);
          await sendMessage(ctx.chatId, fams.length ? fams.map((f, i) => `${i + 1}. ${f}`).join('\n') : 'Family List kosong dari server.', { reply_markup: { inline_keyboard: rows } });
        } else if (data === 'xl:hot') {
          const hot = JSON.parse(fs.readFileSync(path.join(__dirname, 'xl-hot.json'), 'utf8'));
          const items = [...(hot.hot || []), ...(hot.bundles || [])];
          st.hotItems = items;
          const rows = items.slice(0, 15).map((h, i) => [{ text: `${i + 1}. ${(h.family_name || h.name || 'HOT').slice(0, 40)}`, callback_data: `xl:hotpkg:${i}` }]);
          rows.push([{ text: 'Menu XL', callback_data: 'xl:menu' }]);
          await sendMessage(ctx.chatId, items.length ? items.map((h, i) => `${i + 1}. ${h.family_name || h.name || 'HOT'} - ${h.option_name || h.detail || ''}`).join('\n') : 'Paket HOT kosong.', { reply_markup: { inline_keyboard: rows } });
        } else {
          const file = path.join(__dirname, 'data', `xl-bookmark-${ctx.userId}.json`);
          const items = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
          await sendMessage(ctx.chatId, items.length ? items.map((b, i) => `${i + 1}. ${b.name}`).join('\n') : 'Bookmark kosong. Buka katalog, tekan paket, simpan dari detail.');
        }
      } catch (err) { await sendMessage(ctx.chatId, `Gagal: ${err.message}`); }
      await showMenu(ctx);
    } else if (data === 'xl:catalog') {
      await showCatalog(ctx);
    } else if (data.startsWith('xl:pkg:')) {
      const session = sessions.get(ctx.userId);
      const pkg = st.catalog && st.catalog[Number(data.slice('xl:pkg:'.length))];
      if (!session || !pkg) {
        await sendMessage(ctx.chatId, 'Paket tidak ketemu. Buka katalog lagi.');
        await showMenu(ctx);
        return true;
      }
      try {
        const detail = await packageDetail(session, pkg.id, sessions, ctx.userId);
        st.lastDetail = detail;
        const lines = [
          detail.name,
          `Harga: ${fmtRp(detail.price || pkg.price)}`,
        ];
        if (pkg.quota) lines.push(`Kuota: ${pkg.quota}`);
        if (detail.validity || pkg.validity) lines.push(`Masa aktif: ${detail.validity || pkg.validity}`);
        if (detail.benefits && detail.benefits.length) lines.push('', 'Benefits:', ...detail.benefits.slice(0, 10).map((b) => `- ${b}`));
        if (detail.description) lines.push('', String(detail.description).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 800));
        lines.push('', 'Pembelian belum dibuka, ini baru detail paket.');
        await sendMessage(ctx.chatId, lines.join('\n'), {
          reply_markup: {
            inline_keyboard: [
              [{ text: 'Beli Potong Pulsa', callback_data: `xl:buy:${data.slice('xl:pkg:'.length)}` }],
              [{ text: 'Beli QRIS', callback_data: `xl:buyqris:${data.slice('xl:pkg:'.length)}` }],
              [{ text: 'Beli E-Wallet', callback_data: `xl:buyewallet:${data.slice('xl:pkg:'.length)}` }],
              [{ text: 'Tukar Poin/Voucher', callback_data: `xl:buyredeem:${data.slice('xl:pkg:'.length)}` }],
              [{ text: 'Simpan Bookmark', callback_data: `xl:savebm:${data.slice('xl:pkg:'.length)}` }],
              [{ text: 'Katalog Paket XL', callback_data: 'xl:catalog' }],
              [{ text: 'Menu XL', callback_data: 'xl:menu' }],
            ],
          },
        });
      } catch (err) {
        await sendMessage(ctx.chatId, `Gagal ambil detail paket: ${err.message}`);
        await showMenu(ctx);
      }
    } else if (data.startsWith('xl:fam:')) {
      const fam = st.families && st.families[Number(data.slice('xl:fam:'.length))];
      const items = (st.familyItems || []).filter((i) => i.family_name === fam);
      if (!fam || !items.length) { await sendMessage(ctx.chatId, 'Family tidak ketemu. Buka Family List lagi.'); await showMenu(ctx); return true; }
      st.catalog = items.map((i) => ({ id: String(i.package_option_code || ''), name: i.title || 'Paket XL', price: Number(i.discounted_price || i.price || 0), quota: '', validity: i.validity || '' }));
      const rows = st.catalog.slice(0, 15).map((pkg, i) => [{ text: `${i + 1}. ${pkg.name.slice(0, 40)} - ${fmtRp(pkg.price)}`, callback_data: `xl:pkg:${i}` }]);
      rows.push([{ text: 'Family List', callback_data: 'xl:family' }]);
      await sendMessage(ctx.chatId, `${fam}\nTekan paket untuk detail.`, { reply_markup: { inline_keyboard: rows } });
    } else if (data.startsWith('xl:buy:')) {
      const session = sessions.get(ctx.userId);
      const pkg = st.catalog && st.catalog[Number(data.slice('xl:buy:'.length))];
      if (!session || !pkg) { await sendMessage(ctx.chatId, 'Paket tidak ketemu. Buka katalog lagi.'); await showMenu(ctx); return true; }
      await sendMessage(ctx.chatId, `Beli ${pkg.name} seharga ${fmtRp(pkg.price)} potong pulsa?`, { reply_markup: { inline_keyboard: [[{ text: 'Ya, Beli', callback_data: `xl:buyok:${data.slice('xl:buy:'.length)}` }], [{ text: 'Batal', callback_data: 'xl:menu' }]] } });
    } else if (data.startsWith('xl:buyok:')) {
      const session = sessions.get(ctx.userId);
      const pkg = st.catalog && st.catalog[Number(data.slice('xl:buyok:'.length))];
      if (!session || !pkg) { await sendMessage(ctx.chatId, 'Paket tidak ketemu.'); await showMenu(ctx); return true; }
      try {
        const detail = st.lastDetail && st.lastDetail.id ? st.lastDetail : await packageDetail(session, pkg.id, sessions, ctx.userId);
        if (!detail.tokenConfirmation) throw new Error('token_confirmation kosong, detail paket belum lengkap dari server.');
        await apiRequest(session, 'misc/api/v8/utility/intercept-page', { is_enterprise: false, lang: 'en', package_option_code: detail.id }, sessions, userId).catch(() => null);
  const pm = await apiRequest(session, 'payments/api/v8/payment-methods-option', { payment_type: 'PURCHASE', is_enterprise: false, payment_target: detail.id, lang: 'en', is_referral: false, token_confirmation: detail.tokenConfirmation }, sessions, ctx.userId);
        console.error(`[xl] payment-methods res=${JSON.stringify(pm).slice(0, 400)}`);
        if (!pm || pm.status !== 'SUCCESS') throw new Error((pm && pm.message) || 'Gagal ambil metode pembayaran.');
        const settled = await settleBalance(session, detail, sessions, ctx.userId);
        console.error(`[xl] settlement res=${JSON.stringify(settled).slice(0, 400)}`);
        await sendMessage(ctx.chatId, settled && settled.status === 'SUCCESS' ? 'Pembelian selesai.' : `Settlement ditolak: ${(settled && settled.message) || 'tidak diketahui'}`);
      } catch (err) { await sendMessage(ctx.chatId, `Gagal beli: ${err.message}`); }
      await showMenu(ctx);
    } else if (data.startsWith('xl:buyqris:') || data.startsWith('xl:buyewallet:') || data.startsWith('xl:buyredeem:')) {
      const kind = data.startsWith('xl:buyqris:') ? 'QRIS' : data.startsWith('xl:buyewallet:') ? 'DANA' : 'BALANCE';
      const idx = Number(data.split(':')[2]);
      const pkg = st.catalog && st.catalog[idx];
      if (!pkg) { await sendMessage(ctx.chatId, 'Paket tidak ditemukan, buka katalog lagi.'); await showMenu(ctx); return true; }
      await sendMessage(ctx.chatId, `Beli ${pkg.name} seharga ${fmtRp(pkg.price)} pakai ${kind}?`, { reply_markup: { inline_keyboard: [[{ text: 'Ya, Beli', callback_data: `xl:buyokm:${kind}:${idx}` }], [{ text: 'Batal', callback_data: 'xl:menu' }]] } });
    } else if (data.startsWith('xl:buyokm:')) {
      const parts = data.split(':'); const method = parts[2]; const pkg = st.catalog && st.catalog[Number(parts[3])];
      const session = sessions.get(ctx.userId);
      if (!session || !pkg) { await sendMessage(ctx.chatId, 'Sesi/paket tidak ditemukan.'); await showMenu(ctx); return true; }
      try {
        const detail = await packageDetail(session, pkg.id, sessions, ctx.userId);
        if (!detail.tokenConfirmation) throw new Error('Detail paket belum memberi token konfirmasi.');
        const res = await settleBalance(session, detail, sessions, ctx.userId, method);
        console.error(`[xl] settle ${method} res=${JSON.stringify(res).slice(0, 600)}`);
        const qr = res && res.data && (res.data.qr_code || res.data.qr_string || res.data.qris_url || res.data.deeplink_url || res.data.payment_url);
        await sendMessage(ctx.chatId, res && res.status === 'SUCCESS' ? `Pembelian ${method} dibuat.${qr ? ` Bayar di: ${qr}` : ''}` : `Pembelian gagal: ${(res && res.message) || 'tidak diketahui'}`);
      } catch (err) { await sendMessage(ctx.chatId, `Pembelian gagal: ${err.message}`); }
      await showMenu(ctx);
    } else if (data.startsWith('xl:hotpkg:')) {
      const session = sessions.get(ctx.userId);
      const h = st.hotItems && st.hotItems[Number(data.slice('xl:hotpkg:'.length))];
      if (!session || !h) { await sendMessage(ctx.chatId, 'Paket HOT tidak ketemu. Buka Paket HOT lagi.'); await showMenu(ctx); return true; }
      try {
        const famCode = h.family_code || (h.items && h.items[0] && h.items[0].family_code) || '';
        let res = null;
        for (const mt of ['NONE', 'PRE_TO_PRIOH', 'PRIOH_TO_PRIO', 'PRIO_TO_PRIOH']) {
          for (const ie of [false, true]) {
            res = await apiRequest(session, 'api/v8/xl-stores/options/list', { is_show_tagging_tab: true, is_dedicated_event: true, is_transaction_routine: false, migration_type: mt, package_family_code: famCode, is_autobuy: false, is_enterprise: ie, is_pdlp: true, referral_code: '', is_migration: false, lang: 'en' }, sessions, ctx.userId);
            if (res && res.status === 'SUCCESS' && res.data && res.data.package_family && res.data.package_family.name) break;
          }
          if (res && res.status === 'SUCCESS' && res.data && res.data.package_family && res.data.package_family.name) break;
        }
        console.error(`[xl] hot family res=${JSON.stringify(res).slice(0, 400)}`);
        const variants = (res && res.data && res.data.package_variants) || [];
        const opts = variants.flatMap((v) => (v.package_options || []).map((o) => ({ id: o.package_option_code, name: `${v.name} - ${o.name}`, price: Number(o.price || 0), quota: '', validity: '' })));
        if (!opts.length) { await sendMessage(ctx.chatId, 'Detail HOT kosong dari server.'); await showMenu(ctx); return true; }
        st.catalog = opts;
        const rows = opts.slice(0, 15).map((pkg, i) => [{ text: `${i + 1}. ${pkg.name.slice(0, 40)} - ${fmtRp(pkg.price)}`, callback_data: `xl:pkg:${i}` }]);
        rows.push([{ text: 'Paket HOT', callback_data: 'xl:hot' }]);
        await sendMessage(ctx.chatId, `${h.family_name || h.name}\nTekan paket untuk detail dan beli.`, { reply_markup: { inline_keyboard: rows } });
      } catch (err) { await sendMessage(ctx.chatId, `Gagal: ${err.message}`); await showMenu(ctx); }
    } else if (data.startsWith('xl:savebm:')) {
      const pkg = st.catalog && st.catalog[Number(data.slice('xl:savebm:'.length))];
      if (!pkg) { await sendMessage(ctx.chatId, 'Paket tidak ketemu. Buka katalog lagi.'); await showMenu(ctx); return true; }
      const file = path.join(__dirname, 'data', `xl-bookmark-${ctx.userId}.json`);
      const items = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
      if (!items.some((b) => b.id === pkg.id)) items.push({ id: pkg.id, name: pkg.name, price: pkg.price });
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(items, null, 2));
      await sendMessage(ctx.chatId, `Bookmark tersimpan: ${pkg.name}`);
      await showMenu(ctx);
    } else if (data === 'xl:logout') {
      sessions.delete(ctx.userId);
      reset(ctx.userId);
      await sendMessage(ctx.chatId, 'Sudah keluar login XL. Sesi dihapus.');
      await showMenu(ctx);
    }
    return true;
  }

  return { showMenu, handleMessage, handleCallback, reset, isOwner };
}

module.exports = {
  createXlHandler,
  createXlSessionsStore,
  _internals: { normalizePhone, formatGmt7, encryptXdata, decryptXdata, makeAxApiSignature },
};

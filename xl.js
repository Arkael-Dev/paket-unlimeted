'use strict';

/**
 * Modul XL, ditulis ulang mengikuti alur fork Ah-Si-Ata
 * (Arkael-Dev/Ah-Si-Ata, docs/ + ahsiata/):
 * - auth CIAM OTP SMS / extend-session DEVICEID / refresh token
 * - client xdata terenkripsi + x-signature, header persis fork
 * - katalog: segments (PDP/PLP), family list, store packages, redeemables
 * - family brute-force is_enterprise x migration_type (options/list)
 * - detail paket options/detail migration_type NONE
 * - settlement: intercept-page -> payment-methods-option -> signature
 *   -> settlement-multipayment (pulsa) / qris (+pending-detail) /
 *   ewallet (DANA/SHOPEEPAY/GOPAY/OVO), redeem bounty/loyalty/allotment
 * - HOT tunggal (variant_name + order) dan bundle HOT-2 dari xl-hot.json
 *   (isi sama persis hot_data/hot.json fork)
 * Perbedaan disengaja dari fork CLI: sesi terenkripsi per Telegram ID
 * (fork plaintext satu orang), dan menu khusus OWNER untuk tes,
 * pengguna lain tidak bisa memakai modul ini.
 * Smartfren tidak disentuh.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const qrcode = require('./qrcode');

const BASE_URL = 'https://api.myxl.xlaxiata.co.id';
const CIAM_BASE = 'https://gede.ciam.xlaxiata.co.id';
const XDATA_KEY = '5dccbf08920a5527b99e222789c34bb7';
const AX_API_SIG_KEY = '18b4d589826af50241177961590e6693';
const X_API_BASE_SECRET = 'mU1Y4n1vBjf3M7tMnRkFU08mVyUJHed8B5En3EAniu1mXLixeuASmBmKnkyzVziOye7rG5nIekMdthensbQMcOJ6SLnrkGyfXALD7mrBC6vuWv6G01pmD3XlU5rT7Tzx';
const API_KEY = 'vT8tINqHaOxXbGE7eOWAhA==';
const CIAM_CLIENT_ID = '9fc97ed1-6a30-48d5-9516-60c53ce3a135';
const CIAM_CLIENT_SECRET = 'YDWmF4LJj9XIKwQnzy2e2lb0tJQb29o3';
const PAYMENT_SIGN_SALT = 'ae-hei_9Tee6he+Ik3Gais5=';
/* Fingerprint dibuat dengan algoritma fork (load_ax_fp: plaintext
 * manufacturer|model|en|720x1540|GMT07:00|ip|1.0|Android 13|msisdn,
 * AES-CBC IV nol), device id = MD5(fingerprint) seperti ax_device_id(). */
const AX_FINGERPRINT =
  'B1wgc64nrEJiscyAiyk5ec+SZ1rrFby3OAtcGOv0DTg5TYGXTyLJDNaZCYjRHpho6O/hhvb9jAAYNey5g+2t1j5CBpGoJU1y8QBdf0gcGccOzeIhjoQrVZ/Lb9wGZLF2';
const AX_DEVICE_ID = '93e3dc33f7f76bbdcef696797add6098';
const APP_VERSION = '8.9.0';
/* UA yang sama untuk API dan CIAM, seperti CONFIG.ua di fork. */
const UA = 'myXL / 8.9.0(1202); com.android.vending; (oppo; CPH2737; SDK 33; Android 13)';
const MIGRATION_TYPES = ['NONE', 'PRE_TO_PRIOH', 'PRIOH_TO_PRIO', 'PRIO_TO_PRIOH'];
const QRIS_VIEWER_URL = 'https://ki-ar-kod.netlify.app/?data=';

function normalizePhone(input) {
  let digits = String(input || '').replace(/\D/g, '');
  if (digits.startsWith('62')) digits = digits.slice(2);
  if (digits.startsWith('0')) digits = digits.slice(1);
  return {
    national: `0${digits}`,
    international: `62${digits}`,
    valid: /^8\d{8,12}$/.test(digits),
  };
}

/* ts_gmt7_without_colon fork: millis 3 digit, offset +0700. */
function tsGmt7WithoutColon(date = new Date()) {
  const gmt7 = new Date(date.getTime() + (7 * 60 + date.getTimezoneOffset()) * 60000);
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  const ms = String(gmt7.getMilliseconds()).padStart(3, '0');
  return `${gmt7.getFullYear()}-${pad(gmt7.getMonth() + 1)}-${pad(gmt7.getDate())}T${pad(gmt7.getHours())}:${pad(gmt7.getMinutes())}:${pad(gmt7.getSeconds())}.${ms}+0700`;
}

/* java_like_timestamp fork: centisecond 2 digit, offset +07:00. */
function javaLikeTimestamp(date = new Date()) {
  const gmt7 = new Date(date.getTime() + (7 * 60 + date.getTimezoneOffset()) * 60000);
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  const cs = pad(Math.floor(gmt7.getMilliseconds() / 10));
  return `${gmt7.getFullYear()}-${pad(gmt7.getMonth() + 1)}-${pad(gmt7.getDate())}T${pad(gmt7.getHours())}:${pad(gmt7.getMinutes())}:${pad(gmt7.getSeconds())}.${cs}+07:00`;
}

function deriveIv(xtimeMs) {
  return crypto.createHash('sha256').update(String(xtimeMs)).digest('hex').substring(0, 16);
}

function encryptXdata(plaintext, xtimeMs) {
  const cipher = crypto.createCipheriv(
    'aes-256-cbc', Buffer.from(XDATA_KEY, 'utf8'), Buffer.from(deriveIv(xtimeMs), 'utf8'),
  );
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  /* urlsafe_b64encode fork: padding = dipertahankan. */
  return encrypted.toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
}

function decryptXdata(xdata, xtimeMs) {
  let b64 = String(xdata).replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4 !== 0) b64 += '=';
  const decipher = crypto.createDecipheriv(
    'aes-256-cbc', Buffer.from(XDATA_KEY, 'utf8'), Buffer.from(deriveIv(xtimeMs), 'utf8'),
  );
  return Buffer.concat([decipher.update(Buffer.from(b64, 'base64')), decipher.final()]).toString('utf8');
}

function hmacSha512Hex(key, msg) {
  return crypto.createHmac('sha512', Buffer.from(key, 'utf8')).update(Buffer.from(msg, 'utf8')).digest('hex');
}

function makeXSignature(idToken, method, pathName, sigTimeSec) {
  return hmacSha512Hex(
    `${X_API_BASE_SECRET};${idToken};${method};${pathName};${sigTimeSec}`,
    `${idToken};${sigTimeSec};`,
  );
}

function makePaymentSignature(accessToken, ts, paymentTargets, tokenPayment, method, paymentFor, pathName) {
  return hmacSha512Hex(
    `${X_API_BASE_SECRET};${ts}#${PAYMENT_SIGN_SALT};POST;${pathName};${ts}`,
    `${accessToken};${tokenPayment};${ts};${paymentFor};${method};${paymentTargets};`,
  );
}

function makeBountySignature(accessToken, ts, itemCode, tokenPayment) {
  const pathName = 'api/v8/personalization/bounties-exchange';
  return hmacSha512Hex(
    `${X_API_BASE_SECRET};${accessToken};${ts}#${PAYMENT_SIGN_SALT};POST;${pathName};${ts}`,
    `${accessToken};${tokenPayment};${ts};${itemCode};`,
  );
}

function makeLoyaltySignature(ts, itemCode, tokenConfirmation, pathName) {
  return hmacSha512Hex(
    `${X_API_BASE_SECRET};${ts}#${PAYMENT_SIGN_SALT};POST;${pathName};${ts}`,
    `${tokenConfirmation};${ts};${itemCode};`,
  );
}

function makeBountyAllotmentSignature(ts, itemCode, tokenConfirmation, pathName, destinationMsisdn) {
  return hmacSha512Hex(
    `${X_API_BASE_SECRET};${ts}#${PAYMENT_SIGN_SALT};${destinationMsisdn};POST;${pathName};${ts}`,
    `${tokenConfirmation};${ts};${destinationMsisdn};${itemCode};`,
  );
}

function makeAxApiSignature(tsForSign, contact, code, contactType) {
  const preimage = `${tsForSign}password${contactType}${contact}${code}openid`;
  return crypto.createHmac('sha256', Buffer.from(AX_API_SIG_KEY, 'ascii'))
    .update(Buffer.from(preimage, 'utf8')).digest('base64');
}

/* build_encrypted_field fork: enkripsi string kosong, urlsafe b64 + iv hex. */
function encryptedField() {
  const ivHex = crypto.randomBytes(8).toString('hex');
  const cipher = crypto.createCipheriv(
    'aes-128-cbc', Buffer.from(XDATA_KEY.slice(0, 16), 'ascii'), Buffer.from(ivHex, 'ascii'),
  );
  const ct = Buffer.concat([cipher.update(Buffer.alloc(0)), cipher.final()]);
  return ct.toString('base64').replace(/\+/g, '-').replace(/\//g, '_') + ivHex;
}

function formatQuotaByte(n) {
  const v = Number(n || 0);
  if (v >= 1024 * 1024 * 1024) return `${(v / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (v >= 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(2)} MB`;
  if (v >= 1024) return `${(v / 1024).toFixed(2)} KB`;
  return `${v} B`;
}

function stripHtml(text) {
  return String(text || '')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/* Render QR jadi PNG (grayscale) supaya Telegram menampilkannya sebagai
 * foto yang bisa langsung di-scan, bukan file SVG. */
const zlib = require('node:zlib');

function crc32(buffer) {
  let table = crc32.table;
  if (!table) {
    table = crc32.table = new Int32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = table[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function qrPngBuffer(text) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const modules = qr.getModuleCount();
  const scale = 8;
  const margin = 4;
  const size = (modules + margin * 2) * scale;
  const raw = Buffer.alloc(size * (size + 1), 255);
  for (let y = 0; y < size; y += 1) raw[y * (size + 1)] = 0;
  for (let row = 0; row < modules; row += 1) {
    for (let col = 0; col < modules; col += 1) {
      if (!qr.isDark(row, col)) continue;
      for (let dy = 0; dy < scale; dy += 1) {
        const y = (row + margin) * scale + dy;
        const start = y * (size + 1) + 1 + (col + margin) * scale;
        raw.fill(0, start, start + scale);
      }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // grayscale
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ---------------- auth CIAM (ahsiata/api/auth.py) ---------------- */

function ciamBasicAuth() {
  return 'Basic ' + Buffer.from(`${CIAM_CLIENT_ID}:${CIAM_CLIENT_SECRET}`).toString('base64');
}

/* _ciam_headers fork. lowercase untuk refresh token: Ax-Request-At
 * tetap java_like_timestamp (ts_override diabaikan jalur lowercase). */
function ciamHeaders({ lowercase = false, tsOverride = null, signature = null } = {}) {
  const now = new Date();
  const headers = {
    'Accept-Encoding': 'gzip, deflate, br',
    'Ax-Device-Id': AX_DEVICE_ID,
    'Ax-Fingerprint': AX_FINGERPRINT,
    'Ax-Request-At': javaLikeTimestamp(now),
    'Ax-Request-Device': 'samsung',
    'Ax-Request-Device-Model': 'SM-N935F',
    'Ax-Request-Id': crypto.randomUUID(),
    'Ax-Substype': 'PREPAID',
    'Content-Type': 'application/json',
    Host: 'gede.ciam.xlaxiata.co.id',
    'User-Agent': UA,
    Authorization: ciamBasicAuth(),
  };
  if (signature) headers['Ax-Api-Signature'] = signature;
  if (lowercase) {
    const lowered = {};
    for (const [k, v] of Object.entries(headers)) lowered[k.toLowerCase()] = v;
    return lowered;
  }
  headers['Ax-Request-At'] = tsOverride || tsGmt7WithoutColon(now);
  return headers;
}

async function requestOtp(phone) {
  const norm = normalizePhone(phone);
  if (!norm.valid) throw new Error('Nomor tidak valid.');
  const url = `${CIAM_BASE}/realms/xl-ciam/auth/otp?contact=${norm.international}&contactType=SMS&alternateContact=false`;
  const res = await fetch(url, { headers: ciamHeaders(), signal: AbortSignal.timeout(30000) });
  const data = await res.json().catch(() => ({}));
  if (data && data.subscriber_id) {
    return { phone: norm.national, msisdn: norm.international, subscriberId: data.subscriber_id };
  }
  console.error(`[xl] tahap=minta-otp http=${res.status}`);
  throw new Error((data && (data.error_description || data.message)) || `Gagal mengirim OTP XL (HTTP ${res.status})`);
}

/* submit_otp fork: contactType SMS atau DEVICEID. */
async function submitOtp(contactType, contact, code) {
  let finalContact = contact;
  if (contactType === 'DEVICEID') {
    finalContact = Buffer.from(String(contact), 'utf8').toString('base64');
  }
  const now = new Date();
  const signature = makeAxApiSignature(tsGmt7WithoutColon(now), finalContact, code, contactType);
  const headers = ciamHeaders({
    tsOverride: tsGmt7WithoutColon(new Date(now.getTime() - 5 * 60000)),
    signature,
  });
  headers['Content-Type'] = 'application/x-www-form-urlencoded';
  const body = `contactType=${contactType}&code=${code}&grant_type=password&contact=${finalContact}&scope=openid`;
  const res = await fetch(`${CIAM_BASE}/realms/xl-ciam/protocol/openid-connect/token`, {
    method: 'POST', headers, body, signal: AbortSignal.timeout(30000),
  });
  const data = await res.json().catch(() => ({}));
  if (data && data.id_token && !data.error) return data;
  console.error(`[xl] tahap=submit-otp type=${contactType} http=${res.status}`);
  throw new Error((data && (data.error_description || data.error)) || 'Validasi OTP gagal.');
}

async function extendSession(subscriberId) {
  const b64 = Buffer.from(String(subscriberId || ''), 'utf8').toString('base64');
  const url = `${CIAM_BASE}/realms/xl-ciam/auth/extend-session?contact=${encodeURIComponent(b64)}&contactType=DEVICEID`;
  const res = await fetch(url, { headers: ciamHeaders(), signal: AbortSignal.timeout(30000) });
  const data = await res.json().catch(() => ({}));
  const code = data && data.data && data.data.exchange_code;
  if (res.status !== 200 || !code) {
    console.error(`[xl] tahap=extend-session http=${res.status}`);
    return null;
  }
  return code;
}

/* get_new_token fork: refresh, Session not active -> extend DEVICEID. */
async function refreshSession(session) {
  if (!session.refreshToken) return null;
  const headers = ciamHeaders({ lowercase: true });
  headers['ax-request-id'] = crypto.randomUUID();
  headers['content-type'] = 'application/x-www-form-urlencoded';
  const res = await fetch(`${CIAM_BASE}/realms/xl-ciam/protocol/openid-connect/token`, {
    method: 'POST',
    headers,
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: session.refreshToken }).toString(),
    signal: AbortSignal.timeout(30000),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 400 && data.error_description === 'Session not active') {
    if (!session.subscriberId) return null;
    const exchangeCode = await extendSession(session.subscriberId);
    if (!exchangeCode) return null;
    try {
      const extended = await submitOtp('DEVICEID', session.subscriberId, exchangeCode);
      return mergeTokens(session, extended);
    } catch {
      return null;
    }
  }
  if (res.status === 200 && data.id_token && !data.error) return mergeTokens(session, data);
  /* Fork get_new_token: 400 selain Session not active = gagal,
   * refresh token tidak valid/kedaluwarsa, harus login lagi. */
  console.error(`[xl] tahap=refresh http=${res.status} error=${data.error || ''} error_description=${data.error_description || ''}`);
  return null;
}

function mergeTokens(session, data) {
  return {
    ...session,
    idToken: data.id_token,
    accessToken: data.access_token || session.accessToken || '',
    refreshToken: data.refresh_token || session.refreshToken || '',
    updatedAt: new Date().toISOString(),
  };
}

/* ---------------- client backend (ahsiata/api/client.py) ---------------- */

function buildHeaders(idToken, xtimeMs, xSignature) {
  return {
    host: 'api.myxl.xlaxiata.co.id',
    'content-type': 'application/json; charset=utf-8',
    'user-agent': UA,
    'x-api-key': API_KEY,
    authorization: `Bearer ${idToken}`,
    'x-hv': 'v3',
    'x-signature-time': String(Math.floor(xtimeMs / 1000)),
    'x-signature': xSignature,
    'x-request-id': crypto.randomUUID(),
    'x-request-at': javaLikeTimestamp(new Date()),
    'x-version-app': APP_VERSION,
  };
}

/* post_encrypted fork: xSignatureOverride untuk settlement. */
async function postEncrypted(session, pathName, payload, xSignatureOverride = null) {
  const xtimeMs = Date.now();
  const plain = JSON.stringify(payload);
  const signature = xSignatureOverride
    || makeXSignature(session.idToken, 'POST', pathName, Math.floor(xtimeMs / 1000));
  const res = await fetch(`${BASE_URL}/${pathName}`, {
    method: 'POST',
    headers: buildHeaders(session.idToken, xtimeMs, signature),
    body: JSON.stringify({ xdata: encryptXdata(plain, xtimeMs), xtime: xtimeMs }),
    signal: AbortSignal.timeout(15000),
  });
  const raw = await res.json().catch(() => null);
  if (raw && raw.xdata && raw.xtime) {
    try {
      const decoded = JSON.parse(decryptXdata(raw.xdata, Number(raw.xtime)));
      if (!decoded || decoded.status !== 'SUCCESS') {
        console.error(`[xl] ${pathName} status=${decoded && decoded.status} code=${(decoded && decoded.code) || ''} message=${(decoded && decoded.message) || ''}`);
      }
      return decoded;
    } catch {
      console.error(`[xl] ${pathName} dekripsi gagal http=${res.status}`);
      return raw;
    }
  }
  console.error(`[xl] ${pathName} http=${res.status} tanpa xdata`);
  return raw;
}

/* send_api_request + rotasi token 300 detik (core/session.py fork:
 * get_active_user memperbarui token dulu sebelum API dipanggil;
 * kalau refresh gagal, fork berhenti dan minta login lagi, tidak
 * memanggil API dengan id_token lama yang sudah kedaluwarsa). */
async function apiRequest(session, pathName, payload, sessions, userId) {
  let current = session;
  const stale = !current.updatedAt
    || Date.now() - Date.parse(current.updatedAt) > 300000;
  if (sessions && userId && stale) {
    const refreshed = await refreshSession(current).catch(() => null);
    if (!refreshed) {
      throw new Error('Sesi XL kedaluwarsa. Tekan Keluar Login XL, lalu Login XL lagi dengan OTP baru.');
    }
    sessions.set(userId, refreshed);
    current = refreshed;
  }
  return postEncrypted(current, pathName, payload);
}

function successData(res) {
  return res && typeof res === 'object' && res.status === 'SUCCESS' ? res.data : null;
}

function serverMessage(res, fallback) {
  if (res && typeof res === 'object' && res.message) return res.message;
  return fallback;
}

/* ---------------- katalog & paket (api/catalog.py, api/packages.py) ---------------- */

async function getSegments(session, sessions, userId, isEnterprise = false) {
  const res = await apiRequest(session, 'api/v8/configs/store/segments',
    { is_enterprise: isEnterprise, lang: 'id' }, sessions, userId);
  const data = successData(res);
  if (!data) throw new Error(serverMessage(res, 'Gagal mengambil segments.'));
  return Array.isArray(data.store_segments) ? data.store_segments : [];
}

async function getFamilyList(session, sessions, userId, subsType = 'PREPAID', isEnterprise = false) {
  const res = await apiRequest(session, 'api/v8/xl-stores/options/search/family-list',
    { is_enterprise: isEnterprise, subs_type: subsType, lang: 'id' }, sessions, userId);
  const data = successData(res);
  if (!data) throw new Error(serverMessage(res, 'Gagal mengambil family list.'));
  return Array.isArray(data.results) ? data.results : [];
}

async function getStorePackages(session, sessions, userId, subsType = 'PREPAID', isEnterprise = false, operator = 'xl') {
  const search = async (textSearch) => {
    const res = await apiRequest(session, 'api/v9/xl-stores/options/search', {
      is_enterprise: isEnterprise,
      filters: [
        { unit: 'THOUSAND', id: 'FIL_SEL_P', type: 'PRICE', items: [] },
        { unit: 'GB', id: 'FIL_SEL_MQ', type: 'DATA_TYPE', items: [] },
        { unit: 'PACKAGE_NAME', id: 'FIL_PKG_N', type: 'PACKAGE_NAME', items: [{ id: '', label: '' }] },
        { unit: 'DAY', id: 'FIL_SEL_V', type: 'VALIDITY', items: [] },
      ],
      substype: subsType,
      text_search: textSearch,
      lang: 'id',
    }, sessions, userId);
    const data = successData(res);
    if (!data) throw new Error(serverMessage(res, 'Gagal mengambil paket toko.'));
    // EnQuota menggabungkan results + results_price_only; Axis bisa
    // mengisi results saja sehingga results_price_only kosong.
    const merged = [];
    const seen = new Set();
    for (const item of [...(Array.isArray(data.results) ? data.results : []),
      ...(Array.isArray(data.results_price_only) ? data.results_price_only : [])]) {
      const key = String((item && (item.action_param || item.package_option_code || item.title)) || '');
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      merged.push(item);
    }
    console.error(`[xl] store operator=${operator} status=${res.status || ''} `
      + `results=${Array.isArray(data.results) ? data.results.length : 0} `
      + `price_only=${Array.isArray(data.results_price_only) ? data.results_price_only.length : 0} `
      + `keys=${Object.keys(data).join(',')}`);
    return merged;
  };
  let packages = await search('');
  // Axis: pencarian kosong bisa kembali tanpa hasil; EnQuota memakai
  // text_search 'Internet' sebagai bawaan. XL tidak diubah.
  if (!packages.length && operator === 'axis') packages = await search('Internet');
  return packages;
}

async function getRedeemables(session, sessions, userId, isEnterprise = false) {
  const res = await apiRequest(session, 'api/v8/personalization/redeemables',
    { is_enterprise: isEnterprise, lang: 'id' }, sessions, userId);
  const data = successData(res);
  if (!data) throw new Error(serverMessage(res, 'Gagal mengambil redeemables.'));
  return Array.isArray(data.categories) ? data.categories : [];
}

/* get_family fork: brute-force migration_type (luar) x is_enterprise
 * (dalam) sampai nama family tidak kosong. Urutan persis fork. */
async function getFamily(session, sessions, userId, familyCode, isEnterprise = null, migrationType = null) {
  const enterpriseChoices = isEnterprise === null ? [false, true] : [isEnterprise];
  const migrationChoices = migrationType === null ? MIGRATION_TYPES : [migrationType];
  for (const mt of migrationChoices) {
    for (const ie of enterpriseChoices) {
      const res = await apiRequest(session, 'api/v8/xl-stores/options/list', {
        is_show_tagging_tab: true,
        is_dedicated_event: true,
        is_transaction_routine: false,
        migration_type: mt,
        package_family_code: familyCode,
        is_autobuy: false,
        is_enterprise: ie,
        is_pdlp: true,
        referral_code: '',
        is_migration: false,
        lang: 'id',
      }, sessions, userId);
      const data = successData(res);
      const familyName = data && data.package_family && data.package_family.name;
      if (familyName) return data;
    }
  }
  return null;
}

/* get_package fork: payload persis, migration_type NONE tetap. */
async function getPackage(session, sessions, userId, optionCode, familyCode = '', variantCode = '') {
  const res = await apiRequest(session, 'api/v8/xl-stores/options/detail', {
    is_transaction_routine: false,
    migration_type: 'NONE',
    package_family_code: familyCode,
    family_role_hub: '',
    is_autobuy: false,
    is_enterprise: false,
    is_shareable: false,
    is_migration: false,
    lang: 'id',
    package_option_code: optionCode,
    is_upsell_pdp: false,
    package_variant_code: variantCode,
  }, sessions, userId);
  if (!res || typeof res !== 'object' || !res.data) {
    throw new Error(serverMessage(res, 'Gagal mengambil detail paket.'));
  }
  return res.data;
}

async function getAddons(session, sessions, userId, optionCode) {
  const res = await apiRequest(session, 'api/v8/xl-stores/options/addons-pinky-box',
    { is_enterprise: false, lang: 'id', package_option_code: optionCode }, sessions, userId);
  return (res && res.data) || {};
}

/* get_package_details fork: family -> variant -> option order -> detail.
 * Variant dicocokkan ke package_variant_code ATAU nama variant, karena
 * bookmark fork menyimpan variant_name (ui/bookmark.py mengirimnya
 * sebagai variant_code). */
async function getPackageDetails(session, sessions, userId, familyCode, variantCode, optionOrder, isEnterprise = null, migrationType = null) {
  const familyData = await getFamily(session, sessions, userId, familyCode, isEnterprise, migrationType);
  if (!familyData) throw new Error(`Gagal mengambil data family untuk ${familyCode}.`);
  let optionCode = null;
  for (const variant of familyData.package_variants || []) {
    if (variant.package_variant_code !== variantCode && variant.name !== variantCode) continue;
    for (const option of variant.package_options || []) {
      if (option.order === optionOrder) {
        optionCode = option.package_option_code;
        break;
      }
    }
    if (optionCode) break;
  }
  if (!optionCode) throw new Error('Gagal menemukan opsi paket yang sesuai.');
  return getPackage(session, sessions, userId, optionCode);
}

async function unsubscribe(session, sessions, userId, quota) {
  const res = await apiRequest(session, 'api/v8/packages/unsubscribe', {
    product_subscription_type: quota.product_subscription_type || '',
    quota_code: quota.quota_code,
    product_domain: quota.product_domain || '',
    is_enterprise: false,
    unsubscribe_reason_code: '',
    lang: 'id',
    family_member_id: '',
  }, sessions, userId);
  return Boolean(res && res.code === '000');
}

/* ---------------- profil, saldo, kuota, poin, riwayat, notifikasi ---------------- */

async function getProfile(session, sessions, userId) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
  const res = await apiRequest(session, 'api/v8/profile', {
    access_token: session.accessToken,
    app_version: APP_VERSION,
    is_enterprise: false,
    lang: 'id',
  }, sessions, userId);
    const data = (res && res.data) || {};
    if (data.profile && Object.keys(data.profile).length) return data.profile;
    if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return {};
}

async function getBalance(session, sessions, userId) {
  const res = await apiRequest(session, 'api/v8/packages/balance-and-credit',
    { is_enterprise: false, lang: 'id' }, sessions, userId);
  const data = (res && res.data) || {};
  return data.balance || {};
}

async function getTiering(session, sessions, userId) {
  const res = await apiRequest(session, 'gamification/api/v8/loyalties/tiering/info',
    { is_enterprise: false, lang: 'id' }, sessions, userId);
  return (res && res.data) || {};
}

async function getQuotas(session, sessions, userId) {
  const res = await apiRequest(session, 'api/v8/packages/quota-details',
    { is_enterprise: false, lang: 'id', family_member_id: '' }, sessions, userId);
  const data = successData(res);
  if (!data) throw new Error(serverMessage(res, 'Gagal mengambil paket saya.'));
  return Array.isArray(data.quotas) ? data.quotas : [];
}

async function getHistory(session, sessions, userId) {
  const res = await apiRequest(session, 'payments/api/v8/transaction-history',
    { is_enterprise: false, lang: 'id' }, sessions, userId);
  const data = (res && res.data) || {};
  return Array.isArray(data.list) ? data.list : [];
}

async function getNotifications(session, sessions, userId) {
  const res = await apiRequest(session, 'api/v8/notification-non-grouping',
    { is_enterprise: false, lang: 'id' }, sessions, userId);
  const data = (res && res.data) || {};
  return Array.isArray(data.notifications) ? data.notifications : [];
}

async function markNotificationRead(session, sessions, userId, notificationId) {
  return apiRequest(session, 'api/v8/notification/detail',
    { notification_id: notificationId, is_enterprise: false, lang: 'id' }, sessions, userId);
}

/* ---------------- settlement (api/purchase/) ---------------- */

/* resolve_amount fork tanpa prompt: overwrite > items[amount_idx]. */
function resolveAmount(items, overwriteAmount = -1, amountIdx = -1) {
  if (overwriteAmount !== -1) return overwriteAmount;
  if (amountIdx === -1) return items[items.length - 1].item_price;
  return 0;
}

function joinItemCodes(items) {
  return items.map((item) => item.item_code).join(';');
}

async function interceptPage(session, sessions, userId, optionCode) {
  return apiRequest(session, 'misc/api/v8/utility/intercept-page',
    { is_enterprise: false, lang: 'id', package_option_code: optionCode }, sessions, userId);
}

async function fetchPaymentToken(session, sessions, userId, itemCode, tokenConfirmation) {
  const res = await apiRequest(session, 'payments/api/v8/payment-methods-option', {
    payment_type: 'PURCHASE',
    is_enterprise: false,
    payment_target: itemCode,
    lang: 'id',
    is_referral: false,
    token_confirmation: tokenConfirmation,
  }, sessions, userId);
  const data = successData(res);
  if (!data || !data.token_payment) {
    throw new Error(serverMessage(res, 'Gagal mengambil metode pembayaran.'));
  }
  return { tokenPayment: data.token_payment, tsToSign: Number(data.timestamp) };
}

/* Rangka semua settlement fork: intercept -> payment token -> sign -> POST. */
async function settle(session, sessions, userId, {
  items, paymentFor, method, walletNumber = '',
  overwriteAmount = -1, tokenConfirmationIdx = 0, amountIdx = -1,
}) {
  const amount = resolveAmount(items, overwriteAmount, amountIdx);
  await interceptPage(session, sessions, userId, items[0].item_code).catch(() => null);
  const tokenConfirmation = items[tokenConfirmationIdx].token_confirmation;
  const { tokenPayment, tsToSign } = await fetchPaymentToken(
    session, sessions, userId, items[tokenConfirmationIdx].item_code, tokenConfirmation,
  );
  const paymentTargets = joinItemCodes(items);
  let pathName;
  let payload;
  if (method === 'BALANCE') {
    pathName = 'payments/api/v8/settlement-multipayment';
    payload = {
      total_discount: 0,
      is_enterprise: false,
      payment_token: '',
      token_payment: tokenPayment,
      activated_autobuy_code: '',
      cc_payment_type: '',
      is_myxl_wallet: false,
      pin: '',
      ewallet_promo_id: '',
      members: [],
      total_fee: 0,
      fingerprint: '',
      autobuy_threshold_setting: { label: '', type: '', value: 0 },
      is_use_point: false,
      lang: 'id',
      payment_method: 'BALANCE',
      timestamp: tsToSign,
      points_gained: 0,
      can_trigger_rating: false,
      akrab_members: [],
      akrab_parent_alias: '',
      referral_unique_code: '',
      coupon: '',
      payment_for: paymentFor,
      with_upsell: false,
      topup_number: '',
      stage_token: '',
      authentication_id: '',
      encrypted_payment_token: encryptedField(),
      token: '',
      token_confirmation: '',
      access_token: session.accessToken,
      wallet_number: '',
      encrypted_authentication_id: encryptedField(),
      additional_data: {
        original_price: items[items.length - 1].item_price,
        is_spend_limit_temporary: false,
        migration_type: '',
        akrab_m2m_group_id: 'false',
        spend_limit_amount: 0,
        is_spend_limit: false,
        mission_id: '',
        tax: 0,
        quota_bonus: 0,
        cashtag: '',
        is_family_plan: false,
        combo_details: [],
        is_switch_plan: false,
        discount_recurring: 0,
        is_akrab_m2m: false,
        balance_type: 'PREPAID_BALANCE',
        has_bonus: false,
        discount_promo: 0,
      },
      total_amount: amount,
      is_using_autobuy: false,
      items,
    };
  } else if (method === 'QRIS') {
    pathName = 'payments/api/v8/settlement-multipayment/qris';
    payload = {
      akrab: { akrab_members: [], akrab_parent_alias: '', members: [] },
      can_trigger_rating: false,
      total_discount: 0,
      coupon: '',
      payment_for: paymentFor,
      topup_number: '',
      stage_token: '',
      is_enterprise: false,
      autobuy: {
        is_using_autobuy: false,
        activated_autobuy_code: '',
        autobuy_threshold_setting: { label: '', type: '', value: 0 },
      },
      access_token: session.accessToken,
      is_myxl_wallet: false,
      additional_data: {
        original_price: items[0].item_price,
        is_spend_limit_temporary: false,
        migration_type: '',
        spend_limit_amount: 0,
        is_spend_limit: false,
        tax: 0,
        benefit_type: '',
        quota_bonus: 0,
        cashtag: '',
        is_family_plan: false,
        combo_details: [],
        is_switch_plan: false,
        discount_recurring: 0,
        has_bonus: false,
        discount_promo: 0,
      },
      total_amount: amount,
      total_fee: 0,
      is_use_point: false,
      lang: 'id',
      items,
      verification_token: tokenPayment,
      payment_method: 'QRIS',
      timestamp: tsToSign,
    };
  } else {
    pathName = 'payments/api/v8/settlement-multipayment/ewallet';
    payload = {
      akrab: { akrab_members: [], akrab_parent_alias: '', members: [] },
      can_trigger_rating: false,
      total_discount: 0,
      coupon: '',
      payment_for: paymentFor,
      topup_number: '',
      is_enterprise: false,
      autobuy: {
        is_using_autobuy: false,
        activated_autobuy_code: '',
        autobuy_threshold_setting: { label: '', type: '', value: 0 },
      },
      cc_payment_type: '',
      access_token: session.accessToken,
      is_myxl_wallet: false,
      wallet_number: walletNumber,
      additional_data: {},
      total_amount: amount,
      total_fee: 0,
      is_use_point: false,
      lang: 'id',
      items,
      verification_token: tokenPayment,
      payment_method: method,
      timestamp: tsToSign,
    };
  }
  const signature = makePaymentSignature(
    session.accessToken, tsToSign, paymentTargets, tokenPayment, method, paymentFor, pathName,
  );
  return postEncrypted(session, pathName, payload, signature);
}

async function getQrisCode(session, sessions, userId, transactionId) {
  const res = await apiRequest(session, 'payments/api/v8/pending-detail', {
    transaction_id: transactionId,
    is_enterprise: false,
    lang: 'id',
    status: '',
  }, sessions, userId);
  const data = successData(res);
  if (!data || !data.qr_code) throw new Error(serverMessage(res, 'Gagal mengambil kode QRIS.'));
  return data.qr_code;
}

/* Redeem fork: tanpa intercept/payment token, pakai token_confirmation
 * dan timestamp dari detail paket. */
async function settleBounty(session, detail) {
  const pathName = 'api/v8/personalization/bounties-exchange';
  const payload = {
    total_discount: 0,
    is_enterprise: false,
    payment_token: '',
    token_payment: '',
    activated_autobuy_code: '',
    cc_payment_type: '',
    is_myxl_wallet: false,
    pin: '',
    ewallet_promo_id: '',
    members: [],
    total_fee: 0,
    fingerprint: '',
    autobuy_threshold_setting: { label: '', type: '', value: 0 },
    is_use_point: false,
    lang: 'id',
    payment_method: 'BALANCE',
    timestamp: detail.timestamp,
    points_gained: 0,
    can_trigger_rating: false,
    akrab_members: [],
    akrab_parent_alias: '',
    referral_unique_code: '',
    coupon: '',
    payment_for: 'REDEEM_VOUCHER',
    with_upsell: false,
    topup_number: '',
    stage_token: '',
    authentication_id: '',
    encrypted_payment_token: encryptedField(),
    token: '',
    token_confirmation: detail.tokenConfirmation,
    access_token: session.accessToken,
    wallet_number: '',
    encrypted_authentication_id: encryptedField(),
    additional_data: {
      original_price: 0,
      is_spend_limit_temporary: false,
      migration_type: '',
      akrab_m2m_group_id: '',
      spend_limit_amount: 0,
      is_spend_limit: false,
      mission_id: '',
      tax: 0,
      benefit_type: '',
      quota_bonus: 0,
      cashtag: '',
      is_family_plan: false,
      combo_details: [],
      is_switch_plan: false,
      discount_recurring: 0,
      is_akrab_m2m: false,
      balance_type: '',
      has_bonus: false,
      discount_promo: 0,
    },
    total_amount: 0,
    is_using_autobuy: false,
    items: [{
      item_code: detail.optionCode,
      product_type: '',
      item_price: detail.price,
      item_name: detail.variantName,
      tax: 0,
    }],
  };
  const signature = makeBountySignature(
    session.accessToken, detail.timestamp, detail.optionCode, detail.tokenConfirmation,
  );
  return postEncrypted(session, pathName, payload, signature);
}

async function settleLoyalty(session, detail) {
  const pathName = 'gamification/api/v8/loyalties/tiering/exchange';
  const payload = {
    item_code: detail.optionCode,
    amount: 0,
    partner: '',
    is_enterprise: false,
    item_name: '',
    lang: 'id',
    points: detail.price,
    timestamp: detail.timestamp,
    token_confirmation: detail.tokenConfirmation,
  };
  const signature = makeLoyaltySignature(
    detail.timestamp, detail.optionCode, detail.tokenConfirmation, pathName,
  );
  return postEncrypted(session, pathName, payload, signature);
}

async function bountyAllotment(session, detail, destinationMsisdn) {
  const pathName = 'gamification/api/v8/loyalties/tiering/bounties-allotment';
  const payload = {
    destination_msisdn: destinationMsisdn,
    item_code: detail.optionCode,
    is_enterprise: false,
    item_name: detail.optionName,
    lang: 'id',
    timestamp: detail.timestamp,
    token_confirmation: detail.tokenConfirmation,
  };
  const signature = makeBountyAllotmentSignature(
    detail.timestamp, detail.optionCode, detail.tokenConfirmation, pathName, destinationMsisdn,
  );
  return postEncrypted(session, pathName, payload, signature);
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

/* ---------------- handler bot (semua pengguna, login chat pribadi) ---------------- */

function createXlHandler(deps) {
  const { ownerId, sendMessage, sendPhoto, answerCallback, sessions, formatRp, onDigitalBuy } = deps;
  /* Axis memakai mesin XL Axiata yang sama (satu backend CIAM/myXL),
   * tetapi label, callback, dan sesi terpisah dari XL. */
  const operator = deps.operator === 'axis' ? 'axis' : 'xl';
  const opLabel = operator === 'axis' ? 'Axis' : 'XL';
  const cbPrefix = operator + ':';
  function opText(text) {
    if (operator !== 'axis') return String(text);
    return String(text)
      .replace(/aplikasi myXL/g, 'aplikasi AXISnet')
      .replace(/\bmyXL\b/g, 'AXISnet')
      .replace(/\bXL\b/g, 'Axis');
  }
  function opRows(rows) {
    if (operator !== 'axis' || !rows) return rows;
    return rows.map((row) => row.map((b) => ({
      ...b,
      text: opText(b.text || ''),
      callback_data: b.callback_data && b.callback_data.startsWith('xl:')
        ? 'axis:' + b.callback_data.slice(3) : b.callback_data,
    })));
  }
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
  function menuRow() {
    return [{ text: 'Menu XL', callback_data: 'xl:menu' }];
  }
  async function send(ctx, text, rows) {
    const extra = rows ? { reply_markup: { inline_keyboard: opRows(rows) } } : {};
    await sendMessage(ctx.chatId, opText(text).slice(0, 3900), extra);
  }
  async function fail(ctx, err) {
    const msg = String((err && err.message) || err || '');
    let text = `Gagal: ${msg}`;
    if (msg.includes('REQUEST_NOT_ALLOWED')) {
      text = 'Paket ini tidak dibuka server XL untuk dibeli dari sini (REQUEST_NOT_ALLOWED). '
        + 'Biasanya paket bonus/Rp0 atau paket yang sudah aktif, hanya bisa dari aplikasi myXL.';
    } else if (msg.includes('GENERAL_ERROR_HANDLER')) {
      text = 'Server XL lagi error (GENERAL_ERROR_HANDLER). Coba lagi sebentar lagi.';
    }
    await send(ctx, text, [menuRow()]);
  }

  async function showMenu(ctx) {
    const session = sessions.get(ctx.userId);
    const lines = ['XL'];
    // Axis hanya di bot dan masih tahap percobaan; label ini hanya
    // untuk Axis, menu XL tidak berubah.
    if (operator === 'axis') {
      lines.push('Menu Axis ini masih tahap percobaan. Katalog paket Axis belum tersedia di bot: paket Axis ada di backend AXISnet, beda dari katalog XL, jadi Promo, Paket di Toko, Daftar Family, Tukar Bonus, dan Paket HOT XL tidak ditampilkan untuk Axis.');
    }
    if (session) lines.push(`Sudah login: ${session.phone}`);
    else lines.push('Belum login. Tekan Login XL, OTP dikirim lewat SMS.');
    const rows = [];
    if (!session) {
      rows.push([{ text: 'Login XL', callback_data: 'xl:login' }]);
    } else {
      rows.push([{ text: 'Profil & Pulsa', callback_data: 'xl:profile' }]);
      rows.push([{ text: 'Paket Saya', callback_data: 'xl:quota' }]);
      // Katalog Axis beda backend (AXISnet); menu katalog XL hanya
      // untuk XL. Axis cukup login/profil/paket saya sampai jalur
      // AXISnet terbukti.
      if (operator !== 'axis') {
        rows.push([{ text: 'Promo', callback_data: 'xl:segments' }]);
        rows.push([{ text: 'Daftar Family', callback_data: 'xl:family' }]);
        rows.push([{ text: 'Paket di Toko', callback_data: 'xl:store' }]);
        rows.push([{ text: 'Tukar Bonus', callback_data: 'xl:redeemables' }]);
        rows.push([{ text: 'Paket HOT', callback_data: 'xl:hot' }]);
      }
      rows.push([{ text: 'Notifikasi', callback_data: 'xl:notif' }]);
      rows.push([{ text: 'Poin & Tier', callback_data: 'xl:tier' }]);
      rows.push([{ text: 'Riwayat Transaksi', callback_data: 'xl:history' }]);
      if (operator !== 'axis') rows.push([{ text: 'Paket Tersimpan', callback_data: 'xl:bookmark' }]);
      rows.push([{ text: 'Keluar Login XL', callback_data: 'xl:logout' }]);
    }
    rows.push([{ text: 'Menu Utama', callback_data: 'menu' }]);
    await send(ctx, lines.join('\n'), rows);
    return true;
  }

  function requireSession(ctx) {
    const session = sessions.get(ctx.userId);
    return session || null;
  }

  /* Detail paket fork (ui/package/details.py): summary, benefit, addon,
   * T&C, lalu opsi beli pulsa/e-wallet/QRIS, redeem khusus
   * REDEEM_VOUCHER, bookmark hanya bila option_order != -1. */
  async function showDetail(ctx, optionCode, { optionOrder = -1, isEnterprise = false, familyCode = '', variantCode = '' } = {}) {
    const session = requireSession(ctx);
    if (!session) { await showMenu(ctx); return; }
    const st = stateFor(ctx.userId);
    try {
      const pkg = await getPackage(session, sessions, ctx.userId, optionCode, familyCode, variantCode);
      const opt = pkg.package_option || {};
      const fam = pkg.package_family || {};
      const variant = (pkg.package_detail_variant && typeof pkg.package_detail_variant === 'object')
        ? pkg.package_detail_variant : {};
      const price = Number(opt.price || 0);
      const paymentFor = fam.payment_for || 'BUY_PACKAGE';
      const title = [fam.name, variant.name, opt.name].filter(Boolean).join(' - ') || 'Paket XL';
      const detail = {
        optionCode,
        title,
        price,
        paymentFor,
        variantName: variant.name || '',
        optionName: opt.name || '',
        familyCode: fam.package_family_code || '',
        familyName: fam.name || '',
        tokenConfirmation: pkg.token_confirmation || '',
        timestamp: pkg.timestamp,
        optionOrder,
        isEnterprise,
      };
      st.detail = detail;
      st.buyContext = {
        name: title,
        items: [{
          item_code: optionCode,
          product_type: '',
          item_price: price,
          item_name: `${detail.variantName} ${detail.optionName}`.trim(),
          tax: 0,
          token_confirmation: detail.tokenConfirmation,
        }],
        paymentFor,
        overwriteAmount: -1,
        tokenConfirmationIdx: 0,
        amountIdx: -1,
      };
      const lines = [
        title,
        `Harga: ${fmtRp(price)}`,
        `Pembayaran: ${paymentFor}`,
      ];
      if (opt.validity) lines.push(`Masa aktif: ${opt.validity}`);
      if (opt.point !== undefined) lines.push(`Poin: ${opt.point}`);
      if (fam.plan_type) lines.push(`Jenis: ${fam.plan_type}`);
      if (detail.familyCode) lines.push(`Kode Family: ${detail.familyCode}`);
      const benefits = Array.isArray(opt.benefits) ? opt.benefits : [];
      if (benefits.length) {
        lines.push('', 'Manfaat:');
        for (const b of benefits.slice(0, 10)) {
          let extra = '';
          if (b.data_type === 'DATA' && b.total > 0) extra = ` - ${formatQuotaByte(b.total)}`;
          else if (b.data_type === 'VOICE' && b.total > 0) extra = ` - ${b.total / 60} menit`;
          else if (b.data_type === 'TEXT' && b.total > 0) extra = ` - ${b.total} SMS`;
          else if (b.total > 1024) extra = ` - ${formatQuotaByte(b.total)}`;
          else if (b.total) extra = ` - ${b.total}${b.data_type ? ` (${b.data_type})` : ''}`;
          if (b.is_unlimited) extra += ' Unlimited';
          lines.push(`- ${b.name || ''}${extra}`);
        }
      }
      const addons = await getAddons(session, sessions, ctx.userId, optionCode).catch(() => ({}));
      const addonNames = addons && typeof addons === 'object'
        ? Object.values(addons).filter((val) => val && val.name).map((val) => val.name)
        : [];
      if (addonNames.length) {
        lines.push('', 'Tambahan:');
        for (const name of addonNames.slice(0, 10)) lines.push(`- ${name}`);
      }
      detail.tnc = stripHtml(opt.tnc || '');
      const rows = [
        [{ text: 'Beli Pulsa', callback_data: 'xl:buy:BALANCE' }],
        [{ text: 'Beli E-Wallet', callback_data: 'xl:buy:EWALLET' }],
        [{ text: 'Beli QRIS', callback_data: 'xl:buy:QRIS' }],
        [{ text: `Beli Digital Admin ${fmtRp(price + 1500)}`, callback_data: 'xl:buy:DIGITAL' }],
      ];
      if (paymentFor === 'REDEEM_VOUCHER') {
        rows.push([{ text: 'Ambil Bonus (Bounty)', callback_data: 'xl:bounty' }]);
        rows.push([{ text: 'Kirim Bonus (Allotment)', callback_data: 'xl:allotment' }]);
        rows.push([{ text: 'Beli Poin (Loyalty)', callback_data: 'xl:loyalty' }]);
      }
      if (detail.tnc) {
        rows.push([{ text: 'Syarat & Ketentuan', callback_data: 'xl:tnc' }]);
      }
      if (optionOrder !== -1) {
        rows.push([{ text: 'Simpan Paket', callback_data: 'xl:savebm' }]);
      }
      rows.push(menuRow());
      await send(ctx, lines.join('\n'), rows);
    } catch (err) {
      await fail(ctx, err);
    }
  }

  /* Daftar paket satu family (ui/package/list.py). */
  async function showFamilyPackages(ctx, familyCode, isEnterprise = null) {
    const session = requireSession(ctx);
    if (!session) { await showMenu(ctx); return; }
    const st = stateFor(ctx.userId);
    try {
      const data = await getFamily(session, sessions, ctx.userId, familyCode, isEnterprise);
      if (!data) throw new Error('Gagal memuat data family.');
      const fam = data.package_family || {};
      const packages = [];
      const lines = [fam.name || 'Family', `Kode Family: ${familyCode}`];
      if (fam.package_family_type) lines.push(`Tipe: ${fam.package_family_type}`);
      for (const variant of data.package_variants || []) {
        lines.push('', variant.name || '');
        for (const option of variant.package_options || []) {
          packages.push({
            optionCode: option.package_option_code,
            name: `${variant.name} - ${option.name}`,
            price: Number(option.price || 0),
            optionOrder: option.order,
            isEnterprise: Boolean(isEnterprise),
          });
          lines.push(`${packages.length}. ${option.name} - ${fmtRp(option.price)}`);
        }
      }
      if (!packages.length) throw new Error('Tidak ada paket di family ini.');
      st.catalog = packages;
      const rows = packages.slice(0, 30).map((pkg, i) => [
        { text: `${i + 1}. ${pkg.name.slice(0, 40)} - ${fmtRp(pkg.price)}`, callback_data: `xl:pkg:${i}` },
      ]);
      rows.push(menuRow());
      await send(ctx, lines.join('\n'), rows);
    } catch (err) {
      await fail(ctx, err);
    }
  }

  /* Promo segments fork (ui/store/segments.py) + cabang PDP/PLP seperti
   * redeemables/circle fork: PDP action_param = option code,
   * PLP action_param = family code. Tanpa action_type dianggap PDP. */
  async function showSegments(ctx) {
    const session = requireSession(ctx);
    if (!session) { await showMenu(ctx); return; }
    const st = stateFor(ctx.userId);
    try {
      const segments = await getSegments(session, sessions, ctx.userId, false);
      const items = [];
      const lines = ['Promo'];
      for (const seg of segments) {
        const banners = Array.isArray(seg.banners) ? seg.banners : [];
        if (!banners.length) continue;
        lines.push('', seg.title || 'Paket');
        for (const banner of banners) {
          if (!banner.action_param) continue;
          items.push({
            actionType: banner.action_type || 'PDP',
            actionParam: String(banner.action_param),
            title: banner.title || 'Paket XL',
            price: Number(banner.discounted_price || banner.original_price || banner.price || 0),
          });
          lines.push(`${items.length}. ${banner.title || 'Paket XL'}${items[items.length - 1].price ? ` - ${fmtRp(items[items.length - 1].price)}` : ''}`);
          if (items.length >= 30) break;
        }
        if (items.length >= 30) break;
      }
      if (!items.length) throw new Error('Tidak ada segmen ditemukan.');
      st.segItems = items;
      const rows = items.map((item, i) => [
        { text: `${i + 1}. ${item.title.slice(0, 40)}${item.price ? ` - ${fmtRp(item.price)}` : ''}`, callback_data: `xl:seg:${i}` },
      ]);
      rows.push(menuRow());
      await send(ctx, lines.join('\n'), rows);
    } catch (err) {
      await fail(ctx, err);
    }
  }

  async function showFamilyList(ctx) {
    const session = requireSession(ctx);
    if (!session) { await showMenu(ctx); return; }
    const st = stateFor(ctx.userId);
    try {
      const families = await getFamilyList(session, sessions, ctx.userId, 'PREPAID', false);
      if (!families.length) throw new Error('Daftar family kosong dari server.');
      st.families = families;
      const lines = ['Daftar Family', ...families.slice(0, 30).map((f, i) => `${i + 1}. ${f.label || f.id || ''}`)];
      const rows = families.slice(0, 30).map((f, i) => [
        { text: `${i + 1}. ${String(f.label || f.id || '').slice(0, 45)}`, callback_data: `xl:fam:${i}` },
      ]);
      rows.push(menuRow());
      await send(ctx, lines.join('\n'), rows);
    } catch (err) {
      await fail(ctx, err);
    }
  }

  /* Store packages fork: results_price_only, 15 per halaman. */
  async function showStore(ctx, page = 0) {
    const session = requireSession(ctx);
    if (!session) { await showMenu(ctx); return; }
    const st = stateFor(ctx.userId);
    try {
      if (!st.storeItems || page === 0 && st.storePage === undefined) {
        st.storeItems = await getStorePackages(session, sessions, ctx.userId, 'PREPAID', false, operator);
      }
      const packages = st.storeItems || [];
      if (!packages.length) {
        if (operator === 'axis') {
          await send(ctx, 'Paket di Toko untuk nomor Axis kamu lagi kosong dari server. '
            + 'Coba lewat Promo, Daftar Family, atau Paket HOT di bawah ini.', [
            [{ text: 'Promo', callback_data: 'xl:segments' }],
            [{ text: 'Daftar Family', callback_data: 'xl:family' }],
            [{ text: 'Paket HOT', callback_data: 'xl:hot' }],
            menuRow(),
          ]);
          return;
        }
        throw new Error('Tidak ada paket di store.');
      }
      const pageSize = 15;
      const totalPages = Math.max(1, Math.ceil(packages.length / pageSize));
      const current = ((page % totalPages) + totalPages) % totalPages;
      st.storePage = current;
      const items = packages.slice(current * pageSize, (current + 1) * pageSize);
      const lines = [`Paket di Toko (${packages.length})`, `Halaman ${current + 1}/${totalPages}`];
      const rows = [];
      items.forEach((pkg, idx) => {
        const globalIdx = current * pageSize + idx;
        const name = pkg.title || pkg.package_name || pkg.name || 'Paket XL';
        const price = Number(pkg.discounted_price || pkg.original_price || pkg.price || 0);
        lines.push(`${idx + 1}. ${name} - ${fmtRp(price)}`);
        rows.push([{ text: `${idx + 1}. ${String(name).slice(0, 40)} - ${fmtRp(price)}`, callback_data: `xl:storepkg:${globalIdx}` }]);
      });
      rows.push([
        { text: 'Sebelumnya', callback_data: `xl:storepage:${current - 1}` },
        { text: 'Berikutnya', callback_data: `xl:storepage:${current + 1}` },
      ]);
      rows.push(menuRow());
      await send(ctx, lines.join('\n'), rows);
    } catch (err) {
      await fail(ctx, err);
    }
  }

  async function showRedeemables(ctx) {
    const session = requireSession(ctx);
    if (!session) { await showMenu(ctx); return; }
    const st = stateFor(ctx.userId);
    try {
      const categories = await getRedeemables(session, sessions, ctx.userId, false);
      const items = [];
      const lines = ['Tukar Bonus'];
      for (const cat of categories) {
        const pkgs = Array.isArray(cat.redeemables) ? cat.redeemables : [];
        if (!pkgs.length) continue;
        lines.push('', cat.category_name || 'Kategori');
        for (const pkg of pkgs) {
          items.push({
            actionType: pkg.action_type || '',
            actionParam: String(pkg.action_param || ''),
            name: pkg.name || 'Paket XL',
          });
          lines.push(`${items.length}. ${pkg.name || 'Paket XL'}`);
          if (items.length >= 30) break;
        }
        if (items.length >= 30) break;
      }
      if (!items.length) throw new Error('Tidak ada bonus yang bisa ditukar.');
      st.redeemItems = items;
      const rows = items.map((item, i) => [
        { text: `${i + 1}. ${item.name.slice(0, 45)}`, callback_data: `xl:red:${i}` },
      ]);
      rows.push(menuRow());
      await send(ctx, lines.join('\n'), rows);
    } catch (err) {
      await fail(ctx, err);
    }
  }

  async function showProfile(ctx) {
    const session = requireSession(ctx);
    if (!session) { await showMenu(ctx); return; }
    try {
      const profile = await getProfile(session, sessions, ctx.userId);
      const balance = await getBalance(session, sessions, ctx.userId);
      const lines = [`Nomor: ${session.phone}`];
      if (profile.name) lines.push(`Nama: ${profile.name}`);
      const subsType = profile.subscription_type || session.subscriptionType || '';
      if (subsType) lines.push(`Tipe: ${subsType}`);
      lines.push(`Pulsa: ${fmtRp(balance.remaining ?? balance.balance ?? 0)}`);
      if (balance.expired_at) {
        lines.push(`Masa aktif: ${new Date(Number(balance.expired_at) * 1000).toISOString().slice(0, 10)}`);
      }
      if (subsType === 'PREPAID') {
        const tier = await getTiering(session, sessions, ctx.userId).catch(() => ({}));
        if (tier.tier !== undefined) lines.push(`Tier: ${tier.tier}`);
        if (tier.current_point !== undefined) lines.push(`Poin: ${tier.current_point}`);
      }
      await send(ctx, lines.join('\n'), [menuRow()]);
    } catch (err) {
      await fail(ctx, err);
    }
  }

  async function showTier(ctx) {
    const session = requireSession(ctx);
    if (!session) { await showMenu(ctx); return; }
    try {
      const tier = await getTiering(session, sessions, ctx.userId);
      await send(ctx, [
        `Poin: ${tier.current_point ?? '-'}`,
        `Tier: ${tier.tier ?? '-'}`,
      ].join('\n'), [menuRow()]);
    } catch (err) {
      await fail(ctx, err);
    }
  }

  async function showHistory(ctx) {
    const session = requireSession(ctx);
    if (!session) { await showMenu(ctx); return; }
    try {
      const items = await getHistory(session, sessions, ctx.userId);
      if (!items.length) {
        await send(ctx, 'Tidak ada transaksi.', [menuRow()]);
        return;
      }
      const lines = ['Riwayat Transaksi'];
      for (const [i, tx] of items.slice(0, 15).entries()) {
        const ts = tx.timestamp
          ? new Date(Number(tx.timestamp) * 1000).toISOString().replace('T', ' ').slice(0, 19)
          : '';
        lines.push(`${i + 1}. ${ts} ${tx.title || ''}`);
        lines.push(`   ${tx.payment_method_label || ''} ${tx.payment_status || ''} ${fmtRp(tx.price || 0)}`);
      }
      await send(ctx, lines.join('\n'), [menuRow()]);
    } catch (err) {
      await fail(ctx, err);
    }
  }

  async function showNotifications(ctx) {
    const session = requireSession(ctx);
    if (!session) { await showMenu(ctx); return; }
    const st = stateFor(ctx.userId);
    try {
      const items = await getNotifications(session, sessions, ctx.userId);
      st.notifications = items;
      const unread = items.filter((n) => n.is_read === false).length;
      const lines = [`Notifikasi`, `Total: ${items.length} | Belum dibaca: ${unread}`];
      items.slice(0, 20).forEach((n, i) => {
        lines.push(`${i + 1}. ${n.is_read ? '[dibaca]' : '[baru]'} ${n.brief_message || n.title || ''}`);
      });
      const rows = [];
      if (unread) rows.push([{ text: 'Tandai Semua Dibaca', callback_data: 'xl:notifread' }]);
      rows.push(menuRow());
      await send(ctx, lines.join('\n'), rows);
    } catch (err) {
      await fail(ctx, err);
    }
  }

  /* Paket saya fork (fetch_my_packages): kuota, detail, unsubscribe. */
  async function showQuota(ctx) {
    const session = requireSession(ctx);
    if (!session) { await showMenu(ctx); return; }
    const st = stateFor(ctx.userId);
    try {
      const quotas = await getQuotas(session, sessions, ctx.userId);
      st.quotas = quotas;
      if (!quotas.length) {
        await send(ctx, 'Tidak ada kuota aktif terbaca.', [menuRow()]);
        return;
      }
      const lines = ['Paket Saya'];
      const rows = [];
      quotas.slice(0, 15).forEach((quota, i) => {
        lines.push('', `${i + 1}. ${quota.name || 'Paket XL'}`);
        if (quota.group_name) lines.push(`Grup: ${quota.group_name}`);
        for (const b of quota.benefits || []) {
          if (b.data_type === 'DATA') {
            lines.push(`- ${b.name || ''}: ${formatQuotaByte(b.remaining)} / ${formatQuotaByte(b.total)}`);
          } else if (b.data_type === 'VOICE') {
            lines.push(`- ${b.name || ''}: ${(Number(b.remaining || 0) / 60).toFixed(2)} / ${(Number(b.total || 0) / 60).toFixed(2)} menit`);
          } else if (b.data_type === 'TEXT') {
            lines.push(`- ${b.name || ''}: ${b.remaining || 0} / ${b.total || 0} SMS`);
          } else {
            lines.push(`- ${b.name || ''}: ${b.remaining || 0} / ${b.total || 0}`);
          }
        }
        rows.push([
          { text: `Detail ${i + 1}`, callback_data: `xl:quotadetail:${i}` },
          { text: `Berhenti ${i + 1}`, callback_data: `xl:quotaunsub:${i}` },
        ]);
      });
      rows.push(menuRow());
      await send(ctx, lines.join('\n'), rows);
    } catch (err) {
      await fail(ctx, err);
    }
  }

  /* HOT fork (ui/hot.py): tunggal + bundle dari xl-hot.json. */
  async function showHot(ctx) {
    const session = requireSession(ctx);
    if (!session) { await showMenu(ctx); return; }
    const st = stateFor(ctx.userId);
    try {
      const data = JSON.parse(fs.readFileSync(path.join(__dirname, 'xl-hot.json'), 'utf8'));
      const hot = data.hot || [];
      const bundles = data.bundles || [];
      st.hotItems = [
        ...hot.map((item) => ({ type: 'single', item })),
        ...bundles.map((item) => ({ type: 'bundle', item })),
      ];
      const lines = ['Paket HOT'];
      const rows = [];
      st.hotItems.slice(0, 30).forEach((entry, i) => {
        const label = entry.type === 'single'
          ? `${entry.item.family_name} - ${entry.item.variant_name} - ${entry.item.option_name}`
          : `${entry.item.name} - ${typeof entry.item.price === 'string' ? entry.item.price : fmtRp(entry.item.price)}`;
        lines.push(`${i + 1}. ${label}`);
        rows.push([{ text: `${i + 1}. ${label.slice(0, 45)}`, callback_data: `xl:hotpkg:${i}` }]);
      });
      rows.push(menuRow());
      await send(ctx, lines.join('\n'), rows);
    } catch (err) {
      await fail(ctx, err);
    }
  }

  async function openHot(ctx, index) {
    const session = requireSession(ctx);
    const st = stateFor(ctx.userId);
    const entry = st.hotItems && st.hotItems[index];
    if (!session || !entry) { await showMenu(ctx); return; }
    try {
      if (entry.type === 'single') {
        const selected = entry.item;
        const familyData = await getFamily(
          session, sessions, ctx.userId, selected.family_code, selected.is_enterprise,
        );
        if (!familyData) throw new Error('Gagal mengambil data family HOT.');
        let optionCode = null;
        for (const variant of familyData.package_variants || []) {
          if (variant.name !== selected.variant_name) continue;
          for (const option of variant.package_options || []) {
            if (option.order === selected.order) {
              optionCode = option.package_option_code;
              break;
            }
          }
          if (optionCode) break;
        }
        if (!optionCode) throw new Error('Opsi paket HOT tidak ditemukan.');
        await showDetail(ctx, optionCode, { isEnterprise: Boolean(selected.is_enterprise) });
        return;
      }
      const selected = entry.item;
      const items = [];
      let mainDetail = null;
      for (const pkg of selected.packages || []) {
        const detail = await getPackageDetails(
          session, sessions, ctx.userId,
          pkg.family_code, pkg.variant_code, pkg.order,
          pkg.is_enterprise, pkg.migration_type,
        );
        if (!mainDetail) mainDetail = detail;
        items.push({
          item_code: detail.package_option.package_option_code,
          product_type: '',
          item_price: detail.package_option.price,
          item_name: detail.package_option.name,
          tax: 0,
          token_confirmation: detail.token_confirmation,
        });
      }
      if (!items.length || !mainDetail) throw new Error('Paket bundle tidak tersedia.');
      st.detail = null;
      st.buyContext = {
        name: selected.name,
        items,
        paymentFor: selected.payment_for || 'BUY_PACKAGE',
        overwriteAmount: selected.overwrite_amount ?? -1,
        tokenConfirmationIdx: selected.token_confirmation_idx ?? 0,
        amountIdx: selected.amount_idx ?? -1,
      };
      const lines = [
        selected.name,
        `Harga bundle: ${typeof selected.price === 'string' ? selected.price : fmtRp(selected.price)}`,
      ];
      if (selected.detail) lines.push(`Detail: ${selected.detail}`);
      lines.push(`Harga item utama: ${fmtRp(mainDetail.package_option.price)}`);
      if (mainDetail.package_option.validity) {
        lines.push(`Masa aktif: ${mainDetail.package_option.validity}`);
      }
      const rows = [
        [{ text: 'Beli Pulsa', callback_data: 'xl:buy:BALANCE' }],
        [{ text: 'Beli E-Wallet', callback_data: 'xl:buy:EWALLET' }],
        [{ text: 'Beli QRIS', callback_data: 'xl:buy:QRIS' }],
        [{ text: 'Beli Digital Admin', callback_data: 'xl:buy:DIGITAL' }],
        menuRow(),
      ];
      await send(ctx, lines.join('\n'), rows);
    } catch (err) {
      await fail(ctx, err);
    }
  }

  /* Bookmark fork: skema {family_name, family_code, is_enterprise,
   * variant_name, option_name, order}, dedup family+variant+order. */
  function bookmarkFile(userId) {
    return path.join(__dirname, 'data', `xl-bookmark-${userId}.json`);
  }
  function loadBookmarks(userId) {
    try {
      const items = JSON.parse(fs.readFileSync(bookmarkFile(userId), 'utf8'));
      if (!Array.isArray(items)) return [];
      return items.filter((bm) => bm && bm.family_code && bm.family_name);
    } catch {
      return [];
    }
  }
  function saveBookmarks(userId, items) {
    const file = bookmarkFile(userId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(items, null, 2), { mode: 0o600 });
  }

  async function showBookmarks(ctx) {
    const st = stateFor(ctx.userId);
    const items = loadBookmarks(ctx.userId);
    st.bookmarks = items;
    if (!items.length) {
      await send(ctx, 'Belum ada paket tersimpan. Buka Daftar Family, tekan paket, simpan dari detail.', [menuRow()]);
      return;
    }
    const lines = ['Paket Tersimpan'];
    const rows = [];
    items.slice(0, 30).forEach((bm, i) => {
      const label = `${bm.family_name} - ${bm.variant_name} - ${bm.option_name}`;
      lines.push(`${i + 1}. ${label}`);
      rows.push([
        { text: `${i + 1}. ${label.slice(0, 40)}`, callback_data: `xl:bm:${i}` },
        { text: `Hapus ${i + 1}`, callback_data: `xl:bmdel:${i}` },
      ]);
    });
    rows.push(menuRow());
    await send(ctx, lines.join('\n'), rows);
  }

  async function openBookmark(ctx, index) {
    const session = requireSession(ctx);
    const st = stateFor(ctx.userId);
    const bm = (st.bookmarks || loadBookmarks(ctx.userId))[index];
    if (!session || !bm) { await showMenu(ctx); return; }
    try {
      const familyData = await getFamily(session, sessions, ctx.userId, bm.family_code, bm.is_enterprise);
      if (!familyData) throw new Error('Gagal mengambil data family paket tersimpan.');
      const detail = await getPackageDetails(
        session, sessions, ctx.userId, bm.family_code, bm.variant_name, bm.order, bm.is_enterprise,
      );
      const optionCode = detail && detail.package_option && detail.package_option.package_option_code;
      if (!optionCode) throw new Error('Detail paket tersimpan kosong dari server.');
      await showDetail(ctx, optionCode, { optionOrder: bm.order, isEnterprise: Boolean(bm.is_enterprise) });
    } catch (err) {
      await fail(ctx, err);
    }
  }

  /* ---------------- beli ---------------- */

  async function confirmBuy(ctx, method, walletNumber = '') {
    const st = stateFor(ctx.userId);
    const buy = st.buyContext;
    if (!buy) { await showMenu(ctx); return; }
    const amount = resolveAmount(buy.items, buy.overwriteAmount, buy.amountIdx);
    st.pendingBuy = { method, walletNumber };
    const methodLabel = method === 'BALANCE' ? 'Pulsa' : method;
    const lines = [
      `Beli ${buy.name}`,
      `Metode: ${methodLabel}`,
      `Total: ${fmtRp(amount)}`,
    ];
    if (method === 'BALANCE') {
      const session = requireSession(ctx);
      if (session) {
        const balance = await getBalance(session, sessions, ctx.userId).catch(() => null);
        if (balance) {
          const pulsa = Number(balance.remaining ?? 0);
          lines.push(`Pulsa kamu: ${fmtRp(pulsa)}`);
          if (buy.items.length === 1 && pulsa < amount) {
            lines.push('Pulsa tidak cukup untuk paket ini. Isi pulsa dulu atau bayar pakai QRIS/e-wallet.');
          }
        }
      }
      if (buy.overwriteAmount === -1 && buy.items.length > 1) {
        lines.push(`Pastikan pulsa KURANG DARI ${fmtRp(buy.items[buy.items.length - 1].item_price)}.`);
      }
    }
    if (walletNumber) lines.push(`Nomor e-wallet: ${walletNumber}`);
    await send(ctx, lines.join('\n'), [
      [{ text: 'Ya, Beli', callback_data: 'xl:buyok' }],
      [{ text: 'Batal', callback_data: 'xl:menu' }],
    ]);
  }

  async function executeBuy(ctx) {
    const session = requireSession(ctx);
    const st = stateFor(ctx.userId);
    const buy = st.buyContext;
    const pending = st.pendingBuy;
    if (!session || !buy || !pending) { await showMenu(ctx); return; }
    if (st.busy) {
      await send(ctx, 'Pembelian sebelumnya masih diproses, tunggu sebentar.', [menuRow()]);
      return;
    }
    st.busy = true;
    try {
      const res = await settle(session, sessions, ctx.userId, {
        items: buy.items,
        paymentFor: buy.paymentFor,
        method: pending.method,
        walletNumber: pending.walletNumber || '',
        overwriteAmount: buy.overwriteAmount,
        tokenConfirmationIdx: buy.tokenConfirmationIdx,
        amountIdx: buy.amountIdx,
      });
      if (!res || res.status !== 'SUCCESS') {
        throw new Error(serverMessage(res, 'Settlement ditolak server.'));
      }
      if (pending.method === 'QRIS') {
        const transactionCode = res.data && res.data.transaction_code;
        if (!transactionCode) throw new Error('Transaksi QRIS dibuat tapi kodenya kosong dari server.');
        const qrCode = await getQrisCode(session, sessions, ctx.userId, transactionCode);
        const amount = resolveAmount(buy.items, buy.overwriteAmount, buy.amountIdx);
        const caption = `QRIS ${buy.name}\nTotal: ${fmtRp(amount)}\nScan gambar QR ini untuk bayar.`;
        let sentPhoto = false;
        if (typeof sendPhoto === 'function') {
          try {
            const png = qrPngBuffer(qrCode);
            await sendPhoto(ctx.chatId,
              `data:image/png;base64,${png.toString('base64')}`,
              caption);
            sentPhoto = true;
          } catch {
            sentPhoto = false;
          }
        }
        if (sentPhoto) {
          await send(ctx, 'Kalau sudah bayar, paket aktif otomatis. Cek di Paket Saya.', [menuRow()]);
        } else {
          const qrB64 = Buffer.from(qrCode, 'utf8').toString('base64')
            .replace(/\+/g, '-').replace(/\//g, '_');
          await send(ctx, [
            caption,
            '',
            `Buka link ini untuk lihat QR-nya:\n${QRIS_VIEWER_URL}${qrB64}`,
          ].join('\n'), [menuRow()]);
        }
      } else if (pending.method === 'BALANCE') {
        await send(ctx, 'Permintaan pembelian terkirim. Kalau pulsa cukup, paket aktif dan ada SMS konfirmasi dari XL. Cek di Paket Saya.', [menuRow()]);
      } else if (pending.method === 'OVO') {
        await send(ctx, 'Transaksi OVO dibuat. Buka aplikasi OVO, cek notifikasi pembayaran, lalu selesaikan di sana.', [menuRow()]);
      } else {
        const deeplink = res.data && res.data.deeplink;
        const walletLabel = { DANA: 'DANA', SHOPEEPAY: 'ShopeePay', GOPAY: 'GoPay' }[pending.method] || 'e-wallet';
        if (deeplink && /^https?:\/\//i.test(deeplink)) {
          await send(ctx, `Transaksi ${walletLabel} dibuat. Tekan tombol di bawah untuk bayar, tidak perlu salin link.`, [
            [{ text: `Bayar di ${walletLabel}`, url: deeplink }],
            menuRow(),
          ]);
        } else {
          await send(ctx, `Transaksi ${walletLabel} dibuat, selesaikan pembayaran di aplikasi ${walletLabel}.`, [menuRow()]);
        }
      }
      st.pendingBuy = null;
    } catch (err) {
      await fail(ctx, err);
    } finally {
      st.busy = false;
    }
  }

  async function executeRedeem(ctx, kind, destinationMsisdn = '') {
    const session = requireSession(ctx);
    const st = stateFor(ctx.userId);
    if (!session || !st.detail) { await showMenu(ctx); return; }
    if (st.busy) {
      await send(ctx, 'Proses sebelumnya masih berjalan, tunggu sebentar.', [menuRow()]);
      return;
    }
    st.busy = true;
    try {
      let res;
      if (kind === 'bounty') res = await settleBounty(session, st.detail);
      else if (kind === 'loyalty') res = await settleLoyalty(session, st.detail);
      else res = await bountyAllotment(session, st.detail, destinationMsisdn);
      if (!res || res.status !== 'SUCCESS') {
        throw new Error(serverMessage(res, 'Redeem ditolak server.'));
      }
      await send(ctx, kind === 'loyalty' ? 'Klaim loyalty berhasil.' : 'Bounty berhasil diklaim.', [menuRow()]);
    } catch (err) {
      await fail(ctx, err);
    } finally {
      st.busy = false;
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
        await send(ctx, 'Nomor tidak valid. Kirim nomor XL yang benar, atau ketik /batal.');
        return true;
      }
      st.step = null;
      await send(ctx, `Mengirim OTP ke ${norm.national}...`);
      try {
        const otp = await requestOtp(norm.national);
        st.pendingPhone = otp.phone;
        st.pendingMsisdn = otp.msisdn;
        st.pendingSubscriberId = otp.subscriberId;
        st.step = 'xl_await_otp';
        st.otpAttempts = 0;
        await send(ctx, 'OTP terkirim lewat SMS. Kirim kode OTP 6 digit ke sini. Jangan kirim ke grup atau chat lain.');
      } catch (err) {
        await fail(ctx, err);
      }
      return true;
    }

    if (st.step === 'xl_await_otp') {
      const code = text.replace(/\D/g, '');
      if (code.length !== 6) {
        await send(ctx, 'Kode OTP harus 6 digit. Kirim ulang, atau ketik /batal.');
        return true;
      }
      try {
        const tokens = await submitOtp('SMS', st.pendingMsisdn, code);
        const session = {
          phone: st.pendingPhone,
          msisdn: st.pendingMsisdn,
          subscriberId: st.pendingSubscriberId || '',
          subscriptionType: '',
          idToken: tokens.id_token,
          accessToken: tokens.access_token || '',
          refreshToken: tokens.refresh_token || '',
          updatedAt: new Date().toISOString(),
        };
        const profile = await getProfile(session, null, null).catch(() => ({}));
        if (profile.subscriber_id) session.subscriberId = profile.subscriber_id;
        if (profile.subscription_type) session.subscriptionType = profile.subscription_type;
        sessions.set(ctx.userId, session);
        st.step = null;
        st.pendingPhone = null;
        st.pendingMsisdn = null;
        st.pendingSubscriberId = null;
        await send(ctx, `Login XL berhasil: ${session.phone}`);
        await showMenu(ctx);
      } catch (err) {
        st.otpAttempts = (st.otpAttempts || 0) + 1;
        if (st.otpAttempts >= 5) {
          st.step = null;
          await send(ctx, `Login gagal: ${err.message}\nCoba lagi dari menu Login XL untuk OTP baru.`, [menuRow()]);
        } else {
          await send(ctx, `Login gagal: ${err.message}\nKirim OTP yang benar, atau ketik /batal.`);
        }
      }
      return true;
    }

    if (st.step === 'xl_await_wallet') {
      const walletNumber = text.replace(/\D/g, '');
      if (!walletNumber.startsWith('08') || walletNumber.length < 10 || walletNumber.length > 13) {
        await send(ctx, 'Nomor wallet tidak valid. Harus diawali 08 dan 10-13 digit, atau ketik /batal.');
        return true;
      }
      const method = st.pendingWalletMethod;
      st.step = null;
      st.pendingWalletMethod = null;
      await confirmBuy(ctx, method, walletNumber);
      return true;
    }

    if (st.step === 'xl_await_allotment') {
      const destination = text.replace(/\D/g, '');
      if (!destination.startsWith('62') || destination.length < 11 || destination.length > 15) {
        await send(ctx, 'Nomor tujuan tidak valid. Kirim format 62..., atau ketik /batal.');
        return true;
      }
      st.step = null;
      await executeRedeem(ctx, 'allotment', destination);
      return true;
    }

    return false;
  }

  async function handleCallback(cb) {
    if (!cb || !cb.from) return false;
    const rawData = cb.data || '';
    if (!rawData.startsWith(cbPrefix)) return false;
    const data = 'xl:' + rawData.slice(cbPrefix.length);
    const ctx = {
      chatId: cb.message && cb.message.chat ? cb.message.chat.id : cb.from.id,
      userId: cb.from.id,
    };
    if (cb.message && cb.message.chat && cb.message.chat.type && cb.message.chat.type !== 'private') {
      if (typeof answerCallback === 'function') {
        await answerCallback(cb.id, `${opLabel} hanya di chat pribadi bot, bukan di grup.`, true).catch(() => {});
      }
      return true;
    }
    if (typeof answerCallback === 'function') {
      const loading = /detail|storepkg|seg:|red:|hotpkg|pkg:|fam:/.test(data) ? 'Membuka, tunggu sebentar...' : undefined;
      await answerCallback(cb.id, loading).catch(() => {});
    }
    const st = stateFor(ctx.userId);
    const session = requireSession(ctx);

    try {
      if (data === 'xl:menu') {
        await showMenu(ctx);
      } else if (data === 'xl:login') {
        st.step = 'xl_await_number';
        await send(ctx, 'Kirim nomor XL kamu. Ketik /batal untuk membatalkan.');
      } else if (data === 'xl:logout') {
        sessions.delete(ctx.userId);
        reset(ctx.userId);
        await send(ctx, 'Sudah keluar login XL. Sesi dihapus.');
        await showMenu(ctx);
      } else if (!session) {
        await showMenu(ctx);
      } else if (data === 'xl:profile') {
        await showProfile(ctx);
      } else if (data === 'xl:tier') {
        await showTier(ctx);
      } else if (data === 'xl:history') {
        await showHistory(ctx);
      } else if (data === 'xl:notif') {
        await showNotifications(ctx);
      } else if (data === 'xl:notifread') {
        for (const n of st.notifications || []) {
          if (n.is_read === false) {
            await markNotificationRead(session, sessions, ctx.userId, n.id || '');
          }
        }
        await send(ctx, 'Semua notifikasi ditandai dibaca.', [menuRow()]);
      } else if (data === 'xl:quota') {
        await showQuota(ctx);
      } else if (data.startsWith('xl:quotadetail:')) {
        const quota = (st.quotas || [])[Number(data.slice('xl:quotadetail:'.length))];
        if (!quota) await showQuota(ctx);
        else await showDetail(ctx, quota.quota_code, {});
      } else if (data.startsWith('xl:quotaunsubok:')) {
        const quota = (st.quotas || [])[Number(data.slice('xl:quotaunsubok:'.length))];
        if (!quota) await showQuota(ctx);
        else {
          const ok = await unsubscribe(session, sessions, ctx.userId, quota);
          await send(ctx, ok ? 'Berhenti berlangganan berhasil.' : 'Gagal berhenti berlangganan.', [menuRow()]);
        }
      } else if (data.startsWith('xl:quotaunsub:')) {
        const idx = Number(data.slice('xl:quotaunsub:'.length));
        const quota = (st.quotas || [])[idx];
        if (!quota) await showQuota(ctx);
        else {
          await send(ctx, `Berhenti berlangganan dari ${quota.name || 'paket ini'}?`, [
            [{ text: 'Ya, Berhenti', callback_data: `xl:quotaunsubok:${idx}` }],
            [{ text: 'Batal', callback_data: 'xl:quota' }],
          ]);
        }
      } else if (operator === 'axis' && /^xl:(segments|seg:|family|fam:|store|storepkg|redeemables|red:|hot|hotpkg|bookmark|pkg:|detail)/.test(data)) {
        await send(ctx, 'Katalog paket Axis belum tersedia di bot. Paket Axis ada di backend AXISnet, beda dari katalog XL, jadi menu katalog XL tidak dibuka untuk Axis. Yang bisa sekarang: Profil & Pulsa dan Paket Saya.', [menuRow()]);
      } else if (data === 'xl:segments') {
        await showSegments(ctx);
      } else if (data.startsWith('xl:seg:')) {
        const item = (st.segItems || [])[Number(data.slice('xl:seg:'.length))];
        if (!item) await showSegments(ctx);
        else if (item.actionType === 'PDP') await showDetail(ctx, item.actionParam, {});
        else if (item.actionType === 'PLP') await showFamilyPackages(ctx, item.actionParam, null);
        else {
          console.error(`[xl] aksi belum ditangani type=${item.actionType} param_len=${String(item.actionParam || '').length}`);
          await send(ctx, 'Menu ini dari server XL belum bisa dibuka dari bot. Di fork Ah-Si-Ata juga belum ditangani. Coba menu Poin & Tier atau Tukar Bonus yang lain.', [menuRow()]);
        }
      } else if (data === 'xl:family') {
        await showFamilyList(ctx);
      } else if (data.startsWith('xl:fam:')) {
        const fam = (st.families || [])[Number(data.slice('xl:fam:'.length))];
        if (!fam) await showFamilyList(ctx);
        else await showFamilyPackages(ctx, fam.id || '', false);
      } else if (data === 'xl:store') {
        st.storeItems = null;
        st.storePage = undefined;
        await showStore(ctx, 0);
      } else if (data.startsWith('xl:storepage:')) {
        await showStore(ctx, Number(data.slice('xl:storepage:'.length)) || 0);
      } else if (data.startsWith('xl:storepkg:')) {
        const pkg = (st.storeItems || [])[Number(data.slice('xl:storepkg:'.length))];
        if (!pkg) {
          await showStore(ctx, st.storePage || 0);
        } else if (pkg.action_type === 'PDP' && pkg.action_param) {
          await showDetail(ctx, pkg.action_param, { isEnterprise: false });
        } else if (pkg.action_type === 'PLP' && pkg.action_param) {
          await showFamilyPackages(ctx, pkg.action_param, null);
        } else if (pkg.package_option_code) {
          await showDetail(ctx, pkg.package_option_code, { isEnterprise: false });
        } else {
          console.error(`[xl] toko item tanpa aksi dikenal type=${pkg.action_type || ''} title=${pkg.title || ''}`);
          await send(ctx, 'Paket ini tidak bisa dibuka dari bot. Coba lewat Daftar Family.', [menuRow()]);
        }
      } else if (data === 'xl:redeemables') {
        await showRedeemables(ctx);
      } else if (data.startsWith('xl:red:')) {
        const item = (st.redeemItems || [])[Number(data.slice('xl:red:'.length))];
        if (!item) await showRedeemables(ctx);
        else if (item.actionType === 'PLP') await showFamilyPackages(ctx, item.actionParam, null);
        else if (item.actionType === 'PDP') await showDetail(ctx, item.actionParam, {});
        else {
          console.error(`[xl] aksi belum ditangani type=${item.actionType} param_len=${String(item.actionParam || '').length}`);
          await send(ctx, 'Menu ini dari server XL belum bisa dibuka dari bot. Di fork Ah-Si-Ata juga belum ditangani. Coba menu Poin & Tier atau Tukar Bonus yang lain.', [menuRow()]);
        }
      } else if (data === 'xl:hot') {
        await showHot(ctx);
      } else if (data.startsWith('xl:hotpkg:')) {
        await openHot(ctx, Number(data.slice('xl:hotpkg:'.length)));
      } else if (data.startsWith('xl:pkg:')) {
        const pkg = (st.catalog || [])[Number(data.slice('xl:pkg:'.length))];
        if (!pkg) await showMenu(ctx);
        else {
          await showDetail(ctx, pkg.optionCode, {
            optionOrder: pkg.optionOrder ?? -1,
            isEnterprise: Boolean(pkg.isEnterprise),
          });
        }
      } else if (data === 'xl:bookmark') {
        await showBookmarks(ctx);
      } else if (data.startsWith('xl:bmdel:')) {
        const idx = Number(data.slice('xl:bmdel:'.length));
        const items = loadBookmarks(ctx.userId);
        if (items[idx]) {
          items.splice(idx, 1);
          saveBookmarks(ctx.userId, items);
        }
        await showBookmarks(ctx);
      } else if (data.startsWith('xl:bm:')) {
        await openBookmark(ctx, Number(data.slice('xl:bm:'.length)));
      } else if (data === 'xl:savebm') {
        if (!st.detail || st.detail.optionOrder === -1) {
          await send(ctx, 'Paket hanya bisa disimpan dari daftar family.', [menuRow()]);
        } else {
          const items = loadBookmarks(ctx.userId);
          const entry = {
            family_name: st.detail.familyName,
            family_code: st.detail.familyCode,
            is_enterprise: Boolean(st.detail.isEnterprise),
            variant_name: st.detail.variantName,
            option_name: st.detail.optionName,
            order: st.detail.optionOrder,
          };
          const exists = items.some((bm) => bm.family_code === entry.family_code
            && bm.variant_name === entry.variant_name && bm.order === entry.order);
          if (!exists) {
            items.push(entry);
            saveBookmarks(ctx.userId, items);
          }
          await send(ctx, exists ? 'Paket sudah tersimpan.' : 'Paket disimpan.', [menuRow()]);
        }
      } else if (data === 'xl:tnc') {
        const tnc = (st.detail && st.detail.tnc) || '';
        if (!tnc) await send(ctx, 'Tidak ada Syarat & Ketentuan untuk paket ini.', [menuRow()]);
        else {
          for (let i = 0; i < tnc.length; i += 3500) {
            const last = i + 3500 >= tnc.length;
            await send(ctx, tnc.slice(i, i + 3500), last ? [menuRow()] : undefined);
          }
        }
      } else if (data === 'xl:buy:DIGITAL') {
        const buy = st.buyContext;
        const session = requireSession(ctx);
        if (!buy || !session || typeof onDigitalBuy !== 'function') { await showMenu(ctx); }
        else {
          await onDigitalBuy(ctx, {
            mdn: session.phone || session.msisdn || '',
            sku: buy.items.map((i) => i.item_code).join('+'),
            name: buy.name,
            price: resolveAmount(buy.items, buy.overwriteAmount, buy.amountIdx),
            // Snapshot untuk membelikan paket sesudah bukti cocok.
            // token_confirmation TIDAK disimpan; diambil segar ulang
            // dari getPackage tiap item saat settlement QRIS dibuat.
            xlBuy: {
              items: buy.items.map((i) => ({ item_code: i.item_code })),
              paymentFor: buy.paymentFor,
              overwriteAmount: buy.overwriteAmount,
              tokenConfirmationIdx: buy.tokenConfirmationIdx,
              amountIdx: buy.amountIdx,
            },
          });
        }
      } else if (data === 'xl:buy:BALANCE' || data === 'xl:buy:QRIS') {
        await confirmBuy(ctx, data.slice('xl:buy:'.length));
      } else if (data === 'xl:buy:EWALLET') {
        await send(ctx, 'Pilih e-wallet:', [
          [{ text: 'DANA', callback_data: 'xl:wallet:DANA' }],
          [{ text: 'ShopeePay', callback_data: 'xl:wallet:SHOPEEPAY' }],
          [{ text: 'GoPay', callback_data: 'xl:wallet:GOPAY' }],
          [{ text: 'OVO', callback_data: 'xl:wallet:OVO' }],
          [{ text: 'Batal', callback_data: 'xl:menu' }],
        ]);
      } else if (data.startsWith('xl:wallet:')) {
        const method = data.slice('xl:wallet:'.length);
        if (method === 'DANA' || method === 'OVO') {
          st.step = 'xl_await_wallet';
          st.pendingWalletMethod = method;
          await send(ctx, `Kirim nomor ${method} kamu (diawali 08). Ketik /batal untuk membatalkan.`);
        } else {
          await confirmBuy(ctx, method, '');
        }
      } else if (data === 'xl:buyok') {
        await executeBuy(ctx);
      } else if (data === 'xl:bounty') {
        await executeRedeem(ctx, 'bounty');
      } else if (data === 'xl:loyalty') {
        await executeRedeem(ctx, 'loyalty');
      } else if (data === 'xl:allotment') {
        st.step = 'xl_await_allotment';
        await send(ctx, 'Kirim nomor tujuan format 62... Ketik /batal untuk membatalkan.');
      } else {
        await showMenu(ctx);
      }
    } catch (err) {
      await fail(ctx, err).catch(() => {});
    }
    return true;
  }

  return { showMenu, handleMessage, handleCallback, reset, isOwner };
}

/* API untuk web: fungsi yang sama dipakai handler bot. */
async function loginWithOtp(pending, code) {
  const tokens = await submitOtp('SMS', pending.msisdn, code);
  const session = {
    phone: pending.phone,
    msisdn: pending.msisdn,
    subscriberId: pending.subscriberId || '',
    subscriptionType: '',
    idToken: tokens.id_token,
    accessToken: tokens.access_token || '',
    refreshToken: tokens.refresh_token || '',
    updatedAt: new Date().toISOString(),
  };
  const profile = await getProfile(session, null, null).catch(() => ({}));
  if (profile.subscriber_id) session.subscriberId = profile.subscriber_id;
  if (profile.subscription_type) session.subscriptionType = profile.subscription_type;
  return session;
}

const xlApi = {
  normalizePhone,
  requestOtp,
  loginWithOtp,
  getProfile,
  getBalance,
  getTiering,
  getQuotas,
  getHistory,
  getNotifications,
  markNotificationRead,
  getSegments,
  getFamilyList,
  getStorePackages,
  getRedeemables,
  getFamily,
  getPackage,
  getAddons,
  getPackageDetails,
  unsubscribe,
  settle,
  getQrisCode,
  resolveAmount,
  qrPngBuffer,
  stripHtml,
  formatQuotaByte,
};

module.exports = {
  createXlHandler,
  createXlSessionsStore,
  xlApi,
  _internals: {
    normalizePhone,
    tsGmt7WithoutColon,
    javaLikeTimestamp,
    encryptXdata,
    decryptXdata,
    makeAxApiSignature,
    resolveAmount,
  },
};

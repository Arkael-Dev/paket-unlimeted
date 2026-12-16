'use strict';

/**
 * Modul tes Telkomsel khusus owner untuk bot Paket Arkael.
 *
 * Provider ditulis ulang sendiri dari pengamatan alur login web
 * MyTelkomsel (OTP SMS -> OAuth code -> access/id token, lalu API
 * dashboard dengan header token terenkripsi). Bukan salinan repo
 * pihak ketiga. Fitur tahap tes: login OTP, profil/saldo/masa
 * aktif, kuota, paket rekomendasi + detail, beli potong pulsa untuk
 * nomor login sendiri sesudah konfirmasi. Tanpa auto-buy, tanpa
 * gift/dor ke nomor lain, tanpa by.U.
 *
 * Sesi disimpan terenkripsi AES-256-GCM (SESSION_SECRET yang sama
 * dengan sesi Smartfren, file terpisah data/telkomsel-sessions.enc)
 * dengan kunci per Telegram ID + operator. OTP tidak pernah
 * disimpan atau dicetak ke log; state login sementara hanya di
 * memori dan kedaluwarsa sendiri.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { detectOperator, normalizePhone } = require('./operator');

const CIAM_BASE = 'https://ciam.telkomsel.com';
const CIAM_REALM = 'tsel';
// Issuer callback live berbentuk https://am/am/oauth2/... (host
// 'am'), bukan host CIAM. Jalur issuer sebagai endpoint token
// terbukti ditolak WAF HTTP 432. Konstanta ini hanya diagnostik:
// iss tidak boleh menggagalkan login (authorize 302 + code valid
// pernah diblokir gerbang iss); endpoint token tetap /iam/v1/...
const OAUTH_ISSUER = 'https://am/am/oauth2/tsel/mytelkomsel/web';
const LOGIN_ORIGIN = 'https://my.telkomsel.com';
const API_BASE = 'https://tdw.telkomsel.com';
const REDIRECT_URI = 'https://my.telkomsel.com/web/callback';
const WEB_APP_VERSION = '2.0.0';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36';

// Identitas klien web MyTelkomsel; wajib ada supaya alur OAuth web
// diterima server. Nilainya tidak pernah ditampilkan ke pengguna/log.
// Bukti live 16 Des: PKCE penuh gagal minta OTP errorCode 4001;
// hibrida OTP client lama lolos minta/submit OTP tetapi authorize
// PKCE gagal HTTP 400 errorCode 4001. Client PKCE ditolak pada
// kondisi sekarang, jadi semua tahap memakai client lama non-PKCE.
const CLIENT_ID = 'e7126474617aa39eb9e484233c9b0649';
const CLIENT_SECRET = 'P@ssw0rd';
const PAYLOAD_PASSWORD = 'production';

const MAX_OTP_ATTEMPTS = 3;
const LOGIN_STATE_TTL_MS = 5 * 60 * 1000;
const BUY_CONFIRM_TTL_MS = 5 * 60 * 1000;
const PAGE_SIZE = 8;

/* ---------------- util ---------------- */

function parsePrice(value) {
  const digits = String(value ?? '').replace(/[^\d]/g, '');
  return digits ? Number(digits) : null;
}

function stripHtml(text) {
  return String(text || '')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<\/li>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Turunan kunci EVP_BytesToKey (MD5, tanpa salt) seperti klien web. */
function evpBytesToKey(password, keyLen, ivLen) {
  const pass = Buffer.from(password, 'utf8');
  const parts = [];
  let prev = Buffer.alloc(0);
  let total = 0;
  while (total < keyLen + ivLen) {
    prev = crypto.createHash('md5').update(Buffer.concat([prev, pass])).digest();
    parts.push(prev);
    total += prev.length;
  }
  const material = Buffer.concat(parts);
  return { key: material.subarray(0, keyLen), iv: material.subarray(keyLen, keyLen + ivLen) };
}

/** Enkripsi payload header token: AES-128-OFB, hasil base64. */
function encryptPayload(plaintext) {
  const { key, iv } = evpBytesToKey(PAYLOAD_PASSWORD, 16, 16);
  const cipher = crypto.createCipheriv('aes-128-ofb', key, iv);
  return Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]).toString(
    'base64',
  );
}

function authHeaderValues(accessToken, idToken, now = new Date()) {
  const timestamp = now.toISOString().replace(/\.\d{3}Z$/, 'Z');
  return {
    accessAuth: `Bearer ${encryptPayload(JSON.stringify({ accessToken, timestamp }))}`,
    authorization: `Bearer ${encryptPayload(JSON.stringify({ token: idToken, timestamp }))}`,
  };
}

function randomDeviceId() {
  const hex = (bytes) => crypto.randomBytes(bytes).toString('hex');
  return `${hex(4)}-${hex(2)}-${hex(2)}-${hex(2)}-${hex(6)}`;
}


function cookieValue(setCookies, name) {
  for (const cookie of setCookies || []) {
    const first = String(cookie).split(';')[0].trim();
    if (first.startsWith(`${name}=`)) return first;
  }
  return '';
}

/**
 * Jar cookie seperti browser (credentials: 'include' di web):
 * SEMUA Set-Cookie dari tiap tahap disimpan dan dikirim lagi ke
 * tahap berikutnya, nilai terbaru menang. Bot lama hanya mengambil
 * amlbcookie + iPlanetDirectoryPro dan membuang cookie lain dari
 * authenticate/authorize; code otorisasi bisa terikat cookie yang
 * dibuang itu sehingga tukar token ditolak invalid_client.
 */
function mergeCookies(jar, setCookies) {
  const map = new Map();
  for (const part of String(jar || '').split(';')) {
    const first = part.trim();
    const eq = first.indexOf('=');
    if (eq > 0) map.set(first.slice(0, eq), first);
  }
  for (const cookie of setCookies || []) {
    const first = String(cookie).split(';')[0].trim();
    const eq = first.indexOf('=');
    if (eq > 0) map.set(first.slice(0, eq), first);
  }
  return [...map.values()].join('; ');
}

function cookieNames(jar) {
  return String(jar || '')
    .split(';')
    .map((part) => part.trim().split('=')[0])
    .filter((name) => /^[A-Za-z0-9_-]+$/.test(name));
}

/**
 * Encode parameter OAuth seperti qs.stringify di web MyTelkomsel:
 * urutan kunci sesuai urutan sisip (grant_type, redirect_uri,
 * client_id, client_secret, code, response_type), spasi jadi %20,
 * karakter khusus (termasuk @ pada client_secret) di-percent-encode.
 * Urutan alfabetis ala Go yang dipakai sebelumnya tidak sama
 * dengan yang dikirim browser.
 */
function encodeOAuthParams(params) {
  const encode = (value) =>
    encodeURIComponent(String(value)).replace(
      /[!'()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    );
  return Object.keys(params)
    .map((key) => `${encode(key)}=${encode(params[key])}`)
    .join('&');
}

function serverDetailValue(value, depth = 0) {
  if (value === undefined || value === null || depth > 2) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value).trim();
  }
  if (Array.isArray(value)) {
    return value
      .map((item) => serverDetailValue(item, depth + 1))
      .filter(Boolean)
      .filter((item, index, all) => all.indexOf(item) === index)
      .join(', ');
  }
  if (typeof value === 'object') {
    // Hanya field diagnostik yang dikenal. Jangan dump objek server
    // apa adanya karena bisa membawa token, code, atau nomor.
    return [
      ['error', value.error],
      ['error_description', value.error_description],
      ['kode', value.code],
      ['pesan', value.message],
      ['detail', value.detail],
      ['reason', value.reason],
      ['error_code', value.error_code],
      ['errorCode', value.errorCode],
      ['description', value.description],
      ['cause', value.cause],
    ]
      .map(([label, item]) => {
        const text = serverDetailValue(item, depth + 1);
        return text ? `${label}: ${text}` : '';
      })
      .filter(Boolean)
      .join('; ');
  }
  return '';
}

function safeServerDetail(source, sensitive = []) {
  let value = '';
  if (source && typeof source === 'object') {
    value = serverDetailValue(source);
    // Field detail dari server wajib selalu terlihat: nilainya
    // sesudah sanitasi di bawah, atau "kosong" bila memang kosong /
    // tidak ada field diagnostik yang dikenal di dalamnya.
    if (!Array.isArray(source) && Object.prototype.hasOwnProperty.call(source, 'detail')) {
      if (!/(^|; )detail:/.test(value)) {
        let detailText = serverDetailValue(source.detail);
        if (!detailText && source.detail && typeof source.detail === 'object') {
          const keys = Object.keys(source.detail)
            .filter((k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
            .slice(0, 8);
          if (keys.length) detailText = `field ${keys.join(',')}`;
        }
        value = [value, `detail: ${detailText || 'kosong'}`].filter(Boolean).join('; ');
      }
    }
  } else if (source) {
    value = String(source);
  }
  value = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  for (const secret of [CLIENT_SECRET, ...sensitive]) {
    const needle = String(secret || '');
    if (needle) value = value.split(needle).join('[dirahasiakan]');
  }
  value = value
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [dirahasiakan]')
    .replace(
      /(["']?\b(?:client_secret|code_verifier|code_challenge|access_token|id_token|refresh_token|tokenId|authId|code|otp)["']?\s*[:=]\s*["']?)[^&\s"',;]+/gi,
      '$1[dirahasiakan]',
    )
    .replace(/(?:\+?62|0)8(?:[\s-]?\d){7,12}\b/g, '[nomor dirahasiakan]')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[dirahasiakan]');
  return value.slice(0, 320);
}

function rawServerBody(source, sensitive = []) {
  let text = source && typeof source === 'object' ? JSON.stringify(source) : String(source || '');
  for (const secret of [CLIENT_SECRET, ...sensitive]) {
    const needle = String(secret || '');
    if (needle) text = text.split(needle).join('[dirahasiakan]');
  }
  return text
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [dirahasiakan]')
    .replace(
      /(["']?\b(?:client_secret|code_verifier|code_challenge|access_token|id_token|refresh_token|tokenId|authId|otp)["']?\s*[:=]\s*["']?)[^&\s"',;}]+/gi,
      '$1[dirahasiakan]',
    )
    .replace(/(?:\+?62|0)8(?:[\s-]?\d){7,12}\b/g, '[nomor dirahasiakan]')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[dirahasiakan]')
    .slice(0, 2000);
}

function stageError(stage, status, source, sensitive, code, diag = '') {
  console.error(
    `[telkomsel] tahap=${stage} http=${status} body=${rawServerBody(source, sensitive)}`,
  );
  const detail = safeServerDetail(source, sensitive);
  const fields =
    source && typeof source === 'object' && !Array.isArray(source)
      ? Object.keys(source).filter((k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k)).slice(0, 8)
      : [];
  const parts = [detail, fields.length ? `field server: ${fields.join(',')}` : '', diag].filter(Boolean);
  return new TelkomselError(
    `Login gagal di tahap ${stage} (HTTP ${status})${parts.length ? `: ${parts.join('; ')}` : ''}.`,
    code,
  );
}

class TelkomselError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code || 'TELKOMSEL';
  }
}

/* ---------------- provider ---------------- */

function createTelkomselProvider(options = {}) {
  const fetchImpl = options.fetch || globalThis.fetch;
  const timeoutMs = options.timeoutMs || 30000;

  async function rawRequest(url, init = {}) {
    let res;
    try {
      res = await fetchImpl(url, {
        ...init,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new TelkomselError(`Jaringan ke server Telkomsel gagal: ${err.message}`);
    }
    const text = await res.text().catch(() => '');
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    const setCookies =
      res.headers && typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : [];
    return {
      status: res.status,
      json,
      location: res.headers && res.headers.get ? res.headers.get('location') || '' : '',
      setCookies,
      text,
    };
  }

  function browserHeaders(extra = {}) {
    // Header yang benar-benar dipasang kode web: Accept saja, plus
    // Content-Type/AM-* per tahap. Origin/Referer ditambah browser
    // untuk fetch CORS cross-origin. Header Sec-Ch-Ua/Sec-Fetch/
    // Priority/DNT palsu dari Node dibuang: sidik jari TLS Node
    // tidak cocok dengan klaim Chrome itu.
    return {
      'User-Agent': USER_AGENT,
      Accept: 'application/json',
      Origin: LOGIN_ORIGIN,
      Referer: `${LOGIN_ORIGIN}/`,
      ...extra,
    };
  }

  const authenticateUrl =
    `${CIAM_BASE}/iam/v1/realms/${CIAM_REALM}/authenticate` +
    '?authIndexType=service&authIndexValue=phoneLogin';

  /** Minta OTP SMS. Mengembalikan state sementara (memori saja). */
  async function requestOtp(phone) {
    const normalized = normalizePhone(phone);
    if (!normalized) throw new TelkomselError('Nomor tidak valid.');
    const res = await rawRequest(authenticateUrl, {
      method: 'POST',
      headers: browserHeaders({
        'Content-Type': 'application/json',
        'Am-Phonenumber': `+${normalized}`,
        'Am-Clientid': CLIENT_ID,
        'Am-Send': 'otp',
      }),
      body: '',
    });
    if (res.status !== 200 || !res.json || !res.json.authId) {
      throw stageError('minta OTP', res.status, res.json || res.text, [normalized]);
    }
    return {
      phone: normalized,
      authId: String(res.json.authId),
      cookie: cookieValue(res.setCookies, 'amlbcookie'),
      cookies: mergeCookies('', res.setCookies),
      expiresAt: Date.now() + LOGIN_STATE_TTL_MS,
    };
  }

  /** Tukar OTP menjadi sesi. OTP hanya dipakai di panggilan ini. */
  async function submitOtp(pending, otp) {
    if (!pending || !pending.authId) throw new TelkomselError('Sesi login tidak ditemukan.');
    if (pending.expiresAt && Date.now() > pending.expiresAt) {
      throw new TelkomselError('Kode OTP kedaluwarsa, minta OTP baru.', 'OTP_EXPIRED');
    }
    const body = {
      authId: pending.authId,
      callbacks: [
        {
          type: 'PasswordCallback',
          output: [{ name: 'prompt', value: 'One Time Password' }],
          input: [{ name: 'IDToken1', value: String(otp) }],
        },
        {
          type: 'ConfirmationCallback',
          output: [
            { name: 'prompt', value: '' },
            { name: 'messageType', value: 0 },
            { name: 'options', value: ['Submit OTP', 'Request OTP'] },
            { name: 'optionType', value: -1 },
            { name: 'defaultOption', value: 0 },
          ],
          input: [{ name: 'IDToken2', value: 0 }],
        },
        {
          type: 'TextOutputCallback',
          output: [
            {
              name: 'message',
              value: '{"transaction_id":"","message_id":"","otp_status":"INITIAL OTP"}',
            },
            { name: 'messageType', value: '0' },
          ],
        },
      ],
    };
    const headers = browserHeaders({
      'Content-Type': 'application/json',
      'Am-Clientid': CLIENT_ID,
    });
    const requestJar = pending.cookies || pending.cookie || '';
    if (requestJar) headers.Cookie = requestJar;
    const res = await rawRequest(authenticateUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    if (res.status !== 200 || !res.json || !res.json.tokenId) {
      const detail = safeServerDetail(res.json || res.text, [otp, pending.authId, pending.phone]);
      throw new TelkomselError(
        `Kode OTP ditolak server Telkomsel di tahap submit OTP (HTTP ${res.status})${detail ? `: ${detail}` : ''}.`,
        'OTP_REJECTED',
      );
    }
    // OTP sudah terpakai sejak titik ini. Authorize memakai cookie
    // load-balancer amlbcookie + cookie sesi tokenId, persis alur
    // referensi telbot, supaya kode otorisasi terikat sesi yang sama.
    let sessionCookie = mergeCookies(requestJar, res.setCookies);
    if (!cookieValue(sessionCookie.split('; '), 'iPlanetDirectoryPro')) {
      sessionCookie = mergeCookies(sessionCookie, [
        `iPlanetDirectoryPro=${res.json.tokenId}`,
      ]);
    }

    const authorizeParams = encodeOAuthParams({
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      nonce: 'true',
      scope: 'profile openid phone identifier',
    });
    // Fetch web mode cors + credentials include: browser mengirim
    // Origin juga pada authorize, jadi jangan dibuang.
    const authorizeHeaders = browserHeaders({ Cookie: sessionCookie });
    const authorize = await rawRequest(
      `${CIAM_BASE}/iam/v1/oauth2/realms/${CIAM_REALM}/authorize?${authorizeParams}`,
      {
        method: 'GET',
        headers: authorizeHeaders,
      },
    );
    let code = '';
    if (authorize.location) {
      try {
        code = new URL(authorize.location).searchParams.get('code') || '';
      } catch {
        code = '';
      }
    }
    if (!code) {
      let locationError = null;
      try {
        const params = new URL(authorize.location).searchParams;
        locationError = {
          error: params.get('error'),
          error_description: params.get('error_description'),
        };
      } catch {
        locationError = null;
      }
      throw stageError(
        'authorize',
        authorize.status,
        authorize.json || locationError || authorize.text,
        [otp, pending.authId, res.json.tokenId, pending.phone],
        'OTP_CONSUMED',
      );
    }

    // Diagnostik aman (tanpa nilai sensitif) untuk tes live berikut.
    let locationPath = '';
    let locationKeys = [];
    let callbackClientMatch = false;
    let callbackIssMatch = false;
    let callbackRedirectMatch = false;
    let callbackIssActual = '-';
    try {
      const loc = new URL(authorize.location);
      locationPath = loc.pathname;
      locationKeys = [...loc.searchParams.keys()].filter((k) => /^[A-Za-z_]+$/.test(k));
      callbackClientMatch = loc.searchParams.get('client_id') === CLIENT_ID;
      const expectedIss = OAUTH_ISSUER;
      const iss = loc.searchParams.get('iss') || '';
      callbackIssMatch = iss === expectedIss || iss === `${expectedIss}/`;
      // Host+path iss aktual saja (tanpa query) supaya perbedaan
      // issuer terbaca dari log tanpa membuka nilai sensitif.
      try {
        const issUrl = new URL(iss);
        callbackIssActual = `${issUrl.host}${issUrl.pathname}`;
      } catch {
        callbackIssActual = iss ? 'bukan-url' : '-';
      }
      callbackRedirectMatch = `${loc.origin}${loc.pathname}` === REDIRECT_URI;
    } catch { locationPath = ''; }
    const diag =
      `diag: authorize HTTP ${authorize.status}, code ada panjang ${code.length}, ` +
      `cookie amlb ${pending.cookie ? 'ada' : 'tidak'}, ` +
      `cookie sesi ${cookieValue(res.setCookies, 'iPlanetDirectoryPro') ? 'dari server' : 'dari tokenId'}, ` +
      `callback ${locationPath === '/web/callback' ? 'sesuai' : 'tidak sesuai'}, ` +
      `client callback ${callbackClientMatch ? 'cocok' : 'tidak cocok'}, ` +
      `iss ${callbackIssMatch ? 'cocok' : 'tidak cocok'} (aktual: ${callbackIssActual}), ` +
      `redirect ${callbackRedirectMatch ? 'persis' : 'tidak persis'}, ` +
      `query callback: ${locationKeys.join(',') || '-'}, ` +
      `cookie dibawa: ${cookieNames(mergeCookies(sessionCookie, authorize.setCookies)).join(',') || '-'}`;

    // Cookie yang dipasang respons authorize (302) ikut dibawa ke
    // tukar token, persis jar browser. Nama cookie saja yang masuk
    // diag, nilainya tidak pernah ditampilkan.
    const tokenCookie = mergeCookies(sessionCookie, authorize.setCookies);

    // iss hanya diagnostik di diag, bukan gerbang: authorize 302
    // dengan code, client callback cocok, dan redirect persis
    // harus lanjut ke ambil token walau iss tidak cocok persis.
    // Konstruksi access_token web non-PKCE dari bundle: parameter
    // di query string, body kosong, client lama + secret ikut,
    // tanpa code_verifier dan tanpa Authorization Basic. Header
    // browser web membawa Origin/Referer; cookie sesi yang sama
    // dengan authorize ikut supaya code terikat sesi yang sama.
    // Query tanpa cookie dan Basic+body sudah gagal live; endpoint
    // jalur issuer ditolak WAF HTTP 432. Yang berubah sekarang:
    // jar cookie penuh tiap tahap (termasuk Set-Cookie authorize),
    // urutan parameter persis qs web, Origin di authorize, header
    // minimal, body null. Flag PKCE web terverifikasi false dari
    // web-ui-config live 16 Des, client/secret bot sama dengan
    // bundle web.
    const tokenParams = encodeOAuthParams({
      grant_type: 'authorization_code',
      redirect_uri: REDIRECT_URI,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      code,
      response_type: 'code',
    });
    const token = await rawRequest(
      `${CIAM_BASE}/iam/v1/oauth2/realms/${CIAM_REALM}/access_token?${tokenParams}`,
      {
        method: 'POST',
        headers: browserHeaders({
          Cookie: tokenCookie,
          'Content-Type': 'application/x-www-form-urlencoded',
        }),
        // Fetch web: body null (data kosong), bukan string kosong
        // dengan Content-Length manual.
        body: undefined,
      },
    );
    if (token.status !== 200 || !token.json || !token.json.access_token) {
      throw stageError(
        'ambil token',
        token.status,
        token.json || token.text,
        [otp, pending.authId, res.json.tokenId, code, pending.phone],
        'OTP_CONSUMED',
        diag,
      );
    }
    const headerValues = authHeaderValues(token.json.access_token, token.json.id_token || '');
    return {
      phone: pending.phone,
      accessAuth: headerValues.accessAuth,
      authorization: headerValues.authorization,
      xDevice: randomDeviceId(),
      webAppVersion: WEB_APP_VERSION,
      savedAt: new Date().toISOString(),
    };
  }

  function apiHeaders(session) {
    const stamp = new Date();
    const pad = (n, len = 2) => String(n).padStart(len, '0');
    const transactionId =
      `A${String(stamp.getFullYear()).slice(2)}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}` +
      `${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}` +
      `${pad(stamp.getMilliseconds(), 3)}000148700`;
    return {
      accept: 'application/json',
      'accept-language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7',
      // Format header mengikuti klien web yang diamati.
      // authHeaderValues sudah memberi awalan Bearer; jangan dobel.
      accessauthorization: session.accessAuth,
      authorization: session.authorization,
      authserver: '2',
      channelid: 'WEB',
      'content-type': 'application/json',
      dnt: '1',
      hash: crypto.randomBytes(28).toString('hex'),
      language: 'id',
      'mytelkomsel-web-app-version': session.webAppVersion || WEB_APP_VERSION,
      origin: LOGIN_ORIGIN,
      referer: `${LOGIN_ORIGIN}/`,
      'sec-ch-ua': '"Not:A-Brand";v="99", "Google Chrome";v="145", "Chromium";v="145"',
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': '"Windows"',
      'sec-fetch-site': 'same-site',
      'sec-fetch-mode': 'cors',
      'sec-fetch-dest': 'empty',
      transactionid: transactionId,
      'user-agent': USER_AGENT,
      'web-msisdn': session.phone,
      'x-device': session.xDevice || randomDeviceId(),
    };
  }

  async function api(session, method, endpoint, body) {
    if (!session || !session.accessAuth || !session.authorization) {
      throw new TelkomselError('Belum login Telkomsel.', 'NO_SESSION');
    }
    const res = await rawRequest(`${API_BASE}${endpoint}`, {
      method,
      headers: apiHeaders(session),
      body: method === 'POST' ? JSON.stringify(body || {}) : undefined,
    });
    if (res.status === 401) {
      throw new TelkomselError('Sesi Telkomsel berakhir, login ulang dengan OTP.', 'UNAUTHORIZED');
    }
    if (res.status !== 200 || !res.json) {
      throw new TelkomselError(`Server Telkomsel menjawab HTTP ${res.status}.`);
    }
    if (res.json.status !== '00000') {
      throw new TelkomselError(res.json.message || 'Permintaan ditolak server Telkomsel.');
    }
    return res.json.data;
  }

  async function getProfile(session) {
    const data = (await api(session, 'GET', '/api/attributes/getprofile')) || {};
    const nameParts = [data.name && data.name.firstName, data.name && data.name.surrName]
      .filter(Boolean)
      .join(' ');
    return {
      name: nameParts || (data.ciam && data.ciam.givenName) || '',
      email: (data.email && data.email.email) || '',
      phone: session.phone,
      accountStatus: (data.ciam && data.ciam.accountStatus) || '',
    };
  }

  async function getBalance(session) {
    const data = (await api(session, 'GET', '/api/subscriber/profile-balance')) || {};
    return {
      balance: parsePrice(data.balance),
      balanceLabel: data.balance != null ? String(data.balance) : '',
      expiry: data.expiry_date ? String(data.expiry_date) : '',
    };
  }

  async function getLoyalty(session) {
    const data = (await api(session, 'GET', '/api/subscriber/loyalty-info')) || {};
    const profiles = data.profiles || {};
    return {
      points: profiles.loyalty_points != null ? String(profiles.loyalty_points) : '',
      tier: profiles.loyalty_points_category ? String(profiles.loyalty_points_category) : '',
    };
  }

  /** Profil lengkap; bagian yang gagal dikosongkan, profil inti wajib. */
  async function getFullProfile(session) {
    const profile = await getProfile(session);
    const [balance, loyalty] = await Promise.all([
      getBalance(session).catch(() => ({ balance: null, balanceLabel: '', expiry: '' })),
      getLoyalty(session).catch(() => ({ points: '', tier: '' })),
    ]);
    return { ...profile, ...balance, points: loyalty.points, tier: loyalty.tier };
  }

  async function getQuota(session) {
    const data =
      (await api(session, 'POST', '/api/subscriber/v5/bonuses', {
        isPrepaid: true,
        location: '',
        roaming: false,
      })) || {};
    const groups = [];
    for (const group of data.userBonuses || []) {
      groups.push({
        name: group.class || 'Kuota',
        total: group.totalText || '',
        items: (group.bonusList || []).map((item) => ({
          name: item.name || item.bucketdescription || 'Paket',
          remaining: item.remainingquota || '',
          expiry: item.expirydate || '',
        })),
      });
    }
    return groups;
  }

  async function getRecommendedOffers(session) {
    const data =
      (await api(session, 'POST', '/api/offers/recommended/v2', {
        isPrepaid: true,
        page: 'dashboard',
        isCorporate: false,
        fetchSpecialAreaPackage: true,
        isRoaming: false,
      })) || {};
    const seen = new Set();
    const offers = [];
    for (const group of data.offerGroup || []) {
      for (const offer of group.offer || []) {
        if (!offer.id || seen.has(offer.id)) continue;
        seen.add(offer.id);
        offers.push({
          id: String(offer.id),
          name: offer.name || 'Paket Telkomsel',
          price: parsePrice(offer.price),
          priceLabel: offer.price != null ? String(offer.price) : '',
          validity: offer.productlength || '',
          highlight: offer.highlightvalue || '',
          category: offer.category || '',
          isLoan: Boolean(offer.isLoan),
          isSubscribe: Boolean(offer.isSubscribe),
          bonuses: (offer.bonus || []).map((bonus) => ({
            name: bonus.name || '',
            quota: bonus.quota || '',
            validity: bonus.validity || '',
          })),
        });
      }
    }
    return offers;
  }

  async function getOfferDetail(session, offerId) {
    const data =
      (await api(session, 'GET', `/api/paket-details/v2/${encodeURIComponent(offerId)}`)) || {};
    const offer = data.offer || {};
    return {
      id: String(offer.id || offerId),
      name: offer.name || 'Paket Telkomsel',
      price: parsePrice(offer.price),
      priceLabel: offer.price != null ? String(offer.price) : '',
      validity: offer.productlength || '',
      highlight: offer.highlightvalue || '',
      shortDesc: stripHtml(offer.shortdesc),
      longDesc: stripHtml(offer.longdesc),
    };
  }

  /** Beli potong pulsa untuk nomor login sendiri (mode SELF). */
  async function buyWithPulsa(session, offerId) {
    const data =
      (await api(session, 'POST', '/api/payment/fulfillment/v2', {
        mode: 'SELF',
        productType: 'PACKAGE',
        msisdninitiator: session.phone,
        toBeSubscribedTo: false,
        platform: 'web',
        type: 'purchase',
        offerID: offerId,
        paymentMethod: 'AIRTIME',
        businessproductid: offerId,
        isCampaignOffer: 'false',
        cart_id: '',
      })) || {};
    return {
      orderId: data.orderid ? String(data.orderid) : '',
      transactionStatus: data.transactionstatus ? String(data.transactionstatus) : '',
      transactionDesc: data.transactiondesc ? String(data.transactiondesc) : '',
      eligible: String(data.iseligible) === 'true',
      reason: data.reason ? String(data.reason) : '',
    };
  }

  /**
   * Baca tempelan sesi web dari owner. Format yang diterima:
   * JSON {accessToken,idToken,refreshToken} dari bookmarklet, atau
   * isi mentah localStorage persist:client (nilai double-encoded).
   * Nilai token tidak pernah dicetak ke log/pesan.
   */
  function parseWebSession(text) {
    let obj = null;
    try {
      obj = JSON.parse(String(text || '').trim());
    } catch {
      obj = null;
    }
    if (!obj || typeof obj !== 'object') {
      throw new TelkomselError('Tempelan sesi tidak terbaca. Tempel hasil bookmarklet apa adanya.');
    }
    const pick = (key) => {
      let value = obj[key];
      if (typeof value === 'string') {
        try {
          const parsed = JSON.parse(value);
          if (typeof parsed === 'string') value = parsed;
        } catch {
          /* nilai apa adanya */
        }
      }
      return typeof value === 'string' ? value.trim() : '';
    };
    const accessToken = pick('accessToken') || pick('access_token');
    const idToken = pick('idToken') || pick('id_token');
    const refreshToken = pick('refreshToken') || pick('refresh_token');
    if (!accessToken || !idToken) {
      throw new TelkomselError(
        'Tempelan tidak berisi accessToken dan idToken. Pastikan login MyTelkomsel dulu, lalu jalankan bookmarklet-nya.',
      );
    }
    // Nomor dari klaim idToken bila ada; kalau tidak, owner diminta
    // nomornya terpisah oleh handler.
    let phone = '';
    const parts = idToken.split('.');
    if (parts.length === 3) {
      try {
        const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        for (const key of ['phone_number', 'msisdn', 'phone', 'preferred_username']) {
          const normalized = normalizePhone(String(claims[key] || ''));
          if (normalized) {
            phone = normalized;
            break;
          }
        }
      } catch {
        phone = '';
      }
    }
    return { accessToken, idToken, refreshToken, phone };
  }

  /** Bangun sesi bot dari token web; validasi profil sebelum simpan. */
  async function importWebSession(text, phoneHint) {
    const parsed = parseWebSession(text);
    const phone = parsed.phone || normalizePhone(phoneHint || '');
    if (!phone) {
      throw new TelkomselError('Nomor tidak terbaca dari sesi. Kirim nomor Telkomsel-nya dulu.', 'IMPORT_NEED_PHONE');
    }
    const headerValues = authHeaderValues(parsed.accessToken, parsed.idToken);
    const session = {
      phone,
      accessAuth: headerValues.accessAuth,
      authorization: headerValues.authorization,
      refreshToken: parsed.refreshToken || '',
      xDevice: randomDeviceId(),
      webAppVersion: WEB_APP_VERSION,
      savedAt: new Date().toISOString(),
      source: 'web-import',
    };
    // Sesi hanya dianggap sah bila API profil menerimanya.
    const profile = await getFullProfile(session);
    return { session, profile };
  }

  return {
    requestOtp,
    submitOtp,
    parseWebSession,
    importWebSession,
    getProfile,
    getBalance,
    getLoyalty,
    getFullProfile,
    getQuota,
    getRecommendedOffers,
    getOfferDetail,
    buyWithPulsa,
  };
}

/* ---------------- penyimpanan sesi terenkripsi ---------------- */

function createTelkomselSessionsStore(options = {}) {
  const dataDir = options.dataDir || path.join(__dirname, 'data');
  const file = options.file || path.join(dataDir, 'telkomsel-sessions.enc');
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

  const storeKey = (userId) => `${String(userId)}:telkomsel`;

  return {
    file,
    get(userId) {
      const entry = loadAll()[storeKey(userId)];
      return entry && typeof entry === 'object' ? entry : null;
    },
    set(userId, session) {
      const map = loadAll();
      map[storeKey(userId)] = { ...session };
      saveAll(map);
    },
    clear(userId) {
      const map = loadAll();
      if (!(storeKey(userId) in map)) return;
      delete map[storeKey(userId)];
      saveAll(map);
    },
  };
}

/* ---------------- handler bot (khusus owner) ---------------- */

function createTelkomselHandler(deps) {
  const { ownerId, sendMessage, answerCallback, provider, sessions, downloadFileText } = deps;
  const formatRp =
    deps.formatRp ||
    ((value) =>
      value === null || value === undefined
        ? '-'
        : `Rp${Number(value).toLocaleString('id-ID')}`);
  const states = new Map();

  function stateFor(userId) {
    const key = String(userId);
    let st = states.get(key);
    if (!st) {
      st = {
        step: null,
        pendingPhone: null,
        pendingLogin: null,
        otpAttempts: 0,
        offers: null,
        pendingBuy: null,
        busy: false,
      };
      states.set(key, st);
    }
    return st;
  }

  function reset(userId) {
    const st = stateFor(userId);
    st.step = null;
    st.pendingPhone = null;
    st.pendingLogin = null;
    st.otpAttempts = 0;
    st.pendingBuy = null;
  }

  function isOwner(userId) {
    return String(userId) === String(ownerId);
  }

  function menuKeyboard(loggedIn) {
    const rows = [];
    if (loggedIn) {
      rows.push([
        { text: 'Profil & Saldo', callback_data: 'ts:profile' },
        { text: 'Kuota Saya', callback_data: 'ts:quota' },
      ]);
      rows.push([{ text: 'Paket Rekomendasi', callback_data: 'ts:offers:0' }]);
      rows.push([
        { text: 'Login / Ganti Nomor', callback_data: 'ts:login' },
        { text: 'Keluar Login Telkomsel', callback_data: 'ts:logout' },
      ]);
    } else {
      rows.push([{ text: 'Login Telkomsel', callback_data: 'ts:login' }]);
    }
    rows.push([{ text: 'Impor Sesi Web', callback_data: 'ts:import' }]);
    rows.push([{ text: 'Menu Utama', callback_data: 'menu' }]);
    return { inline_keyboard: rows };
  }

  async function showMenu(ctx, prefix) {
    const saved = sessions.get(ctx.userId);
    const lines = [];
    if (prefix) lines.push(prefix, '');
    lines.push('Telkomsel (Tes)');
    lines.push(
      saved && saved.phone
        ? `Nomor terhubung: ${saved.phone}`
        : 'Belum login. Tekan Login Telkomsel, OTP dikirim lewat SMS.',
    );
    lines.push('', 'Modul tes khusus owner. Pembelian hanya untuk nomor login sendiri.');
    await sendMessage(ctx.chatId, lines.join('\n'), {
      reply_markup: menuKeyboard(Boolean(saved && saved.phone)),
    });
  }

  async function denyNonOwner(ctx, callbackId) {
    if (callbackId && answerCallback) {
      await answerCallback(callbackId, 'Modul tes Telkomsel khusus owner.', true).catch(() => {});
    }
    await sendMessage(
      ctx.chatId,
      'Telkomsel belum dibuka untuk pengguna biasa. Saat ini bot hanya melayani Smartfren.',
    );
  }

  /**
   * Tampilkan operator hasil deteksi dan minta konfirmasi sebelum
   * OTP dikirim (antisipasi nomor porting).
   */
  async function promptOperatorConfirm(ctx, phone) {
    const detected = detectOperator(phone);
    const st = stateFor(ctx.userId);
    st.step = 'ts_confirm_operator';
    st.pendingPhone = detected ? detected.phone : normalizePhone(phone);
    st.pendingLogin = null;
    st.otpAttempts = 0;
    await sendMessage(
      ctx.chatId,
      [
        `Nomor: ${st.pendingPhone}`,
        `Operator terdeteksi: ${detected && detected.label ? detected.label : 'Telkomsel'}`,
        '',
        'Kalau nomor ini hasil porting dan operator aslinya bukan Telkomsel, tekan Batal.',
        'Tekan Ya untuk mengirim kode OTP lewat SMS ke nomor itu.',
      ].join('\n'),
      {
        reply_markup: {
          inline_keyboard: [
            [{ text: 'Ya, Kirim OTP Telkomsel', callback_data: 'ts:loginok' }],
            [{ text: 'Batal', callback_data: 'ts:cancel' }],
          ],
        },
      },
    );
  }

  async function startLogin(ctx) {
    const st = stateFor(ctx.userId);
    st.step = 'ts_await_number';
    st.pendingPhone = null;
    st.pendingLogin = null;
    await sendMessage(
      ctx.chatId,
      'Kirim nomor Telkomsel kamu (contoh: 081234567890).\nOperator akan ditampilkan untuk konfirmasi sebelum OTP dikirim.\nKetik /batal untuk membatalkan.',
    );
  }

  async function sendOtp(ctx) {
    const st = stateFor(ctx.userId);
    const phone = st.pendingPhone;
    if (!phone) {
      await startLogin(ctx);
      return;
    }
    await sendMessage(ctx.chatId, `Mengirim OTP Telkomsel ke ${phone}...`);
    st.pendingLogin = await provider.requestOtp(phone);
    st.otpAttempts = 0;
    st.step = 'ts_await_otp';
    await sendMessage(
      ctx.chatId,
      'Kode OTP sudah dikirim lewat SMS. Kirim kode OTP-nya ke sini.\nKetik /batal untuk membatalkan.',
    );
  }

  async function handleNumberInput(ctx, text) {
    const detected = detectOperator(text);
    if (!detected) {
      await sendMessage(
        ctx.chatId,
        'Nomor tidak valid. Kirim nomor Telkomsel yang benar (contoh: 081234567890), atau ketik /batal.',
      );
      return;
    }
    if (detected.operator !== 'telkomsel') {
      reset(ctx.userId);
      const label = detected.label || 'tidak dikenal';
      await sendMessage(
        ctx.chatId,
        detected.operator === 'smartfren'
          ? 'Nomor itu terdeteksi Smartfren. Pakai menu Login / Ganti Nomor di menu utama.'
          : `Nomor itu terdeteksi ${label}. Operator itu belum dibuka pada modul tes ini, baru Telkomsel.`,
      );
      await showMenu(ctx);
      return;
    }
    await promptOperatorConfirm(ctx, detected.phone);
  }

  async function handleOtpInput(ctx, text) {
    const st = stateFor(ctx.userId);
    const otp = String(text || '').trim();
    if (!/^\d{4,8}$/.test(otp)) {
      await sendMessage(ctx.chatId, 'Kode OTP harus 4-8 digit angka. Coba lagi, atau ketik /batal.');
      return;
    }
    if (!st.pendingLogin || Date.now() > st.pendingLogin.expiresAt) {
      reset(ctx.userId);
      await sendMessage(ctx.chatId, 'Sesi OTP kedaluwarsa. Login lagi untuk minta OTP baru.');
      await showMenu(ctx);
      return;
    }
    let session;
    try {
      session = await provider.submitOtp(st.pendingLogin, otp);
    } catch (err) {
      // OTP benar tetapi gagal sesudahnya (authorize/token): kode itu
      // sudah terpakai, jangan suruh kirim ulang kode yang sama.
      if (err.code === 'OTP_CONSUMED') {
        reset(ctx.userId);
        await sendMessage(
          ctx.chatId,
          `${err.message}\nKode OTP tadi sudah terpakai, jangan dikirim ulang. Login lagi untuk minta OTP baru.`,
        );
        await showMenu(ctx);
        return;
      }
      st.otpAttempts += 1;
      if (st.otpAttempts >= MAX_OTP_ATTEMPTS || err.code === 'OTP_EXPIRED') {
        reset(ctx.userId);
        await sendMessage(
          ctx.chatId,
          'Login Telkomsel dibatalkan. Login lagi untuk minta OTP baru.',
        );
        await showMenu(ctx);
        return;
      }
      await sendMessage(
        ctx.chatId,
        `OTP ditolak: ${err.message}\nCoba kirim lagi kode yang benar, atau ketik /batal.`,
      );
      return;
    }
    sessions.set(ctx.userId, session);
    reset(ctx.userId);
    await showMenu(ctx, `Login Telkomsel berhasil. Nomor terhubung: ${session.phone}`);
  }

  // Sesi web baru ada di www.telkomsel.com: token tersimpan terenkripsi
  // di localStorage (kunci dan nilai AES-ECB kunci "test" dari bundle
  // web). Bookmarklet memuat CryptoJS lalu mendekripsi di browser owner
  // sendiri; bot hanya menerima hasil tempelannya di chat pribadi.
  const IMPORT_BOOKMARKLET =
    "(()=>{const s=document.createElement('script');" +
    "s.src='https://cdnjs.cloudflare.com/ajax/libs/crypto-js/4.2.0/crypto-js.min.js';" +
    "s.onload=()=>{const k=CryptoJS.enc.Utf8.parse('test');" +
    "const e=n=>CryptoJS.AES.encrypt(JSON.stringify(n),k,{mode:CryptoJS.mode.ECB,iv:k}).toString();" +
    "const d=v=>{try{return JSON.parse(CryptoJS.AES.decrypt(v,k,{mode:CryptoJS.mode.ECB,iv:k}).toString(CryptoJS.enc.Utf8))}catch(x){return ''}};" +
    "const t=JSON.stringify({accessToken:d(localStorage.getItem(e('accessToken')))," +
    "idToken:d(localStorage.getItem(e(e('tokenId')))),refreshToken:d(localStorage.getItem(e('refreshToken')))});" +
    "const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([t],{type:'application/json'}));" +
    "a.download='sesi-telkomsel.json';document.body.appendChild(a);a.click();" +
    "alert('File sesi-telkomsel.json terdownload. Kirim file itu ke bot Paket sebagai dokumen.')};document.head.appendChild(s)})()";

  async function startImport(ctx) {
    const st = stateFor(ctx.userId);
    st.step = 'ts_await_import_number';
    st.pendingPhone = null;
    await sendMessage(
      ctx.chatId,
      [
        'Impor Sesi Web Telkomsel (khusus owner)',
        '',
        '1. Login di www.telkomsel.com sampai masuk halaman akun SIMPATI kamu.',
        '2. Masih di halaman akun itu, ketuk menu titik tiga Kiwi, ketuk Developer tools, ketuk tab Console, tempel kode di pesan berikutnya apa adanya, lalu Enter. Jangan tempel ke kolom alamat.',
        '3. File sesi-telkomsel.json terdownload. Kirim file itu ke chat pribadi bot ini sebagai dokumen. Jangan kirim ke grup atau chat lain.',
        '',
        'Kirim dulu nomor Telkomsel yang login di web itu (contoh: 081234567890), atau ketik /batal.',
      ].join('\n'),
    );
    await sendMessage(ctx.chatId, IMPORT_BOOKMARKLET);
  }

  async function handleImportNumber(ctx, text) {
    // Owner menempel sesi sebelum nomor: terima langsung, nomor
    // diambil dari klaim idToken atau diminta sesudahnya.
    if (String(text).trim().startsWith('{')) {
      await handleImportPaste(ctx, text);
      return;
    }
    const detected = detectOperator(text);
    if (!detected || detected.operator !== 'telkomsel') {
      await sendMessage(
        ctx.chatId,
        'Nomor itu tidak terdeteksi Telkomsel. Kirim nomor Telkomsel yang login di web, atau ketik /batal.',
      );
      return;
    }
    const st = stateFor(ctx.userId);
    st.pendingPhone = detected.phone;
    st.step = 'ts_await_import_paste';
    await sendMessage(
      ctx.chatId,
      `Nomor: ${detected.phone}\nSekarang tempel hasil bookmarklet-nya ke sini. Sesi langsung divalidasi ke server Telkomsel dan disimpan terenkripsi; nilai token tidak ditampilkan. Ketik /batal untuk membatalkan.`,
    );
  }

  async function handleImportPaste(ctx, text) {
    const st = stateFor(ctx.userId);
    let result;
    try {
      result = await provider.importWebSession(text, st.pendingPhone);
    } catch (err) {
      if (err.code === 'IMPORT_NEED_PHONE') {
        st.pendingImportPaste = text;
        st.step = 'ts_await_import_number_after_paste';
        await sendMessage(
          ctx.chatId,
          'Sesi terbaca. Sekarang kirim nomor Telkomsel yang login di web itu, atau ketik /batal.',
        );
        return;
      }
      await sendMessage(
        ctx.chatId,
        `Impor sesi gagal: ${err.message}\nSesi tidak disimpan. Hapus pesan tempelan tadi dari chat ini, lalu coba lagi dari menu Impor Sesi Web.`,
      );
      reset(ctx.userId);
      await showMenu(ctx);
      return;
    }
    sessions.set(ctx.userId, result.session);
    reset(ctx.userId);
    const profile = result.profile || {};
    const lines = [`Impor sesi web berhasil. Nomor terhubung: ${result.session.phone}`];
    if (profile.name) lines.push(`Nama: ${profile.name}`);
    if (profile.balance !== null && profile.balance !== undefined) {
      lines.push(`Pulsa: ${formatRp(profile.balance)}`);
    }
    if (profile.expiry) lines.push(`Masa aktif: ${profile.expiry}`);
    lines.push('', 'Hapus pesan tempelan sesi tadi dari chat ini sekarang.');
    await showMenu(ctx, lines.join('\n'));
  }

  async function requireSession(ctx) {
    const saved = sessions.get(ctx.userId);
    if (saved && saved.phone && saved.accessAuth) return saved;
    await sendMessage(ctx.chatId, 'Belum ada nomor Telkomsel yang terhubung.');
    await startLogin(ctx);
    return null;
  }

  async function handleProfile(ctx) {
    const session = await requireSession(ctx);
    if (!session) return;
    await sendMessage(ctx.chatId, 'Mengambil profil Telkomsel...');
    const profile = await provider.getFullProfile(session);
    const lines = ['Profil Telkomsel', '', `Nomor: ${profile.phone}`];
    if (profile.name) lines.push(`Nama: ${profile.name}`);
    if (profile.email) lines.push(`Email: ${profile.email}`);
    lines.push(
      `Pulsa: ${profile.balance !== null ? formatRp(profile.balance) : profile.balanceLabel || '-'}`,
    );
    if (profile.expiry) lines.push(`Masa aktif: ${profile.expiry}`);
    if (profile.tier) lines.push(`Tier: ${profile.tier}`);
    if (profile.points) lines.push(`Poin: ${profile.points}`);
    if (profile.accountStatus) lines.push(`Status akun: ${profile.accountStatus}`);
    await sendMessage(ctx.chatId, lines.join('\n'), {
      reply_markup: menuKeyboard(true),
    });
  }

  async function handleQuota(ctx) {
    const session = await requireSession(ctx);
    if (!session) return;
    await sendMessage(ctx.chatId, 'Mengambil kuota Telkomsel...');
    const groups = await provider.getQuota(session);
    const lines = ['Kuota Telkomsel'];
    if (!groups.length) lines.push('', 'Tidak ada data kuota yang terbaca dari server.');
    for (const group of groups) {
      lines.push('', `${group.name}${group.total ? ` - ${group.total}` : ''}`);
      for (const item of group.items) {
        lines.push(
          `- ${item.name}: ${item.remaining || '-'}${item.expiry ? ` (berlaku s.d. ${item.expiry})` : ''}`,
        );
      }
    }
    await sendMessage(ctx.chatId, lines.join('\n'), {
      reply_markup: menuKeyboard(true),
    });
  }

  async function handleOffers(ctx, page = 0) {
    const session = await requireSession(ctx);
    if (!session) return;
    const st = stateFor(ctx.userId);
    if (!st.offers || page === 0) {
      await sendMessage(ctx.chatId, 'Mengambil paket rekomendasi Telkomsel...');
      st.offers = await provider.getRecommendedOffers(session);
    }
    const offers = st.offers;
    if (!offers.length) {
      await sendMessage(ctx.chatId, 'Tidak ada paket rekomendasi yang tersedia.', {
        reply_markup: menuKeyboard(true),
      });
      return;
    }
    const pages = Math.ceil(offers.length / PAGE_SIZE);
    const current = Math.min(Math.max(page, 0), pages - 1);
    const slice = offers.slice(current * PAGE_SIZE, current * PAGE_SIZE + PAGE_SIZE);
    const rows = slice.map((offer, index) => {
      const globalIndex = current * PAGE_SIZE + index;
      const price = offer.price !== null ? formatRp(offer.price) : offer.priceLabel;
      return [
        {
          text: `${offer.name} - ${price}`.slice(0, 60),
          callback_data: `ts:offer:${globalIndex}`,
        },
      ];
    });
    if (pages > 1) {
      const nav = [];
      if (current > 0) nav.push({ text: 'Sebelumnya', callback_data: `ts:offers:${current - 1}` });
      nav.push({ text: `${current + 1}/${pages}`, callback_data: 'ts:noop' });
      if (current < pages - 1) {
        nav.push({ text: 'Berikutnya', callback_data: `ts:offers:${current + 1}` });
      }
      rows.push(nav);
    }
    rows.push([{ text: 'Menu Telkomsel', callback_data: 'ts:menu' }]);
    await sendMessage(
      ctx.chatId,
      `Paket rekomendasi Telkomsel (${offers.length} paket), halaman ${current + 1}/${pages}:\nTap paket untuk detail.`,
      { reply_markup: { inline_keyboard: rows } },
    );
  }

  async function handleOfferDetail(ctx, index) {
    const session = await requireSession(ctx);
    if (!session) return;
    const st = stateFor(ctx.userId);
    const offer = st.offers && st.offers[index];
    if (!offer) {
      await handleOffers(ctx, 0);
      return;
    }
    await sendMessage(ctx.chatId, 'Mengambil detail paket...');
    const detail = await provider.getOfferDetail(session, offer.id);
    const merged = { ...offer, ...detail, price: detail.price !== null ? detail.price : offer.price };
    st.offers[index] = merged;
    const lines = [
      merged.name,
      '',
      `Harga: ${merged.price !== null ? formatRp(merged.price) : merged.priceLabel || '-'}`,
    ];
    if (merged.validity) lines.push(`Masa berlaku: ${merged.validity}`);
    if (merged.highlight) lines.push(`Kuota: ${merged.highlight}`);
    if (merged.isLoan) lines.push('Jenis: Bayar Nanti (Loan)');
    if (merged.isSubscribe) lines.push('Jenis: Berlangganan');
    const desc = merged.longDesc || merged.shortDesc;
    if (desc) lines.push('', desc.slice(0, 1500));
    lines.push('', `Nomor tujuan: ${session.phone} (nomor login sendiri)`);
    await sendMessage(ctx.chatId, lines.join('\n'), {
      reply_markup: {
        inline_keyboard: [
          [{ text: 'Beli Potong Pulsa', callback_data: `ts:buy:${index}` }],
          [
            { text: 'Kembali ke Paket', callback_data: 'ts:offers:0' },
            { text: 'Menu Telkomsel', callback_data: 'ts:menu' },
          ],
        ],
      },
    });
  }

  async function handleBuyConfirm(ctx, index) {
    const session = await requireSession(ctx);
    if (!session) return;
    const st = stateFor(ctx.userId);
    const offer = st.offers && st.offers[index];
    if (!offer) {
      await handleOffers(ctx, 0);
      return;
    }
    if (offer.price === null) {
      await sendMessage(ctx.chatId, 'Harga paket tidak terbaca, pembelian dibatalkan demi keamanan.', {
        reply_markup: menuKeyboard(true),
      });
      return;
    }
    st.pendingBuy = {
      offerId: offer.id,
      name: offer.name,
      price: offer.price,
      phone: session.phone,
      expiresAt: Date.now() + BUY_CONFIRM_TTL_MS,
    };
    await sendMessage(
      ctx.chatId,
      [
        'Konfirmasi beli paket Telkomsel',
        '',
        `Paket: ${offer.name}`,
        `Harga potong pulsa: ${formatRp(offer.price)}`,
        `Nomor tujuan: ${session.phone}`,
        '',
        'Pulsa nomor itu akan dipotong sebesar harga di atas. Lanjutkan?',
      ].join('\n'),
      {
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: `Ya, potong pulsa ${formatRp(offer.price)}`,
                callback_data: 'ts:buygo',
              },
            ],
            [{ text: 'Batal', callback_data: 'ts:menu' }],
          ],
        },
      },
    );
  }

  async function handleBuyGo(ctx) {
    const st = stateFor(ctx.userId);
    if (st.busy) return;
    const pending = st.pendingBuy;
    if (!pending || Date.now() > pending.expiresAt) {
      st.pendingBuy = null;
      await sendMessage(ctx.chatId, 'Konfirmasi pembelian kedaluwarsa. Pilih paket lagi.', {
        reply_markup: menuKeyboard(true),
      });
      return;
    }
    const session = await requireSession(ctx);
    if (!session) return;
    if (session.phone !== pending.phone) {
      st.pendingBuy = null;
      await sendMessage(ctx.chatId, 'Nomor login berubah, pembelian dibatalkan demi keamanan.', {
        reply_markup: menuKeyboard(true),
      });
      return;
    }
    // Sekali pakai: konfirmasi hangus sebelum request dikirim supaya
    // tombol yang sama tidak bisa memotong pulsa dua kali.
    st.pendingBuy = null;
    st.busy = true;
    try {
      const before = await provider.getBalance(session).catch(() => null);
      await sendMessage(ctx.chatId, `Membeli ${pending.name} untuk ${pending.phone}...`);
      const result = await provider.buyWithPulsa(session, pending.offerId);
      const after = await provider.getBalance(session).catch(() => null);
      const lines = [
        result.transactionDesc || 'Permintaan pembelian diterima server Telkomsel.',
        '',
        `Paket: ${pending.name}`,
        `Harga: ${formatRp(pending.price)}`,
        `Nomor: ${pending.phone}`,
      ];
      if (result.orderId) lines.push(`Order ID: ${result.orderId}`);
      if (before && before.balance !== null) lines.push(`Pulsa sebelum: ${formatRp(before.balance)}`);
      if (after && after.balance !== null) lines.push(`Pulsa sesudah: ${formatRp(after.balance)}`);
      const deducted =
        before && after && before.balance !== null && after.balance !== null
          ? before.balance - after.balance
          : null;
      if (deducted !== null && deducted > 0) {
        lines.push('', `Pulsa berkurang ${formatRp(deducted)}. Cek kuota dan SMS Telkomsel untuk memastikan paket aktif.`);
      } else {
        lines.push(
          '',
          'Saldo belum terlihat berkurang. Jangan beli ulang dulu; cek SMS Telkomsel, kuota, dan MyTelkomsel.',
        );
      }
      await sendMessage(ctx.chatId, lines.join('\n'), {
        reply_markup: menuKeyboard(true),
      });
    } finally {
      st.busy = false;
    }
  }

  async function handleLogoutConfirm(ctx) {
    const saved = sessions.get(ctx.userId);
    if (!saved || !saved.phone) {
      await showMenu(ctx, 'Belum ada nomor Telkomsel yang terhubung.');
      return;
    }
    await sendMessage(
      ctx.chatId,
      `Keluar login Telkomsel dari nomor ${saved.phone}?\n\nSesi Telkomsel akan dihapus dari bot. Sesi Smartfren tidak ikut terhapus.`,
      {
        reply_markup: {
          inline_keyboard: [
            [{ text: 'Ya, Keluar Login Telkomsel', callback_data: 'ts:logoutgo' }],
            [{ text: 'Batal', callback_data: 'ts:menu' }],
          ],
        },
      },
    );
  }

  async function handleLogout(ctx) {
    const saved = sessions.get(ctx.userId);
    sessions.clear(ctx.userId);
    reset(ctx.userId);
    stateFor(ctx.userId).offers = null;
    await showMenu(
      ctx,
      saved && saved.phone
        ? `Sudah keluar login Telkomsel. Nomor ${saved.phone} tidak terhubung lagi.`
        : 'Sudah keluar login Telkomsel.',
    );
  }

  /** Pesan teks saat alur Telkomsel owner sedang jalan. */
  async function handleMessage(msg) {
    if (!msg || !msg.from || !msg.chat) return false;
    if (!isOwner(msg.from.id)) return false;
    if (msg.chat.type && msg.chat.type !== 'private') return false;
    const st = stateFor(msg.from.id);
    const ctx = { chatId: msg.chat.id, userId: msg.from.id };
    // File sesi hasil download bookmarklet: kirim sebagai dokumen,
    // isinya dibaca bot langsung, tidak lewat tempel teks yang kepotong.
    if (
      msg.document &&
      (st.step === 'ts_await_import_number' || st.step === 'ts_await_import_paste') &&
      typeof downloadFileText === 'function'
    ) {
      let fileText = '';
      try {
        fileText = await downloadFileText(msg.document.file_id);
      } catch (err) {
        console.error(`[telkomsel] download file sesi gagal: ${err.message}`);
        fileText = '';
      }
      if (!fileText) {
        await sendMessage(ctx.chatId, 'File sesi tidak terbaca. Kirim ulang file sesi-telkomsel.json sebagai dokumen.');
        return true;
      }
      await handleImportPaste(ctx, fileText);
      return true;
    }
    const text = (msg.text || '').trim();
    if (!text || text.startsWith('/')) return false;
    if (st.step === 'ts_await_number') {
      await handleNumberInput(ctx, text);
      return true;
    }
    if (st.step === 'ts_await_otp') {
      await handleOtpInput(ctx, text);
      return true;
    }
    if (st.step === 'ts_await_import_number') {
      await handleImportNumber(ctx, text);
      return true;
    }
    if (st.step === 'ts_await_import_number_after_paste') {
      const detected = detectOperator(text);
      if (!detected || detected.operator !== 'telkomsel') {
        await sendMessage(ctx.chatId, 'Nomor itu tidak terdeteksi Telkomsel. Kirim nomor Telkomsel-nya, atau ketik /batal.');
        return true;
      }
      st.pendingPhone = detected.phone;
      const paste = st.pendingImportPaste;
      st.pendingImportPaste = null;
      st.step = 'ts_await_import_paste';
      await handleImportPaste(ctx, paste);
      return true;
    }
    if (st.step === 'ts_await_import_paste') {
      await handleImportPaste(ctx, text);
      return true;
    }
    if (st.step === 'ts_confirm_operator') {
      await sendMessage(
        ctx.chatId,
        'Tekan Ya, Kirim OTP Telkomsel untuk lanjut, atau Batal kalau operatornya bukan Telkomsel.',
      );
      return true;
    }
    return false;
  }

  async function handleCallback(cb) {
    const data = (cb && cb.data) || '';
    if (!data.startsWith('ts:')) return false;
    const chatId = cb.message && cb.message.chat ? cb.message.chat.id : cb.from.id;
    const ctx = { chatId, userId: cb.from.id };
    const chatType = cb.message && cb.message.chat ? cb.message.chat.type : null;
    if (chatType && chatType !== 'private') {
      if (answerCallback) {
        await answerCallback(cb.id, 'Bot ini dipakai lewat chat pribadi.', true).catch(() => {});
      }
      return true;
    }
    if (!isOwner(ctx.userId)) {
      await denyNonOwner(ctx, cb.id);
      return true;
    }
    if (answerCallback) await answerCallback(cb.id).catch(() => {});
    let m;
    if (data === 'ts:menu') {
      reset(ctx.userId);
      await showMenu(ctx);
    } else if (data === 'ts:login') {
      await startLogin(ctx);
    } else if (data === 'ts:import') {
      await startImport(ctx);
    } else if (data === 'ts:loginok') {
      await sendOtp(ctx);
    } else if (data === 'ts:cancel') {
      reset(ctx.userId);
      await showMenu(ctx, 'Dibatalkan. OTP tidak dikirim.');
    } else if (data === 'ts:profile') {
      await handleProfile(ctx);
    } else if (data === 'ts:quota') {
      await handleQuota(ctx);
    } else if ((m = data.match(/^ts:offers:(\d+)$/))) {
      await handleOffers(ctx, Number(m[1]));
    } else if ((m = data.match(/^ts:offer:(\d+)$/))) {
      await handleOfferDetail(ctx, Number(m[1]));
    } else if ((m = data.match(/^ts:buy:(\d+)$/))) {
      await handleBuyConfirm(ctx, Number(m[1]));
    } else if (data === 'ts:buygo') {
      await handleBuyGo(ctx);
    } else if (data === 'ts:logout') {
      await handleLogoutConfirm(ctx);
    } else if (data === 'ts:logoutgo') {
      await handleLogout(ctx);
    } else if (data === 'ts:noop') {
      // indikator halaman
    } else {
      await showMenu(ctx, 'Tombol itu sudah tidak berlaku.');
    }
    return true;
  }

  return {
    isOwner,
    showMenu,
    startLogin,
    promptOperatorConfirm,
    denyNonOwner,
    handleMessage,
    handleCallback,
    reset,
    _stateFor: stateFor,
  };
}

module.exports = {
  createTelkomselProvider,
  createTelkomselSessionsStore,
  createTelkomselHandler,
  TelkomselError,
  _internals: { encryptPayload, authHeaderValues, evpBytesToKey, parsePrice, stripHtml, encodeOAuthParams, safeServerDetail },
};

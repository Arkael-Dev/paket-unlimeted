'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { detectOperator, normalizePhone } = require('../operator');
const {
  createTelkomselProvider,
  createTelkomselSessionsStore,
  createTelkomselHandler,
  _internals,
} = require('../telkomsel');

const OWNER = '111';
const OTHER = '222';

test('deteksi operator dari prefix, by.U di dalam rentang 0851', () => {
  assert.equal(detectOperator('081234567890').operator, 'telkomsel');
  assert.equal(detectOperator('+6285212345678').operator, 'telkomsel');
  assert.equal(detectOperator('085212345678').phone, '6285212345678');
  assert.equal(detectOperator('085151234567').operator, 'byu');
  assert.equal(detectOperator('088123456789').operator, 'smartfren');
  assert.equal(detectOperator('081712345678').operator, 'xl');
  assert.equal(detectOperator('083812345678').operator, 'axis');
  assert.equal(detectOperator('085712345678').operator, 'im3');
  assert.equal(detectOperator('089612345678').operator, 'tri');
  assert.equal(detectOperator('080012345678').operator, null);
  assert.equal(detectOperator('bukan nomor'), null);
  assert.equal(normalizePhone('81234567890'), '6281234567890');
});

function stubHandler(overrides = {}) {
  const sent = [];
  const calls = { requestOtp: 0, submitOtp: 0, buy: 0 };
  const provider = {
    async requestOtp(phone) {
      calls.requestOtp += 1;
      return { phone, authId: 'auth-1', cookie: '', expiresAt: Date.now() + 60000 };
    },
    async submitOtp(pending, otp) {
      calls.submitOtp += 1;
      assert.equal(otp, '123456');
      return {
        phone: pending.phone,
        accessAuth: 'Bearer enc-a',
        authorization: 'Bearer enc-b',
        xDevice: 'dev',
        webAppVersion: '2.0.0',
      };
    },
    async getBalance() {
      return { balance: calls.buy ? 40000 : 50000, balanceLabel: '', expiry: '' };
    },
    async getFullProfile(session) {
      return {
        phone: session.phone, name: 'Owner', email: '', balance: 50000,
        balanceLabel: '', expiry: '2027-01-01', points: '10', tier: 'Gold',
        accountStatus: 'active',
      };
    },
    async getQuota() {
      return [{ name: 'Internet', total: '10 GB', items: [{ name: 'Paket', remaining: '5 GB', expiry: '2026-12-31' }] }];
    },
    async getRecommendedOffers() {
      return [{
        id: 'offer-1', name: 'Internet 10GB', price: 10000, priceLabel: '10000',
        validity: '30 hari', highlight: '10 GB', isLoan: false, isSubscribe: false, bonuses: [],
      }];
    },
    async getOfferDetail(session, id) {
      return {
        id, name: 'Internet 10GB', price: 10000, priceLabel: '10000',
        validity: '30 hari', highlight: '10 GB', shortDesc: '', longDesc: 'Detail paket',
      };
    },
    async buyWithPulsa(session, offerId) {
      calls.buy += 1;
      assert.equal(session.phone, '6281234567890');
      assert.equal(offerId, 'offer-1');
      return { orderId: 'ORD1', transactionDesc: 'Berhasil', eligible: true, reason: '' };
    },
    ...overrides,
  };
  const saved = new Map();
  const sessions = {
    get: (userId) => saved.get(String(userId)) || null,
    set: (userId, session) => saved.set(String(userId), session),
    clear: (userId) => saved.delete(String(userId)),
  };
  const handler = createTelkomselHandler({
    ownerId: OWNER,
    sendMessage: async (chatId, text, extra) => sent.push({ chatId, text, extra }),
    answerCallback: async () => {},
    provider,
    sessions,
    formatRp: (v) => `Rp${Number(v).toLocaleString('id-ID')}`,
  });
  return { handler, sent, calls, saved };
}

function cb(userId, data) {
  return { id: 'cb1', from: { id: userId }, data, message: { chat: { id: 999, type: 'private' } } };
}

test('pengguna biasa tidak bisa akses modul tes Telkomsel', async () => {
  const { handler, sent, calls } = stubHandler();
  assert.equal(handler.isOwner(OTHER), false);
  await handler.handleCallback(cb(OTHER, 'ts:menu'));
  await handler.handleCallback(cb(OTHER, 'ts:login'));
  await handler.handleCallback(cb(OTHER, 'ts:buygo'));
  assert.equal(calls.requestOtp, 0);
  assert.equal(calls.buy, 0);
  assert.match(sent.map((m) => m.text).join('\n'), /belum dibuka untuk pengguna biasa/);
  // Pesan teks pengguna biasa tidak masuk alur Telkomsel.
  assert.equal(
    await handler.handleMessage({ from: { id: OTHER }, chat: { id: 1, type: 'private' }, text: '081234567890' }),
    false,
  );
});

test('konfirmasi operator tampil sebelum OTP dikirim', async () => {
  const { handler, sent, calls, saved } = stubHandler();
  const ctx = { chatId: 999, userId: OWNER };
  await handler.promptOperatorConfirm(ctx, '081234567890');
  assert.equal(calls.requestOtp, 0);
  assert.match(sent.at(-1).text, /Operator terdeteksi: Telkomsel/);
  assert.match(sent.at(-1).text, /porting/);

  await handler.handleCallback(cb(OWNER, 'ts:loginok'));
  assert.equal(calls.requestOtp, 1);

  const handled = await handler.handleMessage({
    from: { id: OWNER }, chat: { id: 999, type: 'private' }, text: '123456',
  });
  assert.equal(handled, true);
  assert.equal(calls.submitOtp, 1);
  const session = saved.get(OWNER);
  assert.equal(session.phone, '6281234567890');
  // OTP tidak ikut tersimpan di sesi.
  assert.equal('otp' in session, false);
  assert.deepEqual(
    Object.keys(session).sort(),
    ['accessAuth', 'authorization', 'phone', 'webAppVersion', 'xDevice'],
  );
});

test('nomor operator lain ditolak di modul tes, Smartfren diarahkan ke menu utama', async () => {
  const { handler, sent, calls } = stubHandler();
  await handler.handleCallback(cb(OWNER, 'ts:login'));
  await handler.handleMessage({
    from: { id: OWNER }, chat: { id: 999, type: 'private' }, text: '081712345678',
  });
  assert.equal(calls.requestOtp, 0);
  assert.match(sent.map((m) => m.text).join('\n'), /terdeteksi XL.*belum dibuka/);
});

test('beli hanya sesudah konfirmasi nama/harga/nomor dan sekali pakai', async () => {
  const { handler, sent, calls, saved } = stubHandler();
  saved.set(OWNER, {
    phone: '6281234567890', accessAuth: 'Bearer a', authorization: 'Bearer b',
  });
  await handler.handleCallback(cb(OWNER, 'ts:offers:0'));
  await handler.handleCallback(cb(OWNER, 'ts:offer:0'));
  await handler.handleCallback(cb(OWNER, 'ts:buy:0'));
  const confirmText = sent.at(-1).text;
  assert.match(confirmText, /Paket: Internet 10GB/);
  assert.match(confirmText, /Harga potong pulsa: Rp10\.000/);
  assert.match(confirmText, /Nomor tujuan: 6281234567890/);
  assert.equal(calls.buy, 0);

  await handler.handleCallback(cb(OWNER, 'ts:buygo'));
  assert.equal(calls.buy, 1);
  assert.match(sent.at(-1).text, /Pulsa berkurang Rp10\.000/);

  // Konfirmasi yang sama tidak bisa dipakai lagi.
  await handler.handleCallback(cb(OWNER, 'ts:buygo'));
  assert.equal(calls.buy, 1);
});

test('sesi terenkripsi per Telegram ID + operator, keluar login hanya sesi itu', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsel-test-'));
  const store = createTelkomselSessionsStore({ dataDir: dir, secret: 'rahasia-tes-123456' });
  store.set(OWNER, { phone: '6281234567890', accessAuth: 'Bearer token-rahasia' });
  store.set(OTHER, { phone: '6285212345678', accessAuth: 'Bearer token-lain' });

  const raw = fs.readFileSync(store.file, 'utf8');
  assert.equal(raw.includes('token-rahasia'), false);
  assert.equal(raw.includes('6281234567890'), false);
  assert.equal(store.get(OWNER).phone, '6281234567890');
  assert.equal(store.get(OTHER).phone, '6285212345678');

  store.clear(OWNER);
  assert.equal(store.get(OWNER), null);
  assert.equal(store.get(OTHER).phone, '6285212345678');
});

test('provider: alur OTP dan beli SELF potong pulsa', async () => {
  const requests = [];
  const responses = [
    { status: 200, json: { authId: 'auth-9' }, cookies: ['amlbcookie=abc; Path=/'] },
    { status: 200, json: { tokenId: 'tok-9' }, cookies: [] },
    {
      status: 302,
      json: null,
      location:
        'https://my.telkomsel.com/web/callback?code=code-9&iss=' +
        encodeURIComponent('https://am/am/oauth2/tsel/mytelkomsel/web') +
        '&client_id=' + encodeURIComponent('e7126474617aa39eb9e484233c9b0649'),
      cookies: ['amlbcookie=xyz; Path=/', 'cookieAuthorize=baru; Path=/'],
    },
    { status: 200, json: { access_token: 'access-9', id_token: 'id-9' } },
    { status: 200, json: { status: '00000', data: { orderid: 'ORD9', iseligible: 'true' } } },
  ];
  const fetchStub = async (url, init) => {
    requests.push({ url: String(url), init });
    const next = responses.shift();
    return {
      status: next.status,
      text: async () => (next.json ? JSON.stringify(next.json) : ''),
      headers: {
        get: (name) => (name === 'location' ? next.location || '' : ''),
        getSetCookie: () => next.cookies || [],
      },
    };
  };
  const provider = createTelkomselProvider({ fetch: fetchStub });
  const pending = await provider.requestOtp('081234567890');
  assert.equal(requests[0].init.headers['Am-Phonenumber'], '+6281234567890');
  // Non-PKCE: pending state tidak membawa verifier/challenge.
  assert.equal('codeVerifier' in pending, false);
  assert.equal('codeChallenge' in pending, false);
  const otpClientId = requests[0].init.headers['Am-Clientid'];
  assert.ok(otpClientId.length > 0);

  const session = await provider.submitOtp(pending, '123456');
  assert.equal(session.phone, '6281234567890');
  assert.match(session.accessAuth, /^Bearer /);
  assert.equal('codeVerifier' in session, false);
  assert.equal('codeChallenge' in session, false);

  // Minta dan submit OTP memakai AM-CLIENTID client lama, plus
  // callback ketiga TextOutputCallback otp_status INITIAL OTP.
  const submitReq = requests[1];
  assert.equal(submitReq.init.headers['Am-Clientid'], otpClientId);
  const submitBody = JSON.parse(submitReq.init.body);
  assert.equal(submitBody.callbacks.length, 3);
  assert.deepEqual(submitBody.callbacks[2], {
    type: 'TextOutputCallback',
    output: [
      {
        name: 'message',
        value: '{"transaction_id":"","message_id":"","otp_status":"INITIAL OTP"}',
      },
      { name: 'messageType', value: '0' },
    ],
  });

  // Authorize non-PKCE: client lama yang sama, tanpa
  // code_challenge, membawa amlbcookie + cookie sesi.
  const authorizeReq = requests[2];
  assert.equal(
    authorizeReq.init.headers.Cookie,
    'amlbcookie=abc; iPlanetDirectoryPro=tok-9',
  );
  const authorizeUrl = new URL(authorizeReq.url);
  assert.equal(authorizeUrl.searchParams.get('client_id'), otpClientId);
  assert.equal(authorizeUrl.searchParams.has('code_challenge'), false);
  assert.equal(authorizeUrl.searchParams.has('code_challenge_method'), false);
  assert.equal(authorizeUrl.searchParams.has('code_verifier'), false);
  assert.equal(authorizeUrl.searchParams.get('redirect_uri'), 'https://my.telkomsel.com/web/callback');
  assert.equal(authorizeUrl.searchParams.get('response_type'), 'code');
  assert.equal(authorizeUrl.searchParams.get('nonce'), 'true');
  assert.equal(authorizeUrl.searchParams.get('scope'), 'profile openid phone identifier');
  // Fetch CORS browser mengirim Origin juga di authorize; header
  // palsu Sec-*/Priority tidak dipasang.
  assert.equal(authorizeReq.init.headers.Origin, 'https://my.telkomsel.com');
  assert.equal(authorizeReq.init.headers.Priority, undefined);
  assert.equal(authorizeReq.init.headers['Sec-Fetch-Mode'], undefined);

  // Token exchange konstruksi web non-PKCE: parameter query,
  // body kosong, client lama + secret, Origin + cookie sesi,
  // tanpa Basic dan tanpa code_verifier. Endpoint jalur lama,
  // bukan jalur issuer (WAF HTTP 432).
  const tokenReq = requests[3];
  const tokenUrl = new URL(tokenReq.url);
  assert.equal(tokenUrl.origin, 'https://ciam.telkomsel.com');
  assert.equal(tokenUrl.pathname, '/iam/v1/oauth2/realms/tsel/access_token');
  assert.equal(tokenReq.init.method, 'POST');
  assert.equal(tokenReq.init.body, undefined);
  assert.equal(tokenUrl.searchParams.get('grant_type'), 'authorization_code');
  assert.equal(tokenUrl.searchParams.get('client_id'), otpClientId);
  assert.ok(tokenUrl.searchParams.get('client_secret').length > 0);
  assert.equal(tokenUrl.searchParams.get('redirect_uri'), 'https://my.telkomsel.com/web/callback');
  assert.equal(tokenUrl.searchParams.get('code'), 'code-9');
  assert.equal(tokenUrl.searchParams.get('response_type'), 'code');
  assert.equal(tokenUrl.searchParams.has('code_verifier'), false);
  assert.equal(tokenReq.init.headers.Authorization, undefined);
  assert.equal(tokenReq.init.headers['Am-Clientid'], undefined);
  assert.equal(tokenReq.init.headers['Content-Type'], 'application/x-www-form-urlencoded');
  assert.equal(tokenReq.init.headers['Content-Length'], undefined);
  assert.equal(tokenReq.init.headers.Origin, 'https://my.telkomsel.com');
  // Jar penuh: cookie authorize ikut, amlbcookie terbaru menang.
  assert.equal(
    tokenReq.init.headers.Cookie,
    'amlbcookie=xyz; iPlanetDirectoryPro=tok-9; cookieAuthorize=baru',
  );
  // Urutan parameter persis qs web.
  assert.match(
    tokenReq.url,
    /access_token\?grant_type=authorization_code&redirect_uri=[^&]+&client_id=[^&]+&client_secret=[^&]+&code=code-9&response_type=code$/,
  );
  assert.equal(tokenReq.init.headers.Referer, authorizeReq.init.headers.Referer);
  assert.equal(tokenReq.init.headers['User-Agent'], authorizeReq.init.headers['User-Agent']);
  assert.equal(tokenReq.init.headers.Accept, authorizeReq.init.headers.Accept);
  assert.equal(tokenReq.init.headers['Accept-Language'], undefined);

  const result = await provider.buyWithPulsa(session, 'offer-9');
  assert.equal(result.orderId, 'ORD9');
  const buyBody = JSON.parse(requests.at(-1).init.body);
  assert.equal(buyBody.mode, 'SELF');
  assert.equal(buyBody.paymentMethod, 'AIRTIME');
  assert.equal(buyBody.msisdninitiator, '6281234567890');
  assert.equal('to' in buyBody || 'destination' in buyBody, false);
});

test('provider: error token menampilkan tahap dan detail server yang dibersihkan', async () => {
  const responses = [
    { status: 200, json: { authId: 'auth-secret-9' }, cookies: ['amlbcookie=abc; Path=/'] },
    { status: 200, json: { tokenId: 'token-secret-9' }, cookies: [] },
    {
      status: 302,
      json: null,
      location: 'https://my.telkomsel.com/web/callback?code=code-secret-9',
    },
    {
      status: 400,
      json: {
        code: 'TOKEN_DITOLAK',
        message: 'Bad Request',
        detail: {
          code: 'DETAIL_DARI_SERVER',
          message:
            'Penyebab dari server untuk 6281234567890 code=code-secret-9 ' +
            'Bearer token-secret-9 client_secret=rahasia-9 otp 123456',
          access_token: 'token-secret-9',
        },
      },
    },
  ];
  let otpClientId = '';
  const provider = createTelkomselProvider({
    fetch: async (url, init) => {
      if (!otpClientId && init.headers['Am-Clientid']) {
        otpClientId = init.headers['Am-Clientid'];
      }
      const next = responses.shift();
      // iss sengaja tidak cocok persis: gerbang iss sudah dihapus,
      // alur harus tetap lanjut ke ambil token (iss diagnostik saja).
      const location = next.location
        ? `${next.location}&iss=${encodeURIComponent('https://am/am/oauth2/tsel/mytelkomsel/web-live')}` +
          `&client_id=${encodeURIComponent(otpClientId)}`
        : '';
      return {
        status: next.status,
        text: async () => (next.json ? JSON.stringify(next.json) : ''),
        headers: {
          get: (name) => (name === 'location' ? location : ''),
          getSetCookie: () => next.cookies || [],
        },
      };
    },
  });
  const pending = await provider.requestOtp('081234567890');
  await assert.rejects(
    () => provider.submitOtp(pending, '123456'),
    (err) => {
      assert.equal(err.code, 'OTP_CONSUMED');
      assert.match(err.message, /tahap ambil token \(HTTP 400\)/);
      assert.match(err.message, /kode: TOKEN_DITOLAK/);
      assert.match(err.message, /pesan: Bad Request/);
      assert.match(err.message, /detail: kode: DETAIL_DARI_SERVER; pesan: Penyebab dari server/);
      assert.match(err.message, /field server: code,message,detail/);
      assert.match(err.message, /authorize HTTP 302, code ada panjang 13/);
      assert.match(err.message, /cookie amlb ada, cookie sesi dari tokenId, callback sesuai/);
      assert.match(
        err.message,
        /client callback cocok, iss tidak cocok \(aktual: am\/am\/oauth2\/tsel\/mytelkomsel\/web-live\), redirect persis/,
      );
      assert.match(err.message, /query callback: code,iss,client_id/);
      assert.equal(err.message.includes(otpClientId), false);
      assert.doesNotMatch(
        err.message,
        /code-secret-9|token-secret-9|rahasia-9|123456|auth-secret-9|6281234567890/,
      );
      return true;
    },
  );
});

test('OTP benar tapi token gagal: tidak disuruh kirim ulang kode yang sama', async () => {
  const err = new Error('Login gagal saat mengambil token (HTTP 400).');
  err.code = 'OTP_CONSUMED';
  const { handler, sent, calls } = stubHandler({
    async submitOtp() {
      calls.submitOtp += 1;
      throw err;
    },
  });
  await handler.promptOperatorConfirm({ chatId: 999, userId: OWNER }, '081234567890');
  await handler.handleCallback(cb(OWNER, 'ts:loginok'));
  await handler.handleMessage({
    from: { id: OWNER }, chat: { id: 999, type: 'private' }, text: '123456',
  });
  const text = sent.map((m) => m.text).join('\n');
  assert.match(text, /sudah terpakai, jangan dikirim ulang/);
  assert.match(text, /minta OTP baru/);
  assert.doesNotMatch(text, /Coba kirim lagi kode yang benar/);
  // State login dibersihkan: kode yang sama tidak diproses lagi.
  await handler.handleMessage({
    from: { id: OWNER }, chat: { id: 999, type: 'private' }, text: '123456',
  });
  assert.equal(calls.submitOtp, 1);
});

test('routing bot: Telkomsel ke modul tes, Smartfren alur lama, menu owner saja', () => {
  const bot = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  assert.match(bot, /detected\.operator === 'telkomsel'[\s\S]*?telkomsel\.promptOperatorConfirm/);
  assert.match(bot, /detected\.operator !== 'smartfren'/);
  assert.match(bot, /sf\.validateMdn\(text\)/);
  assert.match(bot, /isOwnerCtx\(ctx\)[\s\S]*?Telkomsel \(Tes\)/);
  assert.match(bot, /data\.startsWith\('ts:'\)[\s\S]*?telkomsel\.handleCallback/);
  assert.match(bot, /cmd === '\/telkomsel'/);
});

test('encodeOAuthParams seperti qs.stringify web untuk secret berkarakter khusus', () => {
  const encoded = _internals.encodeOAuthParams({
    client_secret: 'contoh@rahasia+&=/~*',
    client_id: 'id contoh',
    code: 'kode/9',
  });
  assert.equal(
    encoded,
    'client_secret=contoh%40rahasia%2B%26%3D%2F~%2A&client_id=id%20contoh&code=kode%2F9',
  );
  const parsed = new URLSearchParams(encoded);
  assert.equal(parsed.get('client_secret'), 'contoh@rahasia+&=/~*');
});


test('detail error server menyensor nilai sensitif', () => {
  const detail = _internals.safeServerDetail(
    {
      code: 'TOKEN_DITOLAK',
      message: 'Bad Request',
      detail: 'client_secret=secret-rahasia-9 access_token=token-rahasia-9',
    },
    ['secret-rahasia-9', 'token-rahasia-9'],
  );
  assert.match(detail, /kode: TOKEN_DITOLAK/);
  assert.match(detail, /pesan: Bad Request/);
  assert.doesNotMatch(detail, /secret-rahasia-9|token-rahasia-9/);
});

test('detail server selalu tampil atau detail kosong', () => {
  assert.match(
    _internals.safeServerDetail({ code: 400, message: 'Bad Request', detail: 'penyebab server' }),
    /kode: 400; pesan: Bad Request; detail: penyebab server/,
  );
  for (const detail of ['', null, {}, []]) {
    assert.match(
      _internals.safeServerDetail({ code: 400, message: 'Bad Request', detail }),
      /detail: kosong/,
    );
  }
  assert.match(
    _internals.safeServerDetail({
      code: 400,
      message: 'Bad Request',
      detail: { description: 'penjelasan server', cause: 'sebab server' },
    }),
    /detail: description: penjelasan server; cause: sebab server/,
  );
  assert.match(
    _internals.safeServerDetail({
      code: 400,
      message: 'Bad Request',
      detail: { traceId: 'tidak-ditampilkan' },
    }),
    /detail: field traceId/,
  );
  assert.doesNotMatch(
    _internals.safeServerDetail({
      code: 400,
      message: 'Bad Request',
      detail: 'client_secret=secret-rahasia-9',
    }),
    /secret-rahasia-9/,
  );
});

test('impor sesi web: parse persist double-encoded dan validasi profil', async () => {
  const calls = [];
  const fetchStub = async (url, init) => {
    calls.push({ url: String(url), init });
    const isBalance = String(url).includes('profile-balance');
    const isLoyalty = String(url).includes('loyalty');
    const data = isBalance
      ? { balance: '50000', expiry_date: '2027-01-01' }
      : isLoyalty
        ? { profiles: {} }
        : { name: { firstName: 'Owner' } };
    return {
      status: 200,
      text: async () => JSON.stringify({ status: '00000', data }),
      headers: { get: () => '', getSetCookie: () => [] },
    };
  };
  const provider = createTelkomselProvider({ fetch: fetchStub });
  const paste = JSON.stringify({
    accessToken: JSON.stringify('access-web-9'),
    idToken: JSON.stringify('id-web-9'),
    refreshToken: JSON.stringify('refresh-web-9'),
  });
  const { session, profile } = await provider.importWebSession(paste, '081234567890');
  assert.equal(session.phone, '6281234567890');
  assert.equal(session.source, 'web-import');
  assert.equal(profile.balance, 50000);
  assert.match(session.accessAuth, /^Bearer /);
  assert.equal(session.accessAuth.includes('Bearer Bearer'), false);
  // Header API tidak dobel Bearer dan membawa nomor login.
  const profileReq = calls.find((c) => c.url.includes('getprofile'));
  assert.equal(profileReq.init.headers['web-msisdn'], '6281234567890');
  assert.equal(profileReq.init.headers.accessauthorization.startsWith('Bearer Bearer'), false);
  await assert.rejects(() => provider.importWebSession('bukan json', '081234567890'));
  await assert.rejects(() => provider.importWebSession('{"accessToken":"x"}', '081234567890'));
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const sf = require('../smartfren');

function fakeResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

function stubFetch(handler) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  };
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

function fakeJwt(exp) {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `${b64({ alg: 'none' })}.${b64({ exp })}.sig`;
}

test('normalizeMdn dan validateMdn', () => {
  assert.equal(sf.normalizeMdn('0881-2345-6789'), '6288123456789');
  assert.equal(sf.normalizeMdn('+62 881 2345 6789'), '6288123456789');
  assert.equal(sf.normalizeMdn('6288123456789'), '6288123456789');
  assert.equal(sf.normalizeMdn('88123456789'), '6288123456789');
  assert.equal(sf.validateMdn('088123456789'), true);
  assert.equal(sf.validateMdn('+6288123456789'), true);
  assert.equal(sf.validateMdn('08123456789'), false); // bukan awalan Smartfren 088
  assert.equal(sf.validateMdn('08812'), false); // terlalu pendek
  assert.equal(sf.validateMdn('bukan nomor'), false);
});

test('requestOtp mengirim nomor ternormalisasi', async () => {
  const stub = stubFetch(async () => fakeResponse({ status: '0' }));
  try {
    await sf.requestOtp('0881-2345-6789');
    assert.equal(stub.calls.length, 1);
    assert.match(stub.calls[0].url, /\/signin\/mdn\/request$/);
    assert.deepEqual(JSON.parse(stub.calls[0].init.body), { mdn: '6288123456789' });
  } finally {
    stub.restore();
  }
});

test('verifyOtp membaca refresh_token + session_id lalu refresh', async () => {
  const sessionA = fakeJwt(1893456000);
  const sessionB = fakeJwt(1893459600);
  const stub = stubFetch(async (url) => {
    if (url.includes('/signin/mdn/verify')) {
      return fakeResponse({
        status: '0',
        data: {
          result: {
            refresh_token: 'refresh-1',
            session_id: sessionA,
            mdn: '6288123456789',
          },
        },
      });
    }
    if (url.includes('/signin/refresh-token')) {
      return fakeResponse({
        status: '0',
        data: {
          result: {
            refresh_token: 'refresh-2',
            session_id: sessionB,
            mdn: '6288123456789',
          },
        },
      });
    }
    throw new Error(`URL tidak dikenal: ${url}`);
  });
  try {
    const login = await sf.verifyOtp('088123456789', '123456');
    assert.equal(login.refreshToken, 'refresh-2');
    assert.equal(login.sessionId, sessionB);
    assert.equal(login.sessionExp, 1893459600);
    assert.equal(login.mdn, '6288123456789');
    const refreshCall = stub.calls.find((c) => c.url.includes('/signin/refresh-token'));
    assert.equal(refreshCall.init.headers.Authorization, 'Bearer refresh-1');
  } finally {
    stub.restore();
  }
});

test('verifyOtp memakai session_id dari child bila session utama kosong', async () => {
  const childSession = fakeJwt(1893456000);
  const stub = stubFetch(async (url) => {
    if (url.includes('/signin/mdn/verify')) {
      return fakeResponse({
        status: '0',
        data: {
          result: {
            refresh_token: 'refresh-1',
            mdn: '6288123456789',
            child: [
              { mdn: '6288999999999', session_id: 'session-nomor-lain' },
              { mdn: '6288123456789', session_id: childSession },
            ],
          },
        },
      });
    }
    if (url.includes('/signin/refresh-token')) {
      return fakeResponse({ message: 'refresh gagal' }, 401);
    }
    throw new Error(`URL tidak dikenal: ${url}`);
  });
  try {
    const login = await sf.verifyOtp('088123456789', '123456');
    assert.equal(login.sessionId, childSession);
    assert.equal(login.refreshToken, 'refresh-1');
    assert.equal(login.sessionExp, 1893456000);
  } finally {
    stub.restore();
  }
});

test('getAccount membaca remBal, expDate, LocationName, status', async () => {
  const stub = stubFetch(async (url) => {
    if (url.includes('get-sub-info-detail')) {
      return fakeResponse({
        result: {
          status: '0',
          data: {
            resultCustinfo: {
              mobileNo: '6288123456789',
              status: '1|Aktif',
              remBal: 25000,
              expDate: '2027-01-31',
              offerName: 'Unlimited',
              LocationName: 'Jakarta',
            },
          },
        },
      });
    }
    if (url.includes('get-status-subscriber')) {
      return fakeResponse({ result: { status: '0', data: { status: 'Active' } } });
    }
    throw new Error(`URL tidak dikenal: ${url}`);
  });
  try {
    const account = await sf.getAccount('session-x', '6288123456789');
    assert.equal(account.mdn, '6288123456789');
    assert.equal(account.statusLabel, 'Aktif');
    assert.equal(account.balance, 25000);
    assert.equal(account.validUntil, '2027-01-31');
    assert.equal(account.offerName, 'Unlimited');
    assert.equal(account.locationName, 'Jakarta');
  } finally {
    stub.restore();
  }
});

test('getCatalog menormalisasi, dedupe, dan mengurutkan harga', async () => {
  const stub = stubFetch(async (url) => {
    assert.match(url, /get-avail-package-rev/);
    return fakeResponse({
      result: {
        status: '0',
        data: {
          category: [
            {
              name: 'Internet',
              subCategory: [
                {
                  name: 'Unlimited',
                  products: [
                    {
                      PackID: 'B',
                      PackName: 'Paket B',
                      price: 10000,
                      filterValidity: '30 hari',
                      totalBenefit: '10GB',
                    },
                    { PackID: 'A', PackName: 'Paket A', price: 5000 },
                    { PackID: 'B', PackName: 'Paket B duplikat', price: 9000 },
                    { PackName: 'Tanpa kode', price: 1000 },
                    { PackID: 'C', PackName: 'Gratis', price: 0 },
                    { packID: 'D', PackName1: 'Paket D', promoPrice: 7000, labelTerm: '7 hari' },
                  ],
                },
              ],
            },
          ],
        },
      },
    });
  });
  try {
    const catalog = await sf.getCatalog('session-x');
    assert.deepEqual(
      catalog.map((p) => p.code),
      ['A', 'D', 'B'],
    );
    assert.deepEqual(
      catalog.map((p) => p.price),
      [5000, 7000, 10000],
    );
    const pkgB = catalog.find((p) => p.code === 'B');
    assert.equal(pkgB.name, 'Paket B'); // entri pertama yang menang
    assert.equal(pkgB.validity, '30 hari');
    assert.equal(pkgB.quota, '10GB');
    assert.equal(pkgB.category, 'Internet');
    assert.equal(pkgB.subcategory, 'Unlimited');
    const pkgD = catalog.find((p) => p.code === 'D');
    assert.equal(pkgD.name, 'Paket D');
    assert.equal(pkgD.validity, '7 hari');
    assert.equal(pkgD.productType, 'PACKAGE');
  } finally {
    stub.restore();
  }
});

test('buyWithBalance sukses (status 1) dan gagal', async () => {
  const pkg = { code: 'SKU1', name: 'Paket Uji', price: 5000, productType: 'PACKAGE' };
  let stub = stubFetch(async () =>
    fakeResponse({ result: { status: '1', msg: 'Pembelian berhasil' } }),
  );
  try {
    const result = await sf.buyWithBalance('session-x', pkg, 'Jakarta');
    assert.equal(result.success, true);
    assert.equal(result.message, 'Pembelian berhasil');
    const call = stub.calls[0];
    assert.match(call.url, /buyPackageByBalance/);
    assert.equal(call.init.headers.Authorization, 'Session session-x');
    const body = JSON.parse(call.init.body);
    assert.equal(body.method, 'buyPackageByBalance');
    assert.deepEqual(body.params, ['session-x', '', 'id', '', 'SKU1', 5000, 'Jakarta']);
  } finally {
    stub.restore();
  }

  stub = stubFetch(async () =>
    fakeResponse({ result: { status: '0', msg: 'Pulsa tidak cukup' } }),
  );
  try {
    const result = await sf.buyWithBalance('session-x', pkg, 'Jakarta');
    assert.equal(result.success, false);
    assert.equal(result.message, 'Pulsa tidak cukup');
  } finally {
    stub.restore();
  }
});

test('getPaymentStatus mengklasifikasi paid/failed/pending', async () => {
  const cases = [
    [{ data: { result: { code: 0 } } }, 'paid'],
    [{ data: { result: { code: 72 } } }, 'failed'],
    [{ data: { result: { status: 'PENDING' } } }, 'pending'],
    [{ data: { order: { status: 'settled' } } }, 'paid'],
  ];
  for (const [body, expected] of cases) {
    const stub = stubFetch(async () => fakeResponse(body));
    try {
      assert.equal(await sf.getPaymentStatus('session-x', 'ref-1'), expected);
    } finally {
      stub.restore();
    }
  }
});

test('normalizePackage membersihkan deskripsi dan benefit detail live', () => {
  const benefits = [
    { benefitName: 'Internet', benefitValue: '10GB' },
    { benefitName: ' internet ', benefitValue: '10GB' },
    { benefitName: '', benefitValue: 'Kosong' },
    { benefitName: 'Nelpon', benefitValue: '' },
    ...Array.from({ length: 7 }, (_, i) => ({
      benefitName: `Benefit ${i + 1}`,
      benefitValue: `<b>Nilai ${i + 1}</b>`,
    })),
  ];
  const pkg = sf.normalizePackage(
    {
      PackID: 'DETAIL1',
      PackName: 'Paket Detail',
      price: 40000,
      desc: '<p>Kuota &amp; nelpon&nbsp;<strong>sepuasnya</strong>.</p><script>jahat()</script>',
      benefits,
      tncPackage: 'javascript:alert(1)',
      tnc: [{ url: 'https://example.com/syarat' }],
      isRecurringPaggr: 'true',
    },
    'Internet',
    'Unlimited',
  );

  assert.equal(pkg.description, 'Kuota & nelpon sepuasnya.');
  assert.equal(pkg.benefits.length, 6);
  assert.deepEqual(pkg.benefits[0], { label: 'Internet', value: '10GB' });
  assert.deepEqual(pkg.benefits[1], { label: 'Benefit 1', value: 'Nilai 1' });
  assert.equal(pkg.tncUrl, 'https://example.com/syarat');
  assert.equal(pkg.recurring, true);

  const fallback = sf.normalizePackage({
    PackID: 'DETAIL2',
    PackName: 'Paket HTML',
    price: 10000,
    descHtml: '<div>Baris satu<br>Baris &quot;dua&quot; &#8212; selesai</div>',
    isRecurringPaggr: false,
  });
  assert.equal(fallback.description, 'Baris satu Baris "dua" — selesai');
  assert.deepEqual(fallback.benefits, []);
  assert.equal(fallback.tncUrl, null);
  assert.equal(fallback.recurring, false);

  const long = sf.normalizePackage({
    PackID: 'DETAIL3',
    PackName: 'Paket Panjang',
    price: 10000,
    desc: 'a'.repeat(700),
  });
  assert.equal(long.description.length, 600);
});

test('getPackageDetail retry jaringan 2x lalu berhasil', async () => {
  let n = 0;
  const stub = stubFetch(async () => {
    n += 1;
    if (n < 3) throw new TypeError('fetch failed');
    return fakeResponse({
      result: { status: '0', data: { PackID: 'UNL40K28D5G_CLM', PackName: 'Unlimited 5G - 28 Hari', price: 40000 } },
    });
  });
  try {
    const pkg = await sf.getPackageDetail('session-x', 'UNL40K28D5G_CLM');
    assert.equal(pkg.code, 'UNL40K28D5G_CLM');
    assert.equal(stub.calls.length, 3);
  } finally { stub.restore(); }
});

test('getAccount retry jaringan, error akhir bahasa Indonesia', async () => {
  const stub = stubFetch(async () => { throw new TypeError('fetch failed'); });
  try {
    await assert.rejects(sf.getAccount('session-x', '6288123456789'), (err) => {
      assert.equal(err.code, 'SF_NETWORK');
      assert.match(err.message, /Koneksi ke server Smartfren sedang terganggu/);
      assert.doesNotMatch(err.message, /fetch failed/);
      return true;
    });
    // getSubInfo dicoba 3 kali sebelum menyerah
    assert.equal(stub.calls.filter((c) => c.url.includes('get-sub-info-detail')).length, 3);
  } finally { stub.restore(); }
});

test('buyWithBalance tidak di-retry saat jaringan gagal', async () => {
  const stub = stubFetch(async () => { throw new TypeError('fetch failed'); });
  try {
    await assert.rejects(
      sf.buyWithBalance('session-x', { code: 'SKU1', price: 5000, productType: 'PACKAGE' }, ''),
      /Koneksi ke server Smartfren sedang terganggu/,
    );
    assert.equal(stub.calls.length, 1);
  } finally { stub.restore(); }
});

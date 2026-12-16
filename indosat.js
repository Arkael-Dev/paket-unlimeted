'use strict';
/* Indosat/IM3 (myIM3) mengikuti referensi EnQuota indosat.ts:
 * POST https://myim3api1.ioh.co.id/api/v2
 * - /token/guest, /otp/send/v1, /otp/validate/v1 (login OTP SMS)
 * - /dashboard/get/v4 + /profile/get (profil/pulsa/paket aktif)
 * - /personalization/packs + /packages/search (katalog)
 * - /packages/activate paymentchannel BALANCE (beli pulsa)
 * Header ditandatangani SHA512 seperti referensi. Sesi terenkripsi
 * per pengguna Telegram (store yang sama seperti XL, file terpisah).
 * Smartfren/XL/Axis tidak disentuh. */
const crypto = require('node:crypto');

const BASE_URL = 'https://myim3api1.ioh.co.id/api/v2';
const APP_VERSION = '82.2.0';
/* Konstanta protokol dari referensi EnQuota; jangan ditampilkan. */
const SERVICE_KEY = 'i4WxFMMLvWqnrvuAyg58';
const HDR_AUTHORIZATION = '642d1cc69d90666962726e';

function sha512(str) {
  return crypto.createHash('sha512').update(str).digest('hex');
}
function oddChars(str) {
  let res = '';
  for (let i = 0; i < str.length; i += 2) res += str[i];
  return res;
}
function formatUid(date) {
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}` +
    `${pad(date.getMilliseconds(), 3)}${Math.floor(100 + Math.random() * 900)}`;
}
function normalizePhone(input) {
  let digits = String(input || '').replace(/\D/g, '');
  if (digits.startsWith('62')) digits = '0' + digits.slice(2);
  if (!/^08\d{8,11}$/.test(digits)) return null;
  return { national: digits, international: '62' + digits.slice(1) };
}

function createIndosatApi(fetchImpl = fetch) {
  async function request(session, endpoint, bodyObj = {}) {
    const deviceId = (session && session.deviceId) || crypto.randomBytes(16).toString('hex');
    const activeToken = (session && session.authToken) || deviceId;
    const bodyStr = JSON.stringify(bodyObj);
    const uid = formatUid(new Date());
    const oauth = sha512(`REQBODY=${bodyStr}&SALT=${oddChars(activeToken)}`);
    const hash = sha512(`parent$BROWSER$${APP_VERSION}$${activeToken}&SALT=${oddChars(uid)}`);
    const headers = {
      Authorization: HDR_AUTHORIZATION,
      'X-IMI-SERVICEKEY': SERVICE_KEY,
      'X-IMI-TOKENID': activeToken,
      'X-IMI-UID': uid,
      'X-IMI-HASH': hash,
      'x-imi-oauth': oauth,
      'X-IMI-App-OS': 'BROWSER',
      'X-IMI-APPVERSION': APP_VERSION,
      'X-IMI-CHANNEL': 'PORTAL',
      'X-IMI-LANGUAGE': 'ID',
      'X-DEVICEID': deviceId,
      'X-DEVICENAME': 'BROWSER',
      'Content-Type': 'application/json',
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      Origin: 'https://myim3app.indosatooredoo.com',
      Referer: 'https://myim3app.indosatooredoo.com/',
    };
    if (session && session.cookies) headers.Cookie = session.cookies;
    const res = await fetchImpl(`${BASE_URL}${endpoint}`, {
      method: 'POST',
      headers,
      body: bodyStr,
      signal: AbortSignal.timeout(20000),
    });
    let cookies = (session && session.cookies) || '';
    const setCookie = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
    if (setCookie && setCookie.length) {
      const map = {};
      cookies.split(';').forEach((c) => {
        const p = c.trim().split('=');
        if (p.length >= 2) map[p[0]] = p.slice(1).join('=');
      });
      setCookie.forEach((ch) => {
        const p = ch.split(';')[0].trim().split('=');
        if (p.length >= 2) map[p[0]] = p.slice(1).join('=');
      });
      cookies = Object.entries(map).map(([k, v]) => `${k}=${v}`).join('; ');
    }
    let body = null;
    try { body = await res.json(); } catch { body = null; }
    console.log(`[im3] ${endpoint} http=${res.status} status=${body && body.status}`);
    return { statusCode: res.status, body, cookies, deviceId };
  }

  return {
    async guest() {
      const session = { deviceId: crypto.randomBytes(16).toString('hex'), cookies: '' };
      const res = await request(session, '/token/guest', {});
      if (res.body && res.body.status === '0' && res.body.data && res.body.data.tokenid) {
        return { ...session, authToken: res.body.data.tokenid, cookies: res.cookies };
      }
      throw new Error((res.body && res.body.message) || 'Gagal memulai sesi myIM3.');
    },
    async sendOtp(session, international) {
      const res = await request(session, '/otp/send/v1', { msisdn: international, action: 'register' });
      if (!res.body || res.body.status !== '0') {
        throw new Error((res.body && res.body.message) || 'Gagal mengirim OTP Indosat.');
      }
      return { transId: res.body.transid, cookies: res.cookies };
    },
    async validateOtp(session, transId, otp) {
      const res = await request(session, '/otp/validate/v1', { transid: transId || '', otp: String(otp).trim() });
      if (res.body && res.body.status === '0' && res.body.data && res.body.data.tokenid) {
        return { authToken: res.body.data.tokenid, cookies: res.cookies };
      }
      throw new Error((res.body && res.body.message) || 'Kode OTP Indosat salah atau kedaluwarsa.');
    },
    async profile(session) {
      const [dashRes, profRes] = await Promise.all([
        request(session, '/dashboard/get/v4', {}),
        request(session, '/profile/get', {}),
      ]);
      const dash = (dashRes.body && dashRes.body.data) || {};
      const prof = (profRes.body && profRes.body.data) || {};
      const balance = dash.prepaidinfo && dash.prepaidinfo.balance != null
        ? Number(dash.prepaidinfo.balance)
        : (dash.packdata && dash.packdata.lastbalance != null ? Number(dash.packdata.lastbalance) : 0);
      return {
        name: [prof.fname, prof.lname].filter(Boolean).join(' ') || prof.uname || prof.name || '',
        balance,
        activeUntil: dash.cardactiveuntil || (dash.prepaidinfo && dash.prepaidinfo.cardactiveuntil) || '-',
        points: Number((dash.impoinDetails && dash.impoinDetails.totalPoints) ||
          (dash.impoints && dash.impoints.value) || 0),
        tier: prof.currenttier || prof.segment || '',
        packages: (dash.packdata && dash.packdata.packageslist) || dash.packageslist || [],
      };
    },
    async catalog(session) {
      const packages = [];
      const seen = new Set();
      const push = (p, category) => {
        const id = p.pvr_code || p.package_id || p.id;
        if (!id || seen.has(String(id))) return;
        seen.add(String(id));
        const price = Number(p.tariff != null ? p.tariff : (p.original_tariff || p.price || 0));
        packages.push({
          id: String(id),
          name: p.package_name || p.name || 'Paket Indosat',
          price,
          quota: (p.commercial_attribute && (p.commercial_attribute.total_data_quota ||
            p.commercial_attribute.short_benefit || p.commercial_attribute.benefit_type)) ||
            p.package_subtitle || p.quota || p.benefit || '',
          validity: p.validity || (p.commercial_attribute && p.commercial_attribute.validity) || '',
          description: (p.commercial_attribute && p.commercial_attribute.description) || p.description || '',
          category,
        });
      };
      try {
        const promo = await request(session, '/personalization/packs', {});
        const list = (promo.body && promo.body.data && promo.body.data.commercial_package) || [];
        if (Array.isArray(list)) list.forEach((p) => push(p, 'Hanya Untukmu'));
      } catch { /* promo opsional */ }
      const search = await request(session, '/packages/search', {
        SEARCH_TERM: 'freedom',
        servicename: 'GET PACKAGE',
      });
      const cats = (search.body && search.body.data &&
        search.body.data.commercial_package_category) || [];
      if (Array.isArray(cats)) {
        cats.forEach((c) => {
          if (Array.isArray(c.commercial_package)) {
            c.commercial_package.forEach((p) => push(p, c.category_name || c.category || 'Freedom'));
          }
        });
      }
      return packages;
    },
    async buyBalance(session, packageId) {
      const res = await request(session, '/packages/activate', {
        transtype: 'package',
        operationtype: 'buy',
        paymentchannel: 'BALANCE',
        offerid: packageId,
        tomsisdn: session.msisdn,
        type: 'BALANCE',
        balancereceive: '0',
      });
      if (res.body && res.body.status === '0') return { ok: true, transId: res.body.transid };
      const msg = (res.body && res.body.data && res.body.data.protip) ||
        (res.body && res.body.message) ||
        'Gagal membeli paket. Pastikan pulsa mencukupi.';
      return { ok: false, message: msg };
    },
  };
}

function createIndosatHandler(deps) {
  const { sendMessage, answerCallback, sessions, formatRp } = deps;
  const api = deps.api || createIndosatApi(deps.fetchImpl);
  const pending = new Map(); // userId -> {step, phone, session, transId, attempts}
  const catalogs = new Map(); // userId -> packages[]
  const busy = new Set();

  function menuRows(loggedIn) {
    const rows = [];
    if (!loggedIn) {
      rows.push([{ text: 'Login Indosat', callback_data: 'im3:login' }]);
    } else {
      rows.push(
        [{ text: 'Profil & Pulsa', callback_data: 'im3:profil' }],
        [{ text: 'Katalog Paket Indosat', callback_data: 'im3:katalog' }],
        [{ text: 'Paket Aktif', callback_data: 'im3:aktif' }],
        [{ text: 'Keluar Login Indosat', callback_data: 'im3:logout' }],
      );
    }
    rows.push([{ text: 'Menu Utama', callback_data: 'menu' }]);
    return { inline_keyboard: rows };
  }

  async function showMenu(chatId, userId, prefix) {
    const saved = sessions.get(userId);
    const lines = [];
    if (prefix) lines.push(prefix, '');
    lines.push('Menu Indosat (Percobaan)');
    lines.push(saved && saved.msisdn
      ? `Nomor terhubung: ${saved.phone || saved.msisdn}`
      : 'Login dengan nomor Indosat/IM3, kode OTP dikirim lewat SMS.');
    lines.push('', 'Menu ini masih tahap percobaan.');
    await sendMessage(chatId, lines.join('\n'), { reply_markup: menuRows(Boolean(saved)) });
  }

  async function handleCallback(cb) {
    const data = cb.data || '';
    const chatId = cb.message && cb.message.chat ? cb.message.chat.id : cb.from.id;
    const chatType = cb.message && cb.message.chat ? cb.message.chat.type : null;
    const userId = cb.from.id;
    await answerCallback(cb.id).catch(() => {});
    if (chatType && chatType !== 'private') {
      await sendMessage(chatId, 'Menu Indosat hanya bisa dipakai lewat chat pribadi.');
      return;
    }
    if (data === 'im3:menu') return showMenu(chatId, userId);
    if (data === 'im3:login') {
      pending.set(userId, { step: 'phone' });
      await sendMessage(chatId, 'Ketik nomor Indosat/IM3 kamu, contoh 0857xxxxxxx. Kode OTP akan dikirim lewat SMS. Jangan berikan kode OTP ke siapa pun selain bot ini.');
      return;
    }
    if (data === 'im3:logout') {
      sessions.delete(userId);
      pending.delete(userId);
      catalogs.delete(userId);
      return showMenu(chatId, userId, 'Login Indosat sudah keluar.');
    }
    const saved = sessions.get(userId);
    if (!saved) return showMenu(chatId, userId, 'Login Indosat dulu ya.');
    if (busy.has(userId)) {
      await sendMessage(chatId, 'Masih memproses permintaan sebelumnya, tunggu sebentar.');
      return;
    }
    busy.add(userId);
    try {
      if (data === 'im3:profil' || data === 'im3:aktif') {
        const prof = await api.profile(saved);
        if (data === 'im3:profil') {
          const lines = [
            'Profil Indosat',
            `Nomor: ${saved.phone || saved.msisdn}`,
          ];
          if (prof.name) lines.push(`Nama: ${prof.name}`);
          lines.push(
            `Pulsa: ${formatRp(prof.balance)}`,
            `Masa aktif: ${prof.activeUntil}`,
            `IMPoin: ${prof.points}${prof.tier ? ` (${prof.tier})` : ''}`,
          );
          await sendMessage(chatId, lines.join('\n'), { reply_markup: menuRows(true) });
        } else {
          const lines = ['Paket Aktif Indosat'];
          const pkgs = Array.isArray(prof.packages) ? prof.packages : [];
          if (!pkgs.length) lines.push('', 'Tidak ada paket aktif yang terbaca.');
          pkgs.slice(0, 20).forEach((pkg) => {
            lines.push('', pkg.ServiceName || pkg.name || 'Paket');
            if (pkg.EndDate) lines.push(`Berakhir: ${pkg.EndDate}`);
            if (Array.isArray(pkg.Quotas)) {
              pkg.Quotas.forEach((q) => {
                if (q.remainingQuota != null) {
                  lines.push(`${q.name || q.description || 'Kuota'}: ${q.remainingQuota} ${q.quotaUnit || ''}`.trim());
                }
              });
            }
          });
          await sendMessage(chatId, lines.join('\n'), { reply_markup: menuRows(true) });
        }
        return;
      }
      if (data === 'im3:katalog') {
        const packages = await api.catalog(saved);
        catalogs.set(userId, packages);
        if (!packages.length) {
          await sendMessage(chatId, 'Katalog paket Indosat kosong dari server myIM3 saat ini.', {
            reply_markup: menuRows(true),
          });
          return;
        }
        const rows = packages.slice(0, 30).map((p, i) => ([{
          text: `${p.name} - ${formatRp(p.price)}`.slice(0, 60),
          callback_data: `im3:paket:${i}`,
        }]));
        rows.push([{ text: 'Menu Indosat', callback_data: 'im3:menu' }]);
        await sendMessage(chatId, `Katalog Paket Indosat (${packages.length} paket)\nPilih paket untuk lihat detail:`, {
          reply_markup: { inline_keyboard: rows },
        });
        return;
      }
      const detailMatch = data.match(/^im3:paket:(\d+)$/);
      const buyMatch = data.match(/^im3:beli:(\d+)$/);
      const idx = detailMatch ? Number(detailMatch[1]) : (buyMatch ? Number(buyMatch[1]) : -1);
      if (idx >= 0) {
        const packages = catalogs.get(userId) || [];
        const pkg = packages[idx];
        if (!pkg) {
          await sendMessage(chatId, 'Daftar paket sudah kedaluwarsa, buka Katalog Paket Indosat lagi.', {
            reply_markup: menuRows(true),
          });
          return;
        }
        if (detailMatch) {
          const lines = [pkg.name, `Harga: ${formatRp(pkg.price)}`];
          if (pkg.quota) lines.push(`Kuota: ${pkg.quota}`);
          if (pkg.validity) lines.push(`Masa aktif: ${pkg.validity} hari`);
          if (pkg.category) lines.push(`Kategori: ${pkg.category}`);
          if (pkg.description) lines.push('', String(pkg.description).replace(/<[^>]+>/g, ''));
          await sendMessage(chatId, lines.join('\n'), {
            reply_markup: {
              inline_keyboard: [
                [{ text: `Beli Pulsa ${formatRp(pkg.price)}`, callback_data: `im3:beli:${idx}` }],
                [{ text: 'Kembali ke Katalog', callback_data: 'im3:katalog' }],
              ],
            },
          });
          return;
        }
        const prof = await api.profile(saved);
        if (prof.balance < pkg.price) {
          await sendMessage(chatId,
            `Pulsa tidak cukup. Harga ${formatRp(pkg.price)}, pulsa kamu ${formatRp(prof.balance)}. Isi pulsa dulu ya.`,
            { reply_markup: menuRows(true) });
          return;
        }
        const result = await api.buyBalance(saved, pkg.id);
        await sendMessage(chatId, result.ok
          ? `Pembelian ${pkg.name} berhasil, pulsa terpotong ${formatRp(pkg.price)}. Cek Paket Aktif untuk memastikan.`
          : `Gagal membeli ${pkg.name}: ${result.message}`,
        { reply_markup: menuRows(true) });
        return;
      }
    } finally {
      busy.delete(userId);
    }
  }

  async function handleMessage(msg) {
    if (!msg || !msg.text || !msg.from) return false;
    if (msg.chat && msg.chat.type !== 'private') return false;
    const userId = msg.from.id;
    const state = pending.get(userId);
    if (!state) return false;
    const chatId = msg.chat.id;
    const text = msg.text.trim();
    if (text.startsWith('/')) { pending.delete(userId); return false; }
    if (state.step === 'phone') {
      const phone = normalizePhone(text);
      if (!phone) {
        await sendMessage(chatId, 'Nomor tidak valid. Ketik nomor Indosat/IM3, contoh 0857xxxxxxx.');
        return true;
      }
      try {
        const guest = await api.guest();
        const sent = await api.sendOtp(guest, phone.international);
        pending.set(userId, {
          step: 'otp',
          phone,
          session: { ...guest, cookies: sent.cookies || guest.cookies },
          transId: sent.transId,
          attempts: 0,
        });
        await sendMessage(chatId, `Kode OTP dikirim lewat SMS ke ${phone.national}. Ketik kodenya di sini.`);
      } catch (err) {
        pending.delete(userId);
        await sendMessage(chatId, `Gagal mengirim OTP: ${err.message}`, {
          reply_markup: menuRows(false),
        });
      }
      return true;
    }
    if (state.step === 'otp') {
      if (!/^\d{4,8}$/.test(text)) {
        await sendMessage(chatId, 'Ketik kode OTP angka dari SMS.');
        return true;
      }
      try {
        const validated = await api.validateOtp(state.session, state.transId, text);
        sessions.set(userId, {
          phone: state.phone.national,
          msisdn: state.phone.international,
          authToken: validated.authToken,
          deviceId: state.session.deviceId,
          cookies: validated.cookies || state.session.cookies || '',
          updatedAt: new Date().toISOString(),
        });
        pending.delete(userId);
        await showMenu(chatId, userId, 'Login Indosat berhasil.');
      } catch (err) {
        state.attempts += 1;
        if (state.attempts >= 5) {
          pending.delete(userId);
          await sendMessage(chatId, 'Terlalu banyak kode salah. Login Indosat lagi dari menu.', {
            reply_markup: menuRows(false),
          });
        } else {
          await sendMessage(chatId, `${err.message} Coba ketik lagi kodenya.`);
        }
      }
      return true;
    }
    return false;
  }

  return {
    handleCallback,
    handleMessage,
    reset(userId) { pending.delete(userId); },
  };
}

module.exports = { createIndosatHandler, createIndosatApi, normalizePhone };

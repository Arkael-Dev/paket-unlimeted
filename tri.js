'use strict';
/* Tri/3 (bima+) mengikuti referensi EnQuota indosat.ts:
 * POST https://bimaplus-api.ioh.co.id/api/v2
 * - /token/guest, /otp/send/v1, /otp/validate/v1 (login OTP SMS)
 * - /dashboard/get/v4 + /profile/get (profil/pulsa/paket aktif)
 * - /dmp/personalization/cvmoffers + /personalization/packs +
 *   /pages/getmodules bima-home (katalog)
 * - /packages/activate paymentchannel BALANCE (beli pulsa)
 * Header ditandatangani SHA512 seperti referensi. Sesi terenkripsi
 * per pengguna Telegram (store yang sama seperti XL, file terpisah).
 * Smartfren/XL/Axis tidak disentuh. */
const crypto = require('node:crypto');

const BASE_URL = 'https://bimaplus-api.ioh.co.id/api/v2';
const APP_VERSION = '5.2.0';
/* Konstanta protokol dari referensi EnQuota; jangan ditampilkan. */
const SERVICE_KEY = 'FPi7ZP3Jy8Uv3KBd4QeG';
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

function createTriApi(fetchImpl = fetch) {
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
      Origin: 'https://bimatri.ioh.co.id',
      Referer: 'https://bimatri.ioh.co.id/',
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
    console.log(`[tri] ${endpoint} http=${res.status} status=${body && body.status}`);
    return { statusCode: res.status, body, cookies, deviceId };
  }

  return {
    async guest() {
      const session = { deviceId: crypto.randomBytes(16).toString('hex'), cookies: '' };
      const res = await request(session, '/token/guest', {});
      if (res.body && res.body.status === '0' && res.body.data && res.body.data.tokenid) {
        return { ...session, authToken: res.body.data.tokenid, cookies: res.cookies };
      }
      throw new Error((res.body && res.body.message) || 'Gagal memulai sesi bima+.');
    },
    async sendOtp(session, international) {
      const res = await request(session, '/otp/send/v1', { msisdn: international, action: 'register' });
      if (!res.body || res.body.status !== '0') {
        throw new Error((res.body && res.body.message) || 'Gagal mengirim OTP Tri.');
      }
      return { transId: res.body.transid, cookies: res.cookies };
    },
    async validateOtp(session, transId, otp) {
      const res = await request(session, '/otp/validate/v1', { transid: transId || '', otp: String(otp).trim() });
      if (res.body && res.body.status === '0' && res.body.data && res.body.data.tokenid) {
        return { authToken: res.body.data.tokenid, cookies: res.cookies };
      }
      throw new Error((res.body && res.body.message) || 'Kode OTP Tri salah atau kedaluwarsa.');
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
        activeUntil: (dash.prepaidinfo && dash.prepaidinfo.cardactiveuntil) || (dash.packdata && dash.packdata.expireddate) || '-',
        points: Number((dash.bonstriDetails && dash.bonstriDetails.totalPoints) ??
          ((dash.impoints && dash.impoints.value) || 0)),
        tier: (dash.bonstriDetails && dash.bonstriDetails.tierName) || 'Classic',
        packages: (dash.packdata && dash.packdata.packageslist) || dash.packageslist || [],
      };
    },
    async catalog(session) {
      const packages = [];
      const seen = new Set();
      const push = (p, category) => {
        const id = p.pvr_code || p.offerid || p.product_id || p.package_id || p.id;
        if (!id || seen.has(String(id))) return;
        seen.add(String(id));
        const price = Number(p.tariff != null ? p.tariff : (p.original_tariff || p.price || 0));
        packages.push({
          id: String(id),
          name: p.package_name || p.name || 'Paket Tri',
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
        const cvm = await request(session, '/dmp/personalization/cvmoffers', {});
        const list = (cvm.body && cvm.body.data && cvm.body.data.commercial_package) || [];
        if (Array.isArray(list)) list.forEach((p) => push(p, 'Hanya Untukmu'));
      } catch { /* promo opsional */ }
      try {
        const promo = await request(session, '/personalization/packs', {});
        const list = (promo.body && promo.body.data && promo.body.data.commercial_package) || [];
        if (Array.isArray(list)) list.forEach((p) => push(p, 'Spesial Untukmu'));
      } catch { /* promo opsional */ }
      const mod = await request(session, '/pages/getmodules', { name: 'bima-home' });
      const modules = (mod.body && mod.body.data) || [];
      if (Array.isArray(modules)) {
        modules.forEach((m) => {
          if (Array.isArray(m.packages)) {
            m.packages.forEach((p) => push(p, m.title || m.name || 'Paket Tri'));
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

function createTriHandler(deps) {
  const { sendMessage, answerCallback, sessions, formatRp } = deps;
  const api = deps.api || createTriApi(deps.fetchImpl);
  const pending = new Map(); // userId -> {step, phone, session, transId, attempts}
  const catalogs = new Map(); // userId -> packages[]
  const busy = new Set();

  function menuRows(loggedIn) {
    const rows = [];
    if (!loggedIn) {
      rows.push([{ text: 'Login Tri', callback_data: 'tri:login' }]);
    } else {
      rows.push(
        [{ text: 'Profil & Pulsa', callback_data: 'tri:profil' }],
        [{ text: 'Katalog Paket Tri', callback_data: 'tri:katalog' }],
        [{ text: 'Paket Aktif', callback_data: 'tri:aktif' }],
        [{ text: 'Keluar Login Tri', callback_data: 'tri:logout' }],
      );
    }
    rows.push([{ text: 'Menu Utama', callback_data: 'menu' }]);
    return { inline_keyboard: rows };
  }

  async function showMenu(chatId, userId, prefix) {
    const saved = sessions.get(userId);
    const lines = [];
    if (prefix) lines.push(prefix, '');
    lines.push('Menu Tri (Percobaan)');
    lines.push(saved && saved.msisdn
      ? `Nomor terhubung: ${saved.phone || saved.msisdn}`
      : 'Login dengan nomor Tri/Tri, kode OTP dikirim lewat SMS.');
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
      await sendMessage(chatId, 'Menu Tri hanya bisa dipakai lewat chat pribadi.');
      return;
    }
    if (data === 'tri:menu') return showMenu(chatId, userId);
    if (data === 'tri:login') {
      pending.set(userId, { step: 'phone' });
      await sendMessage(chatId, 'Ketik nomor Tri/Tri kamu, contoh 0895xxxxxxx. Kode OTP akan dikirim lewat SMS. Jangan berikan kode OTP ke siapa pun selain bot ini.');
      return;
    }
    if (data === 'tri:logout') {
      sessions.delete(userId);
      pending.delete(userId);
      catalogs.delete(userId);
      return showMenu(chatId, userId, 'Login Tri sudah keluar.');
    }
    const saved = sessions.get(userId);
    if (!saved) return showMenu(chatId, userId, 'Login Tri dulu ya.');
    if (busy.has(userId)) {
      await sendMessage(chatId, 'Masih memproses permintaan sebelumnya, tunggu sebentar.');
      return;
    }
    busy.add(userId);
    try {
      if (data === 'tri:profil' || data === 'tri:aktif') {
        const prof = await api.profile(saved);
        if (data === 'tri:profil') {
          const lines = [
            'Profil Tri',
            `Nomor: ${saved.phone || saved.msisdn}`,
          ];
          if (prof.name) lines.push(`Nama: ${prof.name}`);
          lines.push(
            `Pulsa: ${formatRp(prof.balance)}`,
            `Masa aktif: ${prof.activeUntil}`,
            `BonsTri: ${prof.points}${prof.tier ? ` (${prof.tier})` : ''}`,
          );
          await sendMessage(chatId, lines.join('\n'), { reply_markup: menuRows(true) });
        } else {
          const lines = ['Paket Aktif Tri'];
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
      if (data === 'tri:katalog') {
        const packages = await api.catalog(saved);
        catalogs.set(userId, packages);
        if (!packages.length) {
          await sendMessage(chatId, 'Katalog paket Tri kosong dari server bima+ saat ini.', {
            reply_markup: menuRows(true),
          });
          return;
        }
        const rows = packages.slice(0, 30).map((p, i) => ([{
          text: `${p.name} - ${formatRp(p.price)}`.slice(0, 60),
          callback_data: `tri:paket:${i}`,
        }]));
        rows.push([{ text: 'Menu Tri', callback_data: 'tri:menu' }]);
        await sendMessage(chatId, `Katalog Paket Tri (${packages.length} paket)\nPilih paket untuk lihat detail:`, {
          reply_markup: { inline_keyboard: rows },
        });
        return;
      }
      const detailMatch = data.match(/^tri:paket:(\d+)$/);
      const buyMatch = data.match(/^tri:beli:(\d+)$/);
      const idx = detailMatch ? Number(detailMatch[1]) : (buyMatch ? Number(buyMatch[1]) : -1);
      if (idx >= 0) {
        const packages = catalogs.get(userId) || [];
        const pkg = packages[idx];
        if (!pkg) {
          await sendMessage(chatId, 'Daftar paket sudah kedaluwarsa, buka Katalog Paket Tri lagi.', {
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
                [{ text: `Beli Pulsa ${formatRp(pkg.price)}`, callback_data: `tri:beli:${idx}` }],
                [{ text: 'Kembali ke Katalog', callback_data: 'tri:katalog' }],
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
        await sendMessage(chatId, 'Nomor tidak valid. Ketik nomor Tri/Tri, contoh 0895xxxxxxx.');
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
        await showMenu(chatId, userId, 'Login Tri berhasil.');
      } catch (err) {
        state.attempts += 1;
        if (state.attempts >= 5) {
          pending.delete(userId);
          await sendMessage(chatId, 'Terlalu banyak kode salah. Login Tri lagi dari menu.', {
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

module.exports = { createTriHandler, createTriApi, normalizePhone };

'use strict';

/**
 * Impor sesi web Telkomsel langsung di VPS, tanpa lewat bot.
 * Cara pakai di SSH VPS:
 *   cd /opt/paket-unlimeted && sudo -u clip node import-telkomsel-session.js 081234567890
 * Lalu tempel JSON sesi hasil bookmarklet, tekan Enter, lalu Ctrl+D.
 * Sesi divalidasi ke server Telkomsel dulu; hanya disimpan terenkripsi
 * bila profil/saldo terbaca. Nilai token tidak dicetak.
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  createTelkomselProvider,
  createTelkomselSessionsStore,
} = require('./telkomsel');

function parseDotEnv(file) {
  const out = {};
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return out;
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key) out[key] = value;
  }
  return out;
}

async function main() {
  const phone = process.argv[2] || '';
  const env = Object.assign({}, parseDotEnv(path.join(__dirname, '.env')), process.env);
  const ownerId = (env.OWNER_ID || '').trim();
  const secret = env.SESSION_SECRET || '';
  if (!ownerId || secret.length < 16) {
    console.error('OWNER_ID / SESSION_SECRET tidak terbaca dari .env');
    process.exit(1);
  }
  console.error('Tempel JSON sesi, lalu Enter, lalu Ctrl+D:');
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk;
  const provider = createTelkomselProvider();
  const { session, profile } = await provider.importWebSession(input.trim(), phone);
  const sessions = createTelkomselSessionsStore({ secret });
  sessions.set(ownerId, session);
  console.log(`Impor sesi berhasil. Nomor: ${session.phone}`);
  if (profile && profile.name) console.log(`Nama: ${profile.name}`);
  if (profile && profile.balance !== null && profile.balance !== undefined) {
    console.log(`Pulsa: Rp${Number(profile.balance).toLocaleString('id-ID')}`);
  }
  if (profile && profile.expiry) console.log(`Masa aktif: ${profile.expiry}`);
}

main().catch((err) => {
  console.error(`Impor sesi gagal: ${err.message}`);
  process.exit(1);
});

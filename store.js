'use strict';

/**
 * Penyimpanan sesi Smartfren terenkripsi.
 * File: data/session.enc (relatif terhadap folder bot).
 * AES-256-GCM, kunci = SHA-256(SESSION_SECRET).
 * Format file JSON: { iv, tag, data } dalam base64.
 * Isi file tidak pernah dicetak ke log.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function keyFromSecret(secret) {
  return crypto.createHash('sha256').update(String(secret)).digest();
}

function createStore(options = {}) {
  const dataDir = options.dataDir || path.join(__dirname, 'data');
  const secret = options.secret || process.env.SESSION_SECRET;
  const file = path.join(dataDir, 'session.enc');

  function requireSecret() {
    if (!secret) throw new Error('SESSION_SECRET belum diatur.');
    return secret;
  }

  function save(obj) {
    const key = keyFromSecret(requireSecret());
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const plaintext = Buffer.from(JSON.stringify(obj), 'utf8');
    const data = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        iv: iv.toString('base64'),
        tag: tag.toString('base64'),
        data: data.toString('base64'),
      }),
      { mode: 0o600 },
    );
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* abaikan bila filesystem tidak mendukung chmod */
    }
  }

  function load() {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const parsed = JSON.parse(raw);
      const key = keyFromSecret(requireSecret());
      const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        key,
        Buffer.from(parsed.iv, 'base64'),
      );
      decipher.setAuthTag(Buffer.from(parsed.tag, 'base64'));
      const plaintext = Buffer.concat([
        decipher.update(Buffer.from(parsed.data, 'base64')),
        decipher.final(),
      ]);
      const obj = JSON.parse(plaintext.toString('utf8'));
      return obj && typeof obj === 'object' ? obj : null;
    } catch {
      return null;
    }
  }

  function clear() {
    try {
      fs.unlinkSync(file);
    } catch {
      /* file memang tidak ada */
    }
  }

  return { save, load, clear, file };
}

let defaultStore = null;
function getDefaultStore() {
  if (!defaultStore) defaultStore = createStore({});
  return defaultStore;
}

module.exports = {
  createStore,
  save: (obj) => getDefaultStore().save(obj),
  load: () => getDefaultStore().load(),
  clear: () => getDefaultStore().clear(),
};

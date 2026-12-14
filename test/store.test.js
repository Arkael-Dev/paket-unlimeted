'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStore } = require('../store');

test('store save/load/clear round-trip terenkripsi', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paket-unlimeted-test-'));
  try {
    const dataDir = path.join(dir, 'data');
    const store = createStore({ dataDir, secret: 'secret-test-1234567890' });

    assert.equal(store.load(), null);

    store.save({ mdn: '6288123456789', refreshToken: 'token-rahasia' });
    assert.deepEqual(store.load(), { mdn: '6288123456789', refreshToken: 'token-rahasia' });

    const file = path.join(dataDir, 'session.enc');
    const raw = fs.readFileSync(file, 'utf8');
    assert.equal(raw.includes('token-rahasia'), false); // isi tidak plaintext
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);

    const wrongSecret = createStore({ dataDir, secret: 'secret-lain-1234567890' });
    assert.equal(wrongSecret.load(), null);

    store.clear();
    assert.equal(store.load(), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

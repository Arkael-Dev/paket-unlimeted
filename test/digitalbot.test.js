'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const bot = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
const xl = fs.readFileSync(path.join(__dirname, '..', 'xl.js'), 'utf8');

test('bayar digital: pilihan merchant, QR PNG dinamis, tanpa foto statis', () => {
  assert.match(bot, /digital_merchant:\$\{key\}/);
  assert.match(bot, /merchantsFromEnv\(env\)/);
  assert.match(bot, /QRIS dinamis belum diaktifkan admin/);
  assert.match(bot, /xlApi\.qrPngBuffer\(dynamicPayload\(merchant\.payload, order\.payAmount\)\)/);
  assert.doesNotMatch(bot, /qris-admin|QRIS_ADMIN_URL/);
  // Smartfren dan XL sama-sama lewat pilihan merchant yang sama.
  assert.match(bot, /data === 'buy_digital'[\s\S]*?sendDigitalOrder\(ctx, \{ operator: 'smartfren'/);
  assert.match(bot, /onDigitalBuy: \(ctx, info\) => sendDigitalOrder\(ctx, \{ operator: 'xl', \.\.\.info \}\)/);
  // XL menyimpan snapshot item tanpa token_confirmation.
  assert.match(xl, /xlBuy: \{/);
  assert.doesNotMatch(xl, /xlBuy: \{[\s\S]{0,400}token_confirmation:/);
});

test('bukti digital: vision otomatis, ragu ke admin, hash anti pakai ulang', () => {
  assert.match(bot, /onDigitalProof: \(msg, order\) => handleDigitalProof\(msg, order\)/);
  assert.match(bot, /readProof\(env, photo\.buffer, photo\.mime\)/);
  assert.match(bot, /evaluateProof\(order, vision, merchant\)/);
  assert.match(bot, /findByProofHash\(proofHash\)/);
  assert.match(bot, /orders\.transition\(order\.id, \['pending_proof'\], \{[\s\S]*?decidedBy: 'vision'/);
  assert.match(bot, /fee:approve:\$\{updated\.id\}/);
  assert.match(bot, /onDigitalApproved: \(order\) => buyDigitalPackage\(order\)/);
});

test('auto-beli: QRIS operator dari sesi pembeli ke admin, bukan potong pulsa', () => {
  assert.match(bot, /sf\.createQrisOrder\(/);
  assert.match(bot, /xlApi\.settle\(session, opSessions, order\.telegramUserId, \{[\s\S]*?method: 'QRIS'/);
  assert.match(bot, /orders\.markUsed\(order\.id\)/);
  assert.match(bot, /digital_retry:\$\{order\.id\}/);
  // Jalur digital tidak memotong pulsa pembeli.
  const buyBlock = bot.slice(bot.indexOf('async function buyDigitalPackage'));
  assert.doesNotMatch(buyBlock.slice(0, 6000), /buyWithBalance|method: 'BALANCE'/);
});

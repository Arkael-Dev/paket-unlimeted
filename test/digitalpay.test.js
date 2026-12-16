'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createOrdersStore } = require('../orders');
const { DIGITAL_MARKUP, digitalTotal, createDigitalOrder, digitalCaption } = require('../digitalpay');
test('markup digital 1500', () => {
  assert.strictEqual(DIGITAL_MARKUP, 1500);
  assert.strictEqual(digitalTotal(25000), 26500);
  assert.strictEqual(digitalTotal(5000), 6500);
});
test('order digital tersimpan kind digital total markup', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'digital-'));
  const orders = createOrdersStore({ file: path.join(dir, 'orders.json') });
  const order = createDigitalOrder(orders, { operator: 'xl', mdn: '0812', sku: 'XL1', name: 'Paket XL', price: 25000 });
  assert.strictEqual(order.kind, 'digital');
  assert.strictEqual(order.total, 26500);
  assert.strictEqual(order.fee, 26500);
  assert.match(digitalCaption(order, (n) => 'Rp' + n), /Kode order: AP-/);
});

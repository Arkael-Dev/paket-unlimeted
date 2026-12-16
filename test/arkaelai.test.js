'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { aiConfig, askAi, pendingSummaryText } = require('../arkaelai');
test('env kosong AI belum aktif', async () => {
  assert.strictEqual(aiConfig({}).enabled, false);
  assert.strictEqual(await askAi({}, 'halo'), null);
});
test('askAi pakai endpoint OpenAI-compatible env', async () => {
  let url = '';
  const fake = async (u, opts) => { url = u; assert.match(opts.headers.Authorization, /^Bearer /); return { ok: true, json: async () => ({ choices: [{ message: { content: 'Jawaban' } }] }) }; };
  const out = await askAi({ ARKAEL_AI_API_KEY: 'x', ARKAEL_AI_BASE_URL: 'https://example.test/v1' }, 'tanya', '', fake);
  assert.strictEqual(out, 'Jawaban');
  assert.strictEqual(url, 'https://example.test/v1/chat/completions');
});
test('ringkasan pantau tidak menyetujui', () => {
  const text = pendingSummaryText([{ id: 'AP-ABC234', operator: 'xl', name: 'Paket', total: 26500, status: 'proof_received' }], (n) => 'Rp' + n);
  assert.match(text, /menunggu keputusan admin/);
  assert.match(text, /AI hanya meringkas/);
});

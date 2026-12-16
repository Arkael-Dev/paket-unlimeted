const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createXlHandler } = require('../xl');

test('Axis: menu terpisah berlabel Axis, callback axis:, sesi sendiri', async () => {
  const sent = [];
  const sessions = { get: () => null, set() {}, delete() {} };
  const axis = createXlHandler({
    operator: 'axis',
    sendMessage: async (chatId, text, extra) => sent.push({ text, extra }),
    answerCallback: async () => {},
    sessions,
  });
  await axis.handleCallback({ id: '1', data: 'axis:menu', from: { id: 7 }, message: { chat: { id: 7, type: 'private' } } });
  assert.match(sent[0].text, /Axis/);
  assert.match(sent[0].text, /Login Axis/);
  const buttons = sent[0].extra.reply_markup.inline_keyboard.flat();
  assert.ok(buttons.some((b) => b.callback_data === 'axis:login'));
  assert.ok(!buttons.some((b) => String(b.callback_data).startsWith('xl:')));
  const bot = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  assert.match(bot, /Menu Axis/);
  assert.match(bot, /axis-sessions\.enc/);
  assert.match(bot, /operator: 'axis'/);
});

'use strict';
/* Arkael AI untuk bot: hanya bantu jawab dan ringkas.
 * AI TIDAK boleh menyetujui/menolak pembayaran; keputusan tetap admin
 * lewat tombol Setujui/Tolak. Key hanya dari env, tidak di-hardcode. */
function aiConfig(env) {
  const key = String((env && env.ARKAEL_AI_API_KEY) || '').trim();
  const base = String((env && env.ARKAEL_AI_BASE_URL) || 'https://arkaelai.us.ci/v1').trim().replace(/\/$/, '');
  const model = String((env && env.ARKAEL_AI_MODEL) || 'arkael-ai').trim();
  return { key, base, model, enabled: Boolean(key) };
}
async function askAi(env, userText, contextText, fetchImpl) {
  const cfg = aiConfig(env);
  if (!cfg.enabled) return null;
  const doFetch = fetchImpl || fetch;
  const res = await doFetch(`${cfg.base}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.key}` },
    body: JSON.stringify({
      model: cfg.model,
      messages: [
        { role: 'system', content: 'Kamu asisten Arkael Paket. Jawab singkat bahasa Indonesia soal paket Smartfren dan XL, cara beli, bayar pulsa, bayar digital admin markup Rp1.500, dan kirim bukti. Jangan pernah menyetujui pembayaran, jangan minta OTP, jangan janjikan paket aktif. Keputusan pembayaran hanya admin.' },
        { role: 'user', content: (contextText ? contextText + '\n\n' : '') + String(userText || '') },
      ],
    }),
    signal: AbortSignal.timeout(30000),
  });
  const json = await res.json().catch(() => null);
  const text = json && json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content;
  if (!res.ok || !text) throw new Error('Arkael AI tidak merespons.');
  return String(text).trim();
}
function pendingDigitalOrders(orders) {
  return orders.all().filter((o) => o.kind === 'digital' && (o.status === 'pending_proof' || o.status === 'proof_received'));
}
function pendingSummaryText(list, formatRp) {
  if (!list.length) return 'Tidak ada order digital menunggu persetujuan.';
  const lines = [`Order digital menunggu: ${list.length}`];
  for (const o of list.slice(0, 20)) {
    lines.push(`- ${o.id} ${o.operator === 'xl' ? 'XL' : 'Smartfren'} ${o.name || o.sku} total ${formatRp(o.total)} status ${o.status === 'proof_received' ? 'bukti masuk, menunggu keputusan admin' : 'menunggu bukti'}`);
  }
  lines.push('', 'AI hanya meringkas. Setujui atau tolak tetap lewat tombol di bukti pembayaran.');
  return lines.join('\n');
}
module.exports = { aiConfig, askAi, pendingDigitalOrders, pendingSummaryText };

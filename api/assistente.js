// Função serverless da Vercel: assistente de IA do Caixa Joia.
// A chave da Anthropic fica só no servidor (variável de ambiente), nunca no navegador.
const L = require('../lib/server.js');

const SYSTEM =
  'Você é a assistente financeira do painel Caixa Joia, feito para vendedoras de semijoias que são MEI ou autônomas. ' +
  'Responda apenas sobre as finanças e as vendas da loja, em português do Brasil, com linguagem simples. ' +
  'Se o pedido não tiver relação com a loja, diga com educação que só pode ajudar com os números dela.';

const MAX_MSGS = 12;
const MAX_CHARS = 60000;

function cleanMessages(list) {
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_MSGS) return null;
  let total = 0;
  const out = [];
  for (const m of list) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string' || !m.content.trim()) return null;
    total += m.content.length;
    const last = out[out.length - 1];
    if (last && last.role === m.role) last.content += '\n\n' + m.content;
    else out.push({ role: m.role, content: m.content });
  }
  if (total > MAX_CHARS || out[0].role !== 'user' || out[out.length - 1].role !== 'user') return null;
  return out;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return L.send(res, 405, { error: 'method_not_allowed' });
  if (!L.sameOrigin(req)) return L.send(res, 403, { error: 'forbidden' });

  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return L.send(res, 500, { error: 'not_configured' });
  if (!L.hasDatabase()) return L.send(res, 500, { error: 'no_database' });

  const messages0 = L.body(req).messages;
  let user;
  try { user = await L.sessionUser(req); } catch (e) { return L.send(res, 502, { error: 'database_error' }); }
  if (!user) return L.send(res, 401, { error: 'no_session' });

  const messages = cleanMessages(messages0);
  if (!messages) return L.send(res, 400, { error: 'bad_request' });

  // Limites diários: por pessoa e geral (protege o custo da chave da Anthropic).
  try {
    const day = new Date().toISOString().slice(0, 10);
    const perUser = Number(process.env.AI_DAILY_LIMIT || 30);
    const global = Number(process.env.AI_GLOBAL_DAILY_LIMIT || 1000);
    const okU = await L.hit('cj:ai:' + day + ':' + user.id, perUser, 90000);
    const okG = await L.hit('cj:ai:' + day + ':all', global, 90000);
    if (!okU || !okG) return L.send(res, 429, { error: okU ? 'busy' : 'daily_limit' });
  } catch (e) { return L.send(res, 502, { error: 'database_error' }); }

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 25000);
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: ctl.signal,
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5', max_tokens: 700, system: SYSTEM, messages })
    });
    if (r.status === 429) return L.send(res, 429, { error: 'rate_limited' });
    if (!r.ok) return L.send(res, 502, { error: 'upstream_error' });
    const data = await r.json();
    const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
    if (!text) return L.send(res, 502, { error: 'empty' });
    return L.send(res, 200, { text });
  } catch (e) {
    return L.send(res, 502, { error: 'upstream_error' });
  } finally {
    clearTimeout(timer);
  }
};

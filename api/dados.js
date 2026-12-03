// Dados de cada conta (Redis da Vercel / Upstash). Cada pessoa só enxerga o próprio documento.
//   GET  /api/dados            -> { rev, data }       (data é null se ainda não existe)
//   PUT  /api/dados {rev,data} -> { rev }  ou 409 se outro aparelho salvou antes
const L = require('../lib/server.js');

const MAX_CHARS = 900000;

// Só grava se a versão (rev) enviada for a mesma que está no banco. Atômico.
const LUA =
  "local c = tonumber(redis.call('GET', KEYS[1]) or '0'); " +
  "if c ~= tonumber(ARGV[1]) then return -1 end; " +
  "redis.call('SET', KEYS[2], ARGV[2]); " +
  "return redis.call('INCR', KEYS[1])";

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET' && req.method !== 'PUT') return L.send(res, 405, { error: 'method_not_allowed' });
  if (!L.hasDatabase()) return L.send(res, 500, { error: 'no_database' });
  if (req.method === 'PUT' && !L.sameOrigin(req)) return L.send(res, 403, { error: 'forbidden' });

  try {
    const user = await L.sessionUser(req);
    if (!user) return L.send(res, 401, { error: 'no_session' });
    const K_REV = 'cj:rev:' + user.id, K_DATA = 'cj:data:' + user.id;

    if (req.method === 'GET') {
      const [rev, data] = await L.redis(['MGET', K_REV, K_DATA]);
      let parsed = null;
      if (data) { try { parsed = JSON.parse(data); } catch (e) { parsed = null; } }
      return L.send(res, 200, { rev: Number(rev || 0), data: parsed });
    }

    const b = L.body(req);
    const rev = Number.isInteger(b.rev) && b.rev >= 0 ? b.rev : null;
    const d = b.data;
    if (rev === null || !d || typeof d !== 'object' || Array.isArray(d) || !Array.isArray(d.vendas) || !d.cfg) {
      return L.send(res, 400, { error: 'bad_request' });
    }
    const text = JSON.stringify(d);
    if (text.length > MAX_CHARS) return L.send(res, 413, { error: 'too_large' });

    const out = await L.redis(['EVAL', LUA, 2, K_REV, K_DATA, rev, text]);
    if (Number(out) === -1) return L.send(res, 409, { error: 'conflict' });
    return L.send(res, 200, { rev: Number(out) });
  } catch (e) {
    return L.send(res, 502, { error: 'database_error' });
  }
};

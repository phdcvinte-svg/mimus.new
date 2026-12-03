// Funções compartilhadas pelo backend (Redis, sessão por cookie, senha, limites).
const crypto = require('crypto');
const { promisify } = require('util');
const scrypt = promisify(crypto.scrypt);

const SESSION_DAYS = 30;
const COOKIE = 'cj_session';

/* ---------- Redis (REST do Upstash) ---------- */
// Aceita os nomes comuns e qualquer par "..._REST_API_URL / ..._REST_API_TOKEN" (ou UPSTASH_REDIS_REST_*).
function redisConfig() {
  const env = process.env;
  for (const k of Object.keys(env)) {
    const m = k.match(/^(.*?)(REST_API_URL|REST_URL)$/);
    if (!m || !env[k] || /READ_ONLY|VECTOR|SEARCH|QSTASH/.test(k)) continue;
    const token = env[m[1] + m[2].replace('URL', 'TOKEN')];
    if (token) return { url: env[k].replace(/\/+$/, ''), token };
  }
  return null;
}
const hasDatabase = () => !!redisConfig();

async function redis(cmd) {
  const cfg = redisConfig();
  if (!cfg) { const e = new Error('no_database'); e.code = 'no_database'; throw e; }
  const r = await fetch(cfg.url, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + cfg.token, 'content-type': 'application/json' },
    body: JSON.stringify(cmd.map(x => (typeof x === 'string' ? x : String(x))))
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(j.error || 'redis_' + r.status);
  return j.result;
}

// Conta uma tentativa e diz se ainda está dentro do limite.
async function hit(key, max, windowSec) {
  const n = Number(await redis(['INCR', key]));
  if (n === 1) await redis(['EXPIRE', key, windowSec]);
  return n <= max;
}

/* ---------- requisição e resposta ---------- */
function send(res, code, obj) {
  res.statusCode = code;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(obj));
}
function redirect(res, to) { res.statusCode = 302; res.setHeader('Location', to); res.end(); }
function body(req) {
  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) { b = null; } }
  return b && typeof b === 'object' ? b : {};
}
// Bloqueia pedidos vindos de outros sites (defesa extra contra CSRF).
function sameOrigin(req) {
  const o = req.headers.origin;
  if (!o) return true;
  try { return new URL(o).host === req.headers.host; } catch (e) { return false; }
}
const clientIp = req => String(req.headers['x-forwarded-for'] || req.socket && req.socket.remoteAddress || 'x').split(',')[0].trim();
const isHttps = req => String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
const origin = req => (isHttps(req) ? 'https' : 'http') + '://' + req.headers.host;

/* ---------- cookies e sessão ---------- */
function cookies(req) {
  const out = {};
  String(req.headers.cookie || '').split(';').forEach(p => {
    const i = p.indexOf('=');
    if (i > 0) { try { out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); } catch (e) { } }
  });
  return out;
}
function setCookie(req, res, name, value, maxAge) {
  const c = name + '=' + encodeURIComponent(value) + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + maxAge + (isHttps(req) ? '; Secure' : '');
  const prev = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', prev ? [].concat(prev, c) : c);
}
const clearCookie = (req, res, name) => setCookie(req, res, name, '', 0);

function secret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const cfg = redisConfig();
  return crypto.createHash('sha256').update('caixajoia:session:' + (cfg ? cfg.token : '')).digest('hex');
}
function signToken(uid) {
  const p = Buffer.from(JSON.stringify({ u: uid, e: Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400 })).toString('base64url');
  return p + '.' + crypto.createHmac('sha256', secret()).update(p).digest('base64url');
}
function readToken(tok) {
  if (typeof tok !== 'string') return null;
  const [p, s] = tok.split('.');
  if (!p || !s) return null;
  const want = crypto.createHmac('sha256', secret()).update(p).digest('base64url');
  const a = Buffer.from(s), b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try { const d = JSON.parse(Buffer.from(p, 'base64url').toString()); return d.e > Date.now() / 1000 && d.u ? d : null; } catch (e) { return null; }
}
function startSession(req, res, uid) { setCookie(req, res, COOKIE, signToken(uid), SESSION_DAYS * 86400); }
function endSession(req, res) { clearCookie(req, res, COOKIE); }

// Devolve o usuário logado (ou null). Confere se a conta ainda existe.
async function sessionUser(req) {
  const d = readToken(cookies(req)[COOKIE]);
  if (!d) return null;
  const raw = await redis(['GET', 'cj:user:' + d.u]);
  if (!raw) return null;
  try { const u = JSON.parse(raw); return { id: u.id, nome: u.nome, email: u.email, provider: u.provider || 'senha' }; } catch (e) { return null; }
}

/* ---------- senha ---------- */
async function hashPw(pw) {
  const salt = crypto.randomBytes(16);
  const h = await scrypt(pw, salt, 64);
  return { salt: salt.toString('hex'), hash: h.toString('hex') };
}
async function checkPw(pw, salt, hash) {
  const h = await scrypt(pw, Buffer.from(salt, 'hex'), 64);
  const x = Buffer.from(hash, 'hex');
  return h.length === x.length && crypto.timingSafeEqual(h, x);
}
const normEmail = e => String(e || '').trim().toLowerCase();
const newId = () => crypto.randomBytes(12).toString('hex');

module.exports = { redis, hasDatabase, hit, send, redirect, body, sameOrigin, clientIp, isHttps, origin, cookies, setCookie, clearCookie,
  startSession, endSession, sessionUser, hashPw, checkPw, normEmail, newId, COOKIE };

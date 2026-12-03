// Contas do Caixa Joia: cadastro, login (e-mail e senha), login com Google, sair e apagar conta.
const crypto = require('crypto');
const L = require('../lib/server.js');

const googleOn = () => !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function sameStr(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

/* ---------- cadastro e login por e-mail ---------- */
async function signup(req, res, b) {
  const nome = String(b.nome || '').trim().slice(0, 80);
  const email = L.normEmail(b.email);
  const senha = String(b.senha || '');
  if (!nome) return L.send(res, 400, { error: 'bad_name' });
  if (!EMAIL_RE.test(email) || email.length > 254) return L.send(res, 400, { error: 'bad_email' });
  if (senha.length < 8 || senha.length > 200) return L.send(res, 400, { error: 'weak_password' });
  if (!(await L.hit('cj:rl:signup:' + L.clientIp(req), 10, 3600))) return L.send(res, 429, { error: 'rate_limited' });

  const id = L.newId();
  const ok = await L.redis(['SET', 'cj:email:' + email, id, 'NX']);
  if (ok !== 'OK') return L.send(res, 409, { error: 'email_exists' });
  try {
    const { salt, hash } = await L.hashPw(senha);
    await L.redis(['SET', 'cj:user:' + id, JSON.stringify({ id, nome, email, salt, hash, provider: 'senha', criado: new Date().toISOString() })]);
  } catch (e) {
    await L.redis(['DEL', 'cj:email:' + email]).catch(() => { });
    throw e;
  }
  L.startSession(req, res, id);
  return L.send(res, 200, { user: { id, nome, email, provider: 'senha' } });
}

async function login(req, res, b) {
  const email = L.normEmail(b.email);
  const senha = String(b.senha || '');
  if (!EMAIL_RE.test(email) || !senha) return L.send(res, 401, { error: 'bad_credentials' });
  const okEmail = await L.hit('cj:rl:login:' + email, 10, 900);
  const okIp = await L.hit('cj:rl:loginip:' + L.clientIp(req), 40, 900);
  if (!okEmail || !okIp) return L.send(res, 429, { error: 'rate_limited' });

  const id = await L.redis(['GET', 'cj:email:' + email]);
  const raw = id ? await L.redis(['GET', 'cj:user:' + id]) : null;
  let u = null; try { u = raw ? JSON.parse(raw) : null; } catch (e) { u = null; }
  if (!u || !u.hash) { await L.hashPw(senha); return L.send(res, 401, { error: 'bad_credentials' }); } // gasta o mesmo tempo
  if (!(await L.checkPw(senha, u.salt, u.hash))) return L.send(res, 401, { error: 'bad_credentials' });
  L.startSession(req, res, u.id);
  return L.send(res, 200, { user: { id: u.id, nome: u.nome, email: u.email, provider: u.provider || 'senha' } });
}

/* ---------- Google (OAuth 2.0, fluxo "authorization code") ---------- */
const redirectUri = req => L.origin(req) + '/api/auth?action=google_cb';

function googleStart(req, res) {
  if (!googleOn()) return L.redirect(res, '/?erro=google');
  const state = crypto.randomBytes(16).toString('hex');
  L.setCookie(req, res, 'cj_oauth', state, 600);
  const q = new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID, redirect_uri: redirectUri(req), response_type: 'code',
    scope: 'openid email profile', state, prompt: 'select_account' });
  return L.redirect(res, 'https://accounts.google.com/o/oauth2/v2/auth?' + q);
}

async function googleCallback(req, res, url) {
  const fail = () => { L.clearCookie(req, res, 'cj_oauth'); return L.redirect(res, '/?erro=google'); };
  if (!googleOn() || !L.hasDatabase()) return fail();
  const code = url.searchParams.get('code'), state = url.searchParams.get('state');
  if (!code || !sameStr(state, L.cookies(req).cj_oauth)) return fail();

  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri(req), grant_type: 'authorization_code' })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.id_token) return fail();
  let p; try { p = JSON.parse(Buffer.from(String(j.id_token).split('.')[1], 'base64url').toString()); } catch (e) { return fail(); }
  // O token veio direto do Google, por conexão segura. Mesmo assim conferimos quem é o destinatário e se o e-mail foi verificado.
  const okIss = p.iss === 'https://accounts.google.com' || p.iss === 'accounts.google.com';
  const verified = p.email_verified === true || p.email_verified === 'true';
  if (p.aud !== process.env.GOOGLE_CLIENT_ID || !okIss || !verified || !p.email || !(p.exp * 1000 > Date.now())) return fail();

  const email = L.normEmail(p.email);
  const nome = String(p.name || email.split('@')[0]).slice(0, 80);
  let id = await L.redis(['GET', 'cj:email:' + email]);
  if (!id) {
    const novo = L.newId();
    const ok = await L.redis(['SET', 'cj:email:' + email, novo, 'NX']);
    if (ok === 'OK') {
      await L.redis(['SET', 'cj:user:' + novo, JSON.stringify({ id: novo, nome, email, provider: 'google', criado: new Date().toISOString() })]);
      id = novo;
    } else id = await L.redis(['GET', 'cj:email:' + email]);
  }
  if (!id) return fail();
  L.clearCookie(req, res, 'cj_oauth');
  L.startSession(req, res, id);
  return L.redirect(res, '/');
}

/* ---------- entrada da função ---------- */
module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET') {
      const a = url.searchParams.get('action');
      if (a === 'google_start') return googleStart(req, res);
      if (a === 'google_cb') return await googleCallback(req, res, url);
      return L.send(res, 405, { error: 'method_not_allowed' });
    }
    if (req.method !== 'POST') return L.send(res, 405, { error: 'method_not_allowed' });
    if (!L.sameOrigin(req)) return L.send(res, 403, { error: 'forbidden' });
    const b = L.body(req);

    if (b.action === 'logout') { L.endSession(req, res); return L.send(res, 200, { ok: true }); }
    if (!L.hasDatabase()) return L.send(res, 500, { error: 'no_database' });

    if (b.action === 'me') {
      const user = await L.sessionUser(req);
      return user ? L.send(res, 200, { user, google: googleOn() }) : L.send(res, 401, { error: 'no_session', google: googleOn() });
    }
    if (b.action === 'signup') return await signup(req, res, b);
    if (b.action === 'login') return await login(req, res, b);
    if (b.action === 'delete') {
      const user = await L.sessionUser(req);
      if (!user) return L.send(res, 401, { error: 'no_session' });
      if (b.confirm !== 'APAGAR') return L.send(res, 400, { error: 'bad_request' });
      await L.redis(['DEL', 'cj:user:' + user.id, 'cj:email:' + user.email, 'cj:rev:' + user.id, 'cj:data:' + user.id]);
      L.endSession(req, res);
      return L.send(res, 200, { ok: true });
    }
    return L.send(res, 400, { error: 'bad_request' });
  } catch (e) {
    return L.send(res, 502, { error: 'server_error' });
  }
};

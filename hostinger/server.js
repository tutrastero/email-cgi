'use strict';
/*
 * server.js — Email CGI Bot (web). Port de la parte HTTP de main.py:
 *   GET  /                 estado y handlers
 *   POST /pubsub?token=    aviso push de Gmail (Pub/Sub): lanza un ciclo de poll.js
 *   GET/POST /login, /logout, /sso   auth compartida con Monitor Global (users.json + SSO_SHARED_SECRET)
 *   GET  /monitor          panel de correos procesados
 *   POST /eval-retroactive evalúa en segundo plano los registros de Clasificación sin evaluar
 *
 * El sondeo ya NO vive aquí: lo ejecuta el cron con poll.js. Diferencias deliberadas respecto al original:
 *   · sin /webhook (público y sin autenticación; 0 llamadas en 30 días), sin /deploy y sin /docs
 *   · sin monitor de IP ni avisos de "servicio iniciado/detenido"
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn: spawnProc } = require('node:child_process');
const express = require('express');
const bcrypt = require('bcryptjs');

const config = require('./lib/config');
const log = require('./lib/log');
const store = require('./lib/store');
const { renderMonitor } = require('./lib/monitor');
const { loginPage } = require('./lib/pages');
const { drain } = require('./lib/util');
const { processNewEmails, runRetroactiveEval } = require('./handlers/clasificacion');

const HANDLERS = ['correo_clasificacion', 'extraccion_1er_correo', 'extraccion_cadena', 'respuesta_area_general', 'bot_o_humano'];

// ─── Auth ──────────────────────────────────────────────────────────────────────
const SESSIONS = new Map(); // token -> usuario
const ATTEMPTS = new Map(); // ip -> [timestamps]
const AUTH_MAX = 5;
const AUTH_WIN = 600;
const SSO_NONCES = new Map();

let LOGO_URL = '';
try { LOGO_URL = `data:image/png;base64,${fs.readFileSync(process.env.LOGO_FILE || path.join(config.ROOT, 'assets', 'logo.png')).toString('base64')}`; } catch (_) { /* sin logo */ }

function authLoad() {
  try { return JSON.parse(fs.readFileSync(config.USERS_FILE, 'utf8')); } catch (_) { return {}; }
}

function getCookie(req, name) {
  const c = req.headers.cookie;
  if (!c) return null;
  for (const part of c.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch (_) { return null; }
    }
  }
  return null;
}
const authOk = (req) => { const s = getCookie(req, 'session'); return Boolean(s && SESSIONS.has(s)); };

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// ─── App ───────────────────────────────────────────────────────────────────────
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.urlencoded({ extended: false, limit: '100kb' }));

// Como RedirectResponse de FastAPI: 302, cabecera Location y cuerpo vacío (Express añade un texto y un Content-Type).
const redirect = (res, url) => res.status(302).set('Location', url).end();

const wrap = (fn) => async (req, res, next) => { try { await fn(req, res); } catch (e) { next(e); } };

app.get('/', (req, res) => res.json({ status: 'ok', bot: 'email-cgi', handlers: HANDLERS }));

// Gmail avisa por Pub/Sub de que hay correo nuevo: responde 200 enseguida y procesa aparte.
app.post('/pubsub', express.raw({ type: () => true, limit: '1mb' }), (req, res) => {
  if (config.PUBSUB_TOKEN) {
    const token = String(req.query.token || '');
    if (!safeEqual(token, config.PUBSUB_TOKEN)) return res.status(403).json({ detail: 'Token inválido' });
  }
  try {
    const body = JSON.parse(Buffer.isBuffer(req.body) && req.body.length ? req.body.toString('utf8') : 'null');
    if (body === null || typeof body !== 'object') throw new Error('JSON inválido');
    const dataB64 = ((body.message || {}).data) || '';
    if (dataB64) {
      const info = JSON.parse(Buffer.from(dataB64, 'base64').toString('utf8'));
      log.info(`📬 Pub/Sub push | ${info.emailAddress} | historyId=${info.historyId}`);
    }
  } catch (exc) {
    log.warn(`Pub/Sub parse warning: ${exc.message}`);
  }

  // Un ciclo de poll.js en un proceso aparte (sobrevive a esta petición y a Passenger).
  try {
    const child = spawnProc(process.execPath, [path.join(config.ROOT, 'poll.js')], {
      cwd: config.ROOT, detached: true, stdio: 'ignore', env: process.env,
    });
    child.on('error', (e) => log.error(`No se pudo lanzar poll.js: ${e.message}`));
    child.unref();
  } catch (exc) {
    log.warn(`poll.js no se pudo lanzar (${exc.message}); se procesa dentro del servidor`);
    processNewEmails().then(drain).catch((e) => log.error(`Error en pubsub: ${e.message}`, e));
  }
  return res.json({ status: 'ok' });
});

app.get('/login', (req, res) => res.type('html').send(loginPage(String(req.query.error || ''), LOGO_URL)));

app.post('/login', wrap(async (req, res) => {
  const { username, password } = req.body || {};
  if (typeof username !== 'string' || typeof password !== 'string') return res.status(422).json({ detail: 'username y password requeridos' });
  const ip = req.ip || 'unknown';
  const now = Date.now() / 1000;
  const attempts = (ATTEMPTS.get(ip) || []).filter((t) => now - t < AUTH_WIN);
  if (attempts.length >= AUTH_MAX) { ATTEMPTS.set(ip, attempts); return redirect(res, '/login?error=2'); }
  const h = authLoad()[username];
  let ok = false;
  if (h) { try { ok = await bcrypt.compare(password, h); } catch (_) { ok = false; } }
  if (ok) {
    ATTEMPTS.delete(ip);
    const token = crypto.randomBytes(32).toString('hex');
    SESSIONS.set(token, username);
    res.cookie('session', token, { httpOnly: true, sameSite: 'lax', maxAge: 86400 * 1000, secure: req.secure });
    return redirect(res, '/monitor');
  }
  attempts.push(now);
  ATTEMPTS.set(ip, attempts);
  return redirect(res, attempts.length < AUTH_MAX ? '/login?error=1' : '/login?error=2');
}));

app.get('/logout', (req, res) => {
  SESSIONS.delete(getCookie(req, 'session') || '');
  res.clearCookie('session');
  redirect(res, '/login');
});

// SSO desde Monitor Global: token firmado con HMAC-SHA256 (payload.firma, base64url), de un solo uso.
app.get('/sso', (req, res) => {
  const token = String(req.query.token || '');
  const nextUrl = String(req.query.next || '/monitor?iframe=1');
  if (!config.SSO_SHARED_SECRET || !token) return redirect(res, '/login');
  let payload;
  try {
    const parts = token.split('.');
    if (parts.length !== 2) throw new Error('formato');
    const [b64p, b64s] = parts;
    const sig = Buffer.from(b64s, 'base64url');
    const expected = crypto.createHmac('sha256', config.SSO_SHARED_SECRET).update(b64p).digest();
    if (sig.length !== expected.length || !crypto.timingSafeEqual(sig, expected)) throw new Error('firma');
    payload = JSON.parse(Buffer.from(b64p, 'base64url').toString('utf8'));
    const now = Date.now() / 1000;
    if (now > (payload.exp || 0)) throw new Error('caducado');
    const nonce = payload.nonce || '';
    for (const [k, t] of SSO_NONCES) if (now - t > 300) SSO_NONCES.delete(k);
    if (SSO_NONCES.has(nonce)) throw new Error('repetido');
    SSO_NONCES.set(nonce, now);
  } catch (_) {
    return redirect(res, '/login?error=1');
  }
  const sess = crypto.randomBytes(32).toString('hex');
  SESSIONS.set(sess, payload.sub || 'user');
  // Diferencia deliberada: el original solo exigía empezar por "/"; así "//otro.sitio" no redirige fuera.
  const safeNext = nextUrl.startsWith('/') && !nextUrl.startsWith('//') ? nextUrl : '/monitor?iframe=1';
  res.cookie('session', sess, { httpOnly: true, sameSite: 'none', secure: true, maxAge: 86400 * 1000 });
  return redirect(res, safeNext);
});

app.get('/monitor', (req, res) => {
  if (!authOk(req)) return redirect(res, '/login');
  return res.type('html').send(renderMonitor(store.loadSummaries()));
});

app.post('/eval-retroactive', express.raw({ type: () => true, limit: '1mb' }), (req, res) => {
  if (!authOk(req)) return res.status(401).json({ error: 'unauthorized' });
  let body = {};
  try { body = JSON.parse(Buffer.isBuffer(req.body) && req.body.length ? req.body.toString('utf8') : ''); } catch (_) { body = {}; }
  // body.get(...) falla en Python si el JSON válido no es un objeto: error 500 sin lanzar nada
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return res.status(500).type('text/plain').send('Internal Server Error');
  const { month, year } = body;
  // f"{month:02d}" falla si month no es entero: 500 y la tarea en segundo plano no llega a ejecutarse
  let label = 'sin filtro';
  if (month && year) {
    if (!Number.isInteger(month)) return res.status(500).type('text/plain').send('Internal Server Error');
    label = `${year}/${String(month).padStart(2, '0')}`;
  }
  runRetroactiveEval(50, month, year).then(
    (r) => log.info(`[retro-eval] terminado | ${JSON.stringify(r)}`),
    (e) => log.error(`[retro-eval] ${e.message}`, e),
  );
  return res.json({ status: 'started', message: `Evaluando hasta 50 registros [${label}] en background` });
});

// 405 como FastAPI en las rutas que existen con otro método; 404 en el resto.
const KNOWN = { '/': 'GET', '/pubsub': 'POST', '/login': 'GET, POST', '/logout': 'GET', '/sso': 'GET', '/monitor': 'GET', '/eval-retroactive': 'POST' };
app.use((req, res) => {
  const allow = KNOWN[req.path];
  if (allow) return res.status(405).set('Allow', allow).json({ detail: 'Method Not Allowed' });
  return res.status(404).json({ detail: 'Not Found' });
});
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ detail: 'JSON inválido' });
  log.error(`${req.method} ${req.originalUrl}: ${err && err.message}`, err);
  return res.status(500).json({ detail: 'Internal Server Error' });
});

process.on('unhandledRejection', (e) => log.error(`unhandledRejection: ${e && e.stack ? e.stack : e}`));

app.listen(config.PORT, () => log.info(`=== Email CGI (web) en el puerto ${config.PORT} ===`));

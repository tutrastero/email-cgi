'use strict';
/*
 * run.js — Prueba de paridad: ejecuta el bot ORIGINAL en Python y el port Node contra el mismo servidor
 * simulado y compara, escenario a escenario:
 *   · cada petición a Gmail, Airtable, Bitrix24, OpenAI, Telegram y Bitly (como multiconjunto)
 *   · los correos enviados (cabeceras, cuerpos y adjuntos ya decodificados)
 *   · las etiquetas finales del buzón, los resúmenes del monitor (sin horas) y los avisos de Telegram
 *   · fase web: login, SSO, /monitor, /pubsub, /eval-retroactive y códigos de error, en ambos servidores
 *
 * Uso:   node test/run.js [filtro]      (PY_BIN = intérprete de Python con las dependencias del bot)
 * Puertos: 8991 (simulador), 8992 (FastAPI), 8993 (Node).
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execSync } = require('node:child_process');
const bcrypt = require('bcryptjs');
const { createMock } = require('./mock');
const scenarios = require('./scenarios');

const ROOT = path.join(__dirname, '..');            // hostinger/
const PY_ROOT = path.join(ROOT, '..');              // raíz del repo: el bot original en Python
const WORK = path.join(__dirname, '.work');
const PY_BIN = process.env.PY_BIN || 'python';
const PORT_MOCK = 8991;
const PORT_PY = 8992;
const PORT_NODE = 8993;
const SCALE = '0.01';
const FILTER = process.argv[2] || '';

const BASE_ENV = {
  BITRIX_URL: 'https://tutrastero.bitrix24.eu/rest/1/TESTTOKEN/', BITLY_TOKEN: 'bitly-test',
  TELEGRAM_BOT_TOKEN: 'bot123', TELEGRAM_CHAT_ID: '-100', OPENAI_KEY: 'sk-test', AIRTABLE_TOKEN: 'pat-test',
  GMAIL_CLIENT_ID: 'cid', GMAIL_CLIENT_SECRET: 'cs', GMAIL_REFRESH_TOKEN: 'rt', PUBSUB_TOKEN: 'ptok',
  SLEEP_SCALE: SCALE, QUIET_LOG: '1', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8',
};

const children = new Set();
function kill(child) {
  try {
    if (process.platform === 'win32') execSync(`taskkill /PID ${child.pid} /T /F`, { stdio: 'ignore' });
    else child.kill('SIGKILL');
  } catch (_) { /* ya terminó */ }
  children.delete(child);
}
process.on('exit', () => children.forEach(kill));

function launch(cmd, args, env, cwd) {
  const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(child);
  child.out = '';
  child.stdout.on('data', (d) => { child.out += d; });
  child.stderr.on('data', (d) => { child.out += d; });
  child.done = new Promise((ok) => child.on('exit', (code) => { children.delete(child); ok(code); }));
  return child;
}
async function runToEnd(cmd, args, env, cwd, timeoutMs = 240000) {
  const c = launch(cmd, args, env, cwd);
  const t = setTimeout(() => { c.out += '\n[TIMEOUT]'; kill(c); }, timeoutMs);
  const code = await c.done;
  clearTimeout(t);
  return { code, out: c.out };
}

// ─── Preparación de directorios ───────────────────────────────────────────────────────────────────
function copyPython(dest) {
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  const skip = new Set(['hostinger', '.git', 'data', '.env', '.venv', 'node_modules', '__pycache__', '.claude']);
  for (const name of fs.readdirSync(PY_ROOT)) {
    if (skip.has(name)) continue;
    fs.cpSync(path.join(PY_ROOT, name), path.join(dest, name), { recursive: true, filter: (p) => !p.includes('__pycache__') });
  }
  fs.mkdirSync(path.join(dest, 'data'), { recursive: true });
}

// ─── Normalización y comparación ─────────────────────────────────────────────────────────────────
const stable = (o) => JSON.stringify(o, (k, v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map((x) => [x, v[x]])) : v));
const clean = (s) => String(s)
  .replace(/http:\/\/127\.0\.0\.1:\d+\/(py|node)\//g, 'https://')
  .replace(/\/rest\/(\d+)\/(?:TESTTOKEN|\*+)\//g, '/rest/$1/<token>/')
  .replace(/\n\s*Traceback \(most recent call last\):[\s\S]*$/, '')
  .replace(/\r/g, '');
const deepClean = (v) => (typeof v === 'string' ? clean(v) : Array.isArray(v) ? v.map(deepClean)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deepClean(x)])) : v);

function canonReq(rec) { return stable(deepClean({ svc: rec.svc, method: rec.method, path: rec.path, query: rec.query, body: rec.body })); }

function multiDiff(a, b) {
  const cnt = new Map();
  for (const x of a) cnt.set(x, (cnt.get(x) || 0) + 1);
  const onlyB = [];
  for (const x of b) { if (cnt.get(x)) cnt.set(x, cnt.get(x) - 1); else onlyB.push(x); }
  const onlyA = [];
  for (const [x, n] of cnt) for (let i = 0; i < n; i += 1) onlyA.push(x);
  return { onlyA, onlyB };
}

const isHttpx = (l) => /^HTTP Request:/.test(l.message || '');
// Líneas que llegan en segundo plano (tras esperas de 60-180 s): según el instante caen en el resumen de otro correo.
const BG = /^\[(eval|follow-up)\]|^\[1\.1\] (Lead vinculado|No se encontró lead|No se pudo vincular lead)/;
function normSummaries(list) {
  const out = list.map((s) => {
    const { time, _id, logs, ...rest } = s;
    const keep = [];
    for (const l of logs || []) {
      if (isHttpx(l)) continue;
      const msg = clean(l.message);
      if (!BG.test(msg)) keep.push(`${l.level} ${msg}`);
    }
    return { ...deepClean(rest), logs: keep };
  });
  return { out };
}

// Líneas de segundo plano del log completo del proceso (no de los resúmenes): su reparto entre correos depende del instante.
function rawBackgroundLogs(text) {
  const out = [];
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d,\d{3} (INFO|WARNING|ERROR) (.*)$/.exec(line);
    if (m && BG.test(m[2])) out.push(`${m[1]} ${clean(m[2])}`);
  }
  return out.sort();
}

// ─── Fase 1: un ciclo de procesado por escenario ────────────────────────────────────────────────
async function runProcess(mock, sc, run, dir) {
  mock.reset(run, sc);
  const data = path.join(dir, `${run}-data`);
  fs.rmSync(data, { recursive: true, force: true });
  fs.mkdirSync(data, { recursive: true });
  const env = { ...BASE_ENV, MOCK_BASE: `http://127.0.0.1:${PORT_MOCK}/${run}`, DATA_DIR: data };
  let res;
  if (run === 'py') {
    const src = path.join(dir, 'py-src');
    copyPython(src);
    res = await runToEnd(PY_BIN, [path.join(__dirname, 'py_harness.py')], {
      ...env, PY_SRC: src, MODE: 'process', OPENAI_BASE_URL: `http://127.0.0.1:${PORT_MOCK}/py/api.openai.com/v1`,
    }, src);
  } else {
    res = await runToEnd(process.execPath, [path.join(ROOT, 'poll.js')], env, ROOT);
  }
  const st = mock.state(run);
  const summariesFile = run === 'py' ? path.join(dir, 'py-src', 'data', 'summaries.json') : path.join(data, 'summaries.json');
  let summaries = [];
  try { summaries = JSON.parse(fs.readFileSync(summariesFile, 'utf8')); } catch (_) { /* sin resúmenes */ }
  let rawLog = res.out;
  if (run === 'node') { try { rawLog = fs.readFileSync(path.join(data, 'bot.log'), 'utf8'); } catch (_) { rawLog = ''; } }
  return {
    code: res.code, out: res.out, bg: rawBackgroundLogs(rawLog),
    reqs: st.reqs.map(canonReq), sent: st.sent.map((x) => stable(deepClean(x))),
    tg: st.tg.map((x) => stable(deepClean(x))),
    labels: [...st.msgs.values()].map((e) => `${e.m.id}:${[...e.labelIds].sort().join(',')}`).sort(),
    created: Object.fromEntries(Object.entries(st.at).map(([t, recs]) => [t, recs.filter((r) => r.id.startsWith('recNEW')).length])),
    summaries,
  };
}

function show(list, n = 5) { return list.slice(0, n).map((s) => `      ${s.length > 700 ? `${s.slice(0, 700)}…` : s}`).join('\n'); }

async function phaseProcess(mock) {
  let bad = 0;
  let checks = 0;
  for (const sc of scenarios.build()) {
    if (FILTER && !sc.name.includes(FILTER) && FILTER !== 'process') continue;
    const dir = path.join(WORK, sc.name);
    fs.mkdirSync(dir, { recursive: true });
    const py = await runProcess(mock, sc, 'py', dir);
    const nd = await runProcess(mock, sc, 'node', dir);
    const problems = [];
    if (py.code !== 0) problems.push(`Python terminó con código ${py.code}:\n${py.out.slice(-1500)}`);
    if (nd.code !== 0) problems.push(`Node terminó con código ${nd.code}:\n${nd.out.slice(-1500)}`);
    const cmp = (label, a, b) => {
      checks += 1;
      const d = multiDiff(a, b);
      if (d.onlyA.length || d.onlyB.length) problems.push(`${label}: solo Python ${d.onlyA.length} | solo Node ${d.onlyB.length}\n    Python:\n${show(d.onlyA)}\n    Node:\n${show(d.onlyB)}`);
    };
    const services = ['gmail', 'airtable', 'bitrix', 'openai', 'bitly'];
    for (const svc of services) {
      const f = (r) => r.reqs.filter((x) => JSON.parse(x).svc === svc);
      cmp(`peticiones ${svc}`, f(py), f(nd));
    }
    // Los avisos de error recortan el texto a 200 caracteres: con la URL de prueba (más larga que la real) el
    // recorte cae antes en una de las dos; basta con que el más corto sea prefijo del otro.
    {
      checks += 1;
      const norm = (list) => list.map((x) => { const o = JSON.parse(x); o.text = clean(o.text); return o; });
      const A = norm(py.tg);
      const B = norm(nd.tg);
      const used = new Set();
      for (const a of A) {
        const j = B.findIndex((b, i) => !used.has(i) && b.chat_id === a.chat_id && b.parse_mode === a.parse_mode && b.text.slice(0, 80) === a.text.slice(0, 80));
        if (j < 0) { problems.push(`aviso de Telegram solo en Python:\n      ${a.text.slice(0, 400)}`); continue; }
        used.add(j);
        const strip = (t) => t.replace(/`$/, '');
        const [s, l] = a.text.length <= B[j].text.length ? [strip(a.text), strip(B[j].text)] : [strip(B[j].text), strip(a.text)];
        if (!l.startsWith(s)) problems.push(`aviso de Telegram distinto:\n      Python: ${a.text}\n      Node:   ${B[j].text}`);
      }
      B.forEach((b, i) => { if (!used.has(i)) problems.push(`aviso de Telegram solo en Node:\n      ${b.text.slice(0, 400)}`); });
    }
    cmp('correos enviados', py.sent, nd.sent);
    cmp('etiquetas finales', py.labels, nd.labels);
    checks += 1;
    if (stable(py.created) !== stable(nd.created)) problems.push(`registros creados en Airtable: Python ${stable(py.created)} | Node ${stable(nd.created)}`);
    const sp = normSummaries(py.summaries);
    const sn = normSummaries(nd.summaries);
    checks += 1;
    if (sp.out.length !== sn.out.length) problems.push(`resúmenes: Python ${sp.out.length} | Node ${sn.out.length}`);
    else {
      for (let i = 0; i < sp.out.length; i += 1) {
        const a = stable(sp.out[i]);
        const b = stable(sn.out[i]);
        if (a !== b) {
          const ka = sp.out[i]; const kb = sn.out[i];
          const keys = new Set([...Object.keys(ka), ...Object.keys(kb)]);
          for (const k of keys) {
            if (stable(ka[k]) !== stable(kb[k])) problems.push(`resumen #${i} (${ka.subject}) campo ${k}:\n      Python: ${stable(ka[k]).slice(0, 900)}\n      Node:   ${stable(kb[k]).slice(0, 900)}`);
          }
        }
      }
    }
    cmp('logs en segundo plano', py.bg, nd.bg);
    const n = py.reqs.length;
    if (problems.length) { bad += 1; console.log(`✗ ${sc.name}  (${n} peticiones Python / ${nd.reqs.length} Node)\n  - ${problems.join('\n  - ')}`); } else console.log(`✓ ${sc.name}  (${n} peticiones, ${sp.out.length} resúmenes, ${py.sent.length} correos enviados, ${py.tg.length} avisos)`);
  }
  return { bad, checks };
}

// ─── Fase 2: web ──────────────────────────────────────────────────────────────────────────────────
const b64u = (b) => Buffer.from(b).toString('base64url');
const SSO_SECRET = 'sso-secret-de-prueba';
function ssoToken(over = {}, secret = SSO_SECRET) {
  const p = b64u(JSON.stringify({ sub: 'ana@x.com', exp: Date.now() / 1000 + 120, nonce: crypto.randomBytes(6).toString('hex'), ...over }));
  const sig = crypto.createHmac('sha256', secret).update(p).digest();
  return `${p}.${b64u(sig)}`;
}
const cookieOf = (h) => { const m = /(?:^|,\s*)session=([^;]*)/.exec(h || ''); return m ? `session=${m[1]}` : ''; };
function normCookie(h) {
  if (!h) return null;
  const parts = h.split(';').map((s) => s.trim());
  const [name] = parts[0].split('=');
  const attrs = parts.slice(1).map((s) => s.toLowerCase()).filter((s) => !/^(path|expires)=/.test(s)).sort();
  return `${name}=<v>; ${attrs.join('; ')}`;
}

async function waitUp(port, child) {
  for (let i = 0; i < 80; i += 1) {
    if (child.exitCode !== null) throw new Error(`el servidor del puerto ${port} terminó:\n${child.out.slice(-1500)}`);
    try { const r = await fetch(`http://127.0.0.1:${port}/`); if (r.status) return; } catch (_) { /* aún no */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`el servidor del puerto ${port} no arrancó:\n${child.out.slice(-1500)}`);
}

async function phaseWeb(mock) {
  const dir = path.join(WORK, 'web');
  fs.mkdirSync(dir, { recursive: true });
  const usersFile = path.join(dir, 'users.json');
  fs.writeFileSync(usersFile, JSON.stringify({ 'ana@x.com': bcrypt.hashSync('pass-123', 8) }));
  const logo = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  const logoFile = path.join(dir, 'logo.png');
  fs.writeFileSync(logoFile, logo);
  const logoUrl = `data:image/png;base64,${logo.toString('base64')}`;

  const sc = scenarios.build()[0];
  const web = { ...sc, name: 'web', emails: [], airtable: scenarios.baseAirtable() };
  // Datos para la evaluación retroactiva: registros sin evaluar y su hilo en Gmail
  web.emails = [{ id: 'w1', threadId: 'wt1', from: 'Ana <ana@cliente.com>', subject: 'Hilo retro 1', text: 'Texto del hilo uno', labels: ['SENT'] },
    { id: 'w2', threadId: 'wt2', from: 'Luis <luis@otro.com>', subject: 'Hilo retro 2', text: 'Texto del hilo dos', labels: ['SENT'] }];
  web.airtable[scenarios.CFG.CLASIF] = [
    { id: 'recR1', createdTime: '2026-12-10T10:00:00.000Z', fields: { thread_id: 'wt1', tipo: 'accion', categoria_api: 'presupuesto', bot_humano: 'bot' } },
    { id: 'recR2', createdTime: '2026-12-10T11:00:00.000Z', fields: { thread_id: 'wt2', tipo: 'informacion', categoria_api: 'otros', bot_humano: 'humano' } },
    { id: 'recR3', createdTime: '2026-12-10T12:00:00.000Z', fields: { thread_id: '', tipo: 'accion' } },
  ];
  const seed = [
    { time: '17/12 08:00:00', from_email: 'ana@cliente.com', from_name: 'Ana López', subject: 'Presupuesto trastero', hilo: 'nuevo', categoria: 'Presupuesto', tipo: 'accion', bot_humano: 'bot', ticket_id: '5001', nombre: 'Ana', resultado: 'Respuesta automática CTA enviada', error: false, eval_clasif: 'correcto', razon_eval_clasif: '', eval_tipo: 'incorrecto', razon_eval_tipo: 'discrepa', eval_bot_humano: 'correcto', razon_eval_bot_humano: '', efectividad: 'resuelto', logs: [{ time: '08:00:01', level: 'INFO', message: '[1] Procesando | from=ana@cliente.com' }, { time: '08:00:02', level: 'WARNING', message: 'aviso con > y &' }] },
    { time: '17/12 07:00:00', from_email: 'luis@otro.com', from_name: '', subject: 'Ignorado', hilo: 'cadena', categoria: '—', tipo: '—', bot_humano: 'humano', ticket_id: '—', nombre: '—', resultado: 'Ignorado (blacklist)', error: false, logs: [] },
    { time: '17/12 06:00:00', from_email: 'x@y.com', from_name: 'X', subject: 'Otro resultado raro', hilo: 'nuevo', categoria: 'Otros', tipo: 'informacion', bot_humano: 'bot', ticket_id: '', nombre: '', resultado: 'Resultado inventado', error: false, efectividad: 'escalado', logs: [] },
  ];

  mock.reset('py', web);
  mock.reset('node', web);
  const pySrc = path.join(dir, 'py-src');
  copyPython(pySrc);
  fs.writeFileSync(path.join(pySrc, 'data', 'summaries.json'), JSON.stringify(seed));
  const nodeData = path.join(dir, 'node-data');
  fs.rmSync(nodeData, { recursive: true, force: true });
  fs.mkdirSync(nodeData, { recursive: true });
  fs.writeFileSync(path.join(nodeData, 'summaries.json'), JSON.stringify(seed));

  const common = { ...BASE_ENV, USERS_FILE: usersFile };
  const pyServer = launch(PY_BIN, [path.join(__dirname, 'py_harness.py')], {
    ...common, PY_SRC: pySrc, MODE: 'serve', PORT: String(PORT_PY), SSO_SECRET, LOGO_URL: logoUrl,
    MOCK_BASE: `http://127.0.0.1:${PORT_MOCK}/py`, OPENAI_BASE_URL: `http://127.0.0.1:${PORT_MOCK}/py/api.openai.com/v1`,
  }, pySrc);
  const nodeServer = launch(process.execPath, [path.join(ROOT, 'server.js')], {
    ...common, PORT: String(PORT_NODE), DATA_DIR: nodeData, SSO_SHARED_SECRET: SSO_SECRET, LOGO_FILE: logoFile,
    MOCK_BASE: `http://127.0.0.1:${PORT_MOCK}/node`,
  }, ROOT);
  await Promise.all([waitUp(PORT_PY, pyServer), waitUp(PORT_NODE, nodeServer)]);

  const sides = { py: { port: PORT_PY, jar: '' }, node: { port: PORT_NODE, jar: '' } };
  let bad = 0;
  let checks = 0;
  const log = (ok, name, detail = '') => { checks += 1; if (!ok) bad += 1; console.log(`${ok ? '✓' : '✗'} web: ${name}${detail ? `\n      ${detail}` : ''}`); };

  async function hit(side, spec) {
    const s = sides[side];
    const headers = { ...(spec.headers || {}) };
    const jar = spec.useJar ? s.jar : spec.cookie || '';
    if (jar) headers.Cookie = jar;
    let body = spec.body;
    if (body && typeof body === 'object' && !(body instanceof URLSearchParams)) { body = JSON.stringify(body); headers['Content-Type'] = 'application/json'; }
    const r = await fetch(`http://127.0.0.1:${s.port}${spec.path}`, { method: spec.method || 'GET', headers, body, redirect: 'manual' });
    const text = await r.text();
    const sc = r.headers.getSetCookie ? r.headers.getSetCookie().join(', ') : r.headers.get('set-cookie');
    if (spec.saveJar && sc) s.jar = cookieOf(sc);
    return { status: r.status, location: r.headers.get('location'), ctype: (r.headers.get('content-type') || '').split(';')[0], text, setCookie: sc, allow: r.headers.get('allow') };
  }
  async function step(name, spec) {
    const a = await hit('py', spec);
    const b = await hit('node', spec);
    const diffs = [];
    if (a.status !== b.status) diffs.push(`estado ${a.status} vs ${b.status}`);
    if ((a.location || '') !== (b.location || '')) diffs.push(`Location ${a.location} vs ${b.location}`);
    if (!spec.statusOnly) {
      if (a.ctype !== b.ctype) diffs.push(`Content-Type ${a.ctype} vs ${b.ctype}`);
      if (a.ctype === 'application/json' ? stable(JSON.parse(a.text)) !== stable(JSON.parse(b.text)) : a.text !== b.text) {
        let i = 0;
        while (i < a.text.length && a.text[i] === b.text[i]) i += 1;
        diffs.push(`cuerpo distinto desde el carácter ${i}:\n        Python: …${JSON.stringify(a.text.slice(Math.max(0, i - 40), i + 140))}\n        Node:   …${JSON.stringify(b.text.slice(Math.max(0, i - 40), i + 140))}`);
      }
    }
    if (spec.cookie !== false && !spec.noCookieCheck && normCookie(a.setCookie) !== normCookie(b.setCookie)) diffs.push(`Set-Cookie ${normCookie(a.setCookie)} vs ${normCookie(b.setCookie)}`);
    if (spec.allow && (a.allow || '') !== (b.allow || '')) diffs.push(`Allow ${a.allow} vs ${b.allow}`);
    log(!diffs.length, name, diffs.join('\n      '));
    return { a, b };
  }
  const form = (o) => new URLSearchParams(o);
  const formH = { 'Content-Type': 'application/x-www-form-urlencoded' };

  await step('GET /', { path: '/' });
  await step('GET /login', { path: '/login' });
  await step('GET /login?error=1', { path: '/login?error=1' });
  await step('GET /login?error=2', { path: '/login?error=2' });
  await step('GET /monitor sin sesión', { path: '/monitor' });
  await step('POST /eval-retroactive sin sesión', { method: 'POST', path: '/eval-retroactive', body: {} });
  await step('login incorrecto', { method: 'POST', path: '/login', body: form({ username: 'ana@x.com', password: 'mala' }), headers: formH });
  await step('login sin campos (solo estado)', { method: 'POST', path: '/login', body: form({ username: 'ana@x.com' }), headers: formH, statusOnly: true, noCookieCheck: true });
  await step('login correcto', { method: 'POST', path: '/login', body: form({ username: 'ana@x.com', password: 'pass-123' }), headers: formH, saveJar: true });
  await step('GET /monitor con sesión', { path: '/monitor', useJar: true });
  await step('GET /monitor?iframe=1 con sesión', { path: '/monitor?iframe=1', useJar: true });

  // Evaluación retroactiva (con y sin filtro de mes) — se espera y se comparan las peticiones al simulador
  const beforeRetro = [mock.state('py').reqs.length, mock.state('node').reqs.length];
  await step('POST /eval-retroactive mes/año', { method: 'POST', path: '/eval-retroactive', body: { month: 12, year: 2026 }, useJar: true });
  await new Promise((r) => setTimeout(r, 3500));
  await step('POST /eval-retroactive sin filtro', { method: 'POST', path: '/eval-retroactive', body: {}, useJar: true });
  await step('POST /eval-retroactive JSON inválido', { method: 'POST', path: '/eval-retroactive', body: 'no es json', headers: { 'Content-Type': 'application/json' }, useJar: true });
  await new Promise((r) => setTimeout(r, 3500));
  {
    const f = (run) => mock.state(run).reqs.slice(run === 'py' ? beforeRetro[0] : beforeRetro[1]).map(canonReq);
    const d = multiDiff(f('py'), f('node'));
    log(!d.onlyA.length && !d.onlyB.length, `evaluación retroactiva: ${f('py').length} peticiones`, d.onlyA.length || d.onlyB.length ? `solo Python:\n${show(d.onlyA)}\n      solo Node:\n${show(d.onlyB)}` : '');
  }

  // Pub/Sub
  const beforePub = [mock.state('py').reqs.length, mock.state('node').reqs.length];
  await step('POST /pubsub token incorrecto', { method: 'POST', path: '/pubsub?token=mal', body: { message: { data: '' } } });
  const pubBody = { message: { data: Buffer.from(JSON.stringify({ emailAddress: 'cgi@tutrastero.com', historyId: '99' })).toString('base64') } };
  await step('POST /pubsub válido', { method: 'POST', path: '/pubsub?token=ptok', body: pubBody });
  await new Promise((r) => setTimeout(r, 3000)); // el cerrojo omite un ciclo si el anterior sigue en marcha, en ambos servidores
  await step('POST /pubsub cuerpo no JSON', { method: 'POST', path: '/pubsub?token=ptok', body: 'basura', headers: { 'Content-Type': 'text/plain' } });
  await new Promise((r) => setTimeout(r, 4000));
  {
    const f = (run) => mock.state(run).reqs.slice(run === 'py' ? beforePub[0] : beforePub[1]).map(canonReq);
    const d = multiDiff(f('py'), f('node'));
    log(!d.onlyA.length && !d.onlyB.length && f('py').length > 0, `ciclos lanzados por /pubsub: ${f('py').length} peticiones`, d.onlyA.length || d.onlyB.length ? `solo Python:\n${show(d.onlyA)}\n      solo Node:\n${show(d.onlyB)}` : '');
  }

  // SSO
  const okTok = ssoToken();
  await step('SSO válido', { path: `/sso?token=${okTok}`, saveJar: true });
  await step('SSO reutilizado', { path: `/sso?token=${okTok}` });
  await step('SSO caducado', { path: `/sso?token=${ssoToken({ exp: 1 })}` });
  await step('SSO firma mala', { path: `/sso?token=${ssoToken({}, 'otro-secreto')}` });
  await step('SSO sin token', { path: '/sso' });
  await step('SSO basura', { path: '/sso?token=a.b.c' });
  await step('SSO con next', { path: `/sso?token=${ssoToken()}&next=${encodeURIComponent('/monitor?x=1')}` });
  await step('GET /monitor con sesión SSO', { path: '/monitor?iframe=1', useJar: true });
  await step('GET /logout', { path: '/logout', useJar: true, noCookieCheck: true });
  await step('GET /monitor tras logout', { path: '/monitor', useJar: true });

  // Códigos de error
  await step('404', { path: '/no-existe' });
  await step('405 GET /pubsub', { path: '/pubsub', allow: true });
  await step('405 POST /', { method: 'POST', path: '/', allow: true });

  // Bloqueo por intentos
  for (let i = 1; i <= 5; i += 1) await step(`intento fallido ${i}`, { method: 'POST', path: '/login', body: form({ username: 'ana@x.com', password: 'mala' }), headers: formH });
  await step('login correcto estando bloqueado', { method: 'POST', path: '/login', body: form({ username: 'ana@x.com', password: 'pass-123' }), headers: formH });

  kill(pyServer);
  kill(nodeServer);
  return { bad, checks };
}

(async () => {
  fs.mkdirSync(WORK, { recursive: true });
  const mock = createMock();
  await mock.listen(PORT_MOCK);
  let total = 0;
  let bad = 0;
  try {
    if (FILTER !== 'web') { const r = await phaseProcess(mock); total += r.checks; bad += r.bad; }
    if (!FILTER || FILTER === 'web') { const r = await phaseWeb(mock); total += r.checks; bad += r.bad; }
  } catch (e) { console.error('ERROR DE LA PRUEBA:', e.stack || e); bad += 1; }
  children.forEach(kill);
  await mock.close();
  console.log(`\n${bad ? 'HAY DIFERENCIAS' : 'SIN DIFERENCIAS'}: ${total} comprobaciones, ${bad} con problemas`);
  process.exit(bad ? 1 : 0);
})();

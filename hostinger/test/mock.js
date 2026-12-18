'use strict';
/*
 * mock.js — Servidor simulado de las APIs externas del bot (Gmail, Airtable, Bitrix24, OpenAI,
 * Telegram y Bitly). Un solo puerto; la ruta es /<run>/<host>/<resto>, donde <run> es "py" o "node"
 * (cada implementación tiene su propio estado, sembrado igual) y <host> el dominio real al que iría
 * la petición. Registra cada petición para compararlas luego entre el Python original y el port.
 *
 * Es determinista: las respuestas dependen solo de los datos del escenario y de marcadores en el texto
 * de los correos ([[CAT:presupuesto]], [[BH:humano]], [[TIPO:accion]]…, ver answerOpenAI).
 */
const http = require('node:http');
const crypto = require('node:crypto');

const BITRIX_HOST = 'tutrastero.bitrix24.eu';
const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex');
const b64url = (s) => Buffer.from(s, 'utf8').toString('base64url');

// ─── MIME: normaliza un correo enviado para compararlo sin depender del formato exacto ─────────────
function splitHeadBody(text) {
  const m = /\r?\n\r?\n/.exec(text);
  return m ? [text.slice(0, m.index), text.slice(m.index + m[0].length)] : [text, ''];
}
function parseHeaders(block) {
  const out = {};
  let cur = null;
  for (const l of block.split(/\r?\n/)) {
    if (/^[ \t]/.test(l) && cur) out[cur] += ` ${l.trim()}`;
    else { const i = l.indexOf(':'); if (i > 0) { cur = l.slice(0, i).toLowerCase(); out[cur] = l.slice(i + 1).trim(); } }
  }
  return out;
}
function decode2047(s) {
  return s.replace(/(\?=)\s+(=\?)/g, '$1$2').replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_, cs, enc, txt) => {
    if (enc.toLowerCase() === 'b') return Buffer.from(txt, 'base64').toString('utf8');
    return Buffer.from(txt.replace(/_/g, ' ').replace(/=([0-9A-F]{2})/gi, (__, h) => String.fromCharCode(parseInt(h, 16))), 'latin1').toString('utf8');
  });
}
function parseMime(raw, out = { bodies: [], attachments: [] }) {
  const [head, body] = splitHeadBody(raw);
  const h = parseHeaders(head);
  const ct = (h['content-type'] || 'text/plain').toLowerCase();
  const type = ct.split(';')[0].trim();
  if (type.startsWith('multipart/')) {
    const b = /boundary="?([^";]+)"?/i.exec(h['content-type'])[1];
    const segs = body.split(new RegExp(`\\r?\\n?--${b.replace(/[.*+?^${}()|[\]\\=]/g, '\\$&')}(?:--)?\\r?\\n?`)).slice(1, -1);
    for (const s of segs) if (s.trim()) parseMime(s.replace(/^\r?\n/, ''), out);
    return out;
  }
  const cte = (h['content-transfer-encoding'] || '7bit').toLowerCase();
  let buf;
  if (cte === 'base64') buf = Buffer.from(body.replace(/\s+/g, ''), 'base64');
  else if (cte === 'quoted-printable') buf = Buffer.from(body.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/gi, (_, x) => String.fromCharCode(parseInt(x, 16))), 'latin1');
  else buf = Buffer.from(body, 'utf8');
  const disp = h['content-disposition'] || '';
  const fn = /filename="?([^";]+)"?/i.exec(decode2047(disp));
  if (fn) out.attachments.push({ filename: fn[1], disp, sha1: sha1(buf.toString('latin1')), size: buf.length });
  else out.bodies.push({ type, text: buf.toString('utf8').replace(/\r\n/g, '\n') });
  out.headers = out.headers || h;
  return out;
}
function normalizeSent(rawB64, threadId) {
  const raw = Buffer.from(rawB64, 'base64url').toString('utf8');
  const [head] = splitHeadBody(raw);
  const top = parseHeaders(head);
  const m = parseMime(raw);
  m.attachments.sort((a, b) => (a.filename < b.filename ? -1 : 1));
  return {
    from: decode2047(top.from || ''), to: decode2047(top.to || ''), subject: decode2047(top.subject || ''),
    bcc: decode2047(top.bcc || ''), threadId: threadId || null,
    bodies: m.bodies, attachments: m.attachments,
  };
}

// ─── Gmail ─────────────────────────────────────────────────────────────────────────────────────────
function gmailMessage(m, labelIds) {
  const headers = [
    { name: 'From', value: m.from }, { name: 'To', value: m.to || 'cgi@tutrastero.com' },
    { name: 'Subject', value: m.subject }, { name: 'Message-ID', value: `<${m.id}@mail.test>` },
  ];
  const atts = m.attachments || [];
  let payload;
  if (m.html === undefined && !atts.length) {
    payload = { mimeType: 'text/plain', headers, body: { size: (m.text || '').length, data: b64url(m.text || '') } };
  } else {
    const parts = [];
    if (m.text !== undefined) parts.push({ mimeType: 'text/plain', filename: '', body: { size: m.text.length, data: b64url(m.text) } });
    if (m.html !== undefined) parts.push({ mimeType: 'text/html', filename: '', body: { size: m.html.length, data: b64url(m.html) } });
    atts.forEach((a, i) => parts.push({ mimeType: a.mimeType, filename: a.filename, body: { attachmentId: `att-${m.id}-${i}`, size: a.data.length } }));
    payload = { mimeType: 'multipart/mixed', headers, body: { size: 0 }, parts };
  }
  return { id: m.id, threadId: m.threadId, labelIds, snippet: (m.text || '').slice(0, 80), payload };
}

// ─── Airtable ──────────────────────────────────────────────────────────────────────────────────────
const CLAUSE = /\{([^}]+)\}\s*(!?=)\s*"([^"]*)"/g;
function evalClause(fields, name, op, val) {
  const cur = fields[name] === undefined || fields[name] === null ? '' : String(fields[name]);
  return op === '=' ? cur === val : cur !== val;
}
function matchFormula(formula, fields) {
  if (!formula) return true;
  const ors = [];
  const rest = formula.replace(/OR\(([^()]*)\)/g, (_, inner) => { ors.push(inner); return ''; });
  for (const [, n, op, v] of rest.matchAll(CLAUSE)) if (!evalClause(fields, n, op, v)) return false;
  for (const inner of ors) {
    const alts = [...inner.matchAll(CLAUSE)];
    if (!alts.some(([, n, op, v]) => evalClause(fields, n, op, v))) return false;
  }
  return true;
}

// ─── OpenAI ────────────────────────────────────────────────────────────────────────────────────────
function answerOpenAI(body) {
  const tool = (body.tools || [])[0];
  const props = tool ? Object.keys(tool.function.parameters.properties || {}) : [];
  const text = [...(body.messages || [])].reverse().find((x) => x.role === 'user').content || '';
  const mark = (k, d) => { const m = new RegExp(`\\[\\[${k}:([^\\]]*)\\]\\]`).exec(text); return m ? m[1] : d; };
  const has = (p) => props.includes(p);
  const a = {};
  const cat = mark('CAT', 'otros');
  const tipo = mark('TIPO', 'informacion');
  if (has('bot_humano')) a.bot_humano = mark('BH', 'bot');
  if (has('categoria')) { a.categoria = mark('CATN', cat); a.categoria_api = cat; }
  if (has('tipo')) a.tipo = tipo;
  if (has('tipo_evaluado')) { a.tipo_evaluado = mark('EVTIPO', tipo); a.evaluacion = a.tipo_evaluado === tipo ? 'correcto' : 'incorrecto'; a.razon = a.evaluacion === 'correcto' ? '' : 'discrepa el tipo'; }
  if (has('categoria_evaluada')) { a.categoria_evaluada = mark('EVCAT', cat); a.evaluacion = 'correcto'; a.razon = mark('EVCATRAZON', ''); }
  if (has('bh_evaluado')) { a.bh_evaluado = mark('EVBH', mark('BH', 'bot')); a.evaluacion = 'correcto'; a.razon = mark('EVBHRAZON', ''); }
  if (has('efectividad')) a.efectividad = mark('EFEC', 'resuelto');
  const gen = {
    nombre: 'Ana', apellido: 'Pérez', dni: '12345678Z', telefono: '600123456', email: 'ana@example.com',
    n_contrato: 'C-100', n_modulo: 'M-5', centro: 'Madrid Norte', prioridad: mark('PRIO', 'media'),
  };
  for (const p of props) if (!(p in a)) a[p] = p in gen ? gen[p] : `v_${p}`;
  return a;
}

// ─── Servidor ──────────────────────────────────────────────────────────────────────────────────────
function createMock() {
  const runs = {};
  const AT = (r, t) => r.at[t] || (r.at[t] = []);
  let server;

  function reset(run, sc) {
    const labels = [{ id: 'INBOX', name: 'INBOX' }, { id: 'UNREAD', name: 'UNREAD' }];
    if (sc.labelExists !== false) labels.push({ id: 'Label_77', name: 'CGI-Procesado' });
    runs[run] = {
      sc, reqs: [], sent: [], tg: [], labels,
      msgs: new Map((sc.emails || []).map((m) => [m.id, { m, labelIds: m.labels ? [...m.labels] : ['INBOX', 'UNREAD'] }])),
      at: JSON.parse(JSON.stringify(sc.airtable || {})),
      n: { rec: 0, item: 5000, contact: 900, task: 7000, comment: 100, sent: 0 },
    };
  }

  const json = (res, status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

  function handle(run, host, rest, req, res, bodyText) {
    const r = runs[run];
    const u = new URL(`http://x/${rest}`);
    let body = null;
    if (bodyText) { try { body = JSON.parse(bodyText); } catch (_) { body = bodyText; } }
    const query = [...u.searchParams.entries()].filter(([k]) => k !== 'alt').sort((a, b) => (a.join('=') < b.join('=') ? -1 : 1));
    const path = u.pathname.replace(/^\//, '');
    const rec = { host, method: req.method, path, query, body };

    if (host === 'oauth2.googleapis.com') return json(res, 200, { access_token: 'tok', expires_in: 3599, token_type: 'Bearer' });

    const svc = { 'gmail.googleapis.com': 'gmail', 'api.airtable.com': 'airtable', [BITRIX_HOST]: 'bitrix', 'api.openai.com': 'openai', 'api.telegram.org': 'telegram', 'api-ssl.bitly.com': 'bitly' }[host] || host;
    rec.svc = svc;
    if (svc === 'gmail' && req.method === 'POST' && path.endsWith('/messages/send')) {
      rec.body = { sent: normalizeSent(body.raw, body.threadId) };
      r.sent.push(rec.body.sent);
    }
    r.reqs.push(rec);

    for (const inj of r.sc.inject || []) {
      if (inj.svc === svc && inj.when(rec, r)) return json(res, inj.status, inj.body || { error: 'injected' });
    }

    if (svc === 'gmail') return gmail(r, rec, res);
    if (svc === 'airtable') return airtable(r, rec, res);
    if (svc === 'bitrix') return bitrix(r, rec, res);
    if (svc === 'openai') return openai(r, rec, res);
    if (svc === 'telegram') { r.tg.push(body); return json(res, 200, { ok: true, result: {} }); }
    if (svc === 'bitly') return json(res, 200, { link: `https://bit.ly/${sha1(body.long_url).slice(0, 7)}`, long_url: body.long_url });
    return json(res, 404, { error: `host desconocido ${host}` });
  }

  function gmail(r, rec, res) {
    const p = rec.path.replace(/^gmail\/v1\/users\/me\//, '');
    const qget = (k) => rec.query.filter(([kk]) => kk === k).map(([, v]) => v);
    const procLabel = r.labels.find((l) => l.name.toLowerCase() === 'cgi-procesado');
    if (rec.method === 'GET' && p === 'messages') {
      const want = qget('labelIds');
      const out = [];
      for (const { m, labelIds } of r.msgs.values()) {
        if (!want.every((w) => labelIds.includes(w))) continue;
        if (procLabel && qget('q').join('').includes('-label:CGI-Procesado') && labelIds.includes(procLabel.id)) continue;
        out.push({ id: m.id, threadId: m.threadId });
      }
      const max = Number(qget('maxResults')[0] || 100);
      return json(res, 200, out.length ? { messages: out.slice(0, max), resultSizeEstimate: out.length } : { resultSizeEstimate: 0 });
    }
    let m = /^messages\/([^/]+)$/.exec(p);
    if (rec.method === 'GET' && m) {
      const e = r.msgs.get(m[1]);
      return e ? json(res, 200, gmailMessage(e.m, e.labelIds)) : json(res, 404, { error: { code: 404, message: 'Not Found' } });
    }
    m = /^messages\/([^/]+)\/attachments\/att-[^-]+-(\d+)$/.exec(p);
    if (rec.method === 'GET' && m) {
      const e = r.msgs.get(m[1]);
      return json(res, 200, { size: e.m.attachments[Number(m[2])].data.length, data: e.m.attachments[Number(m[2])].data });
    }
    m = /^messages\/([^/]+)\/modify$/.exec(p);
    if (rec.method === 'POST' && m) {
      const e = r.msgs.get(m[1]);
      for (const l of rec.body.addLabelIds || []) if (!e.labelIds.includes(l)) e.labelIds.push(l);
      e.labelIds = e.labelIds.filter((l) => !(rec.body.removeLabelIds || []).includes(l));
      return json(res, 200, { id: e.m.id, threadId: e.m.threadId, labelIds: e.labelIds });
    }
    if (rec.method === 'POST' && p === 'messages/send') {
      r.n.sent += 1;
      return json(res, 200, { id: `sent-${r.n.sent}`, threadId: rec.body.threadId || `thr-sent-${r.n.sent}`, labelIds: ['SENT'] });
    }
    if (rec.method === 'GET' && p === 'labels') return json(res, 200, { labels: r.labels });
    if (rec.method === 'POST' && p === 'labels') { const l = { id: 'Label_new', name: rec.body.name }; r.labels.push(l); return json(res, 200, l); }
    m = /^threads\/([^/]+)$/.exec(p);
    if (rec.method === 'GET' && m) {
      const first = [...r.msgs.values()].find((e) => e.m.threadId === m[1]);
      return json(res, 200, { id: m[1], messages: first ? [gmailMessage(first.m, first.labelIds)] : [] });
    }
    if (rec.method === 'POST' && p === 'watch') return json(res, 200, { historyId: '123', expiration: '1893456000000' });
    return json(res, 404, { error: `gmail ${rec.method} ${p}` });
  }

  function airtable(r, rec, res) {
    const m = /^v0\/([^/]+)\/([^/]+)(?:\/([^/]+))?$/.exec(rec.path);
    if (!m) return json(res, 404, { error: 'airtable' });
    const [, , table, recId] = m;
    const recs = AT(r, table);
    if (rec.method === 'GET') {
      const formula = (rec.query.find(([k]) => k === 'filterByFormula') || [, ''])[1];
      const max = Number((rec.query.find(([k]) => k === 'maxRecords') || [, 100])[1]);
      return json(res, 200, { records: recs.filter((x) => matchFormula(formula, x.fields)).slice(0, max) });
    }
    if (rec.method === 'POST') {
      r.n.rec += 1;
      const created = { id: `recNEW${String(r.n.rec).padStart(3, '0')}`, createdTime: '2026-12-17T08:00:00.000Z', fields: rec.body.fields };
      recs.push(created);
      return json(res, 200, created);
    }
    if (rec.method === 'PATCH') {
      const x = recs.find((q) => q.id === recId);
      if (x) Object.assign(x.fields, rec.body.fields);
      return json(res, 200, { id: recId, createdTime: '2026-12-17T08:00:00.000Z', fields: rec.body.fields });
    }
    return json(res, 405, { error: 'airtable method' });
  }

  function bitrix(r, rec, res) {
    const method = rec.path.split('/').pop();
    const b = rec.body || {};
    const bx = r.sc.bitrix || {};
    switch (method) {
      case 'crm.contact.list': {
        const c = (bx.contacts || {})[b.filter && b.filter.EMAIL];
        return json(res, 200, { result: c ? [c] : [], total: c ? 1 : 0 });
      }
      case 'crm.contact.add': r.n.contact += 1; return json(res, 200, { result: r.n.contact });
      case 'crm.item.add': r.n.item += 1; return json(res, 200, { result: { item: { id: r.n.item } } });
      case 'crm.item.update': return json(res, 200, { result: { item: { id: b.id } } });
      case 'tasks.task.add': r.n.task += 1; return json(res, 200, { result: { task: { id: r.n.task } } });
      case 'crm.timeline.comment.add': r.n.comment += 1; return json(res, 200, { result: r.n.comment });
      case 'crm.activity.list': {
        const acts = (bx.activities || []).filter((a) => (a.SUBJECT || '').includes(b.filter['%SUBJECT'] || ''));
        return json(res, 200, { result: acts });
      }
      case 'crm.lead.list': {
        const l = (bx.leads || {})[String(b.filter && b.filter.CONTACT_ID)];
        return json(res, 200, { result: l ? [{ ID: l }] : [] });
      }
      case 'crm.activity.binding.add': return json(res, 200, { result: true });
      default: return json(res, 200, { result: [] });
    }
  }

  function openai(r, rec, res) {
    if (rec.body && JSON.stringify(rec.body).includes('[[OPENAI500]]')) return json(res, 500, { error: { message: 'simulated failure', type: 'server_error' } });
    const args = answerOpenAI(rec.body);
    return json(res, 200, {
      id: 'chatcmpl-test', object: 'chat.completion', created: 1766000000, model: rec.body.model,
      choices: [{
        index: 0, finish_reason: 'stop',
        message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'extract_data', arguments: JSON.stringify(args) } }] },
      }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  }

  server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const m = /^\/(py|node)\/([^/]+)\/(.*)$/.exec(req.url);
      if (!m || !runs[m[1]]) return json(res, 404, { error: `ruta ${req.url}` });
      try { handle(m[1], m[2], m[3], req, res, text); } catch (e) { console.error('MOCK ERROR', e); json(res, 500, { error: String(e) }); }
    });
  });

  return {
    reset,
    state: (run) => runs[run],
    listen: (port) => new Promise((ok) => server.listen(port, '127.0.0.1', ok)),
    close: () => new Promise((ok) => server.close(ok)),
    BITRIX_HOST,
  };
}

module.exports = { createMock, BITRIX_HOST, b64url };

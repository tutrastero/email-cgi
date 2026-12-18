'use strict';
/*
 * gmail.js — Gmail API por REST (port de services/gmail.py), cuenta cgi@tutrastero.com.
 * Lista los correos no leídos del INBOX que no llevan la etiqueta CGI-Procesado (esa etiqueta
 * es la única marca de "ya procesado", como en el original), los lee, envía correos y renueva el
 * watch de Pub/Sub.
 */
const crypto = require('node:crypto');
const config = require('./config');
const { pyStrip } = require('./pyfmt');
const { request } = require('./http');

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
let token = { value: null, exp: 0 };
let cgiProcesadoLabelId = null; // cacheado en memoria para no llamar labels.list() en cada email

async function accessToken() {
  if (token.value && Date.now() < token.exp - 60000) return token.value;
  const res = await request('POST', 'https://oauth2.googleapis.com/token', {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: config.GMAIL_CLIENT_ID,
      client_secret: config.GMAIL_CLIENT_SECRET,
      refresh_token: config.GMAIL_REFRESH_TOKEN,
      grant_type: 'refresh_token',
    }).toString(),
  });
  if (!res.ok) throw new Error(`Gmail OAuth HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const j = await res.json();
  token = { value: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
  return token.value;
}

class GmailError extends Error {
  constructor(status, body) { super(`<HttpError ${status} when requesting Gmail returned "${body.slice(0, 300)}">`); this.status = status; }
}

async function gfetch(pathAndQuery, { method = 'GET', json } = {}) {
  const res = await request(method, `${API}/${pathAndQuery}`, {
    headers: { Authorization: `Bearer ${await accessToken()}` },
    json,
    timeoutMs: 60000,
  });
  if (!res.ok) throw new GmailError(res.status, await res.text());
  return res.json();
}

// ─── Helpers internos (idénticos a los de Python) ───────────────────────────────

function parseFrom(fromHeader) {
  const s = pyStrip(fromHeader);
  const m = /^"?([^"<]*)"?\s*<([^>]+)>/.exec(s);
  if (m) return [pyStrip(m[1]), pyStrip(m[2])];
  return ['', s];
}

function parseTo(toHeader) {
  const out = [];
  for (let entry of toHeader.split(',')) {
    entry = pyStrip(entry);
    if (!entry) continue;
    const [name, email] = parseFrom(entry);
    out.push({ name, email });
  }
  return out;
}

function extractBody(payload, mimeType) {
  if (payload.mimeType === mimeType) {
    const data = (payload.body || {}).data || '';
    if (data) return Buffer.from(data, 'base64url').toString('utf8');
  }
  for (const part of payload.parts || []) {
    const r = extractBody(part, mimeType);
    if (r) return r;
  }
  return '';
}

function parseMessage(msg) {
  const payload = msg.payload || {};
  const headers = {};
  for (const h of payload.headers || []) headers[h.name] = h.value; // el último gana, como el dict de Python
  const [fromName, fromEmail] = parseFrom(headers.From || '');
  return {
    id: msg.id,
    threadId: msg.threadId,
    subject: headers.Subject || '',
    fromName,
    fromEmail,
    to: parseTo(headers.To || ''),
    headers,
    fullTextBody: extractBody(payload, 'text/plain'),
    htmlBody: extractBody(payload, 'text/html'),
    snippet: msg.snippet || '',
  };
}

// ─── MIME (equivalente a email.mime de Python) ──────────────────────────────────

const b64lines = (buf) => (buf.toString('base64').match(/.{1,76}/g) || []).join('\n');
const isAscii = (s) => /^[\x20-\x7e]*$/.test(s);

// Cabecera con texto no ASCII: igual que email.header.Header(valor, header_name=nombre).encode() de Python
// (política compat32, 78 columnas): el valor ENTERO va en palabras codificadas RFC 2047 utf-8, con "Q" o
// "B" según cuál sea más corto, partidas para que cada línea quepa. Python hace esto con cualquier cabecera
// no ASCII, también con Content-Disposition: así salen hoy los nombres de adjuntos con tildes.
const Q_SAFE = /[A-Za-z0-9\-!*+/]/;
const qLen = (bytes) => bytes.reduce((n, b) => n + (b === 0x20 || Q_SAFE.test(String.fromCharCode(b)) ? 1 : 3), 0);
const bLen = (bytes) => Math.ceil(bytes.length / 3) * 4;
function encodeHeader(value, name = 'Subject') {
  if (isAscii(value)) return value;
  const useB = bLen([...Buffer.from(value, 'utf8')]) < qLen([...Buffer.from(value, 'utf8')]);
  const enc = (str) => {
    const bytes = [...Buffer.from(str, 'utf8')];
    if (useB) return Buffer.from(bytes).toString('base64');
    return bytes.map((b) => (b === 0x20 ? '_' : Q_SAFE.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `=${b.toString(16).toUpperCase().padStart(2, '0')}`)).join('');
  };
  const len = (str) => (useB ? bLen([...Buffer.from(str, 'utf8')]) : qLen([...Buffer.from(str, 'utf8')]));
  const extra = 'utf-8'.length + 7;
  const lines = [];
  let cur = [];
  let maxlen = 78 - (name.length + 2) - extra; // primera línea: 78 columnas menos "Nombre: "
  for (const ch of value) {
    cur.push(ch);
    if (len(cur.join('')) > maxlen) {
      cur.pop();
      lines.push(enc(cur.join('')));
      cur = [ch];
      maxlen = 78 - 1 - extra;               // líneas siguientes: sangría de un espacio
    }
  }
  lines.push(enc(cur.join('')));
  return lines.map((w) => `=?utf-8?${useB ? 'b' : 'q'}?${w}?=`).join('\n ');
}

const boundary = () => `===============${crypto.randomBytes(8).readBigUInt64BE().toString().padStart(19, '0')}==`;

function textPart(body, bodyType) {
  return `Content-Type: text/${bodyType}; charset="utf-8"\nMIME-Version: 1.0\nContent-Transfer-Encoding: base64\n\n${b64lines(Buffer.from(body, 'utf8'))}\n`;
}

function buildMime({ to, subject, body, bodyType, attachments, bcc }) {
  const headers = [`From: Tu Trastero CGI <${config.GMAIL_ACCOUNT}>`, `To: ${to.join(', ')}`, `Subject: ${encodeHeader(subject, 'Subject')}`];
  if (bcc && bcc.length) headers.push(`Bcc: ${bcc.join(', ')}`);
  if (!attachments || !attachments.length) {
    return `${textPart(body, bodyType).replace('\n\n', `\n${headers.join('\n')}\n\n`)}`;
  }
  const bMixed = boundary();
  const bAlt = boundary();
  let out = `Content-Type: multipart/mixed; boundary="${bMixed}"\nMIME-Version: 1.0\n${headers.join('\n')}\n\n--${bMixed}\n`;
  out += `Content-Type: multipart/alternative; boundary="${bAlt}"\nMIME-Version: 1.0\n\n--${bAlt}\n${textPart(body, bodyType)}\n--${bAlt}--\n`;
  for (const att of attachments) {
    const data = Buffer.from(att.data || '', 'base64url');
    out += `\n--${bMixed}\nContent-Type: application/octet-stream\nMIME-Version: 1.0\nContent-Transfer-Encoding: base64\nContent-Disposition: ${encodeHeader(`attachment; filename="${att.filename}"`, 'Content-Disposition')}\n\n${b64lines(data)}\n`;
  }
  return `${out}\n--${bMixed}--\n`;
}

// ─── API pública (la misma que services/gmail.py) ───────────────────────────────

// [{id, threadId}, ...]
async function listUnreadEmails() {
  const q = new URLSearchParams();
  q.append('labelIds', 'INBOX');
  q.append('labelIds', 'UNREAD');
  q.set('q', '-label:CGI-Procesado');
  q.set('maxResults', '10');
  const res = await gfetch(`messages?${q}`);
  return res.messages || [];
}

async function getEmail(messageId) {
  return parseMessage(await gfetch(`messages/${messageId}?format=full`));
}

// [{filename, mimeType, data (base64url)}]
async function getAttachments(messageId) {
  const msg = await gfetch(`messages/${messageId}?format=full`);
  const attachments = [];
  async function walk(payload) {
    const filename = payload.filename || '';
    const attId = (payload.body || {}).attachmentId;
    if (filename && attId) {
      const att = await gfetch(`messages/${messageId}/attachments/${attId}`);
      attachments.push({ filename, mimeType: payload.mimeType || 'application/octet-stream', data: att.data || '' });
    }
    for (const part of payload.parts || []) await walk(part);
  }
  await walk(msg.payload || {});
  return attachments;
}

// {threadId, messageId}
async function sendEmail({ to, subject, body, bodyType = 'html', attachments = null, bcc = null, threadId = null }) {
  const raw = Buffer.from(buildMime({ to, subject, body, bodyType, attachments, bcc }), 'utf8').toString('base64url');
  const sendBody = { raw };
  if (threadId) sendBody.threadId = threadId;
  const result = await gfetch('messages/send', { method: 'POST', json: sendBody });
  return { threadId: result.threadId || '', messageId: result.id || '' };
}

async function getOrCreateLabel(name) {
  if (cgiProcesadoLabelId) return cgiProcesadoLabelId;
  const labels = (await gfetch('labels')).labels || [];
  for (const label of labels) {
    if (label.name.toLowerCase() === name.toLowerCase()) { cgiProcesadoLabelId = label.id; return label.id; }
  }
  const result = await gfetch('labels', { method: 'POST', json: { name } });
  cgiProcesadoLabelId = result.id;
  return cgiProcesadoLabelId;
}

// Añade la etiqueta CGI-Procesado y quita UNREAD.
async function markProcessed(messageId) {
  const labelId = await getOrCreateLabel('CGI-Procesado');
  await gfetch(`messages/${messageId}/modify`, { method: 'POST', json: { addLabelIds: [labelId], removeLabelIds: ['UNREAD'] } });
}

// [subject, body] del primer mensaje de un hilo
async function getThreadBody(threadId) {
  const thread = await gfetch(`threads/${threadId}?format=full`);
  const messages = thread.messages || [];
  if (!messages.length) return ['', ''];
  const msg = messages[0];
  const headers = {};
  for (const h of (msg.payload || {}).headers || []) headers[h.name] = h.value;
  const payload = msg.payload || {};
  const body = extractBody(payload, 'text/plain') || extractBody(payload, 'text/html') || '';
  return [headers.Subject || '', body];
}

// Suscribe la cuenta a las notificaciones push de Gmail vía Pub/Sub (caduca en ~7 días).
async function setupWatch(topicName) {
  return gfetch('watch', { method: 'POST', json: { topicName, labelIds: ['INBOX'], labelFilterBehavior: 'INCLUDE' } });
}

module.exports = {
  listUnreadEmails, getEmail, getAttachments, sendEmail, markProcessed, getThreadBody, setupWatch,
  parseFrom, parseTo, parseMessage, buildMime, encodeHeader,
};

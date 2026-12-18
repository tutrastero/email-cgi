'use strict';
/*
 * http.js — Cliente HTTP mínimo sobre fetch con los mismos errores que httpx (raise_for_status),
 * porque esos mensajes acaban en el log, en el monitor y en las alertas de Telegram.
 * A diferencia de httpx, se oculta el token del webhook de Bitrix24 que viaja en la URL
 * (/rest/<usuario>/<token>/...): el original lo escribía tal cual en el log y en Telegram.
 */
const { STATUS_CODES } = require('node:http');

// Oculta el token del webhook de Bitrix24 en mensajes de error, conservando su longitud (los avisos de
// Telegram se recortan a 200 caracteres: así se recortan en el mismo punto que en el original).
const redactUrl = (u) => String(u).replace(/(\/rest\/\d+\/)([^/]+)/, (_, a, t) => a + '*'.repeat(t.length));

class HTTPStatusError extends Error {
  constructor(status, statusText, url) {
    const kind = status >= 500 ? 'Server error' : status >= 400 ? 'Client error' : 'Redirect response';
    super(`${kind} '${status} ${statusText || STATUS_CODES[status] || ''}' for url '${redactUrl(url)}'\n`
      + `For more information check: https://developer.mozilla.org/en-US/docs/Web/HTTP/Status/${status}`);
    this.name = 'HTTPStatusError';
    this.status = status;
  }
}

class TimeoutException extends Error {
  constructor(url) { super(`timeout en ${redactUrl(url)}`); this.name = 'TimeoutException'; }
}

class RequestError extends Error {
  constructor(e, url) {
    super(`${e.cause && e.cause.message ? e.cause.message : e.message} (${redactUrl(url)})`);
    this.name = 'ConnectError';
  }
}

// opts: { headers, json, params, timeoutMs }. Devuelve la Response de fetch con .raiseForStatus().
async function request(method, url, opts = {}) {
  let full = url;
  if (opts.params) full += `${url.includes('?') ? '&' : '?'}${new URLSearchParams(opts.params).toString()}`;
  const headers = { ...(opts.headers || {}) };
  let body;
  if (opts.body !== undefined) body = opts.body;
  if (opts.json !== undefined) {
    body = JSON.stringify(opts.json);
    if (!Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/json';
  }
  // MOCK_BASE solo existe en las pruebas locales: redirige cualquier host a un servidor simulado.
  const target = process.env.MOCK_BASE ? `${process.env.MOCK_BASE}/${full.replace(/^https?:\/\//, '')}` : full;
  let res;
  try {
    res = await fetch(target, { method, headers, body, signal: AbortSignal.timeout(opts.timeoutMs || 30000) });
  } catch (e) {
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw new TimeoutException(full);
    throw new RequestError(e, full);
  }
  res.raiseForStatus = () => { if (!res.ok) throw new HTTPStatusError(res.status, res.statusText, full); };
  return res;
}

module.exports = { request, HTTPStatusError, TimeoutException, redactUrl };

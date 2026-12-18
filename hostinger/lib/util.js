'use strict';
/*
 * util.js — Utilidades pequeñas que en Python vienen con el lenguaje: sleep con escala de pruebas,
 * tareas en segundo plano (asyncio.create_task) que el proceso espera antes de salir, splitlines().
 */
const config = require('./config');
const { pyRepr } = require('./pyfmt');

// asyncio.sleep(segundos). SLEEP_SCALE solo vale algo distinto de 1 en las pruebas locales.
const sleep = (seconds) => new Promise((r) => setTimeout(r, seconds * 1000 * config.SLEEP_SCALE));

// asyncio.create_task(...): en Python la tarea vive mientras vive el servidor. Aquí el proceso (cron o
// ejecución lanzada por Pub/Sub) es corto, así que se anotan y poll.js las espera antes de terminar.
const pending = new Set();
function spawn(promise) {
  const p = Promise.resolve(promise).catch(() => {}).finally(() => pending.delete(p));
  pending.add(p);
  return p;
}
async function drain() {
  while (pending.size) await Promise.allSettled([...pending]);
}

const pyBool = (v) => (v ? 'True' : 'False');

// Equivalente de f"{type(exc).__name__}: {exc!r}"
const excName = (e) => (e && e.name && e.name !== 'Error' ? e.name : (e && e.constructor && e.constructor.name) || 'Exception');
const excRepr = (e) => `${excName(e)}(${pyRepr(String(e && e.message !== undefined ? e.message : e))})`;

// f"{type(exc).__name__}: {exc!r}"
const excLine = (e) => `${excName(e)}: ${excRepr(e)}`;

// str.splitlines()
function splitlines(text) {
  const parts = text.split(new RegExp('\\r\\n|[\\n\\r\\v\\f\\x1c\\x1d\\x1e\\x85\\u2028\\u2029]'));
  if (parts.length && parts[parts.length - 1] === '') parts.pop();
  return parts;
}

// s[:n] por puntos de código, como Python
const head = (s, n) => Array.from(s).slice(0, n).join('');

module.exports = { sleep, spawn, drain, pyBool, excName, excRepr, excLine, splitlines, head };

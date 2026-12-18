'use strict';
/*
 * store.js — Estado en disco compartido entre el cron (poll.js), la web (server.js) y las
 * ejecuciones lanzadas por Pub/Sub:
 *   · summaries.json — últimos 100 correos procesados, para el /monitor (como data/summaries.json)
 *   · poll.lock      — impide que dos ejecuciones procesen correos a la vez (asyncio.Lock del original)
 *   · watch.json     — cuándo se registró por última vez el watch de Gmail
 */
const fs = require('node:fs');
const path = require('node:path');
const config = require('./config');

const MAX_SUMMARIES = 100;
const LOCK_STALE_MS = 15 * 60 * 1000;

const dir = () => { fs.mkdirSync(config.DATA_DIR, { recursive: true }); return config.DATA_DIR; };
const file = (name) => path.join(dir(), name);

function atomicWrite(p, text) {
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, p);
}

// Cerrojo de fichero con O_EXCL. Devuelve release() o null si no se consigue.
function lockFile(name, { staleMs, waitMs = 0 }) {
  const p = file(name);
  const t0 = Date.now();
  for (;;) {
    try {
      const fd = fs.openSync(p, 'wx');
      fs.writeSync(fd, `${process.pid} ${Date.now()}`);
      fs.closeSync(fd);
      return () => { try { fs.unlinkSync(p); } catch (_) { /* ya no está */ } };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(p).mtimeMs > staleMs) { fs.unlinkSync(p); continue; } } catch (_) { continue; }
      if (Date.now() - t0 >= waitMs) return null;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
}

// ── bloqueo de procesado ─────────────────────────────────────────────────────
const acquireLock = () => lockFile('poll.lock', { staleMs: LOCK_STALE_MS });

// ── resúmenes del monitor ────────────────────────────────────────────────────
function loadSummaries() {
  try { return JSON.parse(fs.readFileSync(file('summaries.json'), 'utf8')); } catch (_) { return []; }
}

// Inserta (delante) o actualiza por _id. Lee-modifica-escribe bajo cerrojo: dos procesos pueden
// tocar el fichero a la vez (el cron y la evaluación en segundo plano de otro ciclo).
function upsertSummary(entry) {
  const release = lockFile('summaries.lock', { staleMs: 10000, waitMs: 5000 });
  try {
    const list = loadSummaries();
    const i = list.findIndex((s) => s._id === entry._id);
    if (i >= 0) list[i] = entry; else list.unshift(entry);
    atomicWrite(file('summaries.json'), JSON.stringify(list.slice(0, MAX_SUMMARIES)));
  } finally { if (release) release(); }
}

// ── watch de Gmail ───────────────────────────────────────────────────────────
function loadWatch() { try { return JSON.parse(fs.readFileSync(file('watch.json'), 'utf8')); } catch (_) { return null; } }
function saveWatch(info) { atomicWrite(file('watch.json'), JSON.stringify(info)); }

module.exports = { acquireLock, loadSummaries, upsertSummary, loadWatch, saveWatch, MAX_SUMMARIES };

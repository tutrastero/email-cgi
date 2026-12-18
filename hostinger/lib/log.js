'use strict';
/*
 * log.js — Logger "email-cgi". Escribe en consola y en data/bot.log. Mientras se procesa un correo
 * (capture = true) cada línea se acumula también en flowLogs, igual que el _FlowCaptureHandler
 * del original: son los logs que se ven al desplegar un correo en el /monitor.
 */
const fs = require('node:fs');
const path = require('node:path');
const config = require('./config');

const flow = { logs: [], capturing: false };

function parts(d, opts) {
  return Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Madrid', hourCycle: 'h23', ...opts })
    .formatToParts(d).map((x) => [x.type, x.value]));
}
const hms = (d = new Date()) => { const p = parts(d, { hour: '2-digit', minute: '2-digit', second: '2-digit' }); return `${p.hour}:${p.minute}:${p.second}`; };
const asctime = (d = new Date()) => {
  const p = parts(d, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second},${String(d.getMilliseconds()).padStart(3, '0')}`;
};
// "17/12 12:50:34" (campo time de los resúmenes)
const dmyHms = (d = new Date()) => { const p = parts(d, { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }); return `${p.day}/${p.month} ${p.hour}:${p.minute}:${p.second}`; };

let logFile = null;
function writeFile(line) {
  if (process.env.QUIET_LOG !== '1') console.log(line);
  try {
    if (!logFile) {
      fs.mkdirSync(config.DATA_DIR, { recursive: true });
      logFile = path.join(config.DATA_DIR, 'bot.log');
    }
    try {
      if (fs.statSync(logFile).size > 5 * 1024 * 1024) { // rotación sencilla: se conserva la mitad final
        const buf = fs.readFileSync(logFile);
        fs.writeFileSync(logFile, buf.subarray(buf.length >> 1));
      }
    } catch (_) { /* aún no existe */ }
    fs.appendFileSync(logFile, `${line}\n`);
  } catch (_) { /* el log nunca debe romper el bot */ }
}

function emit(level, message) {
  const d = new Date();
  writeFile(`${asctime(d)} ${level} ${message}`);
  if (flow.capturing) flow.logs.push({ time: hms(d), level, message });
}

module.exports = {
  info: (m) => emit('INFO', m),
  warn: (m) => emit('WARNING', m),
  // error(mensaje, excepción): como logger.error(..., exc_info=True), añade la traza al mensaje
  error: (m, exc) => emit('ERROR', exc && exc.stack ? `${m}\nTraceback (most recent call last):\n${exc.stack}` : m),
  flow,
  dmyHms,
};

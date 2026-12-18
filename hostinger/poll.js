'use strict';
/*
 * poll.js — Un ciclo del bot. Lo lanza el cron de Hostinger cada minuto y también el endpoint
 * /pubsub cuando Gmail avisa de correo nuevo (reemplaza el poller de 300 s, el _watch_renewer y el
 * process_new_emails() que lanzaba cada push en el servicio FastAPI):
 *
 *   1. processNewEmails()   lee los correos no leídos sin CGI-Procesado y los procesa (cerrojo de fichero:
 *                           si otra ejecución sigue en marcha, sale sin hacer nada)
 *   2. renovación del watch de Gmail (users.watch caduca a los 7 días; se renueva a los 6)
 *   3. drain()              espera a las tareas "en segundo plano" (evaluación de calidad, follow-up,
 *                           vinculación de lead tras 180 s) antes de terminar el proceso
 */
const config = require('./lib/config');
const log = require('./lib/log');
const store = require('./lib/store');
const gmail = require('./lib/gmail');
const telegram = require('./lib/telegram');
const { drain, excName, head } = require('./lib/util');
const { processNewEmails } = require('./handlers/clasificacion');

const SEIS_DIAS_MS = 6 * 24 * 3600 * 1000;

async function renewWatchIfDue() {
  if (!config.PUBSUB_TOPIC) return;
  const w = store.loadWatch();
  if (w && Date.now() - w.at < SEIS_DIAS_MS) return;
  try {
    const result = await gmail.setupWatch(config.PUBSUB_TOPIC);
    store.saveWatch({ at: Date.now(), expiration: result.expiration });
    log.info(`📧 Gmail watch ${w ? 'renovado' : 'configurado'} | expiration=${result.expiration}`);
  } catch (exc) {
    log.warn(`Gmail watch no configurado — usando solo el cron: ${exc.message}`);
  }
}

(async () => {
  try {
    const ran = await processNewEmails();
    if (ran === 'locked') console.log('Otra ejecución sigue en marcha; se omite este ciclo.');
  } catch (exc) {
    log.error(`Poller error: ${exc.message}`, exc);
    await telegram.sendAlert(
      '⚠️ *Email CGI* — error en `poller`\n'
      + `❌ \`${excName(exc)}: ${head(String(exc.message), 200)}\``,
    );
    process.exitCode = 1;
  }
  await renewWatchIfDue();
  await drain();
})().catch((e) => {
  log.error(`poll.js: ${e && e.stack ? e.stack : e}`);
  process.exitCode = 1;
});

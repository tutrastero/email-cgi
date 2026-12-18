'use strict';
/*
 * Escenario 1.0: Correo de Clasificación (port de handlers/correo_clasif.py).
 * Obtiene el email completo + adjuntos, escribe el asunto-clasif en Airtable y reenvía el correo
 * original al equipo (iacgi@ y sistemas@) con la clasificación en el asunto.
 */
const config = require('../lib/config');
const log = require('../lib/log');
const gmail = require('../lib/gmail');
const airtable = require('../lib/airtable');
const { pyRepr } = require('../lib/pyfmt');

async function run(args) {
  const messageId = args.message_id;
  const categoria = args.categoria_correo === undefined ? '' : args.categoria_correo;
  const tipo = args.tipo_correo === undefined ? '' : args.tipo_correo;
  const bh = args.bot_humano === undefined ? '' : args.bot_humano;
  const row = args.row === undefined ? '' : args.row; // ID registro Clasificación

  // 1. Email completo + adjuntos
  const email = await gmail.getEmail(messageId);
  const adjuntos = await gmail.getAttachments(messageId);
  const subject = email.subject || '';
  const htmlBody = email.htmlBody || '';
  const plainBody = email.fullTextBody || '';

  log.info(`[1.0] message_id=${messageId} | subject=${pyRepr(subject)} | html=${pyBool(htmlBody)} | adjuntos=${adjuntos.length}`);

  // 2. asunto-clasif (sin espacios) → actualizar Airtable
  const asuntoClasif = `ClasificaciónCGI-(${categoria}-${tipo}-${bh})-${subject}`.split(' ').join('');
  if (row) {
    await airtable.updateRecord(config.AT_TBL_CLASIFICACION, row, { fldKWZHMVfTwdxsbJ: asuntoClasif });
    log.info(`[1.0] Airtable actualizado | row=${row} | asunto-clasif=${pyRepr(asuntoClasif)}`);
  }

  // 3. Enviar correo al equipo
  const subjectEmail = `Clasificación CGI - (${categoria} - ${tipo} - ${bh}) - ${subject}`;
  const useHtml = Boolean(htmlBody);
  const sent = await gmail.sendEmail({
    to: config.CLASIFICACION_TO,
    subject: subjectEmail,
    body: useHtml ? htmlBody : plainBody,
    bodyType: useHtml ? 'html' : 'plain',
    attachments: adjuntos.length ? adjuntos : null,
  });

  log.info(`[1.0] Correo enviado | thread_id=${sent.threadId} | adjuntos=${pyBool(adjuntos.length > 0)}`);
  return { thread_id_clasif: sent.threadId };
}

const pyBool = (v) => (v ? 'True' : 'False');

module.exports = { run };

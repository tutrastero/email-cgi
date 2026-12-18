'use strict';
/*
 * Escenario 1.2: Extracción de datos de una cadena de correos (port de handlers/extraccion_cadena.py).
 * Correo de seguimiento en un hilo ya conocido: extrae el DNI, lo sincroniza con Airtable y con el
 * timeline del item 1034 de Bitrix24 (y sube los adjuntos si los hay).
 */
const config = require('../lib/config');
const log = require('../lib/log');
const gmail = require('../lib/gmail');
const airtable = require('../lib/airtable');
const bitrix = require('../lib/bitrix');
const openai = require('../lib/openai');
const { pyRepr, pyStr } = require('../lib/pyfmt');
const { head } = require('../lib/util');
const { cleanBody, attachmentsToBitrixFiles } = require('./extraccion1er');

const d = (o, k, def) => (o && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : def);

async function run(args) {
  const messageId = args.message_id;
  const threadId = args.thread_id;

  // 1. Email completo + adjuntos
  const email = await gmail.getEmail(messageId);
  const adjuntos = await gmail.getAttachments(messageId);
  const fromEmail = d(email, 'fromEmail', '');
  const subject = d(email, 'subject', '');
  const bodyTxt = email.fullTextBody || email.htmlBody || '';

  log.info(`[1.2] message_id=${messageId} | thread_id=${threadId} | adjuntos=${adjuntos.length}`);

  // 2. Extraer DNI con GPT-4.1
  const extracted = await openai.extractStructuredData(
    bodyTxt,
    'Actúa como experto en estructurar datos extraídos de correos con información '
      + 'no estructurada. Identifica el documento de identidad '
      + '(DNI / NIF / CIF / NIE / Pasaporte) indicado en el correo. '
      + 'Estamos en España. Si el cliente no lo ha indicado, devuelve "null".',
    [{ name: 'dni', type: 'string', description: 'Documento de identidad: DNI / NIF / CIF / NIE / Pasaporte', isRequired: false }],
  );
  const dni = extracted.dni || 'null';
  log.info(`[1.2] DNI extraído: ${pyRepr(dni)}`);

  // 3. Buscar registro en Airtable "Datos extraídos" por thread_id
  const records = await airtable.searchRecords(config.AT_TBL_DATOS_EXTRAIDOS, `{thread_id}="${threadId}"`, { maxRecords: 1 });
  const record = records.length ? records[0] : null;
  const recordId = record ? record.id : null;
  const existing = record ? d(record, 'fields', {}) : {};

  // 4. Upsert del campo dni
  const updated = await airtable.upsertRecord(config.AT_TBL_DATOS_EXTRAIDOS, recordId, { dni });
  log.info(`[1.2] Airtable upsert | record_id=${recordId || 'nuevo'}`);

  // 5. Comentario en Bitrix24 si existe ticket_id (el campo de Airtable sigue llamándose lead_id)
  const ticketId = d(existing, 'lead_id', null);
  if (ticketId && dni && dni !== 'null') {
    await bitrix.addTimelineComment('dynamic_1034', ticketId, `DNI CORREGIDO ${dni}`);
    log.info(`[1.2] Timeline comment DNI | ticket_id=${pyStr(ticketId)}`);
  }

  // 6. Adjuntos al timeline si los hay
  if (ticketId && adjuntos.length) {
    const n = adjuntos.length;
    const bodyClean = head(cleanBody(bodyTxt), 3000);
    const comment = `📎 Correo de seguimiento con ${n} adjunto(s)\n`
      + `De: ${fromEmail}\n`
      + `Asunto: ${subject}\n`
      + '\n'
      + '--- Mensaje ---\n'
      + `${bodyClean}`;
    await bitrix.addTimelineComment('dynamic_1034', ticketId, comment, attachmentsToBitrixFiles(adjuntos));
    log.info(`[1.2] Adjuntos subidos al timeline | ticket_id=${pyStr(ticketId)} | n=${n}`);
  }

  const fields = d(updated, 'fields', {});
  return {
    nombre: d(fields, 'nombre', ''),
    apellido: d(fields, 'apellido', ''),
    dni: d(fields, 'dni', ''),
    n_modulo: d(fields, 'n_modulo', ''),
    n_contrato: d(fields, 'n_contrato', ''),
    tipo_contacto: d(fields, 'tipo', ''),
    telefono: d(fields, 'telefono', ''),
    datos_extraidos_id: d(updated, 'id', ''),
    centro: d(fields, 'centro', ''),
  };
}

module.exports = { run };

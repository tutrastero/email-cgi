'use strict';
/*
 * Escenario 1.5: Bot o Humano (port de handlers/bot_humano.py).
 * Si el correo requiere un humano: envía el ticket al cliente, actualiza el item 1034 de Bitrix,
 * comenta en su timeline, crea la tarea si es una respuesta y marca la Clasificación en Airtable.
 */
const config = require('../lib/config');
const log = require('../lib/log');
const gmail = require('../lib/gmail');
const airtable = require('../lib/airtable');
const bitrix = require('../lib/bitrix');
const templates = require('../lib/emailTemplates');
const { pyRepr, pyStr } = require('../lib/pyfmt');

const TICKET_BCC = ['iacgi@tutrastero.com', 'sistemas@tutrastero.com'];
const d = (v, def) => (v === undefined ? def : v);

async function run(args) {
  const botHumano = d(args.bot_humano, '');
  const threadId = d(args.thread_id, '');
  const messageId = d(args.message_id, '');
  const ticketId = d(args.ticket_id, '');
  const nombre = d(args.nombre, '');
  const categoria = d(args.categoria_correo, '');
  const subject = d(args.subject, '');
  const row = d(args.row, ''); // ID registro Clasificación
  const esRespuesta = d(args.es_respuesta, false); // True si reabre un ticket ya existente

  if (botHumano !== 'humano') {
    log.info(`[1.5] bot_humano=${pyRepr(botHumano)} — sin acción`);
    return { status: 'ok', bot_humano: botHumano };
  }

  if (categoria === 'doble') {
    log.info('[1.5] categoria=doble — gestionado por blueprint 1.5');
    return { status: 'ok', bot_humano: botHumano, categoria: 'doble' };
  }

  // 1. Email completo
  const email = await gmail.getEmail(messageId);
  const fromEmail = email.fromEmail || '';
  const emailSubj = email.subject || subject;

  log.info(`[1.5] humano | from=${fromEmail} | ticket_id=${pyStr(ticketId)}`);

  // 2. Buscar contacto Bitrix
  const contacts = await bitrix.searchContactsByEmail(fromEmail);
  const contactId = contacts.length ? contacts[0].ID : null;
  const assignedBy = contacts.length ? (contacts[0].ASSIGNED_BY_ID || '6358') : '6358';

  // 3. Enviar correo de ticket al cliente
  const ticketSubject = `Número de Ticket #${pyStr(ticketId)} - ${emailSubj}`;
  await gmail.sendEmail({
    to: [fromEmail],
    subject: ticketSubject,
    body: await templates.ticketEmail(nombre, ticketId),
    bodyType: 'html',
    bcc: TICKET_BCC,
    threadId: threadId,
  });
  log.info(`[1.5] Ticket enviado | subject=${pyRepr(ticketSubject)}`);

  // 4. Actualizar item SPA 1034 (solo tickets CRM 1034, no franquicias CRM 169)
  const isFranquicia = pyStr(ticketId).startsWith('169_');
  const itemFields = {
    stageId: 'DT1034_120:CLIENT',
    assignedById: assignedBy,
    title: `CGI - Requiere HUMANO: ${categoria}`,
  };
  if (contactId) itemFields.contactId = contactId;

  if (ticketId && !isFranquicia) {
    await bitrix.updateCrmItem(1034, ticketId, itemFields);
    log.info(`[1.5] Item 1034 actualizado | ticket_id=${pyStr(ticketId)} | contact_id=${pyStr(contactId)}`);

    // 5. Comentario en timeline
    await bitrix.addTimelineComment(
      'dynamic_1034', ticketId,
      'Comunicarse con el cliente. No se atendió al requerimiento.\n'
      + `El emisor del correo solicita la comunicación con un HUMANO para ${categoria}`,
    );

    // 5b. Nueva tarea — solo cuando el cliente responde reabriendo un ticket ya existente
    if (esRespuesta) {
      await bitrix.createTask({
        title: `CGI - Requiere HUMANO: ${categoria}`,
        responsibleId: assignedBy,
        entityTypeId: 1034,
        entityId: ticketId,
        description: `El cliente respondió y requiere atención de un gestor para ${categoria}.\nAsunto: ${subject}`,
      });
      log.info(`[1.5] Tarea creada (respuesta) | ticket_id=${pyStr(ticketId)}`);
    }
  } else if (isFranquicia) {
    log.info(`[1.5] Franquicia (CRM 169) — sin actualización CRM 1034 | ticket_id=${pyStr(ticketId)}`);
  }

  // 6. Actualizar Clasificación
  let clasifId = row;
  if (!clasifId && threadId) {
    const records = await airtable.searchRecords(config.AT_TBL_CLASIFICACION, `{thread_id}="${threadId}"`, { maxRecords: 1 });
    clasifId = records.length ? records[0].id : '';
  }
  if (clasifId) {
    await airtable.updateRecord(config.AT_TBL_CLASIFICACION, clasifId, {
      fldXQvHFuiY9ebvYa: 'Se deriva con gestor',
      fldquQJeU5QJmNfBa: 'humano',
    });
    log.info(`[1.5] Clasificación actualizada | clasif_id=${clasifId}`);
  }

  return { status: 'ok', bot_humano: 'humano', ticket_subject: ticketSubject, ticket_id: ticketId };
}

module.exports = { run };

'use strict';
/*
 * Escenario 1.4: Respuestas Área General (port de handlers/respuesta_general.py).
 * Categorías de área general: Airtable → Bitrix → email con botón (CTA) al cliente.
 * Rutas especiales: presupuesto (título distinto en Bitrix) y cambio de titular/módulo (ticket + etapa).
 */
const config = require('../lib/config');
const log = require('../lib/log');
const gmail = require('../lib/gmail');
const airtable = require('../lib/airtable');
const bitrix = require('../lib/bitrix');
const templates = require('../lib/emailTemplates');
const { pyRepr, pyStr } = require('../lib/pyfmt');

const BCC = ['iacgi@tutrastero.com', 'sistemas@tutrastero.com'];
const d = (v, def) => (v === undefined ? def : v);

const EMAIL_BUILDERS = {
  agendar_visita: templates.agendarVisitaEmail,
  reservar: templates.reservarTrasteroEmail,
  incidencia: templates.notificarIncidenciaEmail,
  valoración: templates.hacerValoracionEmail,
  inventario: templates.hacerInventarioEmail,
  autorizar_terceros: templates.autorizarTercerosEmail,
  actualizar_datos: templates.actualizarDatosEmail,
  presupuesto: templates.presupuestoEmail,
};

async function getClasifId(threadId) {
  if (!threadId) return '';
  const records = await airtable.searchRecords(config.AT_TBL_CLASIFICACION, `{thread_id}="${threadId}"`, { maxRecords: 1 });
  return records.length ? records[0].id : '';
}

async function run(args) {
  const threadId = d(args.thread_id, '');
  const messageId = d(args.message_id, '');
  const ticketId = d(args.ticket_id, '');
  const nombre = d(args.nombre, '');
  const apellido = d(args.apellido, '');
  const telefono = d(args.telefono, '');
  const categoria = d(args.categoria_correo, '');
  const row = d(args.row, '');

  const email = await gmail.getEmail(messageId);
  const fromEmail = email.fromEmail || '';
  const subj = email.subject || '';

  log.info(`[1.4] from=${fromEmail} | categoria=${pyRepr(categoria)} | ticket_id=${pyStr(ticketId)}`);

  const clasifId = row || await getClasifId(threadId);

  // ── Cambio de titular/modulo ────────────────────────────────────────────────
  if (categoria === 'cambio_titular_modulo') {
    const contacts = await bitrix.searchContactsByEmail(fromEmail);
    const contactId = contacts.length ? contacts[0].ID : null;

    const ticketSubj = `Solicitud Cambio de Titular/Modulo - Número de Ticket #${pyStr(ticketId)}`;
    await gmail.sendEmail({
      to: [fromEmail],
      subject: ticketSubj,
      body: await templates.cambioTrasteroEmail(nombre, ticketId),
      bodyType: 'html',
      bcc: BCC,
      threadId,
    });

    if (ticketId) {
      const itemFields = { stageId: 'DT1034_120:PREPARATION', title: 'CGI - Cambio de titular/modulo' };
      if (contactId) itemFields.contactId = contactId;
      await bitrix.updateCrmItem(1034, ticketId, itemFields);
      if (contactId) {
        await bitrix.addTimelineComment('dynamic_1034', ticketId, 'Comunicarse con cliente: Cambio de trastero.');
      } else {
        await bitrix.addTimelineComment(
          'dynamic_1034', ticketId,
          'Comunicarse con usuario: Cambio de trastero.\n'
          + 'El email del usuario no está en bitrix.\n'
          + `Nombre: ${nombre}\nApellido: ${apellido}\nTeléfono: ${telefono}\nEmail: ${fromEmail}`,
        );
      }
    }

    if (clasifId) {
      await airtable.updateRecord(config.AT_TBL_CLASIFICACION, clasifId, {
        fldXQvHFuiY9ebvYa: 'Se deriva con gestor',
        fldquQJeU5QJmNfBa: 'humano',
      });
    }

    log.info(`[1.4] Cambio de titular/modulo ticket enviado | ticket_id=${pyStr(ticketId)}`);
    return { status: 'ok', categoria, flujo: 'cambio_titular_modulo' };
  }

  // ── Flujo área general (CTA) ────────────────────────────────────────────────

  // 1. Airtable: acciones_2 = "Enlace a web", humano_bot = "bot"
  if (clasifId) {
    await airtable.updateRecord(config.AT_TBL_CLASIFICACION, clasifId, {
      fldgj898WCeUM3QqV: 'Enlace a web',
      fldquQJeU5QJmNfBa: 'bot',
    });
    log.info(`[1.4] Airtable actualizado | clasif_id=${clasifId}`);
  }

  // 2. Email builder para esta categoría
  const builder = Object.prototype.hasOwnProperty.call(EMAIL_BUILDERS, categoria) ? EMAIL_BUILDERS[categoria] : null;
  if (!builder) {
    log.info(`[1.4] Sin template definido para categoria=${pyRepr(categoria)}`);
    return { status: 'ok', categoria, flujo: 'sin_cta' };
  }

  // 3. Bitrix: title y timeline (Presupuesto tiene texto propio)
  if (ticketId) {
    let bitrixTitle;
    let timelineMsg;
    if (categoria === 'presupuesto') {
      bitrixTitle = 'CGI - Solicitud de Presupuesto';
      timelineMsg = 'Se envió enlace a web al CLIENTE para que solicite presupuesto.';
    } else {
      bitrixTitle = `CGI - Respuesta EXITOSA: ${categoria}`;
      timelineMsg = `Respuesta automática EXITOSA. A la solicitud de ${categoria} se generó `
        + `la siguiente RESPUESTA AUTOMÁTICA: Enlace directo ${categoria} de la web Tu Trastero.`;
    }
    await bitrix.updateCrmItem(1034, ticketId, { assignedById: '6358', title: bitrixTitle, stageId: 'DT1034_120:SUCCESS' });
    await bitrix.addTimelineComment('dynamic_1034', ticketId, timelineMsg);
    log.info(`[1.4] Bitrix actualizado | ticket_id=${pyStr(ticketId)}`);
  }

  // 4. Email CTA al cliente
  await gmail.sendEmail({ to: [fromEmail], subject: subj, body: await builder(nombre), bodyType: 'html', bcc: BCC, threadId });
  log.info(`[1.4] Email CTA enviado | to=${fromEmail} | categoria=${pyRepr(categoria)}`);

  return { status: 'ok', categoria, flujo: 'cta' };
}

module.exports = { run };

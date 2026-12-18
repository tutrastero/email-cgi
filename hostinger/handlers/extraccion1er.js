'use strict';
/*
 * Escenario 1.1: Extracción de datos del 1er correo (port de handlers/extraccion_1er.py).
 * Solo actúa si el tipo es "accion". Franquicia → contacto + item del pipeline 169. Caso normal →
 * GPT extrae los datos, se crea (o reutiliza) el contacto de Bitrix, el item 1034, la tarea y el
 * registro de Airtable "Datos extraídos".
 */
const config = require('../lib/config');
const log = require('../lib/log');
const gmail = require('../lib/gmail');
const airtable = require('../lib/airtable');
const bitrix = require('../lib/bitrix');
const openai = require('../lib/openai');
const { pyRepr, pyStr, pyStrip } = require('../lib/pyfmt');
const { sleep, spawn, excLine, splitlines, head, pyBool } = require('../lib/util');

const ASSIGNED_BY_ID = '6358';
const LEAD_WAIT_SECONDS = 180; // el email-tracker nativo de Bitrix tarda ~1-3 min en generar el lead

const PROMPT_EXTRACCION = 'Actúa como experto en estructurar datos extraídos de correos con información no estructurada. '
  + 'A continuación se indica los rótulos de los datos que se requiere extraer:\n'
  + 'Los datos que se van a extraer son del emisor del correo.\n'
  + 'En caso, el cliente no haya indicado Nombre y/o Apellido, indicar " ". '
  + 'En caso no indique DNI NIF CIF NIE Pasaporte rellenar con "00000000". '
  + 'En caso NO encuentres Teléfono Móvil colocar "000000000". '
  + 'Luego, para el resto de casos completar con "No indica". '
  + 'Para el "Nombre de la Compañía" en cuerpo del correo debe indicar expresamente el nombre '
  + 'de la compañía a la que pertenece el From Email. '
  + 'En caso no haya nombre de la compañía completa con "No indica". '
  + 'En el campo de la compañía no consideres a "Tu Trastero".\n'
  + 'Finalmente, verifica si el correo contiene un attachment e indica "Si" o "No".';

const PROMPT_FRANQUICIA = 'Actúa como experto en estructurar datos extraídos de correos con información no estructurada. '
  + 'Los datos que se van a extraer son del emisor del correo.\n'
  + 'Contexto: somos una empresa de trasteros y los correos que recibimos son de personas '
  + 'interesadas en montar trasteros en franquicia. Ejemplos:\n'
  + '"Tengo un local de 400m en Alcoy, estaba interesado en montar trasteros."\n'
  + '"Disponemos de una nave de 1400 m² y buscamos un operador que nos ayude a establecer '
  + 'este negocio de self-storage en franquicia."';

const P = (name, description) => ({ name, type: 'string', description, isRequired: false });
const PARAMS_EXTRACCION = [
  P('nombre', 'nombre del usuario'),
  P('apellido', 'apellido del usuario'),
  P('dni', 'DNI / NIF / CIF / NIE / Pasaporte del usuario'),
  P('telefono', 'telefono del usuario'),
  P('email', 'email del usuario'),
  P('n_contrato', 'número de contrato del cliente'),
  P('n_modulo', 'número de módulo de trastero del cliente'),
  P('centro', 'Centro donde el cliente tiene su módulo'),
  P('prioridad', 'baja, media o alta'),
];

const PRIORIDAD_STAGE = { baja: 'DT1034_120:NEW', media: 'DT1034_120:PREPARATION', alta: 'DT1034_120:CLIENT' };

const PARAMS_FRANQUICIA = [
  P('nombre', 'nombre del usuario'),
  P('interes', 'interés o requerimiento del usuario'),
  P('centro_operativo', 'ciudad donde está ubicado el centro'),
  P('direccion_inmueble', 'Dirección del Inmueble'),
  P('localidad', 'localidad donde está ubicado el inmueble'),
  P('provincia', 'provincia donde está ubicado el inmueble'),
  P('codigo_postal', 'Código Postal del inmueble'),
  P('tamano', 'tamaño del inmueble'),
  P('numero_plantas', 'cantidad de plantas del inmueble'),
];

const d = (o, k, def) => (o && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : def);
const s = (v) => (v === undefined || v === null ? '' : String(v));

async function linkLeadEnBackground(contactId, ticketId) {
  try {
    await sleep(LEAD_WAIT_SECONDS);
    const leadId = await bitrix.findLeadByContact(contactId);
    if (leadId) {
      const link = `${config.BITRIX_PORTAL_URL}/crm/lead/details/${leadId}/`;
      await bitrix.addTimelineComment('dynamic_1034', ticketId, `🔗 Lead generado automáticamente por Bitrix: ${link}`);
      log.info(`[1.1] Lead vinculado en comentario | ticket_id=${ticketId} | lead_id=${leadId}`);
    } else {
      log.info(`[1.1] No se encontró lead para vincular | ticket_id=${ticketId} | contact_id=${contactId}`);
    }
  } catch (exc) {
    log.warn(`[1.1] No se pudo vincular lead: ${excLine(exc)}`);
  }
}

function datosExtraidosFields(args, gpt, ticketId, fromEmail, emailTo, subject) {
  return {
    fldD5UfZHBGw8VnB9: d(args, 'categoria_correo', ''),
    fldGQIcSIN49d4OzB: subject,
    fldGQUW9FLFW7glj9: d(args, 'categoria_correo_api', ''),
    fldHgTlccdFZMzHUU: d(gpt, 'nombre', ''),
    fldI9gglSHnvp0ptM: d(args, 'thread_id', ''),
    fldPeM5wlULywrkmD: d(args, 'tipo_correo', ''),
    fldQpoEAFbHYN7TmP: d(gpt, 'apellido', ''),
    fldZvZhDdcQdc0zxq: emailTo,
    flddKn7zZbx4JxG2C: fromEmail,
    fldkbeuamIponQYBs: fromEmail,
    fldhg38Me05r19rBb: d(gpt, 'n_contrato', ''),
    fldiGEfwffi6SSteD: ticketId,
    fldkENBRVsvYqJX10: d(gpt, 'telefono', ''),
    fldkQKHpXP7eQuD3E: d(gpt, 'centro', ''),
    fldrIiOucUDZMiUXW: d(gpt, 'dni', ''),
    fldv20T36rftFfXLu: d(gpt, 'n_modulo', ''),
  };
}

// Adjuntos de Gmail (base64url) → formato FILES de Bitrix [["nombre", "base64"]]
function attachmentsToBitrixFiles(adjuntos) {
  return adjuntos.map((att) => {
    const raw = d(att, 'data', '');
    let std = raw.split('-').join('+').split('_').join('/');
    std += '='.repeat((4 - (std.length % 4)) % 4);
    return [d(att, 'filename', 'adjunto'), std];
  });
}

// Limpia HTML y normaliza espacios/saltos de línea del cuerpo del correo.
function cleanBody(text) {
  text = text.replace(/<[^>]+>/g, ' ');
  text = text.split('&nbsp;').join(' ').split('&amp;').join('&').split('&lt;').join('<')
    .split('&gt;').join('>').split('&quot;').join('"').split('&#39;').join("'");
  const lines = splitlines(text).map((line) => pyStrip(line.replace(/ {2,}/g, ' ')));
  const cleaned = [];
  let prevBlank = false;
  for (const line of lines) {
    const isBlank = line === '';
    if (isBlank && prevBlank) continue;
    cleaned.push(line);
    prevBlank = isBlank;
  }
  return pyStrip(cleaned.join('\n'));
}

function buildTimelineComment(fromEmail, subject, adjuntos, gpt, nombre, apellido, body) {
  const nAdj = adjuntos ? adjuntos.length : 0;
  const adjStr = nAdj ? `${nAdj} archivo(s)` : 'No';
  const telefono = d(gpt, 'telefono', '');
  const centro = d(gpt, 'centro', '');
  const prioridad = d(gpt, 'prioridad', '');
  const bodyText = head(cleanBody(body || ''), 3000);
  return '📧 Correo recibido\n'
    + `De: ${fromEmail}\n`
    + `Asunto: ${subject}\n`
    + `Adjuntos: ${adjStr}\n`
    + '\n'
    + `Nombre: ${pyStr(nombre)} ${pyStr(apellido)}\n`
    + `Teléfono: ${pyStr(telefono)}\n`
    + `Centro: ${pyStr(centro)}\n`
    + `Prioridad: ${pyStr(prioridad)}\n`
    + '\n'
    + '--- Mensaje ---\n'
    + `${bodyText}`;
}

async function vincularActividad(subject, fromEmail, contactId, ticketId) {
  try {
    await sleep(60);
    const activityId = await bitrix.findEmailActivity(subject, fromEmail, contactId);
    if (activityId) {
      await bitrix.bindActivityToItem(activityId, 1034, ticketId);
      log.info(`[1.1] Email activity ${activityId} vinculado al ticket ${ticketId}`);
    } else {
      log.info(`[1.1] No se encontró actividad email para vincular | subject=${pyRepr(subject)}`);
    }
  } catch (exc) {
    log.warn(`[1.1] No se pudo vincular actividad email: ${excLine(exc)}`);
  }
}

async function withContact(args, gpt, fromEmail, emailTo, subject, adjuntos, contact, stageId, body) {
  const contactId = contact.ID;
  const nombreBx = d(contact, 'NAME', d(gpt, 'nombre', ''));
  const apellidoBx = d(contact, 'LAST_NAME', d(gpt, 'apellido', ''));
  const assignedBy = contact.ASSIGNED_BY_ID || ASSIGNED_BY_ID;
  const categoria = d(args, 'categoria_correo', '');

  const itemResp = await bitrix.createCrmItem(1034, {
    title: `CGI - Respuesta automática: ${categoria}`,
    stageId,
    contactId,
    sourceId: 'EMAIL',
    assignedById: assignedBy,
  });
  const ticketId = s(d(d(d(itemResp, 'result', {}), 'item', {}), 'id', ''));

  if (ticketId) {
    await bitrix.createTask({
      title: `CGI - Respuesta automática: ${categoria}`,
      responsibleId: assignedBy,
      entityTypeId: 1034,
      entityId: ticketId,
      description: buildTimelineComment(fromEmail, subject, adjuntos, gpt, nombreBx, apellidoBx, body),
    });
    spawn(linkLeadEnBackground(contactId, ticketId));
  }

  const atRecord = await airtable.createRecord(config.AT_TBL_DATOS_EXTRAIDOS, datosExtraidosFields(args, gpt, ticketId, fromEmail, emailTo, subject));
  const atId = d(atRecord, 'id', '');

  if (ticketId) {
    await bitrix.addTimelineComment('dynamic_1034', ticketId,
      buildTimelineComment(fromEmail, subject, adjuntos, gpt, nombreBx, apellidoBx, body),
      adjuntos && adjuntos.length ? attachmentsToBitrixFiles(adjuntos) : null);
    await vincularActividad(subject, fromEmail, contactId, ticketId);
  }

  log.info(`[1.1] Item 1034 (contacto existente) | ticket_id=${ticketId} | at=${atId}`);
  return {
    nombre: nombreBx, apellido: apellidoBx, email: fromEmail,
    dni: d(gpt, 'dni', ''), n_modulo: d(gpt, 'n_modulo', ''),
    n_contrato: d(gpt, 'n_contrato', ''), telefono: d(gpt, 'telefono', ''),
    ticket_id: ticketId, centro: d(gpt, 'centro', ''),
    datos_extraidos_id: atId, Cliente: true,
  };
}

async function withoutContact(args, gpt, fromEmail, emailTo, subject, adjuntos, stageId, body) {
  const categoria = d(args, 'categoria_correo', '');
  const contactResp = await bitrix.createContact({
    NAME: d(gpt, 'nombre', ''),
    LAST_NAME: d(gpt, 'apellido', ''),
    EMAIL: [{ VALUE: fromEmail, TYPE_ID: 'EMAIL', VALUE_TYPE: 'WORK' }],
    PHONE: [{ VALUE: d(gpt, 'telefono', ''), TYPE_ID: 'PHONE', VALUE_TYPE: 'WORK' }],
    TYPE_ID: 'CLIENT',
    SECOND_NAME: ' ',
    UF_CRM_6FB0A682: '122',
    UF_CRM_FD1274F7: '168',
    UF_CRM_1593078333: '31516',
  });
  const contactId = s(d(contactResp, 'result', ''));

  const itemResp = await bitrix.createCrmItem(1034, {
    title: `CGI - Respuesta automática: ${categoria}`,
    stageId,
    contactId,
    sourceId: 'EMAIL',
    assignedById: ASSIGNED_BY_ID,
  });
  const ticketId = s(d(d(d(itemResp, 'result', {}), 'item', {}), 'id', ''));

  if (ticketId) {
    await bitrix.createTask({
      title: `CGI - Respuesta automática: ${categoria}`,
      responsibleId: ASSIGNED_BY_ID,
      entityTypeId: 1034,
      entityId: ticketId,
      description: buildTimelineComment(fromEmail, subject, adjuntos, gpt, d(gpt, 'nombre', ''), d(gpt, 'apellido', ''), body),
    });
    spawn(linkLeadEnBackground(contactId, ticketId));
  }

  const atRecord = await airtable.createRecord(config.AT_TBL_DATOS_EXTRAIDOS, datosExtraidosFields(args, gpt, ticketId, fromEmail, emailTo, subject));
  const atId = d(atRecord, 'id', '');

  if (ticketId) {
    await bitrix.addTimelineComment('dynamic_1034', ticketId,
      buildTimelineComment(fromEmail, subject, adjuntos, gpt, d(gpt, 'nombre', ''), d(gpt, 'apellido', ''), body));
    // contact_id recién creado — Bitrix no lo tenía al llegar el email
    await vincularActividad(subject, fromEmail, null, ticketId);
  }

  log.info(`[1.1] Item 1034 (contacto nuevo) | ticket_id=${ticketId} | at=${atId}`);
  return {
    nombre: d(gpt, 'nombre', ''), apellido: d(gpt, 'apellido', ''),
    email: fromEmail, dni: d(gpt, 'dni', ''),
    n_modulo: d(gpt, 'n_modulo', ''), n_contrato: d(gpt, 'n_contrato', ''),
    telefono: d(gpt, 'telefono', ''), ticket_id: ticketId,
    centro: d(gpt, 'centro', ''), datos_extraidos_id: atId, Cliente: false,
  };
}

async function handleFranquicia(args, fromEmail, emailTo, subject, body) {
  const gpt = await openai.extractStructuredData(`${fromEmail} ${body}`, PROMPT_FRANQUICIA, PARAMS_FRANQUICIA);
  log.info(`[1.1] Franquicia GPT: nombre=${pyStr(d(gpt, 'nombre', null))} | localidad=${pyStr(d(gpt, 'localidad', null))}`);

  const contactResp = await bitrix.createContact({
    NAME: d(gpt, 'nombre', ''),
    EMAIL: [{ VALUE: fromEmail, TYPE_ID: 'EMAIL', VALUE_TYPE: 'WORK' }],
    TYPE_ID: 'OTHER',
    SECOND_NAME: ' ',
    UF_CRM_6FB0A682: '122',
    UF_CRM_FD1274F7: '168',
    UF_CRM_1593078333: '31516',
  });
  const contactId = s(d(contactResp, 'result', ''));

  const itemResp = await bitrix.createCrmItem(169, {
    title: 'E-mail de Franquicia Gestionada',
    stageId: 'DT169_102:NEW',
    contactId,
    ufCrm48_1705404278211: d(gpt, 'codigo_postal', ''),
    ufCrm48_1705404430929: d(gpt, 'interes', ''),
    ufCrm48_1705404216437: d(gpt, 'direccion_inmueble', ''),
    ufCrm48_1705404240183: d(gpt, 'localidad', ''),
    ufCrm48_1705404499208: d(gpt, 'numero_plantas', ''),
  });
  const itemId = d(d(d(itemResp, 'result', {}), 'item', {}), 'id', '');
  const ticketId = `169_${pyStr(itemId)}`;

  const atRecord = await airtable.createRecord(config.AT_TBL_DATOS_EXTRAIDOS, datosExtraidosFields(args, gpt, ticketId, fromEmail, emailTo, subject));
  const atId = d(atRecord, 'id', '');

  log.info(`[1.1] Franquicia creada | item=${pyStr(itemId)} | at=${atId}`);
  return {
    nombre: d(gpt, 'nombre', ''), apellido: '',
    email: fromEmail, ticket_id: ticketId,
    centro: d(gpt, 'centro_operativo', ''),
    datos_extraidos_id: atId, Cliente: true,
  };
}

async function run(args) {
  const messageId = args.message_id;
  const categoria = d(args, 'categoria_correo', '');
  const tipo = d(args, 'tipo_correo', '');

  // A) No es accion
  if (tipo !== 'accion') {
    log.info(`[1.1] tipo=${pyRepr(tipo)} — no es accion, se omite extracción`);
    return { status: 'ok' };
  }

  const email = await gmail.getEmail(messageId);
  const adjuntos = await gmail.getAttachments(messageId);
  const fromEmail = d(email, 'fromEmail', '');
  const toList = d(email, 'to', []);
  const emailTo = toList.length ? d(toList[0], 'email', '') : '';
  const subject = d(email, 'subject', '');
  const body = email.fullTextBody || email.htmlBody || '';
  const hasAttach = adjuntos.length > 0;

  log.info(`[1.1] from=${fromEmail} | categoria=${categoria} | adjuntos=${pyBool(hasAttach)}`);

  // B) Franquicia
  if (categoria.toLowerCase() === 'franquicia') return handleFranquicia(args, fromEmail, emailTo, subject, body);

  // C) accion normal: centros para el prompt
  const centrosRecords = await airtable.searchRecords(config.AT_TBL_CENTROS, '', { maxRecords: 20 });
  const centrosList = centrosRecords.filter((r) => r.fields && Object.keys(r.fields).length).map((r) => d(r.fields, 'Centro', ''));
  const centrosDesc = centrosList.filter((c) => c).join(', ') || 'No indica';

  const params = PARAMS_EXTRACCION.map((p) => ({ ...p }));
  params[params.length - 1].description = `Centro donde el cliente tiene su módulo. Uno de: ${centrosDesc}`;
  // (en el original el cambio de descripción se aplica al último parámetro, "prioridad")

  const gpt = await openai.extractStructuredData(
    `${fromEmail} ${body}`,
    `${PROMPT_EXTRACCION}\nCentros disponibles: ${centrosDesc}`,
    params,
  );
  log.info(`[1.1] GPT: nombre=${pyStr(d(gpt, 'nombre', null))} | centro=${pyStr(d(gpt, 'centro', null))} | prioridad=${pyStr(d(gpt, 'prioridad', null))}`);

  const stageId = Object.prototype.hasOwnProperty.call(PRIORIDAD_STAGE, s(d(gpt, 'prioridad', null) || '').toLowerCase())
    ? PRIORIDAD_STAGE[s(d(gpt, 'prioridad', null) || '').toLowerCase()] : 'DT1034_120:NEW';

  // Buscar contacto Bitrix
  const bitrixContacts = await bitrix.searchContactsByEmail(fromEmail);
  if (bitrixContacts.length > 0) return withContact(args, gpt, fromEmail, emailTo, subject, adjuntos, bitrixContacts[0], stageId, body);
  return withoutContact(args, gpt, fromEmail, emailTo, subject, adjuntos, stageId, body);
}

module.exports = { run, cleanBody, attachmentsToBitrixFiles, buildTimelineComment };

'use strict';
/*
 * Escenario 1: pipeline principal (port de handlers/clasificacion.py).
 *
 * Ciclo por cada correo nuevo del buzón cgi@tutrastero.com:
 *   1. blacklist → lo marca como procesado y sale         1b/1c. reenvíos especiales (trasterone, idealista)
 *   2. busca registro en "Datos extraídos" por thread_id (+ detección de hilo roto)
 *   3-4. GPT: bot_humano, categoría y tipo                 5. crea el registro en "Clasificación"
 *   6. etiqueta CGI-Procesado                              7. hilo nuevo: 1.1 → 1.0 → 1.5 → routing de área
 *   8. hilo existente: 1.5 con los datos guardados → 1.2   y, en segundo plano, la evaluación de calidad
 *
 * Las tareas "en segundo plano" de Python (asyncio.create_task) se anotan con spawn(): el proceso las
 * espera antes de terminar (poll.js).
 */
const config = require('../lib/config');
const log = require('../lib/log');
const store = require('../lib/store');
const gmail = require('../lib/gmail');
const airtable = require('../lib/airtable');
const bitrix = require('../lib/bitrix');
const openai = require('../lib/openai');
const telegram = require('../lib/telegram');
const templates = require('../lib/emailTemplates');
const { pyRepr, pyStr } = require('../lib/pyfmt');
const { spawn, excName, head } = require('../lib/util');
const correoClasif = require('./correoClasif');
const extraccion1er = require('./extraccion1er');
const extraccionCadena = require('./extraccionCadena');
const botHumano = require('./botHumano');
const respuestaGeneral = require('./respuestaGeneral');

const BCC = ['iacgi@tutrastero.com', 'sistemas@tutrastero.com'];

const AREA_GENERAL_CATS = new Set([
  'agendar_visita', 'reservar', 'presupuesto', 'autorizar_terceros',
  'incidencia', 'actualizar_datos', 'inventario', 'valoración',
  'cambio_titular_modulo',
]);
const AREA_CLIENTE_CATS = new Set([
  'mis_documentos', 'documentos_generales', 'claves_acceso',
  'pagar_facturas', 'ver_facturas', 'renueve_promocion', 'aviso_salida',
]);
const OTROS_SERVICIOS_CATS = new Set([
  'mudanza', 'materiales_embalaje', 'otros', 'resena_google',
  'moroso', 'desestima_oferta', 'foto_salida',
  'modificar_visita', 'cancelar_visita',
]);

const d = (o, k, def) => (o && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : def);
const fieldsOf = (records) => records.map((r) => r.fields);

function isBlacklisted(fromEmail) {
  const addr = fromEmail.toLowerCase();
  return config.EMAIL_BLACKLIST_CONTAINS.some((pattern) => addr.includes(pattern));
}

function persist(entry) {
  try { store.upsertSummary(entry); } catch (exc) { log.warn(`[persist] No se pudo guardar summaries: ${exc.message}`); }
}

function summaryBase(email, fromEmail, subject, extra) {
  return {
    time: log.dmyHms(),
    from_email: fromEmail,
    from_name: d(email, 'fromName', ''),
    subject,
    ...extra,
  };
}

async function processEmail(msgStub) {
  log.flow.logs.length = 0;
  log.flow.capturing = true;
  try {
    await processEmailInner(msgStub);
  } finally {
    log.flow.capturing = false;
  }
}

function forwardHeader(email, fromEmail, subject, type) {
  return type === 'html'
    ? "<p style='font-family:arial;font-size:13px;color:#555'>"
      + `<b>De:</b> ${d(email, 'fromName', '')} &lt;${fromEmail}&gt;<br>`
      + `<b>Asunto:</b> ${subject}`
      + '</p><hr>'
    : `De: ${fromEmail}\nAsunto: ${subject}\n\n`;
}

async function processEmailInner(msgStub) {
  const messageId = msgStub.id;
  const threadId = msgStub.threadId;

  const email = await gmail.getEmail(messageId);
  const fromEmail = d(email, 'fromEmail', '');
  const subject = d(email, 'subject', '');
  const body = email.fullTextBody || email.htmlBody || subject;

  // 1. Blacklist
  if (isBlacklisted(fromEmail)) {
    log.info(`[1] Ignorado (blacklist) | from=${fromEmail}`);
    await gmail.markProcessed(messageId);
    persist({
      _id: messageId,
      ...summaryBase(email, fromEmail, subject, {
        hilo: 'nuevo', categoria: '—', tipo: '—', bot_humano: '—', ticket_id: '—', nombre: '—',
        resultado: 'Ignorado (blacklist)', error: false, logs: [...log.flow.logs],
      }),
    });
    return;
  }

  // 1b. Reenvío especial: soporte@trasterone.com → Jaison (sale del pipeline)
  if (fromEmail.toLowerCase() === 'soporte@trasterone.com') {
    const fwdBody = email.htmlBody || email.fullTextBody || subject;
    const fwdBodyType = email.htmlBody ? 'html' : 'plain';
    const header = forwardHeader(email, fromEmail, subject, fwdBodyType);
    await gmail.sendEmail({
      to: ['jaison.veliz@tutrastero.com'],
      subject: `Fwd: [${fromEmail}] ${subject}`,
      body: header + fwdBody,
      bodyType: fwdBodyType,
    });
    await gmail.markProcessed(messageId);
    log.info(`[1] Reenviado a Jaison (trasterone) | from=${fromEmail}`);
    persist({
      _id: messageId,
      ...summaryBase(email, fromEmail, subject, {
        hilo: 'nuevo', categoria: '—', tipo: '—', bot_humano: '—', ticket_id: '—', nombre: '—',
        resultado: 'Reenviado a Jaison (trasterone)', error: false, logs: [...log.flow.logs],
      }),
    });
    return;
  }

  // 1c. Reenvío especial: @idealista.com → Jaison + Fanny (nuevos mensajes) o Carlos
  const isIdealista = fromEmail.toLowerCase().includes('@idealista.com');
  if (isIdealista) {
    const fwdBody = email.htmlBody || email.fullTextBody || subject;
    const fwdBodyType = email.htmlBody ? 'html' : 'plain';
    const header = forwardHeader(email, fromEmail, subject, fwdBodyType);
    const IDEALISTA_MSG = 'tienes nuevos mensajes que esperan tu respuesta';
    if (`${subject} ${body}`.toLowerCase().includes(IDEALISTA_MSG)) {
      await gmail.sendEmail({
        to: ['jaison.veliz@tutrastero.com', 'fanny.trejo@tutrastero.com'],
        subject: `Fwd: [${fromEmail}] ${subject}`,
        body: header + fwdBody,
        bodyType: fwdBodyType,
      });
      log.info(`[1] Reenviado a Jaison+Fanny (idealista nuevos mensajes) | from=${fromEmail}`);
    } else {
      await gmail.sendEmail({
        to: ['carlos.gutierrez@tutrastero.com'],
        subject: `Fwd: [${fromEmail}] ${subject}`,
        body: header + fwdBody,
        bodyType: fwdBodyType,
      });
      log.info(`[1] Reenviado a Carlos (idealista) | from=${fromEmail}`);
    }
  }

  log.info(`[1] Procesando | from=${fromEmail} | subject=${pyRepr(subject)}`);

  // 2. Buscar registro existente en Datos extraídos
  const EXISTING_FIELDS = ['thread_id', 'nombre', 'lead_id', 'categoria_api', 'tipo'];
  let existing = await airtable.searchRecords(
    config.AT_TBL_DATOS_EXTRAIDOS, `{thread_id}="${threadId}"`, { maxRecords: 2, fields: EXISTING_FIELDS },
  );
  let isNewThread = existing.length === 0;
  let existingFields = existing.length ? existing[0].fields : {};

  // 2b. Fallback — hilo roto (el cliente reescribe el asunto y Gmail cambia el thread_id)
  if (isNewThread && fromEmail) {
    let candidatos = await airtable.searchRecords(
      config.AT_TBL_DATOS_EXTRAIDOS, `AND({from_email}="${fromEmail}", {tipo}="accion")`, { maxRecords: 20, fields: EXISTING_FIELDS },
    );
    const limite = Date.now() - config.HILO_ROTO_VENTANA_HORAS * 3600 * 1000;
    candidatos = candidatos.filter((r) => d(r.fields, 'lead_id', null) && Date.parse(r.createdTime) >= limite);
    if (candidatos.length) {
      candidatos.sort((a, b) => (a.createdTime < b.createdTime ? 1 : a.createdTime > b.createdTime ? -1 : 0));
      const match = candidatos[0];
      // Re-apunta el registro existente al thread_id nuevo para que 1.2 también lo encuentre.
      await airtable.updateRecord(config.AT_TBL_DATOS_EXTRAIDOS, match.id, { thread_id: threadId });
      existing = [match];
      existingFields = match.fields;
      isNewThread = false;
      log.info(
        `[1] Hilo roto detectado | from=${fromEmail} → reutiliza ticket_id=`
        + `${pyStr(d(existingFields, 'lead_id', null))} (asunto cambiado, thread_id original ${pyRepr(d(match.fields, 'thread_id', null))})`,
      );
    }
  }

  // 3 & 4. Clasificación: fija para @idealista.com, GPT para el resto
  let examplesBh; let examplesClasif; let examplesTipo; let definitions;
  let botHumanoResult; let categoria; let categoriaApi; let tipo;
  if (isIdealista) {
    examplesBh = []; examplesClasif = []; examplesTipo = []; definitions = [];
    botHumanoResult = 'humano';
    categoria = 'Otros';
    categoriaApi = 'otros';
    tipo = 'informacion';
    log.info('[1] Idealista → clasificación fija: otros / informacion / humano');
  } else {
    examplesBh = fieldsOf(await airtable.searchRecords(
      config.AT_TBL_EJEMPLOS_BOT_HUMANO, '', { maxRecords: 50, fields: ['Fragmento de Correo', 'Bot o Humano'] },
    ));
    botHumanoResult = await openai.classifyBotHumano(body, examplesBh);
    log.info(`[1] bot_humano=${botHumanoResult}`);

    definitions = fieldsOf(await airtable.searchRecords(
      config.AT_TBL_DEFINICIONES, '', { maxRecords: 50, fields: ['Categoria', 'Descripcion', 'Enlace', 'categoria_api'] },
    ));
    examplesClasif = fieldsOf(await airtable.searchRecords(
      config.AT_TBL_EJEMPLOS_CLASIF, '', { maxRecords: 50, fields: ['Ejemplos', 'Categoria Asignada'] },
    ));
    const catResult = await openai.classifyCategoria(subject, body, definitions, examplesClasif);
    categoria = d(catResult, 'categoria', '');
    categoriaApi = d(catResult, 'categoria_api', '');
    log.info(`[1] categoria=${pyStr(categoria)} | categoria_api=${pyStr(categoriaApi)}`);

    examplesTipo = fieldsOf(await airtable.searchRecords(
      config.AT_TBL_EJEMPLOS_TIPO, '', { maxRecords: 50, fields: ['Fragmento de Correo', 'Tipo de correo'] },
    ));
    tipo = await openai.classifyTipo(subject, body, fromEmail, categoria, examplesClasif, examplesTipo);
    log.info(`[1] tipo=${pyStr(tipo)}`);
  }

  // 5. Crear registro en Clasificación
  const clasifRecord = await airtable.createRecord(config.AT_TBL_CLASIFICACION, {
    fldX2vzDBKwrXmiGQ: categoria,
    fldjXk8GniT6hO6oa: tipo,
    fldpuawV9XMHjYpSp: threadId,
    fldquQJeU5QJmNfBa: botHumanoResult,
    flduN9b2wr5cVZrhj: subject,
  });
  const clasifRecordId = d(clasifRecord, 'id', '');
  log.info(`[1] Clasificación creada | record=${clasifRecordId}`);

  // 6. Marcar como procesado (CGI-Procesado)
  await gmail.markProcessed(messageId);

  const argsBase = {
    message_id: messageId,
    thread_id: threadId,
    categoria_correo: categoria,
    categoria_correo_api: categoriaApi,
    tipo_correo: tipo,
    bot_humano: botHumanoResult,
    row: clasifRecordId,
    subject,
  };

  // 7. Secuencia principal: solo si es hilo nuevo
  let extracResult = {};
  let isReq = false;
  let cliente = false;
  if (isNewThread) {
    // 1.1 primero (devuelve ticket_id, nombre, Cliente)
    try {
      extracResult = await extraccion1er.run(argsBase);
      log.info(`[1] 1.1 ok | ${pyRepr(extracResult)}`);
    } catch (exc) {
      log.error(`[1] Error en 1.1: ${exc.message}`, exc);
      await telegram.sendAlert(
        '⚠️ *Email CGI* — error en `extraccion_1er`\n'
        + `📧 \`${fromEmail}\`\n`
        + `❌ \`${excName(exc)}: ${head(String(exc.message), 200)}\``,
      );
    }

    const ticketId = d(extracResult, 'ticket_id', '');
    const nombre = d(extracResult, 'nombre', '');
    cliente = d(extracResult, 'Cliente', false);

    // 1.0 con ticket_id de 1.1
    try {
      const r10 = await correoClasif.run({ ...argsBase, ticket_id: ticketId });
      log.info(`[1] 1.0 ok | ${pyRepr(r10)}`);
    } catch (exc) {
      log.error(`[1] Error en 1.0: ${exc.message}`, exc);
    }

    // 1.5 si (tipo==accion AND categoria!=Franquicia) OR cliente==True
    isReq = tipo === 'accion' && !(categoriaApi || categoria).toLowerCase().includes('franquicia');
    if (isReq || cliente) {
      try {
        const r15 = await botHumano.run({
          ...argsBase,
          ticket_id: ticketId,
          nombre,
          es_respuesta: false, // item recién creado en 1.1 — ya tiene tarea
        });
        log.info(`[1] 1.5 ok | ${pyRepr(r15)}`);
      } catch (exc) {
        log.error(`[1] Error en 1.5: ${exc.message}`, exc);
      }
    }

    // Routing de área: solo si bot y pasa el mismo gate que 1.5
    if (botHumanoResult === 'bot' && (isReq || cliente)) {
      if (AREA_GENERAL_CATS.has(categoria) || AREA_GENERAL_CATS.has(categoriaApi)) {
        try {
          const r14 = await respuestaGeneral.run({
            ...argsBase,
            ticket_id: ticketId,
            nombre,
            apellido: d(extracResult, 'apellido', ''),
            telefono: d(extracResult, 'telefono', ''),
          });
          log.info(`[1] 1.4 ok | ${pyRepr(r14)}`);
        } catch (exc) {
          log.error(`[1] Error en 1.4: ${exc.message}`, exc);
        }
      } else if (AREA_CLIENTE_CATS.has(categoria) || AREA_CLIENTE_CATS.has(categoriaApi)) {
        try {
          await sendAreaClienteEmail({ messageId, nombre, ticketId, clasifId: clasifRecordId, categoria, threadId });
          log.info(`[1] area_cliente email enviado | categoria=${categoria}`);
        } catch (exc) {
          log.error(`[1] Error en area_cliente email: ${exc.message}`, exc);
        }
      }
    }

    // otros_servicios: mismo gate que area_general/area_cliente
    if (botHumanoResult === 'bot' && (isReq || cliente)
        && (OTROS_SERVICIOS_CATS.has(categoria) || OTROS_SERVICIOS_CATS.has(categoriaApi))) {
      try {
        await sendOtrosServiciosEmail({
          categoria,
          categoriaApi,
          fromEmail,
          subject,
          nombre,
          ticketId,
          clasifId: clasifRecordId,
          apellido: d(extracResult, 'apellido', ''),
          telefono: d(extracResult, 'telefono', ''),
          threadId,
        });
        log.info(`[1] otros_servicios ok | categoria=${categoria}`);
      } catch (exc) {
        log.error(`[1] Error en otros_servicios: ${exc.message}`, exc);
      }
    }
  }

  // 8. Secuencia cadena: si hay registro existente en Datos extraídos
  if (existing.length) {
    const exNombre = d(existingFields, 'nombre', '');
    const exTicketId = d(existingFields, 'lead_id', ''); // el campo de Airtable sigue llamándose lead_id
    const exCategoria = d(existingFields, 'categoria_api', '');
    const exTipo = d(existingFields, 'tipo', '');

    // 1.5 con datos del registro existente (módulo 89)
    try {
      const r89 = await botHumano.run({
        message_id: messageId,
        thread_id: threadId,
        nombre: exNombre,
        ticket_id: exTicketId,
        categoria_correo: exCategoria,
        bot_humano: botHumanoResult,
        subject,
        row: clasifRecordId,
        es_respuesta: true, // cliente responde a un ticket ya existente
      });
      log.info(`[1] 1.5 (cadena) ok | ${pyRepr(r89)}`);
    } catch (exc) {
      log.error(`[1] Error en 1.5 (cadena): ${exc.message}`, exc);
    }

    // 1.2 si bot_humano != "bot" AND tipo_existente == "accion" (módulo 90)
    if (botHumanoResult !== 'bot' && exTipo === 'accion') {
      try {
        const r90 = await extraccionCadena.run({
          message_id: messageId,
          thread_id: threadId,
          categoria_correo: exCategoria,
          categoria_correo_api: exCategoria,
          tipo_correo: exTipo,
          bot_humano: botHumanoResult,
        });
        log.info(`[1] 1.2 ok | ${pyRepr(r90)}`);
      } catch (exc) {
        log.error(`[1] Error en 1.2: ${exc.message}`, exc);
      }
    }

    // Follow-up: reevaluar efectividad del registro bot anterior en este thread
    spawn(checkFollowUp(threadId, body, clasifRecordId));
  }

  // ── Summary ────────────────────────────────────────────────────────────────
  const nombreSum = isNewThread ? d(extracResult, 'nombre', '') : d(existingFields, 'nombre', '');
  const ticketIdSum = isNewThread ? d(extracResult, 'ticket_id', '') : d(existingFields, 'lead_id', '');

  const sentToClient = botHumanoResult === 'bot' && (isReq || cliente);
  let resultado;
  if (botHumanoResult === 'humano') resultado = 'Ticket enviado al cliente + lead → HUMANO';
  else if (isNewThread && sentToClient) resultado = 'Respuesta automática CTA enviada';
  else if (!isNewThread) resultado = 'Cadena: clasificado + 1.5/1.2';
  else resultado = 'Clasificado + correo clasificación enviado';

  const summaryEntry = {
    _id: messageId,
    ...summaryBase(email, fromEmail, subject, {
      hilo: isNewThread ? 'nuevo' : 'cadena',
      categoria,
      tipo,
      bot_humano: botHumanoResult,
      ticket_id: ticketIdSum,
      nombre: nombreSum,
      resultado,
      error: false,
      logs: [...log.flow.logs],
      eval_clasif: '—',
      razon_eval_clasif: '—',
      eval_tipo: '—',
      razon_eval_tipo: '—',
      eval_bot_humano: '—',
      razon_eval_bot_humano: '—',
      efectividad: '—',
    }),
  };
  persist(summaryEntry);

  // ── Evaluación pipeline (background) ───────────────────────────────────────
  const plantillaEnviada = getPlantillaEnviada(categoria, botHumanoResult, isReq, cliente);
  spawn(evaluarPipeline({
    clasifId: clasifRecordId,
    emailBody: body,
    subject,
    tipo,
    botHumano: botHumanoResult,
    categoria,
    plantillaEnviada,
    isReq,
    examplesTipo,
    examplesBh,
    definitions,
    examplesClasif,
    summaryEntry,
  }));
}

async function sendAreaClienteEmail({ messageId, nombre, ticketId, clasifId, categoria, threadId = '' }) {
  const email = await gmail.getEmail(messageId);
  const fromEmail = d(email, 'fromEmail', '');
  const subj = d(email, 'subject', '');

  let body;
  let timelineMsg;
  if (categoria === 'aviso_salida') {
    body = await templates.avisoSalidaSofiaEmail(nombre, fromEmail);
    timelineMsg = 'Respuesta automática EXITOSA.\n'
      + `A la solicitud de ${categoria} se derivó al cliente al chat Sofía.`;
  } else {
    body = await templates.areaClienteEmail(nombre);
    timelineMsg = 'Respuesta automática EXITOSA.\n'
      + `A la solicitud de ${categoria} se generó la siguiente RESPUESTA AUTOMÁTICA: `
      + `Enlace a ${categoria} de la web Tu Trastero.`;
  }

  await gmail.sendEmail({ to: [fromEmail], subject: subj, body, bodyType: 'html', bcc: BCC, threadId });

  if (ticketId) {
    await bitrix.updateCrmItem(1034, ticketId, {
      assignedById: '6358',
      title: `CGI - Respuesta EXITOSA: ${categoria}`,
      stageId: 'DT1034_120:SUCCESS',
    });
    await bitrix.addTimelineComment('dynamic_1034', ticketId, timelineMsg);
  }

  if (clasifId) {
    await airtable.updateRecord(config.AT_TBL_CLASIFICACION, clasifId, {
      fldgj898WCeUM3QqV: 'Enlace a web',
      fldquQJeU5QJmNfBa: 'bot',
    });
  }
}

const marcarBot = (clasifId) => airtable.updateRecord(config.AT_TBL_CLASIFICACION, clasifId, {
  fldgj898WCeUM3QqV: 'Enlace a web',
  fldquQJeU5QJmNfBa: 'bot',
});
const marcarHumano = (clasifId) => airtable.updateRecord(config.AT_TBL_CLASIFICACION, clasifId, {
  fldXQvHFuiY9ebvYa: 'Se deriva con gestor',
  fldquQJeU5QJmNfBa: 'humano',
});

async function sendOtrosServiciosEmail({
  categoria, categoriaApi, fromEmail, subject, nombre, ticketId, clasifId, apellido = '', telefono = '', threadId = '',
}) {
  const cat = categoria.toLowerCase();
  const capi = categoriaApi.toLowerCase();
  const datosCliente = `Nombre: ${nombre}\n Apellido: ${apellido}\n Teléfono: ${telefono}\n Email: ${fromEmail}`;
  const send = (subj, body) => gmail.sendEmail({ to: [fromEmail], subject: subj, body, bodyType: 'html', bcc: BCC, threadId });

  if (cat.includes('mudanza') || capi === 'mudanza') {
    await send(subject, await templates.mudanzaSofiaEmail(nombre, fromEmail));
    if (ticketId) {
      await bitrix.updateCrmItem(1034, ticketId, { assignedById: '6358', title: 'CGI - Respuesta EXITOSA: Mudanza', stageId: 'DT1034_120:SUCCESS' });
      await bitrix.addTimelineComment('dynamic_1034', ticketId,
        `Respuesta automática EXITOSA.\nA la solicitud de ${categoria} se derivó al cliente al chat Sofía.`);
    }
    if (clasifId) await marcarBot(clasifId);
  } else if (cat.includes('materiales') || capi === 'tu_caja') {
    await send(subject, await templates.materialesSofiaEmail(nombre, fromEmail));
    if (ticketId) {
      await bitrix.updateCrmItem(1034, ticketId, { assignedById: '6358', title: 'CGI - Respuesta EXITOSA: Tu Caja', stageId: 'DT1034_120:SUCCESS' });
      await bitrix.addTimelineComment('dynamic_1034', ticketId,
        `CGI - Respuesta EXITOSA: Tu Caja.\nA la solicitud de ${categoria} se derivó al cliente al chat Sofía.`);
    }
    if (clasifId) await marcarBot(clasifId);
  } else if (cat === 'otros' || capi === 'otros') {
    await send(subject, await templates.otrosSofiaEmail(nombre, fromEmail));
    if (ticketId) {
      await bitrix.updateCrmItem(1034, ticketId, { assignedById: '6358', title: 'CGI - Respuesta EXITOSA: Otros', stageId: 'DT1034_120:SUCCESS' });
      await bitrix.addTimelineComment('dynamic_1034', ticketId,
        `Respuesta automática EXITOSA.\nA la solicitud de ${categoria} se derivó al cliente al chat Sofía.`);
    }
    if (clasifId) await marcarBot(clasifId);
  } else if (cat.includes('reseña') || capi.includes('resena') || cat.includes('google')) {
    const ticketSubj = `Reseña recibida - Número de Ticket #${pyStr(ticketId)}`;
    const contacts = await bitrix.searchContactsByEmail(fromEmail);
    const contactFound = contacts.length > 0;
    await send(ticketSubj, await templates.resenaTicketEmail(nombre, ticketId));
    if (ticketId) {
      if (contactFound) {
        await bitrix.addTimelineComment('dynamic_1034', ticketId, 'Comunicarse con cliente.\n\nDejó una reseña en google.');
      } else {
        await bitrix.addTimelineComment('dynamic_1034', ticketId,
          'Comunicarse con cliente.\n\nDejó una reseña en google.\n'
          + 'El email del usuario no está en bitrix.\n'
          + `Nombre: ${nombre}\n Apellido: ${apellido}\n Teléfono: ${telefono}\n Email: ${fromEmail}`);
      }
    }
    if (clasifId) await marcarHumano(clasifId);
  } else if (cat.includes('moroso') || capi === 'moroso') {
    await send('Aviso importante sobre el estado de su servicio', await templates.morosoEmail(nombre));
    if (ticketId) {
      await bitrix.updateCrmItem(1034, ticketId, { stageId: 'DT1034_120:CLIENT', assignedById: '43712' });
      await bitrix.addTimelineComment('dynamic_1034', ticketId,
        `Se indicó al CLIENTE que el acceso a su trastero será inhabilitado en caso de impago.\n${datosCliente}`);
    }
    if (clasifId) await marcarBot(clasifId);
  } else if (cat.includes('desestima') || capi.includes('desestima')) {
    await send('Agradecemos su interés y estaremos cuando nos necesite', await templates.desestimaEmail(nombre));
    if (ticketId) {
      await bitrix.updateCrmItem(1034, ticketId, { stageId: 'DT1034_120:PREPARATION' });
      await bitrix.addTimelineComment('dynamic_1034', ticketId,
        `El usuario DESESTIMA la oferta por la contratación de su módulo.\n${datosCliente}`);
    }
    if (clasifId) await marcarBot(clasifId);
  } else if (cat.includes('foto') || capi.includes('foto')) {
    const fotoContacts = await bitrix.searchContactsByEmail(fromEmail);
    const fotoContactFound = fotoContacts.length > 0;
    await send(`Número de Ticket #${pyStr(ticketId)}`, await templates.fotoSalidaTicketEmail(nombre, ticketId));
    if (ticketId) {
      if (fotoContactFound) {
        await bitrix.updateCrmItem(1034, ticketId, { stageId: 'DT1034_120:SUCCESS' });
        await bitrix.addTimelineComment('dynamic_1034', ticketId,
          'Se reenvió al cliente URL para que suba las fotos de estado del trastero.');
      } else {
        await bitrix.updateCrmItem(1034, ticketId, { stageId: 'DT1034_120:CLIENT', assignedById: '20' });
        await bitrix.addTimelineComment('dynamic_1034', ticketId,
          'El usuario quiere subir las fotos del estado del trastero para proceder con la salida '
          + `del trastero, pero su correo no está registrado.\n${datosCliente}`);
      }
    }
    if (clasifId) await marcarHumano(clasifId);
  } else if (cat.includes('modificar_visita') || cat.includes('cancelar_visita')
      || capi === 'modificar_visita' || capi === 'cancelar_visita') {
    await send(subject, await templates.visitaSofiaEmail(nombre, fromEmail, categoria));
    if (ticketId) {
      await bitrix.updateCrmItem(1034, ticketId, { assignedById: '6358', title: `CGI - Respuesta EXITOSA: ${categoria}`, stageId: 'DT1034_120:SUCCESS' });
      await bitrix.addTimelineComment('dynamic_1034', ticketId,
        `Respuesta automática EXITOSA.\nA la solicitud de ${categoria} se derivó al cliente al chat Sofía.`);
    }
    if (clasifId) await marcarBot(clasifId);
  }

  log.info(`[otros] done | categoria=${pyRepr(categoria)} | from=${fromEmail}`);
}

// Nombre de la plantilla enviada según el routing real.
function getPlantillaEnviada(categoria, botHumanoVal, isReq, cliente) {
  if (!(botHumanoVal === 'bot' && (isReq || cliente))) return '';
  const cat = categoria.toLowerCase();
  if (cat === 'aviso_salida') return 'aviso_salida_sofia';
  if (cat.includes('mudanza')) return 'mudanza_sofia';
  if (cat.includes('materiales')) return 'materiales_sofia';
  if (cat === 'otros') return 'otros_sofia';
  if (AREA_GENERAL_CATS.has(categoria)) return 'area_general_cta';
  if (AREA_CLIENTE_CATS.has(categoria)) return 'area_cliente';
  if (cat.includes('reseña') || cat.includes('resena')) return 'ticket_resena';
  if (cat.includes('moroso')) return 'moroso';
  if (cat.includes('desestima')) return 'desestima';
  if (cat.includes('foto')) return 'ticket_foto_salida';
  if (cat.includes('modificar_visita') || cat.includes('cancelar_visita')) return 'visita_sofia';
  return '';
}

// Si existe un registro bot-handled en este thread, reevalúa su efectividad con el follow-up.
async function checkFollowUp(threadId, followUpBody, currentClasifId) {
  try {
    const formula = `AND({thread_id}="${threadId}", {bot_humano}="bot", `
      + 'OR({efectividad}="resuelto", {efectividad}="no_resuelto"))';
    const prevRecords = await airtable.searchRecords(config.AT_TBL_CLASIFICACION, formula, { maxRecords: 1 });
    if (!prevRecords.length) return;
    const prevId = prevRecords[0].id;
    if (prevId === currentClasifId) return;
    const prevFields = d(prevRecords[0], 'fields', {});
    const prevCategoria = d(prevFields, 'categoria_api', '') || d(prevFields, 'fldX2vzDBKwrXmiGQ', '');
    const prevPlantilla = getPlantillaEnviada(prevCategoria, 'bot', true, false);
    const templateContent = templates.getTemplateText(prevPlantilla, prevCategoria);
    const nuevaEfectividad = await openai.evalFollowUp(followUpBody, templateContent, prevCategoria);
    await airtable.updateRecord(config.AT_TBL_CLASIFICACION, prevId, { efectividad: nuevaEfectividad });
    log.info(`[follow-up] thread=${threadId} | prev=${prevId} → ${nuevaEfectividad}`);
  } catch (exc) {
    log.warn(`[follow-up] Error en thread ${threadId}: ${exc.message}`);
  }
}

// Evaluación en cascada (background). Escribe en Airtable y actualiza el monitor.
async function evaluarPipeline({
  clasifId, emailBody, subject, tipo, botHumano: bh, categoria, plantillaEnviada, isReq,
  examplesTipo, examplesBh, definitions, examplesClasif, summaryEntry = null,
}) {
  let evalClasifVal = '—'; let razonEvalClasif = '—';
  let evalTipoVal = '—'; let razonEvalTipo = '—';
  let evalBhVal = '—'; let razonEvalBotHumano = '—';
  let efectividadVal = '—';
  try {
    // Nivel 1: eval_clasif + eval_tipo + eval_bot_humano en paralelo
    if (tipo === 'accion') {
      [[evalClasifVal, razonEvalClasif], [evalBhVal, razonEvalBotHumano], [evalTipoVal, razonEvalTipo]] = await Promise.all([
        openai.evalClasif(emailBody, subject, categoria, definitions, examplesClasif),
        openai.evalBotHumano(emailBody, categoria, bh, examplesBh),
        openai.evalTipo(emailBody, tipo, examplesTipo),
      ]);
      log.info(`[eval] eval_bot_humano=${evalBhVal} | razon=${razonEvalBotHumano}`);
    } else {
      [[evalClasifVal, razonEvalClasif], [evalTipoVal, razonEvalTipo]] = await Promise.all([
        openai.evalClasif(emailBody, subject, categoria, definitions, examplesClasif),
        openai.evalTipo(emailBody, tipo, examplesTipo),
      ]);
    }
    log.info(`[eval] eval_clasif=${evalClasifVal} | eval_tipo=${evalTipoVal}`);

    // Nivel 2: efectividad
    if (tipo !== 'accion') efectividadVal = 'sin_accion';
    else if (bh === 'humano') efectividadVal = 'escalado';
    else if (!isReq) efectividadVal = 'sin_accion';
    else if (plantillaEnviada) {
      const templateContent = templates.getTemplateText(plantillaEnviada, categoria);
      efectividadVal = await openai.evalEfectividad(emailBody, categoria, plantillaEnviada, templateContent);
      log.info(`[eval] efectividad=${efectividadVal}`);
    } else efectividadVal = 'no_resuelto';

    if (clasifId) {
      await airtable.updateRecord(config.AT_TBL_CLASIFICACION, clasifId, {
        eval_clasif: evalClasifVal,
        razon_eval_clasif: razonEvalClasif,
        eval_tipo: evalTipoVal,
        razon_eval_tipo: razonEvalTipo,
        eval_bot_humano: evalBhVal,
        razon_eval_bot_humano: razonEvalBotHumano,
        efectividad: efectividadVal,
      });
      log.info(`[eval] Airtable actualizado | ${evalClasifVal} / ${evalTipoVal} / ${evalBhVal} / ${efectividadVal}`);
    }

    if (summaryEntry) {
      summaryEntry.eval_clasif = evalClasifVal;
      summaryEntry.razon_eval_clasif = razonEvalClasif;
      summaryEntry.eval_tipo = evalTipoVal;
      summaryEntry.razon_eval_tipo = razonEvalTipo;
      summaryEntry.eval_bot_humano = evalBhVal;
      summaryEntry.razon_eval_bot_humano = razonEvalBotHumano;
      summaryEntry.efectividad = efectividadVal;
      persist(summaryEntry);
    }
  } catch (exc) {
    log.warn(`[eval] Error en evaluación pipeline: ${exc.message}`);
  }
}

// Evalúa registros de Clasificación que no tienen eval_clasif.
async function runRetroactiveEval(limit = 50, month = null, year = null) {
  const baseFormula = 'AND({eval_clasif}="", {thread_id}!="")';
  let formula;
  if (month && year) {
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const p2 = (n) => String(n).padStart(2, '0');
    const dateFrom = `${String(year).padStart(4, '0')}-${p2(month)}-01T00:00:00.000Z`;
    const dateTo = `${String(year).padStart(4, '0')}-${p2(month)}-${p2(lastDay)}T23:59:59.000Z`;
    formula = 'AND({eval_clasif}="", {thread_id}!="", '
      + `IS_AFTER(CREATED_TIME(), "${dateFrom}"), `
      + `IS_BEFORE(CREATED_TIME(), "${dateTo}"))`;
  } else {
    formula = baseFormula;
  }

  // 1. Cargar ejemplos una sola vez
  const definitions = fieldsOf(await airtable.searchRecords(
    config.AT_TBL_DEFINICIONES, '', { maxRecords: 50, fields: ['Categoria', 'Descripcion', 'Enlace', 'categoria_api'] }));
  const examplesClasif = fieldsOf(await airtable.searchRecords(
    config.AT_TBL_EJEMPLOS_CLASIF, '', { maxRecords: 50, fields: ['Ejemplos', 'Categoria Asignada'] }));
  const examplesTipo = fieldsOf(await airtable.searchRecords(
    config.AT_TBL_EJEMPLOS_TIPO, '', { maxRecords: 50, fields: ['Fragmento de Correo', 'Tipo de correo'] }));
  const examplesBh = fieldsOf(await airtable.searchRecords(
    config.AT_TBL_EJEMPLOS_BOT_HUMANO, '', { maxRecords: 50, fields: ['Fragmento de Correo', 'Bot o Humano'] }));

  // 2. Buscar registros sin eval_clasif
  const records = await airtable.searchRecords(config.AT_TBL_CLASIFICACION, formula, { maxRecords: limit });

  let processed = 0;
  let skipped = 0;
  for (const rec of records) {
    const recId = rec.id;
    const fields = d(rec, 'fields', {});
    const threadId = d(fields, 'thread_id', '') || d(fields, 'fldpuawV9XMHjYpSp', '');
    const tipo = d(fields, 'tipo', '') || d(fields, 'fldjXk8GniT6hO6oa', '');
    const categoria = d(fields, 'categoria_api', '') || d(fields, 'fldX2vzDBKwrXmiGQ', '');
    const botHumanoV = d(fields, 'bot_humano', '') || 'bot';

    if (!threadId || !tipo) { skipped += 1; continue; }

    // 3. Cuerpo del email desde Gmail
    let subjectR; let emailBody;
    try {
      [subjectR, emailBody] = await gmail.getThreadBody(threadId);
    } catch (exc) {
      log.warn(`[retro-eval] No se pudo obtener thread ${threadId}: ${exc.message}`);
      skipped += 1;
      continue;
    }
    if (!emailBody) { skipped += 1; continue; }

    // 4. Evaluar
    try {
      let evalClasifVal = '—'; let razonEvalClasif = '—';
      let evalTipoVal = '—'; let razonEvalTipo = '—';
      let evalBhVal = '—'; let razonEvalBotHumano = '—';
      let efectividadVal;
      if (tipo === 'accion') {
        [[evalClasifVal, razonEvalClasif], [evalBhVal, razonEvalBotHumano], [evalTipoVal, razonEvalTipo]] = await Promise.all([
          openai.evalClasif(emailBody, subjectR, categoria, definitions, examplesClasif),
          openai.evalBotHumano(emailBody, categoria, botHumanoV, examplesBh),
          openai.evalTipo(emailBody, tipo, examplesTipo),
        ]);
        efectividadVal = botHumanoV === 'humano' ? 'escalado' : 'no_resuelto';
      } else {
        [[evalClasifVal, razonEvalClasif], [evalTipoVal, razonEvalTipo]] = await Promise.all([
          openai.evalClasif(emailBody, subjectR, categoria, definitions, examplesClasif),
          openai.evalTipo(emailBody, tipo, examplesTipo),
        ]);
        efectividadVal = 'sin_accion';
      }

      await airtable.updateRecord(config.AT_TBL_CLASIFICACION, recId, {
        eval_clasif: evalClasifVal,
        razon_eval_clasif: razonEvalClasif,
        eval_tipo: evalTipoVal,
        razon_eval_tipo: razonEvalTipo,
        eval_bot_humano: evalBhVal,
        razon_eval_bot_humano: razonEvalBotHumano,
        efectividad: efectividadVal,
      });
      log.info(`[retro-eval] ${recId} | ${evalClasifVal}/${evalTipoVal}/${evalBhVal}/${efectividadVal}`);
      processed += 1;
    } catch (exc) {
      log.warn(`[retro-eval] Error evaluando ${recId}: ${exc.message}`);
      skipped += 1;
    }
  }

  return { processed, skipped, total: records.length };
}

// Lee los emails nuevos no leídos y los procesa uno a uno. El cerrojo de fichero hace el papel del
// asyncio.Lock del original: si otra ejecución (cron o Pub/Sub) ya está procesando, sale sin hacer nada.
async function processNewEmails() {
  const release = store.acquireLock();
  if (!release) return 'locked';
  try {
    const messages = await gmail.listUnreadEmails();
    if (!messages.length) return 0;

    log.info(`[1] ${messages.length} email(s) nuevos encontrados`);
    for (const msg of messages) {
      try {
        await processEmail(msg);
      } catch (exc) {
        log.error(`[1] Error procesando ${msg.id}: ${exc.message}`, exc);
        await telegram.sendAlert(
          '⚠️ *Email CGI* — error procesando email\n'
          + `🆔 \`${msg.id}\`\n`
          + `❌ \`${excName(exc)}: ${head(String(exc.message), 200)}\``,
        );
      }
    }
    return messages.length;
  } finally {
    release();
  }
}

module.exports = { processNewEmails, runRetroactiveEval, getPlantillaEnviada, isBlacklisted };

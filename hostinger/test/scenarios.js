'use strict';
/*
 * scenarios.js — Escenarios de la prueba de paridad. Cada uno es un buzón con correos sintéticos (como
 * máximo 10: un ciclo de process_new_emails lee 10), más los datos de Airtable y Bitrix24 que hacen falta.
 * El texto de cada correo lleva marcadores que el OpenAI simulado convierte en la clasificación
 * ([[CAT:..]] categoría api, [[CATN:..]] categoría legible, [[TIPO:..]], [[BH:bot|humano]], [[PRIO:..]]).
 */
const CFG = {
  CLASIF: 'tblKSSUdMWhL1n2Sw', DATOS: 'tblFsUGpeqIvAnEVh', DEFS: 'tblcU03Ozh0QzuRGe',
  EX_BH: 'tbl7KdLEUJsSyWVD1', EX_CLASIF: 'tblFs49ab5AFo4x4r', EX_TIPO: 'tblUJTvQ8FWoYxkx5',
};
const hoursAgo = (h) => new Date(Date.now() - h * 3600 * 1000).toISOString();
const PDF = Buffer.from('%PDF-1.4 contenido de prueba ñ').toString('base64url');
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 3, 255]).toString('base64url');

let seq = 0;
const E = (from, subject, text, extra = {}) => {
  seq += 1;
  const n = String(seq).padStart(2, '0');
  return { id: `m${n}`, threadId: `t${n}`, from, to: 'cgi@tutrastero.com', subject, text, ...extra };
};
const ANA = '"Ana López" <ana@cliente.com>';
const LUIS = 'Luis Gómez <luis@otro.com>';
const NEW = 'Pedro Nuevo <pedro@nuevo.org>';
const CONTACT = (email, id = '101') => ({ ID: id, NAME: 'Ana', LAST_NAME: 'López', PHONE: [{ VALUE: '600111222' }], EMAIL: [{ VALUE: email }], ASSIGNED_BY_ID: '7' });

function baseAirtable() {
  return {
    [CFG.DEFS]: [
      { id: 'recD1', createdTime: hoursAgo(900), fields: { Categoria: 'Presupuesto', Descripcion: 'Pide presupuesto', Enlace: 'https://tutrastero.com/presupuesto', categoria_api: 'presupuesto' } },
      { id: 'recD2', createdTime: hoursAgo(900), fields: { Categoria: 'Otros', Descripcion: 'Cualquier otro asunto', Enlace: '', categoria_api: 'otros' } },
    ],
    [CFG.EX_BH]: [{ id: 'recB1', createdTime: hoursAgo(900), fields: { 'Fragmento de Correo': 'Queja formal sobre el servicio', 'Bot o Humano': 'humano' } }],
    [CFG.EX_CLASIF]: [{ id: 'recC1', createdTime: hoursAgo(900), fields: { Ejemplos: 'Necesito un presupuesto', 'Categoria Asignada': 'Presupuesto' } }],
    [CFG.EX_TIPO]: [{ id: 'recT1', createdTime: hoursAgo(900), fields: { 'Fragmento de Correo': 'Gracias por todo', 'Tipo de correo': 'informacion' } }],
    [CFG.CLASIF]: [],
    [CFG.DATOS]: [],
  };
}

function build() {
  seq = 0;
  const S = [];
  const add = (name, emails, extra = {}) => S.push({ name, emails, airtable: baseAirtable(), bitrix: { contacts: {} }, ...extra });

  // 1. Reglas previas: blacklist, reenvíos especiales y correos sin acción
  add('reglas-previas', [
    E('Aviso <noreply@servicio.com>', 'Su factura', 'Texto automático [[CAT:otros]]'),
    E('Soporte <soporte@trasterone.com>', 'Incidencia en Trasterone', 'Cuerpo en texto plano del soporte', { html: '<p>Cuerpo <b>HTML</b> del soporte ñ</p>' }),
    E('Soporte <soporte@trasterone.com>', 'Otra incidencia', 'Solo texto plano del soporte'),
    E('Idealista <notificaciones@idealista.com>', 'Tienes mensajes', 'Hola, tienes nuevos mensajes que esperan tu respuesta en idealista.'),
    E('Idealista <notificaciones@idealista.com>', 'Tu anuncio', 'Resumen semanal de tu anuncio.', { html: '<p>Resumen semanal</p>' }),
    E(LUIS, 'Gracias', 'Muchas gracias por todo, buen servicio. [[CAT:otros]] [[TIPO:informacion]] [[BH:bot]]'),
    E('Boletín <info@newsletter-ofertas.com>', 'Ofertas', 'Oferta de la semana'),
    E(ANA, 'Consulta sin acción', 'Solo quería comentar que todo bien. [[CAT:otros]] [[TIPO:informacion]] [[BH:humano]]'),
  ]);

  // 2. Hilo nuevo, acción, bot: área general y área cliente
  add('area-general-cliente', [
    E(ANA, 'Presupuesto trastero', 'Quiero un presupuesto para un trastero de 5 m2. [[CAT:presupuesto]] [[TIPO:accion]] [[BH:bot]]'),
    E(NEW, 'Quiero reservar', 'Me gustaría reservar un trastero. [[CAT:reservar]] [[TIPO:accion]] [[BH:bot]] [[PRIO:alta]]'),
    E(ANA, 'No encuentro mis claves', 'No tengo las claves de acceso. [[CAT:claves_acceso]] [[TIPO:accion]] [[BH:bot]] [[PRIO:baja]]'),
    E(NEW, 'Aviso de salida', 'Aviso que dejo el trastero. [[CAT:aviso_salida]] [[TIPO:accion]] [[BH:bot]]'),
    E(ANA, 'Pagar factura', 'Quiero pagar la factura pendiente. [[CAT:pagar_facturas]] [[TIPO:accion]] [[BH:bot]]'),
    E(LUIS, 'Agendar visita', 'Quiero visitar el centro. [[CAT:agendar_visita]] [[TIPO:accion]] [[BH:bot]]', { html: '<p>Quiero visitar el centro [[CAT:agendar_visita]] [[TIPO:accion]] [[BH:bot]]</p>' }),
  ], { bitrix: { contacts: { 'ana@cliente.com': CONTACT('ana@cliente.com'), 'luis@otro.com': CONTACT('luis@otro.com', '102') }, leads: { 101: '9001' }, activities: [{ ID: '5001', SUBJECT: 'Presupuesto trastero', COMMUNICATIONS: [{ VALUE: 'ana@cliente.com' }] }] } });

  // 3a. Otros servicios (sin reseña)
  add('otros-servicios-a', [
    E(ANA, 'Quiero una mudanza', 'Necesito servicio de mudanza. [[CAT:mudanza]] [[TIPO:accion]] [[BH:bot]]'),
    E(ANA, 'Cajas', 'Necesito cajas y materiales. [[CAT:tu_caja]] [[CATN:Materiales de embalaje]] [[TIPO:accion]] [[BH:bot]]'),
    E(ANA, 'Cajas 2', 'Materiales de embalaje. [[CAT:materiales_embalaje]] [[TIPO:accion]] [[BH:bot]]'),
    E(ANA, 'Otra cosa', 'Una consulta distinta. [[CAT:otros]] [[TIPO:accion]] [[BH:bot]]'),
    E(ANA, 'Pago pendiente', 'Tengo un recibo pendiente. [[CAT:moroso]] [[TIPO:accion]] [[BH:bot]]'),
    E(NEW, 'Moroso sin contacto', 'Recibo pendiente. [[CAT:moroso]] [[TIPO:accion]] [[BH:bot]]'),
  ], { bitrix: { contacts: { 'ana@cliente.com': CONTACT('ana@cliente.com') } } });

  // 3b. Otros servicios (reseña, desestima, foto salida, visitas)
  add('otros-servicios-b', [
    E(ANA, 'Reseña en Google', 'Dejé una reseña en google. [[CAT:resena_google]] [[TIPO:accion]] [[BH:bot]]'),
    E(NEW, 'Reseña en Google', 'Dejé una reseña en google. [[CAT:resena_google]] [[TIPO:accion]] [[BH:bot]]'),
    E(ANA, 'No me interesa', 'Desestimo la oferta. [[CAT:desestima_oferta]] [[TIPO:accion]] [[BH:bot]]'),
    E(ANA, 'Foto salida', 'Subo las fotos. [[CAT:foto_salida]] [[TIPO:accion]] [[BH:bot]]'),
    E(NEW, 'Foto salida', 'Subo las fotos. [[CAT:foto_salida]] [[TIPO:accion]] [[BH:bot]]'),
    E(ANA, 'Cambiar visita', 'Cambiar la visita. [[CAT:modificar_visita]] [[TIPO:accion]] [[BH:bot]]'),
    E(ANA, 'Cancelar visita', 'Cancelar la visita. [[CAT:cancelar_visita]] [[TIPO:accion]] [[BH:bot]]'),
  ], { bitrix: { contacts: { 'ana@cliente.com': CONTACT('ana@cliente.com') } } });

  // 4. Humano, franquicia, adjuntos
  add('humano-franquicia-adjuntos', [
    E(ANA, 'Queja formal', 'Estoy muy molesto con el servicio. [[CAT:otros]] [[TIPO:accion]] [[BH:humano]] [[PRIO:alta]]'),
    E(NEW, 'Queja sin cuenta', 'Problema serio. [[CAT:incidencia]] [[TIPO:accion]] [[BH:humano]]'),
    E(NEW, 'Tengo un local', 'Tengo un local de 400m y quiero montar trasteros. [[CAT:franquicia]] [[TIPO:accion]] [[BH:humano]]'),
    E(LUIS, 'Documentos', 'Adjunto el contrato y una foto. [[CAT:presupuesto]] [[TIPO:accion]] [[BH:bot]]', {
      html: '<p>Adjunto el contrato y una foto</p>',
      attachments: [{ filename: 'contrato ñ.pdf', mimeType: 'application/pdf', data: PDF }, { filename: 'foto.png', mimeType: 'image/png', data: PNG }],
    }),
    E(NEW, 'Con adjunto y sin contacto', 'Mira esto. [[CAT:otros]] [[TIPO:accion]] [[BH:humano]]', { attachments: [{ filename: 'nota.pdf', mimeType: 'application/pdf', data: PDF }] }),
  ], { bitrix: { contacts: { 'ana@cliente.com': CONTACT('ana@cliente.com'), 'luis@otro.com': CONTACT('luis@otro.com', '102') }, leads: { 102: '9002' }, activities: [{ ID: '5002', SUBJECT: 'Documentos', COMMUNICATIONS: [{ VALUE: 'luis@otro.com' }] }] } });

  // 5. Cadenas y detección de hilo roto
  const chain = (id, thread, extra) => ({ id, createdTime: hoursAgo(5), fields: { thread_id: thread, nombre: 'Ana', lead_id: '4444', categoria_api: 'presupuesto', tipo: 'accion', from_email: 'ana@cliente.com', ...extra } });
  const s5 = [
    E(ANA, 'Re: Presupuesto', 'Gracias, tengo otra duda. [[CAT:otros]] [[TIPO:accion]] [[BH:humano]]'),
    E(ANA, 'Re: Presupuesto 2', 'Ok, perfecto. [[CAT:otros]] [[TIPO:informacion]] [[BH:bot]]'),
    E(ANA, 'Asunto reescrito', 'Sigo con lo mismo. [[CAT:otros]] [[TIPO:accion]] [[BH:humano]]'),
    E('Otro <viejo@cliente.com>', 'Asunto reescrito viejo', 'Sigo con lo mismo. [[CAT:otros]] [[TIPO:accion]] [[BH:humano]]'),
    E(ANA, 'Re: Seguimiento', 'Gracias, ya está resuelto. [[CAT:otros]] [[TIPO:accion]] [[BH:bot]] [[EFEC:escalado]]'),
  ];
  const at5 = baseAirtable();
  at5[CFG.DATOS] = [
    chain('recX1', s5[0].threadId, {}),
    chain('recX2', s5[1].threadId, { tipo: 'informacion' }),
    { id: 'recX3', createdTime: hoursAgo(3), fields: { thread_id: 'hilo-original', nombre: 'Ana', lead_id: '5555', categoria_api: 'presupuesto', tipo: 'accion', from_email: 'ana@cliente.com' } },
    { id: 'recX4', createdTime: hoursAgo(100), fields: { thread_id: 'hilo-viejo', nombre: 'Viejo', lead_id: '6666', categoria_api: 'presupuesto', tipo: 'accion', from_email: 'viejo@cliente.com' } },
    chain('recX5', s5[4].threadId, {}),
  ];
  at5[CFG.CLASIF] = [{ id: 'recPREV1', createdTime: hoursAgo(6), fields: { thread_id: s5[4].threadId, bot_humano: 'bot', efectividad: 'resuelto', categoria_api: 'presupuesto' } }];
  add('cadenas-hilo-roto', s5, { airtable: at5, bitrix: { contacts: { 'ana@cliente.com': CONTACT('ana@cliente.com') } } });

  // 6. Etiqueta CGI-Procesado inexistente (se crea) + un único correo
  add('etiqueta-nueva', [E(LUIS, 'Consulta', 'Pregunta rápida. [[CAT:otros]] [[TIPO:informacion]] [[BH:bot]]')], { labelExists: false });

  // 7. Fallos: Bitrix 500 al crear el ticket, Airtable 500 al crear la clasificación, OpenAI 500
  add('errores', [
    E(NEW, 'Fallo en Bitrix', 'Quiero algo. [[CAT:fallo_bitrix]] [[TIPO:accion]] [[BH:humano]]'),
    E(ANA, 'Fallo en Airtable', 'Quiero algo. [[CAT:fallo_airtable]] [[TIPO:informacion]] [[BH:bot]]'),
    E(ANA, 'Fallo en OpenAI', 'Quiero algo. [[OPENAI500]] [[CAT:otros]]'),
    E(ANA, 'Después del fallo', 'Esto sí se procesa. [[CAT:otros]] [[TIPO:informacion]] [[BH:bot]]'),
  ], {
    bitrix: { contacts: { 'ana@cliente.com': CONTACT('ana@cliente.com') } },
    inject: [
      { svc: 'bitrix', when: (r) => r.path.endsWith('crm.item.add') && JSON.stringify(r.body).includes('fallo_bitrix'), status: 500, body: { error: 'boom' } },
      { svc: 'airtable', when: (r) => r.method === 'POST' && JSON.stringify(r.body).includes('fallo_airtable'), status: 422, body: { error: { type: 'INVALID_VALUE', message: 'campo inválido' } } },
    ],
  });

  // 8. Sin correos nuevos
  add('buzon-vacio', []);
  return S;
}

module.exports = { build, CFG, hoursAgo, baseAirtable, CONTACT, E };

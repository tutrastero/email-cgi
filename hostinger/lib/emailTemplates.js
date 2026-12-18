'use strict';
/*
 * emailTemplates.js — Correos de marca (port de handlers/email_templates.py).
 * Las plantillas viven en templates/emails/*.html: las que empiezan por <!DOCTYPE se envían tal cual
 * (solo se sustituyen {nombre}, {ticket_id}…); las que son fragmentos se envuelven con build().
 */
const fs = require('node:fs');
const path = require('node:path');
const config = require('./config');
const { request } = require('./http');
const { pyStrip, PYWS } = require('./pyfmt');
const { build, darkBtn, lightBtn, BANNERS } = require('./emailBuild');

const TEMPLATES_DIR = path.join(config.ROOT, 'templates', 'emails');
const { BANNER_TICKET, BANNER_AGENDAR, BANNER_RESERVAR, BANNER_INCIDENCIA, BANNER_AUTORIZAR, BANNER_ACTUALIZAR,
  BANNER_INVENTARIO, BANNER_VALORACION, BANNER_PRESUPUESTO, BANNER_AREA_CLI, BANNER_MUDANZA_IMG, BANNER_MOROSO,
  BANNER_DESESTIMA } = BANNERS;

// Acorta una URL con Bitly. Si falla, devuelve la URL original (el original usa urllib con timeout de 5 s).
async function shortenUrl(url) {
  const token = config.BITLY_TOKEN;
  if (!token) return url;
  try {
    const res = await request('POST', 'https://api-ssl.bitly.com/v4/shorten', {
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      json: { long_url: url },
      timeoutMs: 5000,
    });
    if (!res.ok) return url;
    return (await res.json()).link;
  } catch (_) {
    return url;
  }
}

// Devuelve [body, cta, after, isFullHtml]
async function loadTemplate(filename, kwargs = []) {
  let content = fs.readFileSync(path.join(TEMPLATES_DIR, filename), 'utf8').replace(/^﻿/, '');
  for (const [key, val] of kwargs) content = content.split(`{${key}}`).join(String(val));

  const head = content.replace(/^\s+/, '');
  if (head.startsWith('<!DOCTYPE') || head.startsWith('<html') || head.startsWith('<!doctype')) return [content, '', '', true];

  const afterM = /<!--\s*after\s*-->(.*?)<!--\s*\/after\s*-->/s.exec(content);
  const after = afterM ? pyStrip(afterM[1]) : '';

  const ctaM = /<!--\s*cta-(dark|light):\s*(.+?)\s*\|\s*(.+?)\s*-->/.exec(content);
  let cta = '';
  if (ctaM) {
    const style = ctaM[1];
    let url = pyStrip(ctaM[2]);
    const text = pyStrip(ctaM[3]);
    if (url.includes('BOTON_EMAIL')) url = await shortenUrl(url);
    cta = style === 'dark' ? darkBtn(url, text) : lightBtn(url, text);
  }

  let body = content.replace(/<!--\s*cta-(?:dark|light):.*?-->\n?/g, '');
  body = body.replace(/<!--\s*after\s*-->.*?<!--\s*\/after\s*-->\n?/gs, '');
  body = body.replace(/<!--.*?-->\n?/g, '');
  return [pyStrip(body), cta, after, false];
}

const PLANTILLA_FILE = {
  mudanza_sofia: 'mudanza_sofia.html',
  materiales_sofia: 'materiales_sofia.html',
  otros_sofia: 'otros_sofia.html',
  aviso_salida_sofia: 'aviso_salida_sofia.html',
  moroso: 'moroso.html',
  desestima: 'desestima.html',
  visita_sofia: 'visita_sofia.html',
  ticket_resena: 'resena_ticket.html',
  ticket_foto_salida: 'foto_salida_ticket.html',
  area_cliente: 'area_cliente.html',
};

const CAT_FILE = {
  agendar_visita: 'agendar_visita.html',
  reservar: 'reservar_trastero.html',
  incidencia: 'notificar_incidencia.html',
  valoración: 'hacer_valoracion.html',
  inventario: 'hacer_inventario.html',
  autorizar_terceros: 'autorizar_terceros.html',
  actualizar_datos: 'actualizar_datos.html',
  presupuesto: 'presupuesto.html',
  cambio_titular_modulo: 'cambio_trastero.html',
};

// Texto plano de una plantilla para la evaluación con el LLM.
function getTemplateText(plantillaName, categoria = '') {
  let fname = PLANTILLA_FILE[plantillaName];
  if (!fname && plantillaName === 'area_general_cta') fname = CAT_FILE[categoria.toLowerCase()];
  if (fname) {
    const p = path.join(TEMPLATES_DIR, fname);
    if (fs.existsSync(p)) {
      const html = fs.readFileSync(p, 'utf8');
      let text = html.replace(/<!--.*?-->/gs, '');
      text = text.replace(/<[^>]+>/g, ' ');
      text = pyStrip(text.replace(new RegExp(`${PYWS}+`, 'g'), ' '));
      return Array.from(text).slice(0, 1500).join('');
    }
  }
  return `Respuesta automática para categoría: ${categoria || plantillaName}`;
}

async function render(filename, title, banner, isTicket, kwargs) {
  const [body, cta, after, full] = await loadTemplate(filename, kwargs);
  if (full) return body;
  return build(title, banner, body, cta, after, isTicket);
}

const T_ORIG = 'CGI OtrosGen&#233;rico - tutrastero';
const cliente = (nombre) => nombre || 'cliente';

const ticketEmail = (nombre, ticketId) => render('ticket.html', T_ORIG, BANNER_TICKET, true, [['nombre', cliente(nombre)], ['ticket_id', ticketId]]);
const cambioTrasteroEmail = (nombre, ticketId) => render('cambio_trastero.html', T_ORIG, BANNER_TICKET, true, [['nombre', cliente(nombre)], ['ticket_id', ticketId]]);
const resenaTicketEmail = (nombre, ticketId) => render('resena_ticket.html', T_ORIG, BANNER_TICKET, true, [['nombre', cliente(nombre)], ['ticket_id', ticketId]]);
const otrosTicketEmail = (nombre, ticketId) => render('otros_ticket.html', T_ORIG, BANNER_TICKET, true, [['nombre', cliente(nombre)], ['ticket_id', ticketId]]);
const fotoSalidaTicketEmail = (nombre, ticketId) => render('foto_salida_ticket.html', T_ORIG, BANNER_TICKET, true, [['nombre', cliente(nombre)], ['ticket_id', ticketId]]);

const areaClienteEmail = (nombre) => render('area_cliente.html', 'CGI &#193;rea Cliente - tutrastero', BANNER_AREA_CLI, false, [['nombre', cliente(nombre)]]);
const mudanzaEmail = (nombre) => render('mudanza.html', 'CGI Mudanza - tutrastero', BANNER_MUDANZA_IMG, false, [['nombre', cliente(nombre)]]);
const mudanzaSofiaEmail = (nombre, email) => render('mudanza_sofia.html', 'CGI Mudanza - tutrastero', BANNER_MUDANZA_IMG, false, [['nombre', cliente(nombre)], ['email', email]]);
const materialesEmail = (nombre) => render('materiales.html', 'CGI Materiales Embalaje - tutrastero', BANNER_MUDANZA_IMG, false, [['nombre', cliente(nombre)]]);
const materialesSofiaEmail = (nombre, email) => render('materiales_sofia.html', 'CGI Materiales Embalaje - tutrastero', BANNER_MUDANZA_IMG, false, [['nombre', cliente(nombre)], ['email', email]]);
const otrosSofiaEmail = (nombre, email) => render('otros_sofia.html', 'CGI Otros - tutrastero', BANNER_AREA_CLI, false, [['nombre', cliente(nombre)], ['email', email]]);

function visitaSofiaEmail(nombre, email, categoria) {
  const accion = categoria.toLowerCase().includes('cancelar') ? 'cancelar' : 'modificar';
  const motivo = categoria.toLowerCase();
  return render('visita_sofia.html', 'CGI Visita - tutrastero', BANNER_AGENDAR, false,
    [['nombre', cliente(nombre)], ['email', email], ['accion', accion], ['motivo', motivo]]);
}

const avisoSalidaSofiaEmail = (nombre, email) => render('aviso_salida_sofia.html', 'CGI Aviso Salida - tutrastero', BANNER_AREA_CLI, false, [['nombre', cliente(nombre)], ['email', email]]);
const morosoEmail = (nombre) => render('moroso.html', 'CGI Moroso - tutrastero', BANNER_MOROSO, false, [['nombre', cliente(nombre)]]);
const desestimaEmail = (nombre) => render('desestima.html', 'CGI Desestima Oferta - tutrastero', BANNER_DESESTIMA, false, [['nombre', cliente(nombre)]]);

// ── Área General CTA ──────────────────────────────────────────────────────────
const agendarVisitaEmail = (nombre) => render('agendar_visita.html', 'CGI Agendar Visita - tutrastero', BANNER_AGENDAR, false, [['nombre', cliente(nombre)]]);
const reservarTrasteroEmail = (nombre) => render('reservar_trastero.html', 'CGI Reservar Tu Trastero - tutrastero', BANNER_RESERVAR, false, [['nombre', cliente(nombre)]]);
const notificarIncidenciaEmail = (nombre) => render('notificar_incidencia.html', 'CGI Notificar Incidencia - tutrastero', BANNER_INCIDENCIA, false, [['nombre', cliente(nombre)]]);
const autorizarTercerosEmail = (nombre) => render('autorizar_terceros.html', 'CGI Autorizar Terceros - tutrastero', BANNER_AUTORIZAR, false, [['nombre', cliente(nombre)]]);
const actualizarDatosEmail = (nombre) => render('actualizar_datos.html', 'CGI Actualizar Datos - tutrastero', BANNER_ACTUALIZAR, false, [['nombre', cliente(nombre)]]);
const hacerInventarioEmail = (nombre) => render('hacer_inventario.html', 'CGI Hacer Inventario - tutrastero', BANNER_INVENTARIO, false, [['nombre', cliente(nombre)]]);
const hacerValoracionEmail = (nombre) => render('hacer_valoracion.html', 'CGI Hacer Valoraci&#243;n - tutrastero', BANNER_VALORACION, false, [['nombre', cliente(nombre)]]);
const presupuestoEmail = (nombre) => render('presupuesto.html', 'CGI Presupuesto - tutrastero', BANNER_PRESUPUESTO, false, [['nombre', cliente(nombre)]]);

module.exports = {
  shortenUrl, getTemplateText, loadTemplate, ticketEmail, cambioTrasteroEmail, resenaTicketEmail, otrosTicketEmail,
  fotoSalidaTicketEmail, areaClienteEmail, mudanzaEmail, mudanzaSofiaEmail, materialesEmail, materialesSofiaEmail,
  otrosSofiaEmail, visitaSofiaEmail, avisoSalidaSofiaEmail, morosoEmail, desestimaEmail, agendarVisitaEmail,
  reservarTrasteroEmail, notificarIncidenciaEmail, autorizarTercerosEmail, actualizarDatosEmail,
  hacerInventarioEmail, hacerValoracionEmail, presupuestoEmail,
};

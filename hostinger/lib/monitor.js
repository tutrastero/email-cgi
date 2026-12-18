'use strict';
/*
 * monitor.js — Filas del panel /monitor (port del bucle de _render_monitor de main.py).
 * El esqueleto de la página es lib/pages.js (generado del original). Diferencia deliberada: los datos que
 * llegan de los correos (remitente, asunto, categoría…) se pasan por lt(), que escapa "<". El original
 * insertaba from_name, from_email, categoria, nombre… sin escapar.
 */
const { pyStr } = require('./pyfmt');
const { head } = require('./util');
const { monitorPage } = require('./pages');

const lt = (v) => pyStr(v).split('<').join('&lt;');

const RESULTADO_COLOR = {
  'Ignorado (blacklist)': '#555',
  'Ticket enviado al cliente + lead → HUMANO': '#e74c3c',
  'Respuesta automática CTA enviada': '#2ecc71',
  'Cadena: clasificado + 1.5/1.2': '#f39c12',
  'Clasificado + correo clasificación enviado': '#3498db',
};
const RESULTADO_ICON = {
  'Ignorado (blacklist)': '🚫',
  'Ticket enviado al cliente + lead → HUMANO': '🧑',
  'Respuesta automática CTA enviada': '✅',
  'Cadena: clasificado + 1.5/1.2': '🔄',
  'Clasificado + correo clasificación enviado': '📋',
};
const HILO_COLOR = { nuevo: '#2ecc71', cadena: '#f39c12' };
const BH_COLOR = { humano: '#e74c3c', bot: '#3498db' };
const LEVEL_COLOR = { ERROR: '#e74c3c', WARNING: '#f39c12', INFO: '#3498db' };
const EFECT_COLOR = { resuelto: '#2ecc71', no_resuelto: '#e74c3c', escalado: '#e67e22', sin_accion: '#555' };

const own = (o, k) => (o && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);
const dflt = (o, k, def) => (own(o, k) !== undefined ? o[k] : def);
// Python: truthiness de str/None
const truthy = (v) => !(v === undefined || v === null || v === '' || v === 0 || v === false);

function chip(val, good = 'correcto', bad = 'incorrecto') {
  const v = lt(val);
  if (val === good) return `<span style="background:#0d3b1f;color:#2ecc71;padding:1px 7px;border-radius:4px;font-size:.75em">${v}</span>`;
  if (val === bad) return `<span style="background:#3b0d0d;color:#e74c3c;padding:1px 7px;border-radius:4px;font-size:.75em">${v}</span>`;
  if (val === '—') return `<span style="color:#444">${v}</span>`;
  return `<span style="background:#1a1a3e;color:#9b59b6;padding:1px 7px;border-radius:4px;font-size:.75em">${v}</span>`;
}

const razonHtml = (v) => (truthy(v) && v !== '—' ? `<span style="color:#888;font-size:.75em;margin-left:6px">${lt(v)}</span>` : '');

function renderSummary(s, i) {
  const rc = dflt(RESULTADO_COLOR, s.resultado, '#aaa');
  const icon = dflt(RESULTADO_ICON, s.resultado, '·');
  const hc = dflt(HILO_COLOR, s.hilo, '#aaa');
  const bc = dflt(BH_COLOR, s.bot_humano, '#aaa');
  const fromDisplay = s.from_name || s.from_email;
  const subj = head(pyStr(s.subject).split('<').join('&lt;'), 60);
  const nombreVal = s.nombre && s.nombre !== '—' ? s.nombre : '—';
  const leadVal = s.ticket_id && s.ticket_id !== '—' ? `#${pyStr(s.ticket_id)}` : '—';

  let logRows = '';
  for (const entry of dflt(s, 'logs', [])) {
    const lc = dflt(LEVEL_COLOR, entry.level, '#aaa');
    const msg = pyStr(entry.message).split('<').join('&lt;').split('>').join('&gt;');
    logRows += '<tr>'
      + `<td style="color:#888;white-space:nowrap;padding:3px 10px;font-size:.75em">${entry.time}</td>`
      + `<td style="color:${lc};padding:3px 6px;font-size:.75em;font-weight:600">${entry.level}</td>`
      + `<td style="padding:3px 10px;font-size:.78em;color:#ccc;word-break:break-word">${msg}</td>`
      + '</tr>';
  }
  if (!logRows) logRows = '<tr><td colspan="3" style="color:#444;padding:8px 14px;font-size:.78em">Sin logs capturados</td></tr>';

  const evalClasifV = dflt(s, 'eval_clasif', '—');
  const razonClasifV = dflt(s, 'razon_eval_clasif', '—');
  const evalTipoV = dflt(s, 'eval_tipo', '—');
  const razonTipoV = dflt(s, 'razon_eval_tipo', '—');
  const evalBhV = dflt(s, 'eval_bot_humano', '—');
  const razonBhV = dflt(s, 'razon_eval_bot_humano', '—');
  const efectV = dflt(s, 'efectividad', '—');

  const efectColor = dflt(EFECT_COLOR, efectV, '#555');
  const efectSuffix = truthy(efectV) && efectV !== '—'
    ? ` <span style="color:${efectColor};font-size:.78em;margin-left:6px">· ${lt(efectV)}</span>` : '';

  const evalRow = `
              <tr style="background:#0d0d20;border-top:1px solid #1a1a3a">
                <td style="padding:5px 14px;font-size:.75em;color:#555">eval clasif:</td>
                <td style="padding:5px 4px;font-size:.78em" colspan="3">${chip(evalClasifV)}${razonHtml(razonClasifV)}</td>
                <td style="padding:5px 14px;font-size:.75em;color:#555">eval tipo:</td>
                <td style="padding:5px 4px;font-size:.78em" colspan="3">${chip(evalTipoV)}${razonHtml(razonTipoV)}</td>
                <td style="padding:5px 14px;font-size:.75em;color:#555">eval bot/h:</td>
                <td style="padding:5px 4px;font-size:.78em" colspan="3">${chip(evalBhV)}${razonHtml(razonBhV)}</td>
              </tr>`;

  return `
        <tr class="sm-head" onclick="toggle(${i})" title="Clic para expandir">
          <td class="ts">${s.time}</td>
          <td class="sm-arrow" id="arr-${i}">▶</td>
          <td class="sm-from-h">${lt(fromDisplay)}<br><span class="sm-mail">${lt(s.from_email)}</span></td>
          <td class="sm-subj-h">${subj}</td>
          <td style="color:${rc};white-space:nowrap">${icon} ${lt(s.resultado)}${efectSuffix}</td>
        </tr>
        <tr class="sm-detail" id="det-${i}" style="display:none">
          <td colspan="5" style="padding:0;background:#0d0d1f">
            <table style="width:100%;border-collapse:collapse;background:transparent;border:none;border-radius:0;margin:0">
              <tr style="background:#111127">
                <td style="padding:5px 14px;font-size:.75em;color:#555">Cat:</td>
                <td style="padding:5px 4px;font-size:.78em;color:#3498db">${lt(s.categoria)}</td>
                <td style="padding:5px 14px;font-size:.75em;color:#555">Tipo:</td>
                <td style="padding:5px 4px;font-size:.78em">${lt(s.tipo)}</td>
                <td style="padding:5px 14px;font-size:.75em;color:#555">Hilo:</td>
                <td style="padding:5px 4px;font-size:.78em;color:${hc}">${lt(s.hilo)}</td>
                <td style="padding:5px 14px;font-size:.75em;color:#555">Bot/H:</td>
                <td style="padding:5px 4px;font-size:.78em;color:${bc}">${lt(s.bot_humano)}</td>
                <td style="padding:5px 14px;font-size:.75em;color:#555">Nombre:</td>
                <td style="padding:5px 4px;font-size:.78em;color:#eee">${lt(nombreVal)}</td>
                <td style="padding:5px 14px;font-size:.75em;color:#555">Lead:</td>
                <td style="padding:5px 4px;font-size:.78em;color:#9b59b6">${lt(leadVal)}</td>
              </tr>
              ${evalRow}
              ${logRows}
            </table>
          </td>
        </tr>`;
}

// summaries: lista con el más reciente primero (como el deque del original)
function renderMonitor(summaries) {
  let bloques = '';
  summaries.forEach((s, i) => { bloques += renderSummary(s, i); });
  if (!bloques) bloques = '<tr><td colspan="5" style="text-align:center;color:#555;padding:30px">Sin emails procesados aún…</td></tr>';
  return monitorPage(bloques);
}

module.exports = { renderMonitor, renderSummary };

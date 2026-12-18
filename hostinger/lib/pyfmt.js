'use strict';
/*
 * pyfmt.js — Imitan cómo Python formatea valores, para que los mensajes de log, los títulos de las
 * visitas y las descripciones que se mandan a Bitrix24 salgan idénticos a los del bot original.
 */

// f"{valor}" / str(valor)
function pyStr(v) {
  if (v === null || v === undefined) return 'None';
  if (v === true) return 'True';
  if (v === false) return 'False';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

// json.dumps(valor, ensure_ascii=False): separadores ", " y ": " (JSON.stringify no lleva espacios)
function pyJson(v) {
  if (v === null || v === undefined) return 'null';
  if (Array.isArray(v)) return `[${v.map(pyJson).join(', ')}]`;
  if (typeof v === 'object') return `{${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}: ${pyJson(x)}`).join(', ')}}`;
  return JSON.stringify(v);
}


// repr(valor) de Python: str con comillas simples (o dobles si lleva ' y no "), dict, list, bool, None.
function pyRepr(v) {
  if (v === null || v === undefined) return 'None';
  if (v === true) return 'True';
  if (v === false) return 'False';
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(v);
  if (typeof v === 'string') {
    const q = v.includes("'") && !v.includes('"') ? '"' : "'";
    let out = '';
    for (const ch of v) {
      const c = ch.codePointAt(0);
      if (ch === '\\') out += '\\\\';
      else if (ch === q) out += `\\${q}`;
      else if (ch === '\n') out += '\\n';
      else if (ch === '\r') out += '\\r';
      else if (ch === '\t') out += '\\t';
      else if (c < 0x20 || c === 0x7f) out += `\\x${c.toString(16).padStart(2, '0')}`;
      else out += ch;
    }
    return q + out + q;
  }
  if (Array.isArray(v)) return `[${v.map(pyRepr).join(', ')}]`;
  if (typeof v === 'object') return `{${Object.entries(v).map(([k, x]) => `${pyRepr(k)}: ${pyRepr(x)}`).join(', ')}}`;
  return String(v);
}

// dict.get(clave, defecto): devuelve el valor aunque sea null (a diferencia de ??)
const get = (o, k, d = '') => (o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : d);

// d["clave"]: lanza KeyError como Python si falta
function need(o, k) {
  if (o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k)) return o[k];
  const e = new Error(`'${k}'`);
  e.name = 'KeyError';
  throw e;
}

// str.strip() / str.lower() sobre cualquier cosa que venga de un JSON
// Espacios que reconoce str.isspace() de Python. OJO: no incluye U+FEFF (el BOM), que sí quita trim() de JS.
const PYWS = '[\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]';
const PYWS_ENDS = new RegExp(`^${PYWS}+|${PYWS}+$`, 'g');
const pyStrip = (s) => pyStr(s).replace(PYWS_ENDS, '');
const strip = pyStrip;

module.exports = { pyStr, pyJson, pyRepr, get, need, strip, pyStrip, PYWS };

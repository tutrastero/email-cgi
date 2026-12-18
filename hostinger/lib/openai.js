'use strict';
/*
 * openai.js — Cliente de OpenAI por REST (port de services/openai_svc.py).
 * extract_structured_data replica el módulo "transformTextToStructuredData" de Make con function calling.
 * Los prompts son los del original, palabra por palabra. Las listas de ejemplos y definiciones se
 * serializan con json.dumps(..., ensure_ascii=False) de Python (pyJson).
 */
const config = require('./config');
const { request, HTTPStatusError } = require('./http');
const { pyJson, pyRepr, pyStrip } = require('./pyfmt');

// El SDK de OpenAI reintenta 2 veces los 408/409/429/5xx y los fallos de conexión.
const RETRY_STATUS = new Set([408, 409, 429, 500, 502, 503, 504]);

// Nombre de la excepción según el código HTTP, como en el SDK de Python (f"{type(exc).__name__}" sale en los avisos).
const STATUS_CLASS = { 400: 'BadRequestError', 401: 'AuthenticationError', 403: 'PermissionDeniedError', 404: 'NotFoundError', 409: 'ConflictError', 422: 'UnprocessableEntityError', 429: 'RateLimitError' };

class APIConnectionError extends Error {
  constructor() { super('Connection error.'); this.name = 'APIConnectionError'; }
}

class APIStatusError extends Error {
  constructor(status, body) {
    let parsed = null;
    try { parsed = JSON.parse(body); } catch (_) { /* no es JSON */ }
    super(parsed !== null ? `Error code: ${status} - ${pyRepr(parsed)}` : `Error code: ${status} - ${body}`);
    this.status = status;
    this.name = STATUS_CLASS[status] || (status >= 500 ? 'InternalServerError' : 'APIStatusError');
  }
}

async function chatCompletion(payload) {
  const url = `${config.OPENAI_BASE_URL}/chat/completions`;
  let last;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const res = await request('POST', url, {
        headers: { Authorization: `Bearer ${config.OPENAI_KEY}` },
        json: payload,
        timeoutMs: 600000,
      });
      if (res.ok) return res.json();
      last = new APIStatusError(res.status, await res.text());
      if (!RETRY_STATUS.has(res.status)) throw last;
    } catch (e) {
      if (e instanceof APIStatusError && !RETRY_STATUS.has(e.status)) throw e;
      last = e instanceof APIStatusError ? e : new APIConnectionError();
    }
    if (attempt < 2) await new Promise((r) => setTimeout(r, config.SLEEP_SCALE === 1 ? 500 * (attempt + 1) : 5));
  }
  throw last;
}

// ─── Primitiva: extracción de datos estructurados ─────────────────────────────

async function extractStructuredData(text, prompt, parameters, model = null) {
  model = model || config.OPENAI_MODEL;
  const props = {};
  const required = [];
  for (const p of parameters) {
    props[p.name] = { type: p.type === undefined ? 'string' : p.type, description: p.description === undefined ? '' : p.description };
    if (p.isRequired) required.push(p.name);
  }
  const schema = { type: 'object', properties: props };
  if (required.length) schema.required = required;

  const response = await chatCompletion({
    model,
    messages: [{ role: 'system', content: prompt }, { role: 'user', content: text }],
    tools: [{ type: 'function', function: { name: 'extract_data', description: 'Extrae datos estructurados del texto', parameters: schema } }],
    tool_choice: { type: 'function', function: { name: 'extract_data' } },
  });
  const toolCalls = response.choices[0].message.tool_calls;
  if (!toolCalls) throw new TypeError("'NoneType' object is not subscriptable");
  return JSON.parse(toolCalls[0].function.arguments);
}

const dget = (obj, key, def) => (obj && Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : def);

// ─── Nodo 1: bot_humano ───────────────────────────────────────────────────────

async function classifyBotHumano(emailBody, examples, model = null) {
  const examplesText = pyJson(examples);
  const prompt = "Actuarás como un Analista Experto de Intención de Correo Electrónico. "
    + "Tu objetivo principal es analizar el contenido de un correo electrónico y clasificarlo "
    + "en una de dos categorías: bot o humano. La clasificación debe basarse estrictamente en "
    + "la necesidad explícita o implícita de que la solicitud sea manejada por una persona.\n\n"
    + "# CONTEXTO\n"
    + "Recibirás el contenido de un correo electrónico. Este puede ser el primer mensaje de un "
    + "usuario o parte de una cadena de correos. Debes prestar especial atención al tono, las "
    + "palabras clave y el historial de la conversación si se proporciona.\n\n"
    + "# CATEGORÍAS DE CLASIFICACIÓN\n"
    + "- bot: El correo contiene una solicitud que puede ser gestionada, al menos inicialmente, "
    + "por un sistema automatizado o bot. (Clasificación por defecto)\n"
    + "- humano: El correo debe ser manejado por un agente humano. La intervención de un bot ya "
    + "no es suficiente o deseada por el emisor.\n\n"
    + "# REGLAS DE DECISIÓN (CRITERIOS)\n"
    + "- Clasificarás como \"bot\" si cumple con lo siguiente:\n"
    + "Preguntas Informativas Estándar: Consultas sobre el estado de un pedido, solicitudes de "
    + "factura, preguntas frecuentes (FAQs), restablecimiento de contraseñas, etc.\n"
    + "Primer Contacto: Es el primer correo sobre un tema rutinario, aunque se dirija a una "
    + "persona (ej. \"Hola equipo, ¿podéis decirme...\").\n"
    + "Navegación o Búsqueda de Información: El usuario busca información que probablemente se "
    + "encuentre en una base de conocimientos o página web.\n"
    + "Respuestas a notificaciones automáticas que no expresan un problema, como un simple "
    + "\"Gracias\".\n\n"
    + "- Clasificarás como\" humano\" si detectas CUALQUIERA de los siguientes criterios:\n"
    + "Petición Explícita: El emisor usa frases directas como \"quiero hablar con una persona\", "
    + "\"necesito un agente\", \"pásame con un humano\", \"ayuda de un operador\".\n"
    + "Cuando solicita alguna confirmación (ejemplo: ¿Me lo podrían confirmar?)\n"
    + "Frustración con Automatización: El emisor muestra frustración con respuestas anteriores, "
    + "usando frases como \"no me entiendes\", \"tu respuesta no sirve\", \"esto no es lo que "
    + "pregunté\", \"deja de enviarme respuestas automáticas\".\n"
    + "Insistencia o Escalada: Es parte de una cadena de correos y el emisor insiste en su punto, "
    + "reitera una pregunta no resuelta o pide escalar el caso (\"quiero poner una queja\", "
    + "\"necesito hablar con un supervisor\").\n"
    + "Respuesta a un correo automático: El emisor del correo puede estar respondiendo a un correo "
    + "automático (ej. Necesito que me informen de los plazos de devoluciones, si whatapp no es un "
    + "canal oficial de comunicación, no se comuniquen por ahí, email si es un canal oficial. No "
    + "puedo hablar por teléfono me encuentro en el trabajo).\n"
    + "Complejidad o Sensibilidad: El tema es intrínsecamente complejo, contiene múltiples preguntas "
    + "no relacionadas o trata sobre un asunto sensible (ej. una queja formal, un problema de "
    + "seguridad, una situación emocional) que un bot no podría gestionar con el matiz adecuado.\n\n"
    + "Referencia a un fallo previo del bot: \"El bot no pudo ayudarme\", \"ya he intentado la "
    + "solución automática\".\n\n"
    + `#EJEMPLOS DE CLASIFICACIÓN\n${examplesText}\n\n`
    + "#FORMATO DE RESPUESTA\n"
    + "Elige solo:\n"
    + "-bot\n"
    + "-humano";

  const result = await extractStructuredData(emailBody, prompt, [{
    name: 'bot_humano', type: 'string', description: 'La respuesta es uno de los valores: "bot" o "humano"', isRequired: false,
  }], model);
  return dget(result, 'bot_humano', 'humano');
}

// ─── Nodo 2: clasificación (categoría) ────────────────────────────────────────

async function classifyCategoria(subject, emailBody, definitions, examplesClasif, model = null) {
  const defsText = pyJson(definitions);
  const examplesText = pyJson(examplesClasif);
  const prompt = "Eres un asistente experto en la clasificación de correos para un negocio de self-storage. "
    + "Tu única tarea es clasificar el correo electrónico proporcionado en una de las siguientes categorias.\n\n"
    + "Utiliza las definiciones como guía general y los ejemplos como casos prácticos de alta prioridad.\n\n"
    + `--- DEFINICIONES DE CATEGORÍAS ---${defsText}\n\n`
    + `--- EJEMPLOS DE CLASIFICACIÓN ---${examplesText}\n\n`
    + "--- INSTRUCCIÓN ---\n"
    + "Basado en las definiciones, los ejemplos y el contenido del correo, ¿a qué categoría pertenece? "
    + "Responde únicamente con la palabra exacta de la \"categoria\" y su correspondiente \"categoria_api\".";

  return extractStructuredData(subject + emailBody, prompt, [
    { name: 'categoria', type: 'string', description: `La respuesta es uno de los valores de Categoria en: ${defsText}`, isRequired: false },
    { name: 'categoria_api', type: 'string', description: `La respuesta es uno de los valores de categoria_api en: ${defsText}`, isRequired: false },
  ], model);
}

// ─── Nodo 3: tipo ─────────────────────────────────────────────────────────────

async function classifyTipo(subject, emailBody, fromEmail, categoria, examplesClasif, examplesTipo, model = null) {
  const examplesClasifText = pyJson(examplesClasif);
  const examplesTipoText = pyJson(examplesTipo);
  const prompt = "Eres un asistente experto en la clasificación de correos para un negocio de self-storage. "
    + "Tu principal tarea es analizar e identificar el \"tipo\" de correo electrónico. "
    + "Los tipos pueden ser \"accion\" o \"informacion\"\n\n"
    + "- accion: en base, primero, al cuerpo y, luego, al asunto del correo electrónico "
    + `de categoría ${categoria}, analiza si el emisor solicita o requiere cierta información `
    + `relacionada a la categoría identificada. Además, en base a la categoría ${categoria} y a `
    + `los ejemplos de la base de conocimiento ${examplesClasifText}, identifica si brinda `
    + "información con el objetivo de solicitar algo referente a la categoría "
    + `${categoria}. Además, analiza si la intención del mensaje es para reclamar algo y espera `
    + "una respuesta.  En caso la categoría "
    + `${categoria} sea "mis_documentos", "documentos_generales", "claves_acceso", `
    + "\"pagar_facturas\", \"ver_facturas\", \"renueve_promocion\", \"aviso_salida\", "
    + "\"incidencia\" has un análisis más profundo, y determina si el emisor hace una "
    + "solicitud, y clasificalo como \"accion\".\n\n"
    + "- informacion: en base, primero, al cuerpo y, luego, al asunto del correo electrónico de "
    + `categoría ${categoria}, analiza si el cuerpo del correo electrónico solo muestra información `
    + "y no solicita nada respecto a la categoría. Además, esta categoría debe clasificar los correos "
    + "que tengan intensión de vender, ofrecer o mostrar algún producto o servicio.\n\n"
    + `--- EJEMPLOS DE TIPOS---\n${examplesTipoText}\n\n`
    + "La salida debe ser una de las siguiente: \"accion\" o \"informacion\"";

  const result = await extractStructuredData(subject + emailBody, prompt, [{
    name: 'tipo', type: 'string', description: 'accion o informacion', isRequired: false,
  }], model);
  return dget(result, 'tipo', 'informacion');
}

// ─── Evaluación de clasificaciones ───────────────────────────────────────────

const str = (v) => (v === undefined || v === null ? '' : String(v));
const okVal = (v) => (v === 'correcto' || v === 'incorrecto' ? v : 'correcto');

async function evalTipo(emailBody, tipo, examplesTipo) {
  const examplesText = pyJson(examplesTipo);
  const prompt = "Eres un evaluador experto de clasificaciones de correo para Tu Trastero "
    + "(empresa de self-storage).\n\n"
    + "PASO 1 — Clasifica TÚ MISMO este correo:\n"
    + "- 'accion': el cliente solicita o requiere una gestión concreta de la empresa\n"
    + "- 'informacion': el cliente solo aporta información o el correo no requiere gestión\n\n"
    + `--- EJEMPLOS DE REFERENCIA ---\n${examplesText}\n\n`
    + `PASO 2 — Compara tu clasificación con la clasificación original: "${tipo}"\n`
    + "- Si coinciden → evaluacion: correcto\n"
    + "- Si difieren  → evaluacion: incorrecto + razón breve de la discrepancia (máx 1 frase)";
  const result = await extractStructuredData(emailBody, prompt, [
    { name: 'tipo_evaluado', type: 'string', description: 'Tu propia clasificación del correo: accion o informacion', isRequired: true },
    { name: 'evaluacion', type: 'string', description: 'correcto o incorrecto (comparando tipo_evaluado con la clasificación original)', isRequired: true },
    { name: 'razon', type: 'string', description: 'Razón breve de la discrepancia (solo si incorrecto, máx 1 frase)', isRequired: false },
  ], 'gpt-4o-mini');
  const tipoEval = pyStrip(str(dget(result, 'tipo_evaluado', ''))).toLowerCase();
  const razon = pyStrip(str(dget(result, 'razon', '')));
  let val;
  if (tipoEval === 'accion' || tipoEval === 'informacion') val = tipoEval === tipo ? 'correcto' : 'incorrecto';
  else val = okVal(pyStrip(str(dget(result, 'evaluacion', ''))).toLowerCase());
  return [val, razon];
}

async function evalClasif(emailBody, subject, categoria, definitions, examplesClasif) {
  const defsText = pyJson(definitions);
  const examplesText = pyJson(examplesClasif);
  const prompt = "Eres un evaluador experto de clasificaciones de correo para Tu Trastero "
    + "(empresa de self-storage).\n\n"
    + "PASO 1 — Clasifica TÚ MISMO la categoría de este correo usando las definiciones y ejemplos:\n\n"
    + `--- DEFINICIONES ---\n${defsText}\n\n`
    + `--- EJEMPLOS ---\n${examplesText}\n\n`
    + `PASO 2 — Compara tu categoría con la clasificación original: "${categoria}"\n`
    + "- Si coinciden → evaluacion: correcto\n"
    + "- Si difieren  → evaluacion: incorrecto + razón breve de la discrepancia (máx 1 frase)";
  const result = await extractStructuredData(`${subject}\n${emailBody}`, prompt, [
    { name: 'categoria_evaluada', type: 'string', description: 'Tu propia clasificación de la categoría del correo', isRequired: true },
    { name: 'evaluacion', type: 'string', description: 'correcto o incorrecto (comparando categoria_evaluada con la clasificación original)', isRequired: true },
    { name: 'razon', type: 'string', description: 'Razón breve de la discrepancia (solo si incorrecto, máx 1 frase)', isRequired: false },
  ], 'gpt-4o-mini');
  const catEval = pyStrip(str(dget(result, 'categoria_evaluada', '')));
  const razon = pyStrip(str(dget(result, 'razon', '')));
  let val;
  if (catEval) val = catEval.toLowerCase() === categoria.toLowerCase() ? 'correcto' : 'incorrecto';
  else val = okVal(pyStrip(str(dget(result, 'evaluacion', ''))).toLowerCase());
  return [val, razon];
}

async function evalBotHumano(emailBody, categoria, botHumano, examplesBh) {
  const examplesText = pyJson(examplesBh);
  // En el original el prompt pasa por str.format(): {categoria} y {examples_text} se sustituyen
  // al final, y {bot_humano} ya venía resuelto por la f-string. El resultado es el mismo texto.
  const prompt = "Eres un evaluador experto de clasificaciones de correo para Tu Trastero "
    + "(empresa de self-storage).\n\n"
    + `PASO 1 — Decide TÚ MISMO si este correo (categoría: "${categoria}") debe ir a 'bot' o 'humano':\n`
    + "- 'bot': puede gestionarse automáticamente\n"
    + "- 'humano': requiere intervención de un agente humano\n\n"
    + `--- EJEMPLOS DE REFERENCIA ---\n${examplesText}\n\n`
    + `PASO 2 — Compara tu decisión con la decisión original: "${botHumano}"\n`
    + "- Si coinciden → evaluacion: correcto\n"
    + "- Si difieren  → evaluacion: incorrecto + razón breve de la discrepancia (máx 1 frase)";
  const result = await extractStructuredData(emailBody, prompt, [
    { name: 'bh_evaluado', type: 'string', description: 'Tu propia decisión: bot o humano', isRequired: true },
    { name: 'evaluacion', type: 'string', description: 'correcto o incorrecto (comparando bh_evaluado con la decisión original)', isRequired: true },
    { name: 'razon', type: 'string', description: 'Razón breve de la discrepancia (solo si incorrecto, máx 1 frase)', isRequired: false },
  ], 'gpt-4o-mini');
  const bhEval = pyStrip(str(dget(result, 'bh_evaluado', ''))).toLowerCase();
  const razon = pyStrip(str(dget(result, 'razon', '')));
  let val;
  if (bhEval === 'bot' || bhEval === 'humano') val = bhEval === botHumano ? 'correcto' : 'incorrecto';
  else val = okVal(pyStrip(str(dget(result, 'evaluacion', ''))).toLowerCase());
  return [val, razon];
}

async function evalEfectividad(emailBody, categoria, plantillaEnviada, templateContent = '') {
  const contentDesc = templateContent || `Plantilla: ${plantillaEnviada}`;
  const prompt = "Eres un evaluador experto de respuestas automáticas para Tu Trastero "
    + "(empresa de self-storage).\n\n"
    + "Determina si la respuesta automática enviada fue adecuada para resolver "
    + "la consulta del cliente.\n\n"
    + `Categoría identificada: "${categoria}"\n`
    + `Respuesta enviada al cliente:\n---\n${contentDesc}\n---\n\n`
    + "Responde ÚNICAMENTE:\n"
    + "- resuelto: la respuesta era adecuada para la consulta\n"
    + "- no_resuelto: la respuesta no era adecuada o el cliente no obtendría lo que necesita";
  const result = await extractStructuredData(emailBody, prompt, [
    { name: 'efectividad', type: 'string', description: 'resuelto o no_resuelto', isRequired: true },
  ], 'gpt-4o-mini');
  const val = pyStrip(str(dget(result, 'efectividad', ''))).toLowerCase();
  return val === 'resuelto' || val === 'no_resuelto' ? val : 'resuelto';
}

async function evalFollowUp(followUpBody, templateContent, categoria) {
  const prompt = "Eres un evaluador de satisfacción de clientes para Tu Trastero (self-storage).\n\n"
    + `El sistema envió esta respuesta automática al cliente (categoría: ${categoria}):\n`
    + `---\n${templateContent}\n---\n\n`
    + "El cliente ha respondido con el mensaje que recibirás. "
    + "Determina si su consulta quedó resuelta o si sigue necesitando ayuda.\n\n"
    + "Responde ÚNICAMENTE:\n"
    + "- resuelto: el cliente confirma, agradece o no tiene más preguntas sobre el tema\n"
    + "- no_resuelto: el cliente insiste, tiene más dudas o no logró lo que necesitaba\n"
    + "- escalado: el cliente pide hablar con una persona o muestra frustración clara";
  const result = await extractStructuredData(followUpBody, prompt, [
    { name: 'efectividad', type: 'string', description: 'resuelto, no_resuelto o escalado', isRequired: true },
  ], 'gpt-4o-mini');
  const val = pyStrip(str(dget(result, 'efectividad', ''))).toLowerCase();
  return val === 'resuelto' || val === 'no_resuelto' || val === 'escalado' ? val : 'no_resuelto';
}

module.exports = {
  extractStructuredData, classifyBotHumano, classifyCategoria, classifyTipo,
  evalTipo, evalClasif, evalBotHumano, evalEfectividad, evalFollowUp,
};

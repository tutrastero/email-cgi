'use strict';
/*
 * config.js — Variables de entorno y constantes globales (port de config.py).
 * Cuenta: cgi@tutrastero.com. Los IDs de las tablas de Airtable van fijos en el código,
 * como en el original (las variables AT_TBL_* del .env nunca se leyeron).
 */
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
try { process.loadEnvFile(path.join(ROOT, '.env')); } catch (_) { /* sin .env: variables del entorno */ }

const env = (k, d = '') => (process.env[k] !== undefined ? process.env[k] : d);

const OPENAI_BASE_URL = env('OPENAI_BASE_URL', 'https://api.openai.com/v1').replace(/\/+$/, '');
const BITRIX_URL = env('BITRIX_URL');

module.exports = {
  ROOT,
  DATA_DIR: env('DATA_DIR', path.join(ROOT, 'data')),
  PORT: env('PORT', '8002'),

  // ─── Gmail OAuth2 (cuenta cgi@tutrastero.com) ──────────────────────────────────
  GMAIL_CLIENT_ID: env('GMAIL_CLIENT_ID'),
  GMAIL_CLIENT_SECRET: env('GMAIL_CLIENT_SECRET'),
  GMAIL_REFRESH_TOKEN: env('GMAIL_REFRESH_TOKEN'),
  GMAIL_ACCOUNT: 'cgi@tutrastero.com',

  // ─── Airtable ──────────────────────────────────────────────────────────────────
  AIRTABLE_TOKEN: env('AIRTABLE_TOKEN'),
  AIRTABLE_BASE_ID: env('AIRTABLE_BASE_ID', 'appMNiPmgPOBdXZxt'),
  AT_TBL_CLASIFICACION: 'tblKSSUdMWhL1n2Sw', // Clasificación
  AT_TBL_DATOS_EXTRAIDOS: 'tblFsUGpeqIvAnEVh', // Datos extraídos
  AT_TBL_DEFINICIONES: 'tblcU03Ozh0QzuRGe', // BC_Definiciones
  AT_TBL_EJEMPLOS_BOT_HUMANO: 'tbl7KdLEUJsSyWVD1', // BC_Ejemplos Bot_Humano
  AT_TBL_EJEMPLOS_CLASIF: 'tblFs49ab5AFo4x4r', // BC_Ejemplos Clasificación
  AT_TBL_EJEMPLOS_TIPO: 'tblUJTvQ8FWoYxkx5', // BC_Ejemplos Tipo
  AT_TBL_CENTROS: 'tbl2vbsg29v94Qjgf', // BC_Centros

  // ─── Bitrix24 ──────────────────────────────────────────────────────────────────
  BITRIX_URL,
  BITRIX_PORTAL_URL: BITRIX_URL ? BITRIX_URL.split('/rest/')[0] : '',

  // ─── OpenAI ────────────────────────────────────────────────────────────────────
  OPENAI_KEY: env('OPENAI_KEY'),
  OPENAI_MODEL: 'gpt-4.1',
  OPENAI_BASE_URL,

  // ─── Correo de clasificación (escenario 1.0) ───────────────────────────────────
  CLASIFICACION_TO: ['iacgi@tutrastero.com', 'sistemas@tutrastero.com'],
  CLASIFICACION_FROM: 'cgi@tutrastero.com',

  // ─── Gmail Push Notifications (Pub/Sub) ────────────────────────────────────────
  PUBSUB_TOPIC: env('PUBSUB_TOPIC'), // projects/{project_id}/topics/{topic_name}
  PUBSUB_TOKEN: env('PUBSUB_TOKEN'),

  // ─── Telegram — alertas de error ───────────────────────────────────────────────
  TELEGRAM_BOT_TOKEN: env('TELEGRAM_BOT_TOKEN'),
  TELEGRAM_CHAT_ID: env('TELEGRAM_CHAT_ID'),

  // ─── Bitly — acortador de URLs ─────────────────────────────────────────────────
  BITLY_TOKEN: env('BITLY_TOKEN'),

  // ─── Detección de hilo roto (asunto reescrito por el cliente) ──────────────────
  HILO_ROTO_VENTANA_HORAS: Number.parseInt(env('HILO_ROTO_VENTANA_HORAS', '72'), 10),

  // ─── Auth compartida con Monitor Global (copiada junto a la app) ───────────────
  USERS_FILE: env('USERS_FILE', path.join(ROOT, 'data', 'users.json')),
  SSO_SHARED_SECRET: env('SSO_SHARED_SECRET'),

  // Solo para las pruebas locales: escala las esperas de 60 s / 180 s del original.
  SLEEP_SCALE: Number(env('SLEEP_SCALE', '1')),

  // ─── Filtro de remitentes — correos que nunca se procesan ──────────────────────
  EMAIL_BLACKLIST_CONTAINS: [
    '@telefacil.com',
    'noreply@',
    'no-reply@',
    '@e.fundacionmapfre.org',
    '@alcobendas.org',
    '@hyperionup.com',
    'newsletter',
    'info@necesitasrespirar.com',
    '@norauto.es',
    'noreply.',
    'dimitri@lcd-phone.com',
    'mailer-daemon@googlemail.com',
    'raquel.diaz-malaguilla.gonzalez@showheroes.com',
    'marketing@navarroynavarro.es',
    'info@infofranquicias.com',
  ],
};

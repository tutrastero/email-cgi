'use strict';
/* telegram.js — Alertas por Telegram (port de services/telegram.py). Nunca rompe el flujo principal. */
const config = require('./config');
const { request } = require('./http');

async function sendAlert(msg) {
  if (!config.TELEGRAM_BOT_TOKEN || !config.TELEGRAM_CHAT_ID) return;
  try {
    await request('POST', `https://api.telegram.org/bot${config.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      json: { chat_id: config.TELEGRAM_CHAT_ID, text: msg, parse_mode: 'Markdown' },
      timeoutMs: 8000,
    });
  } catch (_) { /* nunca romper el flujo por un fallo de Telegram */ }
}

module.exports = { sendAlert };

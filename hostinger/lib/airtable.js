'use strict';
/* airtable.js — Cliente de la API REST de Airtable (port de services/airtable.py). */
const config = require('./config');
const { request } = require('./http');

const base = () => `https://api.airtable.com/v0/${config.AIRTABLE_BASE_ID}`;
const headers = () => ({ Authorization: `Bearer ${config.AIRTABLE_TOKEN}`, 'Content-Type': 'application/json' });

// Busca registros con una fórmula de Airtable. `fields` filtra en cliente, como el original.
async function searchRecords(tableId, formula, { fields = null, maxRecords = 1, view = null } = {}) {
  const params = { filterByFormula: formula, maxRecords: String(maxRecords) };
  if (view) params.view = view;
  const res = await request('GET', `${base()}/${tableId}`, { headers: headers(), params });
  res.raiseForStatus();
  const records = (await res.json()).records || [];
  if (fields && records.length) {
    for (const rec of records) {
      rec.fields = Object.fromEntries(Object.entries(rec.fields).filter(([k]) => fields.includes(k)));
    }
  }
  return records;
}

async function createRecord(tableId, fields) {
  const res = await request('POST', `${base()}/${tableId}`, { headers: headers(), json: { fields } });
  res.raiseForStatus();
  return res.json();
}

// PATCH: solo toca los campos indicados.
async function updateRecord(tableId, recordId, fields) {
  const res = await request('PATCH', `${base()}/${tableId}/${recordId}`, { headers: headers(), json: { fields } });
  res.raiseForStatus();
  return res.json();
}

// Actualiza si hay recordId, crea si no. Ignora null y "" para no borrar datos existentes.
async function upsertRecord(tableId, recordId, fields) {
  const clean = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== null && v !== undefined && v !== ''));
  if (!Object.keys(clean).length) return {};
  if (recordId) return updateRecord(tableId, recordId, clean);
  return createRecord(tableId, clean);
}

module.exports = { searchRecords, createRecord, updateRecord, upsertRecord };

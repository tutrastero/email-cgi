'use strict';
/* bitrix.js — Cliente de la REST API de Bitrix24 por webhook entrante (port de services/bitrix.py). */
const config = require('./config');
const { request } = require('./http');

const CREATED_BY_ID = 6358;

async function apiCall(method, params = {}) {
  const url = `${config.BITRIX_URL.replace(/\/+$/, '')}/${method}`;
  const res = await request('POST', url, { json: params || {} });
  res.raiseForStatus();
  return res.json();
}

async function searchContactsByEmail(email) {
  const data = await apiCall('crm.contact.list', {
    limit: 1,
    order: { DATE_CREATE: 'DESC' },
    filter: { EMAIL: email },
    select: ['ID', 'NAME', 'LAST_NAME', 'PHONE', 'EMAIL', 'ASSIGNED_BY_ID'],
  });
  return data.result || [];
}

const createContact = (fields) => apiCall('crm.contact.add', { fields });
const createCrmItem = (entityTypeId, fields) => apiCall('crm.item.add', { entityTypeId, fields });
const updateCrmItem = (entityTypeId, itemId, fields) => apiCall('crm.item.update', { entityTypeId, id: itemId, fields });

async function addTimelineComment(entityType, entityId, comment, files = null) {
  const fields = { ENTITY_ID: entityId, ENTITY_TYPE: entityType, COMMENT: comment };
  if (files && files.length) fields.FILES = files;
  return apiCall('crm.timeline.comment.add', { fields });
}

async function findEmailActivity(subject, fromEmail, contactId = null) {
  if (contactId) {
    const data = await apiCall('crm.activity.list', {
      order: { ID: 'DESC' },
      filter: { OWNER_TYPE_ID: 3, OWNER_ID: Number.parseInt(contactId, 10), '%SUBJECT': subject },
      select: ['ID', 'SUBJECT', 'TYPE_ID', 'COMMUNICATIONS'],
      start: 0,
    });
    const results = data.result || [];
    if (results.length) return Number.parseInt(results[0].ID, 10);
  }
  const data = await apiCall('crm.activity.list', {
    order: { ID: 'DESC' },
    filter: { '%SUBJECT': subject },
    select: ['ID', 'SUBJECT', 'TYPE_ID', 'COMMUNICATIONS'],
    start: 0,
  });
  const results = data.result || [];
  for (const act of results) {
    for (const comm of act.COMMUNICATIONS || []) {
      if (String(comm.VALUE || '').toLowerCase() === fromEmail.toLowerCase()) return Number.parseInt(act.ID, 10);
    }
  }
  return results.length ? Number.parseInt(results[0].ID, 10) : null;
}

async function findLeadByContact(contactId) {
  const data = await apiCall('crm.lead.list', {
    order: { ID: 'DESC' },
    filter: { CONTACT_ID: Number.parseInt(contactId, 10) },
    select: ['ID'],
  });
  const results = data.result || [];
  return results.length ? Number.parseInt(results[0].ID, 10) : null;
}

const bindActivityToItem = (activityId, entityTypeId, entityId) => apiCall('crm.activity.binding.add', {
  activityId, entityTypeId, entityId: Number.parseInt(entityId, 10),
});

// Próximo día laboral (L-V) a las 09:00 de Madrid, con el offset para Bitrix24.
function nextBusinessDayDeadline(now = new Date()) {
  const ymd = (d) => Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(d).map((x) => [x.type, x.value]));
  const t = ymd(now);
  const d = new Date(Date.UTC(Number(t.year), Number(t.month) - 1, Number(t.day) + 1));
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() + 1);
  const Y = d.getUTCFullYear();
  const M = String(d.getUTCMonth() + 1).padStart(2, '0');
  const D = String(d.getUTCDate()).padStart(2, '0');
  // offset de Madrid ese día a las 09:00
  const probe = new Date(`${Y}-${M}-${D}T09:00:00Z`);
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Madrid', timeZoneName: 'longOffset' }).formatToParts(probe).map((x) => [x.type, x.value]));
  const off = (parts.timeZoneName || 'GMT+01:00').replace('GMT', '') || '+00:00';
  const offset = off.length === 3 ? `${off}:00` : off;
  return `${Y}-${M}-${D}T09:00:00${offset}`;
}

async function createTask({ title, responsibleId, entityTypeId, entityId, description = '', deadline = null }) {
  return apiCall('tasks.task.add', {
    fields: {
      TITLE: title,
      CREATED_BY: CREATED_BY_ID,
      RESPONSIBLE_ID: responsibleId,
      DESCRIPTION: description,
      DEADLINE: deadline || nextBusinessDayDeadline(),
      UF_CRM_TASK: [`T${Number(entityTypeId).toString(16).toUpperCase()}_${entityId}`],
    },
  });
}

module.exports = {
  apiCall, searchContactsByEmail, createContact, createCrmItem, updateCrmItem, addTimelineComment,
  findEmailActivity, findLeadByContact, bindActivityToItem, nextBusinessDayDeadline, createTask,
};

// Pure merge rules, no DOM, no storage. State = { entities: {id: entity}, ledger: {id: record} }.
// Entity: { id, entity, fields: {name: {value, hlc}}, deleted: {value, hlc} | null, conflicts: [] }
// Ledger record: { id, entity, data, created: hlc, device_id, correction_of, voided_at, void_reason, void_hlc }
import { compareHLC, hlcKey } from './hlc.js';

export function emptyState() { return { entities: {}, ledger: {} }; }

export function newId(prefix) {
  const u = (globalThis.crypto && crypto.randomUUID) ? crypto.randomUUID() : fallbackUUID();
  return prefix ? prefix + '_' + u : u;
}
function fallbackUUID() {
  const h = () => Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0');
  return h() + h() + '-' + h() + '-4' + h().slice(1) + '-' + h() + '-' + h() + h() + h();
}

export function isLedger(config, entity) { return config.ledgerEntities.includes(entity); }

// Applies one op. Returns {changed, conflict?, rejected?}. Idempotent: the same op applied twice changes nothing.
export function applyOp(state, op, config) {
  if (isLedger(config, op.entity)) return applyLedger(state, op);
  return applyEntity(state, op);
}

function applyLedger(state, op) {
  const cur = state.ledger[op.record_id];
  if (op.op === 'create') {
    if (cur && cur.data) return { changed: false };
    const rec = cur || { id: op.record_id, entity: op.entity, voided_at: null, void_reason: null, void_hlc: null };
    rec.data = op.payload.data;
    rec.created = op.hlc;
    rec.device_id = op.device_id;
    rec.correction_of = op.payload.correction_of || null;
    state.ledger[op.record_id] = rec;
    return { changed: true };
  }
  if (op.op === 'void') {
    // a void may arrive before its create (ops from different devices); keep a placeholder
    const rec = cur || (state.ledger[op.record_id] = { id: op.record_id, entity: op.entity, data: null, created: null,
      device_id: null, correction_of: null, voided_at: null, void_reason: null, void_hlc: null });
    if (rec.voided_at !== null) return { changed: false };
    rec.voided_at = op.hlc.ts;
    rec.void_reason = (op.payload && op.payload.reason) || 'voided';
    rec.void_hlc = op.hlc;
    return { changed: true };
  }
  // money is never edited in place
  return { changed: false, rejected: 'ledger records accept only create and void' };
}

function applyEntity(state, op) {
  let e = state.entities[op.record_id];
  if (!e) e = state.entities[op.record_id] = { id: op.record_id, entity: op.entity, fields: {}, deleted: null, conflicts: [] };
  let changed = false, conflict = null;
  const incoming = op.op === 'void' ? { __deleted: true } : (op.payload.fields || {});
  const base = (op.payload && op.payload.base) || {};
  for (const name of Object.keys(incoming)) {
    const slot = name === '__deleted' ? 'deleted' : null;
    const cur = slot ? e.deleted : e.fields[name];
    const next = { value: incoming[name], hlc: op.hlc };
    if (!cur) { setSlot(e, name, next); changed = true; continue; }
    const cmp = compareHLC(op.hlc, cur.hlc);
    if (cmp === 0) continue; // same op again
    // concurrent: the editing device had not seen the value it is overwriting (or saw none),
    // and that value came from another device
    const sawKey = base[name];
    const concurrent = cur.hlc.dev !== op.hlc.dev && sawKey !== hlcKey(cur.hlc) && name !== '__deleted' &&
      !sameValue(cur.value, next.value);
    if (cmp > 0) { setSlot(e, name, next); changed = true; }
    if (concurrent) {
      const winner = cmp > 0 ? next : cur, loser = cmp > 0 ? cur : next;
      if (!e.conflicts.some(k => k.field === name && hlcKey(k.loser.hlc) === hlcKey(loser.hlc))) {
        conflict = { field: name, winner, loser };
        e.conflicts.push(conflict);
        changed = true;
      }
    }
  }
  return { changed, conflict };
}

function setSlot(e, name, v) { if (name === '__deleted') e.deleted = v; else e.fields[name] = v; }
function sameValue(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

// Read helpers for UI / later accounting
export function entityValues(e) {
  const out = { id: e.id };
  for (const k of Object.keys(e.fields)) out[k] = e.fields[k].value;
  return out;
}
export function isDeleted(e) { return !!(e.deleted && e.deleted.value); }
export function activeLedger(state, entity) {
  return Object.values(state.ledger).filter(r => r.entity === entity && r.data && r.voided_at === null);
}

// Merges a whole snapshot state into local state (used when a new snapshot appears on Drive).
export function mergeState(into, from) {
  for (const e of Object.values(from.entities || {})) {
    let cur = into.entities[e.id];
    if (!cur) { into.entities[e.id] = JSON.parse(JSON.stringify(e)); continue; }
    for (const [k, v] of Object.entries(e.fields)) {
      if (!cur.fields[k] || compareHLC(v.hlc, cur.fields[k].hlc) > 0) cur.fields[k] = v;
    }
    if (e.deleted && (!cur.deleted || compareHLC(e.deleted.hlc, cur.deleted.hlc) > 0)) cur.deleted = e.deleted;
    for (const c of e.conflicts || []) {
      if (!cur.conflicts.some(k => k.field === c.field && hlcKey(k.loser.hlc) === hlcKey(c.loser.hlc))) cur.conflicts.push(c);
    }
  }
  for (const r of Object.values(from.ledger || {})) {
    const cur = into.ledger[r.id];
    if (!cur) { into.ledger[r.id] = JSON.parse(JSON.stringify(r)); continue; }
    if (!cur.data && r.data) Object.assign(cur, { data: r.data, created: r.created, device_id: r.device_id, correction_of: r.correction_of });
    if (cur.voided_at === null && r.voided_at !== null) Object.assign(cur, { voided_at: r.voided_at, void_reason: r.void_reason, void_hlc: r.void_hlc });
  }
  return into;
}

// Resolves a conflict: keep the shown winner, or re-apply the other value as a new local edit.
export function dropConflict(e, field) { e.conflicts = e.conflicts.filter(c => c.field !== field); }

// Local storage. One store API over two backends: IndexedDB (browser) and memory (tests, fallback).
// Stores: entities, ledger, outbox, applied_ops, meta. Every local action = apply + outbox in one write.
import { applyOp, emptyState, mergeState } from './merge.js';

const STORES = ['entities', 'ledger', 'outbox', 'applied_ops', 'meta'];

export function memoryBackend() {
  const m = Object.fromEntries(STORES.map(s => [s, new Map()]));
  return {
    async all(s) { return [...m[s].values()].map(v => structuredClone(v)); },
    async get(s, k) { const v = m[s].get(k); return v === undefined ? undefined : structuredClone(v); },
    async write(puts, dels = []) {
      for (const [s, k, v] of puts) m[s].set(k, structuredClone(v));
      for (const [s, k] of dels) m[s].delete(k);
    }
  };
}

export async function idbBackend(dbName) {
  if (navigator.storage && navigator.storage.persist) { try { await navigator.storage.persist(); } catch (e) { /* not granted: data still kept */ } }
  const db = await new Promise((ok, no) => {
    const r = indexedDB.open(dbName, 1);
    r.onupgradeneeded = () => { for (const s of STORES) if (!r.result.objectStoreNames.contains(s)) r.result.createObjectStore(s); };
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
  const req = (q) => new Promise((ok, no) => { q.onsuccess = () => ok(q.result); q.onerror = () => no(q.error); });
  return {
    async all(s) { return req(db.transaction(s).objectStore(s).getAll()); },
    async get(s, k) { return req(db.transaction(s).objectStore(s).get(k)); },
    async write(puts, dels = []) {
      const names = [...new Set([...puts.map(p => p[0]), ...dels.map(d => d[0])])];
      if (!names.length) return;
      const tx = db.transaction(names, 'readwrite');
      for (const [s, k, v] of puts) tx.objectStore(s).put(v, k);
      for (const [s, k] of dels) tx.objectStore(s).delete(k);
      await new Promise((ok, no) => { tx.oncomplete = ok; tx.onerror = () => no(tx.error); tx.onabort = () => no(tx.error); });
    }
  };
}

export async function openStore(backend, config) {
  const state = emptyState();
  for (const e of await backend.all('entities')) state.entities[e.id] = e;
  for (const r of await backend.all('ledger')) state.ledger[r.id] = r;
  const applied = new Map((await backend.all('applied_ops')).map(a => [a.op_id, a]));

  function touched(op) {
    return config.ledgerEntities.includes(op.entity)
      ? ['ledger', op.record_id, state.ledger[op.record_id]]
      : ['entities', op.record_id, state.entities[op.record_id]];
  }

  return {
    state,
    isApplied(opId) { return applied.has(opId); },

    async commitLocal(op) {
      const res = applyOp(state, op, config);
      if (res.rejected) throw new Error(res.rejected);
      const a = { op_id: op.op_id, dev: op.device_id, seq: op.seq };
      applied.set(op.op_id, a);
      await backend.write([touched(op), ['applied_ops', op.op_id, a],
        ['outbox', op.op_id, { ...op, status: 'pending', attempts: 0, last_error: null }],
        ['meta', 'seq', op.seq], ['meta', 'hlc', op.hlc]]);
      return res;
    },

    async applyRemote(op) {
      if (applied.has(op.op_id)) return { changed: false, duplicate: true };
      const res = applyOp(state, op, config);
      const a = { op_id: op.op_id, dev: op.device_id, seq: op.seq };
      applied.set(op.op_id, a);
      await backend.write([touched(op), ['applied_ops', op.op_id, a]]);
      return res;
    },

    async mergeSnapshot(snap) {
      mergeState(state, snap.state);
      const puts = [...Object.values(state.entities).map(e => ['entities', e.id, e]),
        ...Object.values(state.ledger).map(r => ['ledger', r.id, r])];
      await backend.write(puts);
    },

    async saveEntity(e) { await backend.write([['entities', e.id, e]]); },
    async outbox() { return (await backend.all('outbox')).sort((a, b) => a.seq - b.seq); },
    async pending() { return (await this.outbox()).filter(o => o.status !== 'synced'); },
    async markOutbox(ids, status, error = null) {
      const all = await this.outbox();
      const puts = all.filter(o => ids.includes(o.op_id)).map(o => ['outbox', o.op_id,
        { ...o, status, attempts: o.attempts + (status === 'failed' ? 1 : 0), last_error: error }]);
      await backend.write(puts);
    },
    // after a snapshot includes ops up to included[dev], those ops no longer need tracking
    async prune(included, selfDev) {
      const dels = [];
      for (const a of applied.values()) if (included[a.dev] !== undefined && a.seq <= included[a.dev]) { dels.push(['applied_ops', a.op_id]); applied.delete(a.op_id); }
      for (const o of await this.outbox()) if (o.status === 'synced' && included[selfDev] !== undefined && o.seq <= included[selfDev]) dels.push(['outbox', o.op_id]);
      await backend.write([], dels);
    },
    async getMeta(k) { return backend.get('meta', k); },
    async setMeta(k, v) { await backend.write([['meta', k, v]]); }
  };
}

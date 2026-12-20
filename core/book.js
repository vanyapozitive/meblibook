// Local actions → ops. The only place that creates ops, so every change goes through the outbox.
import { newId, isLedger } from './merge.js';
import { createHLC, hlcKey } from './hlc.js';

export async function openBook(store, config, deviceId) {
  const hlc = createHLC(deviceId);
  hlc.restore(await store.getMeta('hlc'));
  let seq = (await store.getMeta('seq')) || 0;

  async function commit(entity, record_id, op, payload) {
    seq += 1;
    const o = { op_id: newId('op'), product: config.productId, device_id: deviceId, seq,
      entity, record_id, op, hlc: hlc.now(), payload };
    const res = await store.commitLocal(o);
    return { op: o, res };
  }

  return {
    hlc,
    deviceId,
    async create(entity, fields) {
      if (isLedger(config, entity)) throw new Error('use addMoney for ' + entity);
      const id = newId(entity.slice(0, 3));
      await commit(entity, id, 'create', { fields });
      return id;
    },
    // base = what this device saw for each edited field, so concurrent edits can be detected
    async update(entity, id, fields) {
      const e = store.state.entities[id];
      const base = {};
      for (const k of Object.keys(fields)) base[k] = e && e.fields[k] ? hlcKey(e.fields[k].hlc) : '';
      await commit(entity, id, 'update', { fields, base });
    },
    async remove(entity, id) { await commit(entity, id, 'void', {}); },

    async addMoney(entity, data, correction_of = null) {
      if (!isLedger(config, entity)) throw new Error(entity + ' is not money');
      const id = newId(entity.slice(0, 3));
      await commit(entity, id, 'create', { data, correction_of });
      return id;
    },
    async voidMoney(entity, id, reason) { await commit(entity, id, 'void', { reason }); },
    // «Виправити»: void the old record and add a new one that points to it
    async correctMoney(entity, id, newData, reason = 'виправлено') {
      await commit(entity, id, 'void', { reason });
      return this.addMoney(entity, newData, id);
    },
    async keepConflictWinner(id, field) {
      const e = store.state.entities[id];
      e.conflicts = e.conflicts.filter(c => c.field !== field);
      await store.saveEntity(e);
    },
    async takeConflictOther(entity, id, field) {
      const e = store.state.entities[id];
      const c = e.conflicts.find(k => k.field === field);
      e.conflicts = e.conflicts.filter(k => k.field !== field);
      await store.saveEntity(e);
      if (c) await this.update(entity, id, { [field]: c.loser.value });
    }
  };
}

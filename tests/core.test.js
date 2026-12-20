import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PRODUCT } from '../config/product.js';
import { openStore, memoryBackend } from '../core/db.js';
import { openBook } from '../core/book.js';
import { createSync, createMirror, withRetry } from '../core/sync.js';
import { createHLC, compareHLC } from '../core/hlc.js';
import { activeLedger, entityValues, applyOp, emptyState } from '../core/merge.js';
import { createMockCloud, createMockDrive } from './mock-drive.js';

const noSleep = async () => {};
async function device(cloud, id, opts = {}) {
  const store = await openStore(memoryBackend(), PRODUCT);
  const book = await openBook(store, PRODUCT, id);
  const drive = createMockDrive(cloud, opts);
  const sync = createSync({ store, drive, config: PRODUCT, deviceId: id, deviceLabel: id, book, sleep: noSleep, random: () => 0 });
  return { store, book, drive, sync };
}
const val = (d, id) => entityValues(d.store.state.entities[id]);

test('same op applied twice changes nothing; repeated sync does not duplicate', async () => {
  const cloud = createMockCloud();
  const a = await device(cloud, 'devA'), b = await device(cloud, 'devB');
  await a.book.addMoney('payments', { object_id: 'o1', amount: 15000, currency: 'UAH', wallet_id: 'wal_cash_uah' });
  await a.sync.sync();
  await b.sync.sync(); await b.sync.sync(); await b.sync.sync();
  assert.equal(activeLedger(b.store.state, 'payments').length, 1);
  const op = (await a.store.outbox())[0];
  const r = await b.store.applyRemote(op);
  assert.equal(r.duplicate, true);
});

test('two devices edit different fields of one object: both kept, no conflict', async () => {
  const cloud = createMockCloud();
  const a = await device(cloud, 'devA'), b = await device(cloud, 'devB');
  const id = await a.book.create('objects', { title: 'Кухня', status: 'Заявка' });
  await a.sync.sync(); await b.sync.sync();
  await a.book.update('objects', id, { title: 'Кухня Шевченка 14' });
  await b.book.update('objects', id, { status: 'Монтаж' });
  await a.sync.sync(); await b.sync.sync(); await a.sync.sync();
  for (const d of [a, b]) {
    assert.deepEqual({ title: val(d, id).title, status: val(d, id).status }, { title: 'Кухня Шевченка 14', status: 'Монтаж' });
    assert.equal(d.store.state.entities[id].conflicts.length, 0);
  }
});

test('two devices edit the same field offline: conflict shown, same winner everywhere', async () => {
  const cloud = createMockCloud();
  const a = await device(cloud, 'devA'), b = await device(cloud, 'devB');
  const id = await a.book.create('objects', { status: 'Заявка' });
  await a.sync.sync(); await b.sync.sync();
  await a.book.update('objects', id, { status: 'Замір' });
  await b.book.update('objects', id, { status: 'Монтаж' });
  await a.sync.sync(); await b.sync.sync(); await a.sync.sync();
  assert.equal(val(a, id).status, val(b, id).status);
  for (const d of [a, b]) {
    const c = d.store.state.entities[id].conflicts;
    assert.equal(c.length, 1);
    assert.equal(c[0].field, 'status');
  }
  // «Взяти інше» resolves it as a normal edit that wins everywhere
  const other = a.store.state.entities[id].conflicts[0].loser.value;
  await a.book.takeConflictOther('objects', id, 'status');
  await a.sync.sync(); await b.sync.sync();
  assert.equal(val(a, id).status, other);
  assert.equal(val(b, id).status, other);
});

test('payment correction = void + new record with correction_of; money is never edited in place', async () => {
  const cloud = createMockCloud();
  const a = await device(cloud, 'devA'), b = await device(cloud, 'devB');
  const p1 = await a.book.addMoney('payments', { amount: 15000, currency: 'UAH' });
  const p2 = await a.book.correctMoney('payments', p1, { amount: 16000, currency: 'UAH' }, 'помилка в сумі');
  await a.sync.sync(); await b.sync.sync();
  const s = b.store.state;
  assert.equal(s.ledger[p1].voided_at !== null, true);
  assert.equal(s.ledger[p1].void_reason, 'помилка в сумі');
  assert.equal(s.ledger[p1].data.amount, 15000);
  assert.equal(s.ledger[p2].correction_of, p1);
  assert.deepEqual(activeLedger(s, 'payments').map(r => r.data.amount), [16000]);
  const st = emptyState();
  const res = applyOp(st, { entity: 'payments', record_id: 'x', op: 'update', payload: {}, hlc: { ts: 1, c: 0, dev: 'd' } }, PRODUCT);
  assert.ok(res.rejected);
});

test('void that arrives before its create still ends voided', () => {
  const st = emptyState();
  const h = (ts) => ({ ts, c: 0, dev: 'd' });
  applyOp(st, { entity: 'payments', record_id: 'p', op: 'void', payload: { reason: 'r' }, hlc: h(2) }, PRODUCT);
  applyOp(st, { entity: 'payments', record_id: 'p', op: 'create', payload: { data: { amount: 5 } }, hlc: h(1) }, PRODUCT);
  assert.equal(activeLedger(st, 'payments').length, 0);
  assert.equal(st.ledger.p.data.amount, 5);
});

test('network errors (HTTP 0) and a manifest race (412) are retried; sync completes', async () => {
  const cloud = createMockCloud();
  const other = await device(cloud, 'devX');
  await other.sync.sync(); // manifest exists
  const failures = [
    { method: 'readManifest', status: 0, times: 2 },
    { method: 'writeDelta', status: 503, times: 1 },
    // another device writes the manifest between our read and our write
    { method: 'updateManifest', status: 412, times: 1, before: () => {} }
  ];
  const a = await device(cloud, 'devA', { failures });
  await a.book.create('objects', { title: 'Шафа' });
  await a.sync.sync();
  assert.equal((await a.store.pending()).length, 0);
  const m = JSON.parse(cloud.findByName('manifest.json')[0][1].data);
  assert.ok(m.devices.devA.delta_file_id);
});

test('real etag race: manifest changed by someone else between read and write → retry keeps both devices', async () => {
  const cloud = createMockCloud();
  const a = await device(cloud, 'devA'), b = await device(cloud, 'devB');
  await a.book.create('objects', { title: 'A' });
  await b.book.create('objects', { title: 'B' });
  const realUpdate = a.drive.updateManifest.bind(a.drive);
  let once = true;
  a.drive.updateManifest = async (m, data) => { if (once) { once = false; await b.sync.sync(); } return realUpdate(m, data); };
  await a.sync.sync();
  const m = JSON.parse(cloud.findByName('manifest.json')[0][1].data);
  assert.ok(m.devices.devA && m.devices.devB);
});

test('outbox is marked synced only after the manifest is written', async () => {
  const cloud = createMockCloud();
  const a = await device(cloud, 'devA', { failures: [{ method: 'updateManifest', status: 400, times: 1 }] });
  await a.book.create('objects', { title: 'Тумба' });
  await assert.rejects(a.sync.sync());
  assert.equal((await a.store.pending()).length, 1);
  await a.sync.sync();
  assert.equal((await a.store.pending()).length, 0);
});

test('401 → one token refresh, then «sign in again»', async () => {
  let refreshes = 0;
  const fn = async () => { throw Object.assign(new Error('x'), { status: 401 }); };
  await assert.rejects(withRetry(fn, { sleep: noSleep, onAuth: async () => { refreshes++; } }), (e) => e.needsSignIn === true);
  assert.equal(refreshes, 1);
});

test('compaction: snapshot replaces old deltas, a new device gets the full state from it', async () => {
  const cloud = createMockCloud();
  const a = await device(cloud, 'devA'), b = await device(cloud, 'devB');
  for (let i = 0; i < 30; i++) await a.book.addMoney('expenses', { amount: i + 1, currency: 'UAH' });
  await a.sync.sync();
  for (let i = 0; i < 25; i++) await b.book.addMoney('payments', { amount: 100, currency: 'UAH' });
  await b.sync.sync(); // 55 ops seen → compacts
  const m = JSON.parse(cloud.findByName('manifest.json')[0][1].data);
  assert.ok(m.snapshot && m.snapshot.file_id);
  const c = await device(cloud, 'devC');
  await c.sync.sync();
  assert.equal(activeLedger(c.store.state, 'expenses').length, 30);
  assert.equal(activeLedger(c.store.state, 'payments').length, 25);
  // second compaction removes the first snapshot file
  for (let i = 0; i < 55; i++) await c.book.addMoney('payments', { amount: 1, currency: 'UAH' });
  await c.sync.sync();
  const m2 = JSON.parse(cloud.findByName('manifest.json')[0][1].data);
  assert.notEqual(m2.snapshot.file_id, m.snapshot.file_id);
  assert.equal(cloud.files.has(m.snapshot.file_id), false);
  await a.sync.sync();
  assert.equal(activeLedger(a.store.state, 'payments').length, 80);
});

test('HLC: a phone with the clock 1 hour behind still orders after what it has seen', () => {
  const fast = createHLC('A', () => 10_000_000), slow = createHLC('B', () => 10_000_000 - 3_600_000);
  const s1 = fast.now();
  slow.receive(s1);
  const s2 = slow.now();
  assert.equal(compareHLC(s2, s1), 1);
});

test('mirror: 10 quick changes → 1 batch run', async () => {
  let runs = 0, timers = [];
  const m = createMirror(async () => { runs++; }, 1000, { now: () => 0, setTimer: (f) => { timers.push(f); return timers.length; } });
  for (let i = 0; i < 10; i++) m.request();
  assert.equal(timers.length, 1);
  await timers[0]();
  assert.equal(runs, 1);
});

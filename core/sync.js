// Sync engine: pull → dedupe → merge → push → manifest CAS → (compaction). No DOM.
// Drive layout: manifest.json, snapshot-*.json.gz, deltas/dev_<id>.jsonl (each device rewrites only its own), media/.
// Manifest: { schema_version, product, updated_at, snapshot: {file_id, included: {dev: seq}, sha256} | null,
//             devices: { dev: {label, last_seen, last_seq, delta_file_id} } }
import { httpError } from './drive.js';

const RETRYABLE = new Set([0, 408, 409, 412, 429]);
export const isRetryable = (s) => RETRYABLE.has(s) || s >= 500;

export async function withRetry(fn, { retries = 4, baseMs = 500, sleep, random = Math.random, onAuth } = {}) {
  let attempt = 0, refreshed = false;
  for (;;) {
    try { return await fn(); } catch (err) {
      const s = err && typeof err.status === 'number' ? err.status : 0;
      if (s === 401 && onAuth && !refreshed) { refreshed = true; await onAuth(); continue; }
      if (s === 401) throw Object.assign(err, { needsSignIn: true });
      if (!isRetryable(s) || attempt >= retries) throw err;
      await sleep(baseMs * 2 ** attempt + random() * 250);
      attempt++;
    }
  }
}

export async function gzip(text) {
  const s = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}
export async function gunzip(bytes) {
  const s = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(s).text();
}
async function sha256(bytes) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...h].map(b => b.toString(16).padStart(2, '0')).join('');
}

export function createSync({ store, drive, config, deviceId, deviceLabel, book, token,
  sleep = (ms) => new Promise(r => setTimeout(r, ms)), random = Math.random, mirror = null, onStatus = () => {} }) {
  const R = (fn) => withRetry(fn, { sleep, random, onAuth: token && token.refresh ? () => token.refresh() : null });
  let running = null, lastMirror = 0;

  async function manifest() {
    let m = await R(() => drive.readManifest());
    if (!m) m = await R(() => drive.createManifest({ schema_version: config.schemaVersion, product: config.productId,
      updated_at: Date.now(), snapshot: null, devices: {} }));
    if (m.data.product !== config.productId) throw new Error('чужа папка застосунку');
    return m;
  }

  // CAS: re-read the manifest on every attempt, apply the change, write with If-Match; 412 → retry
  async function casManifest(change) {
    return R(async () => {
      const m = await drive.readManifest();
      if (!m) throw httpError(409, 'manifest missing');
      const data = change(structuredClone(m.data));
      if (data === null) return null;
      data.updated_at = Date.now();
      await drive.updateManifest(m, data);
      return data;
    });
  }

  async function ownDelta(included) {
    const from = included[deviceId] || 0;
    return (await store.outbox()).filter(o => o.seq > from)
      .map(({ status, attempts, last_error, ...op }) => JSON.stringify(op)).join('\n');
  }

  async function syncOnce() {
    onStatus({ state: 'syncing' });
    let m = await manifest();
    let included = (await store.getMeta('included')) || {};

    // 1. new snapshot from another device
    const snap = m.data.snapshot;
    if (snap && snap.file_id !== await store.getMeta('snapshot_file')) {
      const bytes = await R(() => drive.readBytes(snap.file_id));
      if (snap.sha256 && await sha256(bytes) !== snap.sha256) throw new Error('пошкоджений знімок на Drive');
      const body = JSON.parse(await gunzip(bytes));
      await store.mergeSnapshot(body);
      included = snap.included;
      await store.setMeta('included', included);
      await store.setMeta('snapshot_file', snap.file_id);
    }

    // 2. pull other devices' deltas, dedupe by op_id
    let deltaOps = 0;
    const maxSeen = {};
    for (const [dev, d] of Object.entries(m.data.devices || {})) {
      if (dev === deviceId || !d.delta_file_id) continue;
      const text = await R(() => drive.readText(d.delta_file_id));
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        const op = JSON.parse(line);
        if (op.seq <= (included[dev] || 0)) continue;
        deltaOps++;
        maxSeen[dev] = Math.max(maxSeen[dev] || 0, op.seq);
        if (store.isApplied(op.op_id)) continue;
        if (book) book.hlc.receive(op.hlc);
        await store.applyRemote(op);
      }
    }

    // 3. push: rewrite own delta file whole (Drive cannot append), then CAS the manifest,
    //    and only after that mark the outbox as synced
    const pending = await store.pending();
    const me = m.data.devices[deviceId];
    if (pending.length || !me) {
      const text = await ownDelta(included);
      const fileId = await R(() => drive.writeDelta(me && me.delta_file_id, 'dev_' + deviceId + '.jsonl', text));
      const lastSeq = (await store.getMeta('seq')) || 0;
      await casManifest((data) => {
        data.devices[deviceId] = { label: deviceLabel, last_seen: Date.now(), last_seq: lastSeq, delta_file_id: fileId };
        return data;
      });
      await store.markOutbox(pending.map(o => o.op_id), 'synced');
    }
    const own = (await store.outbox()).filter(o => o.seq > (included[deviceId] || 0)).length;
    deltaOps += own;

    // 4. compaction: snapshot → CAS manifest → only then delete the old snapshot.
    //    Other devices' delta files are never deleted here: each owner trims its own on the next push.
    if (deltaOps >= config.drive.compactAfterOps) await compact(m.data.snapshot, included, maxSeen);

    const at = Date.now();
    await store.setMeta('last_sync', at);
    if (mirror && at - lastMirror >= config.mirror.everyMs) { lastMirror = at; mirror.request(); }
    onStatus({ state: 'ok', lastSyncAt: at, pending: 0 });
    return { pulled: deltaOps };
  }

  async function compact(oldSnap, included, maxSeen) {
    const next = { ...included };
    for (const [dev, s] of Object.entries(maxSeen)) next[dev] = Math.max(next[dev] || 0, s);
    const synced = (await store.outbox()).filter(o => o.status === 'synced');
    if (synced.length) next[deviceId] = Math.max(next[deviceId] || 0, synced[synced.length - 1].seq);
    const bytes = await gzip(JSON.stringify({ schema_version: config.schemaVersion, state: store.state, included: next }));
    const fileId = await R(() => drive.createFile('snapshot-' + Date.now() + '.json.gz', bytes, 'application/gzip'));
    const hash = await sha256(bytes);
    const written = await casManifest((data) => {
      // someone else compacted meanwhile: drop ours
      if ((data.snapshot && data.snapshot.file_id) !== (oldSnap && oldSnap.file_id)) return null;
      data.snapshot = { file_id: fileId, included: next, sha256: hash };
      return data;
    });
    if (!written) { await R(() => drive.remove(fileId)); return; }
    if (oldSnap) await R(() => drive.remove(oldSnap.file_id)).catch(() => {});
    await store.setMeta('included', next);
    await store.setMeta('snapshot_file', fileId);
    await store.prune(next, deviceId);
    // trim own delta file right away
    const me = written.devices[deviceId];
    if (me && me.delta_file_id) {
      const rest = await ownDelta(next);
      await R(() => drive.writeDelta(me.delta_file_id, 'dev_' + deviceId + '.jsonl', rest));
    }
  }

  return {
    // one sync at a time; a second call waits for the running one
    async sync() {
      if (running) return running;
      running = syncOnce().catch((err) => {
        onStatus({ state: err.needsSignIn ? 'auth' : (err.status === 0 ? 'offline' : 'error'), error: err.message });
        throw err;
      }).finally(() => { running = null; });
      return running;
    },
    compactNow: async () => { const m = await manifest(); await compact(m.data.snapshot, (await store.getMeta('included')) || {}, {}); }
  };
}

// Throttled mirror: many requests → one batch run per interval. The Sheet itself comes in step 2.
export function createMirror(run, everyMs, { now = () => Date.now(), setTimer = setTimeout } = {}) {
  let timer = null, last = 0, dirty = false;
  async function fire() { timer = null; if (!dirty) return; dirty = false; last = now(); try { await run(); } catch (e) { /* never blocks sync */ } }
  return {
    request() {
      dirty = true;
      if (timer) return;
      const wait = Math.max(0, last + everyMs - now());
      timer = setTimer(fire, wait);
    },
    async runNow() { dirty = true; if (timer) { clearTimeout(timer); timer = null; } await fire(); }
  };
}

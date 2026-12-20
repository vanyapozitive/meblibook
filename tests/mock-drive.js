// In-memory Google Drive with the same API as core/drive.js, etag CAS and failure injection.
import { httpError } from '../core/drive.js';

export function createMockCloud() {
  const files = new Map(); // id -> {name, parent, data, etag}
  let n = 0;
  const put = (name, parent, data) => { const id = 'f' + (++n); files.set(id, { name, parent, data, etag: 'e' + n }); return id; };
  return { files, put, findByName: (name) => [...files.entries()].filter(([, f]) => f.name === name) };
}

export function createMockDrive(cloud, { failures = [] } = {}) {
  const fail = (method) => {
    const i = failures.findIndex(f => f.method === method);
    if (i >= 0) { const f = failures[i]; if (--f.times <= 0) failures.splice(i, 1); if (f.before) f.before(); throw httpError(f.status, 'mock ' + method); }
  };
  let etagN = 1000;
  return {
    calls: [],
    async layout() { return { root: 'root', deltas: 'deltas', media: 'media' }; },
    async readManifest() {
      this.calls.push('readManifest'); fail('readManifest');
      const f = cloud.findByName('manifest.json')[0];
      if (!f) return null;
      return { id: f[0], etag: f[1].etag, data: JSON.parse(f[1].data) };
    },
    async createManifest(data) { cloud.put('manifest.json', 'root', JSON.stringify(data)); return this.readManifest(); },
    async updateManifest(m, data) {
      this.calls.push('updateManifest'); fail('updateManifest');
      const f = cloud.files.get(m.id);
      if (f.etag !== m.etag) throw httpError(412, 'precondition failed');
      f.data = JSON.stringify(data); f.etag = 'e' + (++etagN);
    },
    async readText(id) { fail('readText'); return cloud.files.get(id).data; },
    async readBytes(id) { return cloud.files.get(id).data; },
    async writeDelta(id, name, text) {
      this.calls.push('writeDelta'); fail('writeDelta');
      if (id && cloud.files.has(id)) { cloud.files.get(id).data = text; return id; }
      return cloud.put(name, 'deltas', text);
    },
    async createFile(name, bytes) { return cloud.put(name, 'root', bytes); },
    async remove(id) { cloud.files.delete(id); }
  };
}

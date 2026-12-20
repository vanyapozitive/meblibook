// Google Drive wrapper (scope drive.file: the app sees only files it created).
// Manifest writes use Drive API v2 with If-Match on the etag → real compare-and-swap (412 on a race).
const API3 = 'https://www.googleapis.com/drive/v3';
const API2 = 'https://www.googleapis.com/drive/v2';
const UP3 = 'https://www.googleapis.com/upload/drive/v3';
const UP2 = 'https://www.googleapis.com/upload/drive/v2';
const FOLDER = 'application/vnd.google-apps.folder';

export function httpError(status, message) { return Object.assign(new Error(message || 'HTTP ' + status), { status }); }

export function createDrive({ token, fetchFn = globalThis.fetch.bind(globalThis), folderName }) {
  async function call(url, opts = {}) {
    let res;
    try {
      res = await fetchFn(url, { ...opts, headers: { Authorization: 'Bearer ' + await token.get(), ...(opts.headers || {}) } });
    } catch (e) { throw httpError(0, 'network: ' + e.message); }
    if (!res.ok) throw httpError(res.status, await res.text().catch(() => ''));
    return res;
  }
  const q = (s) => encodeURIComponent(s);
  async function find(name, parent, mime) {
    let query = `name='${name.replace(/'/g, "\\'")}' and trashed=false`;
    if (parent) query += ` and '${parent}' in parents`;
    if (mime) query += ` and mimeType='${mime}'`;
    const r = await (await call(`${API3}/files?q=${q(query)}&fields=files(id,createdTime)&orderBy=createdTime`)).json();
    return r.files || [];
  }
  async function folder(name, parent) {
    const f = await find(name, parent, FOLDER);
    if (f.length) return f[0].id;
    const body = { name, mimeType: FOLDER, ...(parent ? { parents: [parent] } : {}) };
    return (await (await call(`${API3}/files?fields=id`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json()).id;
  }
  async function upload(meta, data, mime, fileId) {
    const boundary = 'mb' + Math.random().toString(36).slice(2);
    const head = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\nContent-Type: ${mime}\r\n\r\n`;
    const body = new Blob([head, data, `\r\n--${boundary}--`]);
    const url = fileId ? `${UP3}/files/${fileId}?uploadType=multipart&fields=id` : `${UP3}/files?uploadType=multipart&fields=id`;
    return (await (await call(url, { method: fileId ? 'PATCH' : 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body })).json()).id;
  }

  let ids = null;
  return {
    async layout() {
      if (ids) return ids;
      const root = await folder(folderName);
      ids = { root, deltas: await folder('deltas', root), media: await folder('media', root) };
      return ids;
    },
    async readManifest() {
      const { root } = await this.layout();
      const f = await find('manifest.json', root);
      if (!f.length) return null;
      const id = f[0].id;
      const meta = await (await call(`${API2}/files/${id}?fields=etag`)).json();
      const data = await (await call(`${API3}/files/${id}?alt=media`)).json();
      return { id, etag: meta.etag, data };
    },
    async createManifest(data) {
      const { root } = await this.layout();
      await upload({ name: 'manifest.json', parents: [root], mimeType: 'application/json' }, JSON.stringify(data), 'application/json');
      // two devices may create at once: the oldest wins, the others are removed
      const all = await find('manifest.json', root);
      for (const extra of all.slice(1)) await call(`${API3}/files/${extra.id}`, { method: 'DELETE' }).catch(() => {});
      return this.readManifest();
    },
    async updateManifest(m, data) {
      await call(`${UP2}/files/${m.id}?uploadType=media`, { method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'If-Match': m.etag }, body: JSON.stringify(data) });
    },
    async readText(fileId) { return (await call(`${API3}/files/${fileId}?alt=media`)).text(); },
    async readBytes(fileId) { return new Uint8Array(await (await call(`${API3}/files/${fileId}?alt=media`)).arrayBuffer()); },
    async writeDelta(fileId, name, text) {
      const { deltas } = await this.layout();
      return upload(fileId ? { name } : { name, parents: [deltas] }, text, 'application/x-ndjson', fileId);
    },
    async createFile(name, bytes, mime, sub = 'root') {
      const l = await this.layout();
      return upload({ name, parents: [l[sub]] }, bytes, mime);
    },
    async remove(fileId) { await call(`${API3}/files/${fileId}`, { method: 'DELETE' }); }
  };
}

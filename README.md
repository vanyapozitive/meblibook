# MebliBook app (step 1: shell, local storage, Drive sync)

Plain HTML/CSS/JS (ES modules), no framework, no backend. Product-specific values only in `config/product.js`.

- `core/hlc.js` — hybrid logical clock (clock-skew safe ordering).
- `core/merge.js` — pure merge rules: entities field-level LWW + conflict detection by `base` (what the editing device had seen); money (`ledgerEntities`) append-only: create / void, correction = void + create with `correction_of`; `update` on money is rejected.
- `core/db.js` — IndexedDB backend (calls `navigator.storage.persist()`) and a memory backend with the same API; stores entities, ledger, outbox, applied_ops, meta.
- `core/book.js` — the only place that creates ops (create / update / remove / addMoney / voidMoney / correctMoney / conflict resolution).
- `core/drive.js` — Google Drive (scope drive.file). Manifest CAS via Drive API v2 `If-Match` etag (412 on a race).
- `core/sync.js` — pull + dedupe by op_id → merge → push (each device rewrites only its own `deltas/dev_<id>.jsonl`) → manifest CAS → outbox marked synced only after that → compaction (snapshot → CAS → delete old snapshot; never deletes other devices' delta files, owners trim their own). Retries: HTTP 0/408/409/412/429/5xx with backoff + jitter; 401 → one token refresh, then «sign in again». `createMirror` = throttled hook for the read-only Sheet (step 2).
- `ui/app.js`, `index.html`, `sw.js`, `manifest.webmanifest` — test screen and PWA shell.

Deviations from the Gemini step-1 brief (agreed 21.12): conflict detected via `base` instead of «equal ts»; compaction never deletes other devices' delta files; key signature will be ECDSA P-256.

## Run
- Tests: `npm test` (Node 20+, no dependencies).
- Local: any static server in this folder, e.g. `python3 -m http.server 8080`, open http://localhost:8080.
- Preview page: `node build-preview.mjs <path-to-esbuild>` → `dist/preview.html` (one file, no service worker).
- Google sign-in: put the OAuth client id into `config/product.js` → `googleClientId`.

// Step 1 test screen: objects, payments with «Виправити», conflicts, sync status, Google sign-in.
import { PRODUCT as P } from '../config/product.js';
import { openStore, idbBackend, memoryBackend } from '../core/db.js';
import { openBook } from '../core/book.js';
import { createDrive } from '../core/drive.js';
import { createSync } from '../core/sync.js';
import { entityValues, isDeleted, activeLedger, newId } from '../core/merge.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const money = (n, cur) => new Intl.NumberFormat('uk-UA').format(n) + ' ' + (P.currencySigns[cur] || cur);
let fixing = null, delArmed = false;
let store, book, sync, open = null, status = { state: 'local' }, token = null;

async function boot() {
  document.documentElement.style.setProperty('--brand', P.theme.brand);
  document.documentElement.style.setProperty('--accent', P.theme.accent);
  let backend;
  try { backend = await idbBackend('mb_' + P.productId); } catch (e) { backend = memoryBackend(); }
  store = await openStore(backend, P);
  let dev = await store.getMeta('device_id');
  if (!dev) { dev = newId('dev').slice(0, 16); await store.setMeta('device_id', dev); }
  book = await openBook(store, P, dev);
  if ('serviceWorker' in navigator && location.protocol === 'https:' && !location.hostname.endsWith('claude.ai')) {
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => {});
  }
  if (P.googleClientId) setupGoogle(dev);
  render();
  const isIOS = /iphone|ipad/i.test(navigator.userAgent) && !navigator.standalone;
  if (isIOS) $('#hint').hidden = false;
}

function setupGoogle(dev) {
  let access = null, client = null, waiters = [];
  token = {
    async get() { if (access) return access; return this.refresh(); },
    refresh() {
      return new Promise((ok, no) => {
        waiters.push({ ok, no });
        client.requestAccessToken({ prompt: access ? '' : 'consent' });
      });
    }
  };
  const s = document.createElement('script');
  s.src = 'https://accounts.google.com/gsi/client';
  s.onload = () => {
    client = google.accounts.oauth2.initTokenClient({ client_id: P.googleClientId, scope: 'https://www.googleapis.com/auth/drive.file',
      callback: (r) => { const w = waiters; waiters = []; if (r.access_token) { access = r.access_token; w.forEach(x => x.ok(access)); } else w.forEach(x => x.no(new Error('вхід скасовано'))); } });
  };
  document.head.appendChild(s);
  const drive = createDrive({ token, folderName: P.drive.folderName });
  sync = createSync({ store, drive, config: P, deviceId: dev, deviceLabel: navigator.userAgent.slice(0, 40), book, token,
    onStatus: (st) => { status = { ...status, ...st }; renderStatus(); } });
}

function objects() {
  return Object.values(store.state.entities).filter(e => e.entity === 'objects' && !isDeleted(e)).map(e => ({ ...entityValues(e), conflicts: e.conflicts }));
}

async function renderStatus() {
  const last = await store.getMeta('last_sync');
  const pending = (await store.pending()).length;
  const word = { syncing: 'синхронізую…', offline: 'немає інтернету — збережено на телефоні', auth: 'увійдіть ще раз', error: 'помилка: ' + (status.error || '') }[status.state];
  $('#sync').innerHTML = `<div><b>${sync ? (word || 'Останній синк: ' + (last ? new Date(last).toLocaleString('uk-UA') : 'ще не було')) : 'Без Google: усе зберігається на цьому пристрої'}</b>
    <small>${pending ? 'Не відправлено змін: ' + pending : 'Усе відправлено'}</small></div>
    ${sync ? '<button id="syncNow">Синхронізувати зараз</button>' : ''}${status.note ? `<p class="soft">${esc(status.note)}</p>` : ''}`;
}

function render() {
  renderStatus();
  const list = objects();
  const totals = {};
  for (const p of activeLedger(store.state, 'payments')) totals[p.data.currency] = (totals[p.data.currency] || 0) + p.data.amount;
  $('#main').innerHTML = open ? card(open) : `
    <section class="card"><h2>Оплати разом</h2>${Object.keys(totals).length ? Object.entries(totals).map(([c, n]) => `<div class="row"><span>${P.currencySigns[c] || c}</span><b>${money(n, c)}</b></div>`).join('') : '<p class="soft">Ще немає оплат</p>'}</section>
    <section class="card"><h2>Об'єкти</h2>
      ${list.map(o => `<button class="item" data-open="${o.id}"><span>${esc(o.title)}${o.conflicts.length ? ' <i class="badge">Конфлікт</i>' : ''}</span><small>${esc(o.status)}</small></button>`).join('') || '<p class="soft">Додайте перший об\'єкт</p>'}
      <form id="newObj" class="add"><input name="title" placeholder="Назва, напр. Кухня на Садовій" required><button>Додати</button></form>
    </section>`;
}

function card(id) {
  const e = store.state.entities[id];
  const o = entityValues(e);
  const pays = Object.values(store.state.ledger).filter(r => r.entity === 'payments' && r.data && r.data.object_id === id)
    .sort((a, b) => a.created.ts - b.created.ts);
  return `<section class="card"><button class="back" data-back>← Назад</button>
    <h2>${esc(o.title)}</h2>
    ${e.conflicts.map(c => `<div class="conflict"><b>Конфлікт: ${esc(c.field)}</b><p>Зараз: «${esc(c.winner.value)}». На іншому пристрої: «${esc(c.loser.value)}».</p>
      <button data-keep="${c.field}">Залишити «${esc(c.winner.value)}»</button> <button data-take="${c.field}">Взяти «${esc(c.loser.value)}»</button></div>`).join('')}
    <label>Статус <select id="st">${P.statuses.map(s => `<option ${s === o.status ? 'selected' : ''}>${s}</option>`).join('')}</select></label>
    <h3>Оплати</h3>
    ${pays.map(p => `<div class="row ${p.voided_at ? 'void' : ''}"><span>${money(p.data.amount, p.data.currency)}${p.correction_of ? ' <small>(виправлення)</small>' : ''}${p.voided_at ? ' <small>анульовано: ' + esc(p.void_reason) + '</small>' : ''}</span>
      ${p.voided_at ? '' : `<span><button data-fix="${p.id}">Виправити</button></span>`}</div>
      ${fixing === p.id ? `<form class="add" id="fixForm"><input name="amount" inputmode="decimal" value="${p.data.amount}" required><button>Зберегти</button></form>` : ''}`).join('') || '<p class="soft">Оплат ще немає</p>'}
    <form id="newPay" class="add"><input name="amount" inputmode="decimal" placeholder="Сума" required>
      <select name="cur">${P.currencies.map(c => `<option value="${c}">${P.currencySigns[c]}</option>`).join('')}</select><button>Оплата</button></form>
    <button class="danger" data-del>Видалити об'єкт</button></section>`;
}

document.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const f = new FormData(ev.target);
  if (ev.target.id === 'newObj') await book.create('objects', { title: f.get('title').trim(), status: P.statuses[0] });
  if (ev.target.id === 'fixForm') {
    const old = store.state.ledger[fixing];
    const amount = parseFloat(String(f.get('amount')).replace(',', '.'));
    if (old && amount > 0 && amount !== old.data.amount) await book.correctMoney('payments', old.id, { ...old.data, amount }, 'виправлено суму');
    fixing = null;
  }
  if (ev.target.id === 'newPay') {
    const amount = parseFloat(String(f.get('amount')).replace(',', '.'));
    if (!(amount > 0)) return;
    await book.addMoney('payments', { object_id: open, amount, currency: f.get('cur'), wallet_id: P.defaultWallets[0].id });
  }
  render(); if (sync) sync.sync().catch(() => {});
});

document.addEventListener('change', async (ev) => {
  if (ev.target.id === 'st') { await book.update('objects', open, { status: ev.target.value }); render(); if (sync) sync.sync().catch(() => {}); }
});

document.addEventListener('click', async (ev) => {
  const t = ev.target.closest('button'); if (!t || t.type === 'submit' && t.form) return;
  if (t.id === 'syncNow') { sync.sync().then(render, render); return; }
  if (t.id === 'signIn') { if (token) token.refresh().then(() => sync.sync()).then(render, render); else { status = { state: 'local', note: 'Вхід через Google запрацює, коли підключимо проєкт Google. Зараз усе зберігається на цьому пристрої.' }; renderStatus(); } return; }
  if (t.dataset.open) { open = t.dataset.open; fixing = null; delArmed = false; render(); return; }
  if (t.hasAttribute('data-back')) { open = null; render(); return; }
  if (t.dataset.fix) { fixing = t.dataset.fix; render(); return; }
  if (t.dataset.keep) await book.keepConflictWinner(open, t.dataset.keep);
  if (t.dataset.take) await book.takeConflictOther('objects', open, t.dataset.take);
  if (t.hasAttribute('data-del')) {
    if (!delArmed) { delArmed = true; t.textContent = 'Точно видалити? Натисніть ще раз (оплати лишаться в історії)'; return; }
    delArmed = false; await book.remove('objects', open); open = null;
  }
  if (!(t.dataset.keep || t.dataset.take || t.hasAttribute('data-del'))) return;
  render(); if (sync) sync.sync().catch(() => {});
});

window.addEventListener('online', () => { if (sync) sync.sync().then(render, render); });
boot();

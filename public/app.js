const $ = s => document.querySelector(s);
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids.filter(k => k != null));
  return n;
};
const MODES = { newer: 'replace if newer', skip: 'keep NAS files', replace: 'replace if different' };
const store = {
  get: (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set: (k, v) => localStorage.setItem(k, JSON.stringify(v)),
};

let state = { accounts: [], jobs: [], nas: {} };
let account = null, folder = '', entries = [], dest = '', loadId = 0, timer;
const selected = new Set();

async function api(path, body) {
  const res = await fetch(`api/${path}`, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== 'login') showLogin();
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}

const size = n => {
  if (n == null || n < 0) return '';
  const i = n < 1000 ? 0 : Math.min(4, Math.floor(Math.log10(n) / 3));
  return `${(n / 1000 ** i).toFixed(i ? 1 : 0)} ${['B', 'KB', 'MB', 'GB', 'TB'][i]}`;
};
const time = s => s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.floor(s % 3600 / 60)} min` : s >= 60 ? `${Math.floor(s / 60)} min` : `${Math.round(s)} s`;
const join = (...p) => p.filter(Boolean).join('/');

// --- Sign in and refresh ---
let setup = false;
async function showLogin() {
  clearTimeout(timer);
  setup = (await fetch('api/status').then(r => r.json()).catch(() => ({}))).setup;
  $('#setup-note').hidden = !setup;
  $('#login button').textContent = setup ? 'Set password' : 'Sign in';
  $('#password').autocomplete = setup ? 'new-password' : 'current-password';
  $('#app').hidden = true;
  $('#login').hidden = false;
  $('#password').focus();
}
$('#login').onsubmit = async e => {
  e.preventDefault();
  const err = $('#login .error');
  err.textContent = '';
  try { await api(setup ? 'setup' : 'login', { password: $('#password').value }); $('#password').value = ''; await refresh(); }
  catch (x) { err.textContent = x.message; }
};
$('#logout').onclick = async () => { await api('logout', {}); showLogin(); };

async function refresh() {
  clearTimeout(timer);
  let active = false;
  try {
    state = await api('state');
    $('#login').hidden = true;
    $('#app').hidden = false;
    active = state.jobs.some(j => ['queued', 'running'].includes(j.state));
    if (!state.accounts.some(a => a.id === account)) {
      const saved = store.get('account');
      selectAccount((state.accounts.find(a => a.id === saved) || state.accounts[0])?.id ?? null);
    }
    renderAccounts();
    renderJobs();
    const { nas } = state;
    $('#nas').textContent = !nas.ready ? 'Connect NAS' : nas.free ? `NAS: ${size(nas.free)} free` : 'NAS';
    $('#nas').classList.toggle('primary', !nas.ready);
    $('#nas-error').hidden = nas.ok;
    $('#nas-error').textContent = nas.error || '';
  } catch {
    if (!$('#login').hidden) return;
  }
  clearTimeout(timer);
  timer = setTimeout(refresh, active ? 1500 : 10000);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && !$('#app').hidden) refresh(); });

// --- Accounts ---
let accountsKey;
function renderAccounts() {
  const key = JSON.stringify([state.accounts, account]);
  if (key === accountsKey) return;
  accountsKey = key;
  $('#account-list').replaceChildren(...state.accounts.map(a => {
    const b = el('button', { className: 'account', onclick: () => selectAccount(a.id) },
      el('b', { textContent: a.name }), a.email ? el('span', { className: 'muted', textContent: a.email }) : null);
    b.setAttribute('aria-pressed', a.id === account);
    return b;
  }));
}
function selectAccount(id) {
  account = id;
  if (id) store.set('account', id);
  const a = state.accounts.find(x => x.id === id);
  dest = a ? store.get(`dest:${id}`, a.name.replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+|[. ]+$/g, '')) : '';
  $('#remove').hidden = $('#refresh').hidden = !a;
  renderAccounts();
  open('');
}
$('#remove').onclick = async () => {
  const a = state.accounts.find(x => x.id === account);
  if (!confirm(`Remove "${a.name}" from this app? Files on the NAS and in OneDrive stay.`)) return;
  try { await api('accounts/remove', { id: a.id }); account = null; await refresh(); } catch (e) { alert(e.message); }
};

const addDialog = $('#add-dialog');
$('#add').onclick = async () => {
  const link = $('#ms-link'), err = addDialog.querySelector('.error');
  $('#callback').value = $('#label').value = err.textContent = '';
  link.removeAttribute('href');
  link.setAttribute('aria-disabled', 'true');
  addDialog.showModal();
  try { link.href = (await api('accounts/login', {})).url; link.setAttribute('aria-disabled', 'false'); }
  catch (e) { err.textContent = e.message; }
};
$('#finish').onclick = async () => {
  const err = addDialog.querySelector('.error'), b = $('#finish');
  err.textContent = '';
  b.disabled = true;
  try {
    const a = await api('accounts/finish', { url: $('#callback').value, label: $('#label').value });
    addDialog.close('added');
    await refresh();
    selectAccount(a.id);
  } catch (e) { err.textContent = e.message; } finally { b.disabled = false; }
};
addDialog.onclose = () => { if (addDialog.returnValue !== 'added') api('accounts/cancel', {}).catch(() => {}); addDialog.returnValue = ''; };

// --- OneDrive files ---
function crumbs(node, root, path, go) {
  const parts = path ? path.split('/') : [];
  node.replaceChildren(...[root, ...parts].map((name, i) =>
    el('button', { type: 'button', textContent: name, onclick: () => go(parts.slice(0, i).join('/')) })));
}
async function open(path) {
  const id = ++loadId;
  folder = path;
  entries = [];
  selected.clear();
  renderPullBar();
  $('#all-row').hidden = true;
  if (!account) {
    $('#crumbs').replaceChildren();
    $('#list').replaceChildren(el('p', { className: 'empty', textContent: 'Add a OneDrive account to start.' }));
    return;
  }
  crumbs($('#crumbs'), 'OneDrive', path, open);
  $('#list').replaceChildren(el('p', { className: 'empty', textContent: 'Loading…' }));
  try {
    const data = await api(`browse?${new URLSearchParams({ account, path })}`);
    if (id !== loadId) return;
    entries = data;
    renderList();
  } catch (e) {
    if (id === loadId) $('#list').replaceChildren(el('p', { className: 'empty error', textContent: e.message }));
  }
}
$('#refresh').onclick = () => open(folder);
function renderList() {
  $('#all-row').hidden = !entries.length;
  if (!entries.length) return $('#list').replaceChildren(el('p', { className: 'empty', textContent: 'This folder is empty.' }));
  $('#list').replaceChildren(...entries.map(f => {
    const box = el('input', { type: 'checkbox', checked: selected.has(f.name), ariaLabel: `Select ${f.name}`,
      onchange: () => { box.checked ? selected.add(f.name) : selected.delete(f.name); renderPullBar(); } });
    const name = f.dir
      ? el('button', { className: 'name', textContent: `📁 ${f.name}`, onclick: () => open(join(folder, f.name)) })
      : el('span', { className: 'name', textContent: f.name, onclick: () => box.click() });
    return el('div', { className: 'row' }, box, name, el('span', { className: 'muted', textContent: size(f.size) }));
  }));
}
$('#all').onchange = e => {
  selected.clear();
  if (e.target.checked) entries.forEach(f => selected.add(f.name));
  renderList();
  renderPullBar();
};
function renderPullBar() {
  $('#pull-bar').hidden = !selected.size;
  $('#all').checked = !!selected.size && selected.size === entries.length;
  $('#all').indeterminate = selected.size > 0 && selected.size < entries.length;
  $('#count').textContent = `${selected.size} selected`;
  $('#dest').textContent = `To: NAS/${dest}`;
}
$('#mode').value = store.get('mode', 'newer');
$('#mode').onchange = e => store.set('mode', e.target.value);
$('#pull').onclick = async () => {
  if (!state.nas.ready) return openNasSettings();
  // Without a fixed share, the first folder of the path must be a share.
  if (state.nas.smb && !state.nas.smb.share && store.get(`dest:${account}`) === undefined) return $('#dest').click();
  const items = entries.filter(f => selected.has(f.name)).map(({ name, dir }) => ({ name, dir }));
  $('#pull').disabled = true;
  try {
    await api('jobs', { account, folder, items, dest, mode: $('#mode').value });
    selected.clear();
    renderList();
    renderPullBar();
    await refresh();
  } catch (e) { alert(e.message); } finally { $('#pull').disabled = false; }
};

// --- NAS connection ---
const nasDialog = $('#nas-dialog'), nasForm = nasDialog.querySelector('form'), nasFields = nasForm.elements;
function openNasSettings() {
  const { smb } = state.nas;
  nasForm.reset();
  for (const k of ['share', 'user', 'domain']) nasFields[k].value = smb?.[k] || '';
  nasFields.host.value = smb ? smb.host + (smb.port === 445 ? '' : `:${smb.port}`) : '';
  nasFields.password.placeholder = smb ? 'No change' : '';
  $('#nas-off').hidden = !smb;
  nasForm.querySelector('.error').textContent = '';
  nasDialog.showModal();
}
async function saveNas(path, body) {
  const err = nasForm.querySelector('.error'), b = nasForm.querySelector('.primary');
  err.textContent = '';
  b.disabled = true;
  b.textContent = 'Connecting…';
  try { await api(path, body); nasDialog.close(); await refresh(); }
  catch (e) { err.textContent = e.message; }
  finally { b.disabled = false; b.textContent = 'Connect'; }
}
$('#nas').onclick = openNasSettings;
$('#nas-cancel').onclick = () => nasDialog.close();
$('#nas-off').onclick = () => saveNas('nas/disconnect', {});
nasForm.onsubmit = e => { e.preventDefault(); saveNas('nas/connect', Object.fromEntries(new FormData(nasForm))); };

// --- NAS folder ---
const destDialog = $('#dest-dialog');
let nasPath = '';
async function openNas(path) {
  const err = destDialog.querySelector('.error');
  err.textContent = '';
  try {
    const dirs = await api(`nas?${new URLSearchParams({ path })}`);
    nasPath = path;
    crumbs($('#nas-crumbs'), 'NAS', path, openNas);
    $('#nas-list').replaceChildren(...dirs.length
      ? dirs.map(d => el('button', { type: 'button', textContent: `📁 ${d}`, onclick: () => openNas(join(path, d)) }))
      : [el('p', { className: 'empty', textContent: 'No folders here.' })]);
  } catch (e) { err.textContent = e.message; }
}
$('#dest').onclick = async () => {
  if (!state.nas.ready) return openNasSettings();
  $('#new-name').value = '';
  destDialog.showModal();
  await openNas('');
  // The default folder does not exist before the first pull.
  let p = '';
  for (const part of dest.split('/').filter(Boolean)) {
    if (![...$('#nas-list').querySelectorAll('button')].some(b => b.textContent === `📁 ${part}`)) break;
    await openNas(p = join(p, part));
  }
};
async function mkdir() {
  const name = $('#new-name').value.trim();
  if (!name) return;
  try { await api('nas/mkdir', { path: nasPath, name }); $('#new-name').value = ''; await openNas(join(nasPath, name)); }
  catch (e) { destDialog.querySelector('.error').textContent = e.message; }
}
$('#mkdir').onclick = mkdir;
$('#new-name').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); mkdir(); } };
$('#choose').onclick = () => { dest = nasPath; store.set(`dest:${account}`, dest); renderPullBar(); destDialog.close(); };

// --- Pulls ---
let jobsKey;
function renderJobs() {
  const key = JSON.stringify([state.jobs, state.accounts]);
  if (key === jobsKey) return;
  jobsKey = key;
  $('#clear').hidden = !state.jobs.some(j => j.finished);
  const openIds = new Set([...document.querySelectorAll('#jobs details[open]')].map(d => d.dataset.id));
  $('#jobs').replaceChildren(...state.jobs.length ? state.jobs.map(j => jobCard(j, openIds))
    : [el('p', { className: 'empty', textContent: 'No pulls yet.' })]);
}
const act = (path, id) => async () => { try { await api(path, { id }); await refresh(); } catch (e) { alert(e.message); } };
function jobCard(j, openIds) {
  const s = j.stats || {}, running = j.state === 'running', active = running || j.state === 'queued';
  const name = j.items[0].name + (j.items.length > 1 ? ` + ${j.items.length - 1} more` : '');
  const who = state.accounts.find(a => a.id === j.account)?.name || 'Removed account';
  const line = running
    ? [s.totalBytes ? `${size(s.bytes)} of ${size(s.totalBytes)}` : 'Reading the folder…', s.speed ? `${size(s.speed)}/s` : '', s.eta ? `${time(s.eta)} left` : '']
    : [{ queued: 'Waiting', done: 'Complete', failed: 'Failed', cancelled: 'Cancelled' }[j.state], s.files != null ? `${s.files} files, ${size(s.bytes)}` : ''];
  const card = el('div', { className: 'job' },
    el('div', { className: 'top' }, el('b', { textContent: name }),
      active ? el('button', { textContent: 'Cancel', onclick: act('jobs/cancel', j.id) })
        : j.state !== 'done' ? el('button', { textContent: 'Retry', onclick: act('jobs/retry', j.id) }) : null),
    el('span', { className: 'muted', textContent: `${who} → NAS/${j.dest} (${MODES[j.mode]})` }));
  if (running) {
    const p = el('progress', { max: 1 });
    if (s.totalBytes) p.value = s.bytes / s.totalBytes;
    card.append(p);
  }
  card.append(el('span', { className: active ? '' : j.state, textContent: line.filter(Boolean).join(' · ') }));
  for (const c of j.current || []) card.append(el('span', { className: 'muted', textContent: `${c.percent}% ${c.name}` }));
  if (j.error) card.append(el('span', { className: 'error', textContent: j.error }));
  if (j.failed?.length) {
    const d = el('details', { open: openIds.has(j.id) }, el('summary', { textContent: `${j.failed.length} failed files` }),
      el('ul', {}, ...j.failed.map(f => el('li', { textContent: `${f.name}: ${f.error}` }))));
    d.dataset.id = j.id;
    card.append(d);
  }
  return card;
}
$('#clear').onclick = act('jobs/clear');

navigator.serviceWorker?.register('sw.js').catch(() => {});
refresh();

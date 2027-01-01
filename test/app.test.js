// End-to-end test: real server and real rclone, with a fake Microsoft server.
// Transfers use local folders in the place of OneDrive.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { parseHost } from '../src/nas.js';
import { cleanName, cleanPath } from '../src/util.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'odnas-'));
const dir = n => path.join(root, n);
const PORT = 3999, MS = 3998, URL_ = `http://127.0.0.1:${PORT}`;
let child, ms, cookie = '', driveId = 'DRIVE1';

const api = async (p, body, headers = {}) => {
  const res = await fetch(`${URL_}/api/${p}`, {
    method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
    headers: { cookie, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
  });
  return { status: res.status, data: await res.json(), headers: res.headers };
};
const waitJob = async id => {
  for (let i = 0; i < 200; i++) {
    const j = (await api('state')).data.jobs.find(x => x.id === id);
    if (!['queued', 'running'].includes(j.state)) return j;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error('Job did not finish');
};
const pull = async (account, folder, items, dest, mode = 'newer') => {
  const r = await api('jobs', { account, folder, items, dest, mode });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return waitJob(r.data.id);
};
const start = async () => {
  child = spawn('node', ['src/server.js'], { stdio: 'inherit', env: {
    ...process.env, NO_PROXY: '*', CONFIG_DIR: dir('config'), NAS_DIR: dir('nas'), PORT, JOB_POLL_MS: 50,
    PUID: process.getuid(), PGID: process.getgid(), RCLONE_RC_PORT: 5599, GRAPH_URL: `http://127.0.0.1:${MS}`,
    RCLONE_ONEDRIVE_AUTH_URL: `http://127.0.0.1:${MS}/authorize`, RCLONE_ONEDRIVE_TOKEN_URL: `http://127.0.0.1:${MS}/token`,
  } });
  for (let i = 0; i < 100; i++) {
    try { await fetch(`${URL_}/healthz`); return; } catch { await new Promise(r => setTimeout(r, 100)); }
  }
  throw new Error('Server did not start');
};
const stop = () => new Promise(r => { child.on('exit', r); child.kill(); });

before(async () => {
  for (const d of ['config', 'nas', 'one/Docs/Sub/Empty', 'two']) fs.mkdirSync(dir(d), { recursive: true });
  fs.writeFileSync(dir('one/Docs/a.txt'), 'A');
  fs.writeFileSync(dir('one/Docs/Sub/b #1 [x] {y}.txt'), 'B');
  fs.writeFileSync(dir('one/# file {1}.txt'), 'hash');
  fs.writeFileSync(dir('one/other.txt'), 'other');
  fs.writeFileSync(dir('two/two.txt'), '2');
  fs.writeFileSync(dir('config/rclone.conf'), `[od-one]\ntype = alias\nremote = ${dir('one')}\n[od-two]\ntype = alias\nremote = ${dir('two')}\n`);
  fs.writeFileSync(dir('config/accounts.json'), JSON.stringify([{ id: 'od-one', name: 'One', driveId: 'a' }, { id: 'od-two', name: 'Two', driveId: 'b' }]));
  ms = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url.startsWith('/token')) return res.end(JSON.stringify({ access_token: 'AT', refresh_token: 'RT', token_type: 'Bearer', expires_in: 3600 }));
    if (req.url === '/me/drive' && req.headers.authorization === 'Bearer AT') {
      return res.end(JSON.stringify({ id: driveId, driveType: 'personal', owner: { user: { displayName: 'Test User', email: 't@example.com' } } }));
    }
    res.statusCode = 404; res.end('{}');
  }).listen(MS);
  await start();
});
after(async () => { await stop(); ms.close(); fs.rmSync(root, { recursive: true, force: true }); });

test('paths cannot leave the root', () => {
  assert.equal(cleanPath('/a//b/'), 'a/b');
  for (const p of ['../x', 'a/../../x', './a', 'a\0b']) assert.throws(() => cleanPath(p));
  for (const n of ['', 'a/b', '..', undefined]) assert.throws(() => cleanName(n));
});

test('the API needs the password', async () => {
  assert.equal((await api('state')).status, 401);
  assert.equal((await api('status')).data.setup, true);
  assert.equal((await api('login', { password: '' })).status, 409);
  assert.equal((await api('setup', { password: 'short' })).status, 400);
  assert.equal((await api('setup', { password: 'secret-pw' })).status, 200);
  assert.equal((await api('setup', { password: 'other-password' })).status, 409);
  assert.equal((await api('status')).data.setup, false);
  assert.equal((await api('login', { password: 'bad' })).status, 401);
  assert.equal((await api('login', { password: 'secret-pw' }, { 'Content-Type': 'text/plain' })).status, 415);
  const r = await api('login', { password: 'secret-pw' });
  assert.equal(r.status, 200);
  cookie = r.headers.get('set-cookie').split(';')[0];
  assert.equal((await api('state')).status, 200);
});

test('browse shows folders first', async () => {
  const { data } = await api('browse?account=od-one');
  assert.deepEqual(data.map(f => f.name), ['Docs', '# file {1}.txt', 'other.txt']);
  assert.equal((await api('browse?account=nope')).status, 404);
  assert.equal((await api('browse?account=od-one&path=../two')).status, 400);
});

test('pull copies only the selected files and folders', async () => {
  const j = await pull('od-one', '', [{ name: 'Docs', dir: true }, { name: '# file {1}.txt' }], 'David/Backup');
  assert.equal(j.state, 'done', JSON.stringify(j));
  assert.deepEqual(fs.readdirSync(dir('nas/David/Backup')).sort(), ['# file {1}.txt', 'Docs']);
  assert.ok(fs.existsSync(dir('nas/David/Backup/Docs/Sub/Empty')));
  assert.equal(fs.readdirSync(dir('nas/David/Backup/Docs/Sub')).length, 2);
});

test('modes control replacement of NAS files', async () => {
  const target = dir('nas/m/other.txt'), items = [{ name: 'other.txt' }];
  fs.mkdirSync(dir('nas/m'));
  const reset = () => { fs.writeFileSync(target, 'my newer edit'); fs.utimesSync(target, new Date(), new Date(Date.now() + 60_000)); };
  reset(); await pull('od-one', '', items, 'm', 'newer'); assert.equal(fs.readFileSync(target, 'utf8'), 'my newer edit');
  reset(); await pull('od-one', '', items, 'm', 'skip'); assert.equal(fs.readFileSync(target, 'utf8'), 'my newer edit');
  reset(); await pull('od-one', '', items, 'm', 'replace'); assert.equal(fs.readFileSync(target, 'utf8'), 'other');
});

test('two accounts pull at the same time', async () => {
  const [a, b] = await Promise.all([
    pull('od-one', 'Docs', [{ name: 'a.txt' }], 'p1'), pull('od-two', '', [{ name: 'two.txt' }], 'p2')]);
  assert.deepEqual([a.state, b.state], ['done', 'done']);
  assert.ok(fs.existsSync(dir('nas/p1/a.txt')) && fs.existsSync(dir('nas/p2/two.txt')));
});

test('a missing file or folder gives a failed pull', async () => {
  const f = await pull('od-one', '', [{ name: 'gone.txt' }, { name: 'other.txt' }], 'x');
  assert.equal(f.state, 'failed');
  assert.equal(f.failed[0].name, 'gone.txt');
  assert.ok(fs.existsSync(dir('nas/x/other.txt')));
  assert.equal((await pull('od-one', '', [{ name: 'gone', dir: true }], 'x')).state, 'failed');
});

test('a large pull can be cancelled', async () => {
  fs.mkdirSync(dir('one/many'));
  for (let i = 0; i < 4000; i++) fs.writeFileSync(dir(`one/many/${i}`), 'x');
  const { data } = await api('jobs', { account: 'od-one', folder: '', items: [{ name: 'many', dir: true }], dest: 'c', mode: 'newer' });
  await api('jobs/cancel', { id: data.id });
  assert.equal((await waitJob(data.id)).state, 'cancelled');
});

test('sign-in adds an account, and a second sign-in updates it', async () => {
  const signIn = async label => {
    const { data } = await api('accounts/login', {});
    const u = new URL(data.url);
    assert.equal(u.searchParams.get('prompt'), 'select_account');
    assert.ok(!u.searchParams.get('scope').includes('Write'));
    const st = u.searchParams.get('state');
    assert.equal((await api('accounts/finish', { url: 'http://localhost:53682/?code=C&state=wrong' })).status, 400);
    return api('accounts/finish', { url: `http://localhost:53682/?code=C&state=${st}`, label });
  };
  const a = await signIn('');
  assert.equal(a.status, 200, JSON.stringify(a.data));
  assert.equal(a.data.name, 'Test User');
  const again = await signIn('Renamed');
  assert.equal(again.data.id, a.data.id);
  driveId = 'DRIVE2';
  const b = await signIn('Second');
  assert.notEqual(b.data.id, a.data.id);
  const conf = fs.readFileSync(dir('config/rclone.conf'), 'utf8');
  assert.match(conf, /drive_id = DRIVE1/);
  assert.match(conf, /refresh_token/);
  assert.equal((await api('accounts/remove', { id: b.data.id })).status, 200);
  assert.doesNotMatch(fs.readFileSync(dir('config/rclone.conf'), 'utf8'), /DRIVE2/);
});

test('a stopped pull continues after a restart', async () => {
  await stop();
  const file = dir('config/jobs.json'), jobs = JSON.parse(fs.readFileSync(file));
  jobs.unshift({ id: 'resume', account: 'od-two', folder: '', items: [{ name: 'two.txt', dir: false }], dest: 'r', mode: 'newer', state: 'running' });
  fs.writeFileSync(file, JSON.stringify(jobs));
  await start();
  assert.equal((await waitJob('resume')).state, 'done');
  assert.ok(fs.existsSync(dir('nas/r/two.txt')));
});

test('NAS addresses', () => {
  assert.deepEqual(parseHost('192.168.1.20', ''), { host: '192.168.1.20', port: 445, share: '' });
  assert.deepEqual(parseHost('\\\\nas\\media', ''), { host: 'nas', port: 445, share: 'media' });
  assert.deepEqual(parseHost('smb://nas:1445/media', 'docs'), { host: 'nas', port: 1445, share: 'docs' });
  for (const h of ['', 'a b', 'nas:x', 'u@nas']) assert.throws(() => parseHost(h));
});

const noSmb = spawnSync('smbd', ['--version']).error ? 'smbd is not installed' : false;
test('connect and pull to an SMB share', { skip: noSmb }, async t => {
  const user = os.userInfo().username, smb = dir('smb'), conf = dir('smb/smb.conf');
  for (const d of ['share', 'state']) fs.mkdirSync(path.join(smb, d), { recursive: true });
  const st = path.join(smb, 'state');
  fs.writeFileSync(conf, `[global]
server role = standalone server
smb ports = 4455
bind interfaces only = yes
interfaces = 127.0.0.1
private dir = ${st}
passdb backend = tdbsam:${st}/passdb.tdb
${['lock directory', 'state directory', 'cache directory', 'pid directory', 'ncalrpc dir'].map(k => `${k} = ${st}`).join('\n')}
log file = ${st}/log
disable spoolss = yes
[share]
path = ${smb}/share
read only = no
`);
  execFileSync('smbpasswd', ['-c', conf, '-s', '-a', user], { input: 'nas,pw=1\nnas,pw=1\n' });
  const smbd = spawn('smbd', ['--foreground', '--no-process-group', '-s', conf], { stdio: 'ignore', detached: true });
  // smbd stops its full process group, so it must have its own group.
  t.after(() => new Promise(r => { smbd.on('exit', r); process.kill(-smbd.pid); }));
  const login = { host: '127.0.0.1:4455', user, password: 'nas,pw=1' };
  let r;
  for (let i = 0; i < 50; i++) {
    r = await api('nas/connect', { ...login, share: 'share' });
    if (r.status === 200) break;
    await new Promise(x => setTimeout(x, 100));
  }
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.doesNotMatch(fs.readFileSync(dir('config/rclone.conf'), 'utf8') + fs.readFileSync(dir('config/nas.json')), /nas,pw=1/);
  const bad = await api('nas/connect', { ...login, password: 'wrong' });
  assert.match(bad.data.error, /user name or password/);
  assert.match((await api('nas/connect', { ...login, share: 'nope' })).data.error, /no share/);
  assert.match((await api('nas/connect', { ...login, host: '127.0.0.1:4456' })).data.error, /Cannot connect/);

  assert.equal((await api('nas/mkdir', { path: '', name: 'Backup' })).status, 200);
  assert.deepEqual((await api('nas?path=')).data, ['Backup']);
  const j = await pull('od-one', '', [{ name: 'Docs', dir: true }, { name: '# file {1}.txt' }], 'Backup');
  assert.equal(j.state, 'done', JSON.stringify(j));
  const copy = path.join(smb, 'share/Backup/# file {1}.txt');
  assert.equal(fs.readFileSync(copy, 'utf8'), 'hash');
  assert.equal(fs.readdirSync(path.join(smb, 'share/Backup/Docs/Sub')).length, 2);
  const again = await pull('od-one', '', [{ name: '# file {1}.txt' }], 'Backup', 'replace');
  assert.equal(again.stats.bytes, 0);
  fs.writeFileSync(copy, 'my newer edit');
  fs.utimesSync(copy, new Date(), new Date(Date.now() + 60_000));
  await pull('od-one', '', [{ name: '# file {1}.txt' }], 'Backup');
  assert.equal(fs.readFileSync(copy, 'utf8'), 'my newer edit');

  // No password: keep the saved one. No share: show all shares.
  assert.equal((await api('nas/connect', { host: login.host, user })).status, 200);
  assert.ok((await api('nas?path=')).data.includes('share'));
  assert.equal((await api('jobs', { account: 'od-one', folder: '', items: [{ name: 'other.txt' }], dest: '', mode: 'newer' })).status, 400);
  assert.equal((await pull('od-one', '', [{ name: 'other.txt' }], 'share/new')).state, 'done');
  assert.ok(fs.existsSync(path.join(smb, 'share/new/other.txt')));
  assert.equal((await api('nas/disconnect', {})).status, 200);
  assert.equal((await api('state')).data.nas.smb, null);
});

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { rc, rcloneEnv, friendly } from './rclone.js';
import { HttpError, readJson, writeJson } from './util.js';

const GRAPH = process.env.GRAPH_URL || 'https://graph.microsoft.com/v1.0';
const CALLBACK = 'http://127.0.0.1:53682';
const LOGIN_TIMEOUT = 15 * 60_000;

export class Accounts {
  #login = null;

  constructor(configDir) {
    this.dir = configDir;
    this.file = path.join(configDir, 'accounts.json');
    this.list = readJson(this.file, []);
  }

  get(id) {
    const a = this.list.find(x => x.id === id);
    if (!a) throw new HttpError(404, 'Account not found');
    return a;
  }

  /** Starts `rclone authorize` and returns the Microsoft sign-in page address. */
  async startLogin() {
    await this.cancelLogin();
    const child = spawn('rclone', ['authorize', 'onedrive', '--auth-no-open-browser'], {
      env: rcloneEnv(this.dir), stdio: ['ignore', 'pipe', 'pipe'],
    });
    const login = { child, out: '', err: '' };
    this.#login = login;
    login.done = new Promise(resolve => {
      child.on('error', e => { login.err += e.message; resolve(-1); });
      child.on('close', resolve);
    });
    child.stdout.on('data', d => { login.out += d; });
    child.stderr.on('data', d => { login.err += d; });
    login.timer = setTimeout(() => child.kill(), LOGIN_TIMEOUT);
    login.done.then(() => clearTimeout(login.timer));

    const local = await new Promise((resolve, reject) => {
      const check = () => {
        const m = login.err.match(/http:\/\/127\.0\.0\.1:53682\/auth\?state=\S+/);
        if (m) resolve(m[0]);
      };
      child.stderr.on('data', check);
      login.done.then(() => reject(new HttpError(500, `Sign-in did not start: ${lastLine(login.err)}`)));
    });
    login.state = new URL(local).searchParams.get('state');
    const res = await fetch(local, { redirect: 'manual' });
    const url = new URL(res.headers.get('location'));
    // Without this, the browser signs in again with the account that is already active.
    url.searchParams.set('prompt', 'select_account');
    return url.href;
  }

  async cancelLogin() {
    const l = this.#login;
    this.#login = null;
    if (l) { l.child.kill(); await l.done; }
  }

  /** Completes the sign-in with the address that the browser shows after the Microsoft page. */
  async finishLogin(pasted, label) {
    const login = this.#login;
    if (!login || login.child.exitCode !== null || login.child.signalCode) {
      throw new HttpError(400, 'The sign-in expired. Start again.');
    }
    let q;
    try { q = new URL(String(pasted).trim()).searchParams; }
    catch { throw new HttpError(400, 'Paste the full address. It starts with http://localhost:53682/'); }
    if (!q.get('code') && !q.get('error')) {
      throw new HttpError(400, 'This address has no sign-in code. Copy the address after the Microsoft sign-in is complete.');
    }
    if (q.get('state') !== login.state) {
      throw new HttpError(400, 'This address is from a different sign-in. Use the newest sign-in page.');
    }
    await fetch(`${CALLBACK}/?${q}`).catch(() => {});
    await login.done;
    if (this.#login === login) this.#login = null;
    const token = login.out.match(/\{.*"access_token".*\}/)?.[0];
    if (!token) {
      const why = login.err.match(/Description: (.*)/)?.[1] || lastLine(login.err);
      throw new HttpError(400, `Microsoft did not accept the sign-in: ${why}`);
    }
    return this.#save(token, label);
  }

  async #save(token, label) {
    const res = await fetch(`${GRAPH}/me/drive`, {
      headers: { Authorization: `Bearer ${JSON.parse(token).access_token}` },
    });
    const drive = await res.json().catch(() => ({}));
    if (!res.ok || !drive.id) {
      throw new HttpError(502, `Cannot open this OneDrive: ${drive.error?.message || res.status}`);
    }
    const owner = drive.owner?.user || {};
    const existing = this.list.find(a => a.driveId === drive.id);
    const account = existing || { id: `od-${randomBytes(5).toString('hex')}`, driveId: drive.id };
    account.email = owner.email || account.email || '';
    account.name = String(label || '').trim().slice(0, 60) || account.name || owner.displayName || account.email || 'OneDrive';
    await rc('config/create', {
      name: account.id,
      type: 'onedrive',
      parameters: { token, drive_id: drive.id, drive_type: drive.driveType || 'personal' },
      opt: { nonInteractive: true },
    });
    // Drop cached connections, so a new sign-in is used immediately.
    await rc('fscache/clear');
    if (!existing) this.list.push(account);
    writeJson(this.file, this.list);
    return account;
  }

  async remove(id) {
    this.get(id);
    await rc('config/delete', { name: id });
    await rc('fscache/clear');
    this.list = this.list.filter(a => a.id !== id);
    writeJson(this.file, this.list);
  }

  async browse(id, dir) {
    this.get(id);
    const { list } = await rc('operations/list', {
      fs: `${id}:`, remote: dir, opt: { noMimeType: true },
    });
    return (list || [])
      .map(f => ({ name: f.Name, dir: f.IsDir, size: f.Size, modified: f.ModTime }))
      .sort((a, b) => b.dir - a.dir || a.name.localeCompare(b.name, undefined, { numeric: true }));
  }

  async usage(id) {
    this.get(id);
    const { used, total } = await rc('operations/about', { fs: `${id}:` });
    return { used, total };
  }
}

const lastLine = s => friendly(s.trim().split('\n').pop() || 'unknown error');

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { rc } from './rclone.js';
import { HttpError, cleanName, cleanPath, readJson, writeJson } from './util.js';

const REMOTE = 'nas-smb';
const STATUS_AGE = 60_000;

/** The pull target: an SMB share from the UI, or a folder that is mounted at NAS_DIR. */
export class Nas {
  #checked = 0;
  #status = { ok: true };

  constructor(configDir, mountDir) {
    this.file = path.join(configDir, 'nas.json');
    this.smb = readJson(this.file, null);
    this.mount = fs.existsSync(mountDir) ? mountDir : null;
  }

  get ready() { return !!(this.smb || this.mount); }

  /** rclone address of a folder on the NAS. */
  fs(rel = '') {
    if (!this.ready) throw new HttpError(409, 'Connect the NAS first');
    return this.smb ? `${REMOTE}:${[this.smb.share, rel].filter(Boolean).join('/')}` : path.join(this.mount, rel);
  }

  /** Without a fixed share, the first folder is the share name. Files cannot go above it. */
  checkDest(dest) {
    this.fs();
    if (this.smb && !this.smb.share && !dest) throw new HttpError(400, 'Select a share on the NAS first');
  }

  async folders(rel) {
    const { list } = await rc('operations/list', {
      fs: this.fs(), remote: cleanPath(rel), opt: { dirsOnly: true, noModTime: true, noMimeType: true },
    });
    return (list || []).map(f => f.Name).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  }

  async mkdir(rel, name) {
    const parent = cleanPath(rel);
    this.checkDest(parent);
    await rc('operations/mkdir', { fs: this.fs(), remote: path.posix.join(parent, cleanName(name)) });
  }

  async has(rel) {
    const { item } = await rc('operations/stat', { fs: this.fs(), remote: rel });
    return !!item;
  }

  /** Tests the connection and saves it only when it works. */
  async connect(input) {
    const { host, port, share } = parseHost(input.host, input.share);
    const user = String(input.user || '').trim() || 'guest';
    const domain = String(input.domain || '').trim() || 'WORKGROUP';
    let pass = '';
    if (input.password) {
      pass = (await rc('core/obscure', { clear: String(input.password) })).obscured;
    } else if (this.smb && this.smb.host === host && this.smb.user === user) {
      pass = (await rc('config/get', { name: REMOTE })).pass || '';
    }
    await probe(host, port);
    const parameters = { host, port: String(port), user, domain, pass };
    try {
      await rc('operations/list', {
        fs: { type: 'smb', ...parameters, _root: share }, remote: '',
        opt: { dirsOnly: true }, _config: { LowLevelRetries: 1 },
      });
    } catch (e) { throw new HttpError(400, explain(e.message)); }
    await rc('config/create', { name: REMOTE, type: 'smb', parameters, opt: { nonInteractive: true, noObscure: true } });
    await rc('fscache/clear');
    this.smb = { host, port, share, user, domain };
    writeJson(this.file, this.smb);
    this.#checked = 0;
  }

  async disconnect() {
    await rc('config/delete', { name: REMOTE });
    await rc('fscache/clear');
    this.smb = null;
    fs.rmSync(this.file, { force: true });
    this.#checked = 0;
  }

  /** Returns the last known status. A slow NAS does not block the app. */
  status() {
    if (this.ready && Date.now() - this.#checked > STATUS_AGE) {
      this.#checked = Date.now();
      this.#check().then(s => { this.#status = s; });
    }
    return { ready: this.ready, smb: this.smb, ...(this.ready ? this.#status : { ok: true }) };
  }

  async #check() {
    try {
      if (this.smb) await probe(this.smb.host, this.smb.port);
      else await fs.promises.access(this.mount, fs.constants.W_OK);
    } catch (e) {
      return { ok: false, error: this.smb ? e.message : `The app cannot write to the NAS folder (${e.code}).` };
    }
    // Free space is optional: some servers do not report it.
    const about = this.smb && !this.smb.share ? {} : await rc('operations/about', { fs: this.fs() }).catch(() => ({}));
    return { ok: true, free: about.free };
  }
}

/** Accepts 192.168.1.20, nas:1445, \\nas\share and smb://nas/share. */
export function parseHost(address, shareInput) {
  const parts = String(address || '').trim().replace(/^smb:/i, '').split(/[\\/]+/).filter(Boolean);
  const m = parts[0]?.match(/^([A-Za-z0-9._-]+)(?::(\d{1,5}))?$/);
  if (!m) throw new HttpError(400, 'Type the IP address or name of the NAS');
  const share = cleanPath(String(shareInput || '').trim().replaceAll('\\', '/')) || cleanPath(parts.slice(1).join('/'));
  return { host: m[1], port: Number(m[2] || 445), share };
}

function probe(host, port) {
  return new Promise((resolve, reject) => {
    const fail = why => { socket.destroy(); reject(new HttpError(400, `Cannot connect to the NAS at ${host}, port ${port} (${why}).`)); };
    const socket = net.connect({ host, port, timeout: 5000 }, () => { socket.destroy(); resolve(); });
    socket.on('timeout', () => fail('no answer'));
    socket.on('error', e => fail(e.code === 'ENOTFOUND' || e.code === 'EAI_AGAIN' ? 'name not found, use the IP address' : e.code));
  });
}

function explain(msg) {
  if (/logon|password|user name|account|authentication/i.test(msg)) return 'The NAS did not accept the user name or password.';
  if (/access.*denied/i.test(msg)) return 'This user has no access to the share.';
  if (/bad.?network.?name|share name|directory not found|specified share/i.test(msg)) return 'The NAS has no share with this name.';
  return `The NAS connection failed: ${msg}`;
}

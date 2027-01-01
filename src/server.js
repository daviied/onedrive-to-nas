import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Accounts } from './accounts.js';
import { Jobs } from './jobs.js';
import { startRclone } from './rclone.js';
import { Session } from './session.js';
import { HttpError, cleanName, cleanPath, inDir } from './util.js';

const CONFIG = process.env.CONFIG_DIR || '/config';
const NAS = process.env.NAS_DIR || '/nas';
const PORT = Number(process.env.PORT || 3000);
const PUBLIC = path.join(import.meta.dirname, '..', 'public');

dropRoot();
const session = new Session(CONFIG, process.env.APP_PASSWORD || '');
const rclone = await startRclone(CONFIG);
rclone.on('exit', () => { console.error('rclone stopped; restarting the container'); process.exit(1); });
const accounts = new Accounts(CONFIG);
const jobs = new Jobs(CONFIG, NAS);
jobs.pump();

const routes = {
  'GET /api/state': async () => ({
    accounts: accounts.list.map(({ id, name, email }) => ({ id, name, email })),
    jobs: jobs.list,
    nas: await nasStatus(),
  }),
  'POST /api/accounts/login': async () => ({ url: await accounts.startLogin() }),
  'POST /api/accounts/finish': b => accounts.finishLogin(b.url, b.label),
  'POST /api/accounts/cancel': () => accounts.cancelLogin(),
  'POST /api/accounts/remove': async b => {
    if (jobs.hasActive(b.id)) throw new HttpError(409, 'Cancel the active pulls of this account first');
    await accounts.remove(b.id);
  },
  'GET /api/usage': (_, q) => accounts.usage(q.get('account')),
  'GET /api/browse': (_, q) => accounts.browse(q.get('account'), cleanPath(q.get('path') || '')),
  'GET /api/nas': async (_, q) => {
    const entries = await fs.promises.readdir(inDir(NAS, q.get('path') || ''), { withFileTypes: true });
    return entries.filter(e => e.isDirectory()).map(e => e.name)
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  },
  'POST /api/nas/mkdir': async b => {
    await fs.promises.mkdir(path.join(inDir(NAS, b.path), cleanName(b.name)));
  },
  'POST /api/jobs': b => { accounts.get(b.account); return jobs.add(b); },
  'POST /api/jobs/cancel': b => jobs.cancel(b.id),
  'POST /api/jobs/retry': b => { accounts.get(jobs.get(b.id).account); return jobs.retry(b.id); },
  'POST /api/jobs/clear': () => jobs.clear(),
};

async function nasStatus() {
  try {
    await fs.promises.access(NAS, fs.constants.W_OK);
    const s = await fs.promises.statfs(NAS);
    return { ok: true, free: s.bavail * s.bsize, total: s.blocks * s.bsize };
  } catch (e) {
    return { ok: false, error: `The app cannot write to the NAS folder (${e.code}).` };
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const send = (status, data, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
    res.end(JSON.stringify(data ?? { ok: true }));
  };
  try {
    if (url.pathname === '/healthz') return send(200);
    if (!url.pathname.startsWith('/api/')) return serveStatic(req, url.pathname, res);
    // JSON only: together with the SameSite cookie, this blocks requests from other websites.
    const body = req.method === 'POST' ? await readBody(req) : null;
    if (url.pathname === '/api/login' && body) {
      return send(200, null, { 'Set-Cookie': session.cookie(req, session.login(body.password)) });
    }
    if (!session.valid(req)) throw new HttpError(401, 'Sign in first');
    if (url.pathname === '/api/logout' && body) return send(200, null, { 'Set-Cookie': session.cookie(req, '') });
    const route = routes[`${req.method} ${url.pathname}`];
    if (!route) throw new HttpError(404, 'Not found');
    send(200, await route(body, url.searchParams));
  } catch (e) {
    const known = { ENOENT: [404, 'Folder not found'], EEXIST: [409, 'This folder exists already'], EACCES: [403, 'The NAS refused access'] }[e.code];
    if (!(e instanceof HttpError) && !known) console.error(e);
    if (!res.headersSent) send(e.status || known?.[0] || 500, { error: known?.[1] || e.message });
  }
});

async function readBody(req) {
  if (!/^application\/json\b/.test(req.headers['content-type'] || '')) throw new HttpError(415, 'JSON only');
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 5e6) throw new HttpError(413, 'Request is too large');
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString() || '{}') ?? {}; }
  catch { throw new HttpError(400, 'Invalid JSON'); }
}

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json',
};
function serveStatic(req, pathname, res) {
  const file = path.join(PUBLIC, path.posix.normalize(pathname === '/' ? '/index.html' : pathname));
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(data);
  });
}

/** Docker creates bind folders as root. Fix /config, then run as a normal user. */
function dropRoot() {
  fs.mkdirSync(CONFIG, { recursive: true });
  if (process.getuid() !== 0) return;
  const uid = Number(process.env.PUID || 1000);
  const gid = Number(process.env.PGID || 1000);
  fs.chownSync(CONFIG, uid, gid);
  for (const f of fs.readdirSync(CONFIG, { recursive: true })) fs.lchownSync(path.join(CONFIG, f), uid, gid);
  process.setgroups([gid]);
  process.setgid(gid);
  process.setuid(uid);
}

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => { rclone.removeAllListeners('exit'); rclone.kill(); process.exit(0); });
}
server.listen(PORT, () => console.log(`OneDrive to NAS listens on port ${PORT}`));

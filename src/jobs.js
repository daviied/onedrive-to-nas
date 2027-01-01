import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rc, friendly } from './rclone.js';
import { HttpError, cleanName, cleanPath, readJson, writeJson } from './util.js';

const KEEP = 50;
const ATTEMPTS = 3;
const POLL = Number(process.env.JOB_POLL_MS || 1000);
export const MODES = {
  newer: { UpdateOlder: true },      // replace only when the OneDrive file is newer
  skip: { IgnoreExisting: true },    // never touch a file that is on the NAS
  replace: {},                       // replace each file that is different
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
export const isActive = j => j.state === 'queued' || j.state === 'running';

/** One pull runs at a time for each account. Different accounts run in parallel. */
export class Jobs {
  constructor(configDir, nas) {
    this.file = path.join(configDir, 'jobs.json');
    this.nas = nas;
    this.list = readJson(this.file, []);
    // Continue pulls that a restart stopped. Files that are complete are not downloaded again.
    for (const j of this.list) if (j.state === 'running') j.state = 'queued';
  }

  save() { writeJson(this.file, this.list); }

  get(id) {
    const j = this.list.find(x => x.id === id);
    if (!j) throw new HttpError(404, 'Pull not found');
    return j;
  }

  add({ account, folder, items, dest, mode }) {
    if (!Array.isArray(items) || !items.length) throw new HttpError(400, 'Select a file or folder');
    if (!Object.hasOwn(MODES, mode)) throw new HttpError(400, 'Invalid mode');
    this.nas.checkDest(cleanPath(dest));
    const job = {
      id: randomBytes(6).toString('hex'),
      account,
      folder: cleanPath(folder),
      items: items.map(i => ({ name: cleanName(i?.name), dir: !!i.dir })),
      dest: cleanPath(dest),
      mode,
      state: 'queued',
      created: Date.now(),
    };
    this.list.unshift(job);
    const old = this.list.filter(j => !isActive(j)).slice(KEEP);
    this.list = this.list.filter(j => !old.includes(j));
    this.save();
    this.pump();
    return job;
  }

  retry(id) {
    const { account, folder, items, dest, mode } = this.get(id);
    this.nas.checkDest(dest);
    if (isActive(this.get(id))) throw new HttpError(409, 'This pull is active');
    this.list = this.list.filter(j => j.id !== id);
    return this.add({ account, folder, items, dest, mode });
  }

  async cancel(id) {
    const job = this.get(id);
    if (!isActive(job)) return;
    job.cancelled = true;
    if (job.state === 'queued') this.#finish(job, 'cancelled');
    else if (job.rcId) await rc('job/stop', { jobid: job.rcId }).catch(() => {});
  }

  clear() {
    this.list = this.list.filter(isActive);
    this.save();
  }

  /** Without an account, checks all accounts. */
  hasActive(account) { return this.list.some(j => (!account || j.account === account) && isActive(j)); }

  pump() {
    const busy = new Set(this.list.filter(j => j.state === 'running').map(j => j.account));
    for (const job of [...this.list].reverse()) {
      if (job.state !== 'queued' || busy.has(job.account)) continue;
      busy.add(job.account);
      job.state = 'running';
      this.#run(job).catch(e => this.#finish(job, 'failed', e.message));
    }
    this.save();
  }

  #finish(job, state, error) {
    Object.assign(job, { state, error, finished: Date.now() });
    delete job.rcId;
    delete job.current;
    if (job.stats) { job.stats.speed = 0; job.stats.eta = null; }
    this.save();
    this.pump();
  }

  async #run(job) {
    const src = `${job.account}:${job.folder}`;
    const dest = this.nas.fs(job.dest);
    const group = `pull/${job.id}`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pull-'));
    const errors = [];
    job.failed = [];
    try {
      const steps = [];
      const files = job.items.filter(i => !i.dir).map(i => i.name);
      if (files.length) {
        const from = path.join(tmp, 'files.txt');
        fs.writeFileSync(from, files.join('\n') + '\n');
        steps.push({ srcFs: src, dstFs: dest, _filter: { FilesFromRaw: [from] } });
      }
      for (const { name } of job.items.filter(i => i.dir)) {
        steps.push({
          srcFs: job.folder ? `${src}/${name}` : `${src}${name}`,
          dstFs: this.nas.fs(path.posix.join(job.dest, name)),
          createEmptySrcDirs: true,
        });
      }
      for (const step of steps) {
        for (let attempt = 1; ; attempt++) {
          if (job.cancelled) break;
          const since = Date.now();
          const error = await this.#step(job, group, step);
          if (!error || job.cancelled) break;
          if (attempt < ATTEMPTS) { await sleep(POLL * 3 * attempt); continue; }
          errors.push(friendly(error));
          job.failed.push(...await this.#failedFiles(group, since));
          break;
        }
      }
      // rclone does not report a selected file that is no longer in OneDrive.
      if (!job.cancelled) {
        for (const name of files) {
          if (!await this.nas.has(path.posix.join(job.dest, name)) && !job.failed.some(f => f.name === name)) {
            job.failed.push({ name, error: 'Not downloaded. Is it still in OneDrive?' });
          }
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      await rc('core/stats-delete', { group }).catch(() => {});
    }
    if (job.cancelled) return this.#finish(job, 'cancelled');
    if (errors.length || job.failed.length) {
      return this.#finish(job, 'failed', errors[0] || 'Some files were not downloaded.');
    }
    this.#finish(job, 'done');
  }

  /** Runs one rclone copy. Returns an error text, or nothing when it is successful. */
  async #step(job, group, step) {
    const { jobid } = await rc('sync/copy', { ...step, _config: MODES[job.mode], _group: group, _async: true });
    job.rcId = jobid;
    if (job.cancelled) await rc('job/stop', { jobid }).catch(() => {});
    for (;;) {
      await sleep(POLL);
      const status = await rc('job/status', { jobid });
      const s = await rc('core/stats', { group });
      job.stats = {
        bytes: s.bytes, totalBytes: s.totalBytes, files: s.transfers, totalFiles: s.totalTransfers,
        checked: s.checks, speed: s.speed, eta: s.eta,
      };
      job.current = (s.transferring || []).map(t => ({ name: t.name, percent: t.percentage || 0 }));
      if (status.finished) {
        job.rcId = null;
        return status.success ? null : status.error || 'Unknown error';
      }
    }
  }

  async #failedFiles(group, since) {
    const { transferred } = await rc('core/transferred', { group });
    const failed = new Map();
    for (const t of transferred || []) {
      if (t.error && Date.parse(t.completed_at) >= since) failed.set(t.name, friendly(t.error));
    }
    return [...failed].map(([name, error]) => ({ name, error }));
  }
}

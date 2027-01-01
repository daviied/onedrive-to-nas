import fs from 'node:fs';
import path from 'node:path';

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/** Normalizes a relative path from the client. Rejects anything that can leave the root. */
export function cleanPath(p = '') {
  if (typeof p !== 'string' || p.includes('\0')) throw new HttpError(400, 'Invalid path');
  const parts = p.split('/').filter(Boolean);
  if (parts.some(s => s === '.' || s === '..')) throw new HttpError(400, 'Invalid path');
  return parts.join('/');
}

export function cleanName(n) {
  if (typeof n !== 'string' || !n || n.includes('/')) throw new HttpError(400, 'Invalid name');
  return cleanPath(n);
}

export function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
}

/** Writes through a temporary file, so a crash cannot leave half a file. */
export function writeJson(file, data) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export const inDir = (root, rel) => path.join(root, cleanPath(rel));

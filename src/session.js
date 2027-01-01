import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HttpError, readJson, writeJson } from './util.js';

const DAYS = 30;
const MAX_FAILS = 10;
const WINDOW = 5 * 60_000;
const MIN_LENGTH = 8;
const scrypt = (password, salt) => scryptSync(password, salt, 32).toString('hex');
const sha = s => createHash('sha256').update(s).digest();

export class Session {
  #fails = [];

  constructor(configDir, password) {
    this.file = path.join(configDir, 'auth.json');
    const file = path.join(configDir, 'session.key');
    if (!fs.existsSync(file)) fs.writeFileSync(file, randomBytes(32).toString('hex'), { mode: 0o600 });
    this.key = fs.readFileSync(file, 'utf8');
    // APP_PASSWORD is optional. It has priority over the password from the UI.
    this.auth = password ? { salt: this.key, hash: scrypt(password, this.key) } : readJson(this.file, null);
  }

  get needsSetup() { return !this.auth; }

  /** First start: the first person who opens the app sets the password. */
  setup(password) {
    if (this.auth) throw new HttpError(409, 'The password is set already');
    if (typeof password !== 'string' || password.length < MIN_LENGTH) {
      throw new HttpError(400, `Use ${MIN_LENGTH} characters or more`);
    }
    const salt = randomBytes(16).toString('hex');
    const auth = { salt, hash: scrypt(password, salt) };
    writeJson(this.file, auth);
    this.auth = auth;
  }

  // The password hash is part of the key: a new password signs out all devices.
  #sign(exp) { return createHmac('sha256', this.key + this.auth.hash).update(String(exp)).digest('base64url'); }

  login(given) {
    if (!this.auth) throw new HttpError(409, 'Set a password first');
    const now = Date.now();
    this.#fails = this.#fails.filter(t => t > now - WINDOW);
    if (this.#fails.length >= MAX_FAILS) throw new HttpError(429, 'Too many attempts. Wait 5 minutes.');
    if (!timingSafeEqual(sha(scrypt(String(given ?? ''), this.auth.salt)), sha(this.auth.hash))) {
      this.#fails.push(now);
      throw new HttpError(401, 'Incorrect password');
    }
    const exp = now + DAYS * 86400_000;
    return `${exp}.${this.#sign(exp)}`;
  }

  valid(req) {
    if (!this.auth) return false;
    const [exp, sig] = (req.headers.cookie?.match(/(?:^|;\s*)sid=([^;]+)/)?.[1] || '').split('.');
    return !!sig && Number(exp) > Date.now() && timingSafeEqual(sha(sig), sha(this.#sign(exp)));
  }

  cookie(req, value) {
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    return `sid=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${value ? DAYS * 86400 : 0}${secure}`;
  }
}

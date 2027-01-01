import { createHmac, randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HttpError } from './util.js';

const DAYS = 30;
const MAX_FAILS = 10;
const WINDOW = 5 * 60_000;
const sha = s => createHash('sha256').update(s).digest();

export class Session {
  #fails = [];

  constructor(configDir, password) {
    this.password = password;
    const file = path.join(configDir, 'session.key');
    if (!fs.existsSync(file)) fs.writeFileSync(file, randomBytes(32).toString('hex'), { mode: 0o600 });
    // The password is part of the key: a new password signs out all devices.
    this.key = fs.readFileSync(file, 'utf8') + password;
  }

  #sign(exp) { return createHmac('sha256', this.key).update(String(exp)).digest('base64url'); }

  login(given) {
    if (!this.password) throw new HttpError(503, 'APP_PASSWORD is not set. Set it in the compose file and restart the container.');
    const now = Date.now();
    this.#fails = this.#fails.filter(t => t > now - WINDOW);
    if (this.#fails.length >= MAX_FAILS) throw new HttpError(429, 'Too many attempts. Wait 5 minutes.');
    if (!timingSafeEqual(sha(String(given ?? '')), sha(this.password))) {
      this.#fails.push(now);
      throw new HttpError(401, 'Incorrect password');
    }
    const exp = now + DAYS * 86400_000;
    return `${exp}.${this.#sign(exp)}`;
  }

  valid(req) {
    if (!this.password) return false;
    const [exp, sig] = (req.headers.cookie?.match(/(?:^|;\s*)sid=([^;]+)/)?.[1] || '').split('.');
    return !!sig && Number(exp) > Date.now() && timingSafeEqual(sha(sig), sha(this.#sign(exp)));
  }

  cookie(req, value) {
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    return `sid=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${value ? DAYS * 86400 : 0}${secure}`;
  }
}

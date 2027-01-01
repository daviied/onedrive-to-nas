import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { HttpError } from './util.js';

const PORT = Number(process.env.RCLONE_RC_PORT || 5572);
const pass = randomBytes(24).toString('hex');
const authHeader = 'Basic ' + Buffer.from(`app:${pass}`).toString('base64');

export function rcloneEnv(configDir) {
  return {
    // Read-only: the app never changes files in OneDrive.
    RCLONE_ONEDRIVE_ACCESS_SCOPES: 'Files.Read Files.Read.All offline_access',
    // Replace characters that Windows/SMB shares do not accept.
    RCLONE_LOCAL_ENCODING: 'Slash,LtGt,DoubleQuote,Colon,Question,Asterisk,Pipe,BackSlash,Ctl,RightSpace,RightPeriod,InvalidUtf8,Dot',
    ...process.env,
    HOME: configDir,
    RCLONE_CONFIG: `${configDir}/rclone.conf`,
    RCLONE_CACHE_DIR: `${configDir}/cache`,
  };
}

/** Starts the rclone daemon. It listens only inside the container, with a random password. */
export async function startRclone(configDir) {
  const child = spawn('rclone', ['rcd', `--rc-addr=127.0.0.1:${PORT}`, '--log-level=NOTICE'], {
    env: { ...rcloneEnv(configDir), RCLONE_RC_USER: 'app', RCLONE_RC_PASS: pass },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  let dead = null;
  child.on('error', e => { dead = e; });
  child.on('exit', code => { dead ??= new Error(`rclone stopped (code ${code})`); });
  for (let i = 0; i < 100; i++) {
    if (dead) throw dead;
    try { await rc('rc/noop'); return child; } catch { await new Promise(r => setTimeout(r, 100)); }
  }
  child.kill();
  throw new Error('rclone did not start');
}

export async function rc(command, params = {}) {
  const res = await fetch(`http://127.0.0.1:${PORT}/${command}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: authHeader },
    body: JSON.stringify(params),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new HttpError(502, friendly(body.error || `rclone error ${res.status}`));
  return body;
}

export function friendly(msg) {
  if (/invalid_grant|AADSTS|token expired|couldn't fetch token|InvalidAuthenticationToken/i.test(msg)) {
    return 'The OneDrive sign-in is not valid anymore. Select "Add account" and sign in to this account again.';
  }
  if (/no space left/i.test(msg)) return 'The NAS is full.';
  return msg;
}

// "Sign in to GitHub": runs the GitHub CLI's browser sign-in (device code) and
// shows the one-time code in the app, so nobody has to open a terminal.
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, type ChildProcess } from 'node:child_process';
import { run } from './sf.ts';

export function ghPath(): string {
  const candidates =
    process.platform === 'win32'
      ? [path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'gh', 'bin', 'gh.exe')]
      : [path.join(os.homedir(), '.local', 'bin', 'gh'), '/usr/local/bin/gh', '/opt/homebrew/bin/gh'];
  return candidates.find((c) => existsSync(c)) ?? 'gh';
}

export async function ghStatus(): Promise<{ installed: boolean; signedIn: boolean; account?: string }> {
  const version = await run(ghPath(), ['--version'], { timeoutMs: 20_000 });
  if (!version.ok) return { installed: false, signedIn: false };
  const r = await run(ghPath(), ['auth', 'status', '--hostname', 'github.com'], { timeoutMs: 20_000 });
  const m = (r.stdout + r.stderr).match(/Logged in to github\.com (?:account|as) (\S+)/i);
  return { installed: true, signedIn: r.ok, account: m?.[1] };
}

let login: { child: ChildProcess; code?: string; url: string; done: boolean; ok?: boolean; message?: string } | undefined;

/** Starts the sign-in and resolves as soon as GitHub hands out the one-time code. */
export function startLogin(): Promise<{ code?: string; url: string }> {
  if (login && !login.done) return Promise.resolve({ code: login.code, url: login.url });
  return new Promise((resolve, reject) => {
    const child = spawn(ghPath(), ['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--web', '--skip-ssh-key'], {
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const state = (login = { child, url: 'https://github.com/login/device', done: false } as NonNullable<typeof login>);
    let out = '';
    let answered = false;
    const onData = (d: Buffer) => {
      out += d.toString();
      console.log('[github sign-in]', d.toString().trim());
      // gh's wording differs between versions and platforms, so look for any XXXX-XXXX code.
      const m = out.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/);
      if (m && !answered) {
        answered = true;
        state.code = m[1];
        child.stdin?.write('\n'); // "Press Enter to open github.com in your browser"
        resolve({ code: state.code, url: state.url });
      }
      if (/\?.*(Y\/n|y\/N)/.test(d.toString())) child.stdin?.write('Y\n'); // "Authenticate Git with your GitHub credentials?"
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const timer = setTimeout(() => child.kill(), 10 * 60_000);
    // If no code shows up, report what gh said instead of waiting silently.
    setTimeout(() => {
      if (!answered) {
        answered = true;
        resolve({ code: undefined, url: state.url, output: out.trim().slice(-400) } as any);
      }
    }, 15_000);
    child.on('error', (e) => {
      clearTimeout(timer);
      state.done = true;
      reject(new Error(`Could not start the GitHub CLI: ${e.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      state.done = true;
      state.ok = code === 0;
      state.message = out.trim().split('\n').slice(-2).join(' ');
      if (!answered) reject(new Error(state.message || 'GitHub sign-in did not start.'));
    });
  });
}

export function loginProgress() {
  return login ? { running: !login.done, code: login.code, url: login.url, ok: login.ok, message: login.done && !login.ok ? login.message : undefined } : { running: false };
}

export async function logout() {
  await run(ghPath(), ['auth', 'logout', '--hostname', 'github.com'], { timeoutMs: 20_000 });
}

// "Sign in to Claude": runs the Anthropic CLI's browser sign-in (`ant auth login`).
// The sign-in is saved by the CLI in the user's profile, and the Claude Agent SDK
// picks it up automatically. Usage is billed to the Claude Console organization,
// the same as an API key.
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { run } from './sf.ts';

/** Finds the ant CLI: on PATH, or in the user-level folder the install guide uses. */
export function antPath(): string {
  const candidates =
    process.platform === 'win32'
      ? [path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'ant', 'ant.exe')]
      : [path.join(os.homedir(), '.local', 'bin', 'ant'), '/usr/local/bin/ant', '/opt/homebrew/bin/ant'];
  return candidates.find((c) => existsSync(c)) ?? 'ant';
}

export async function antInstalled(): Promise<boolean> {
  return (await run(antPath(), ['--version'], { timeoutMs: 20_000 })).ok;
}

/** True when `ant auth status` shows an active browser sign-in (profile). */
export async function antSignedIn(): Promise<{ signedIn: boolean; detail?: string }> {
  const r = await run(antPath(), ['auth', 'status'], { timeoutMs: 20_000 });
  if (!r.ok && !r.stdout) return { signedIn: false };
  const text = r.stdout + r.stderr;
  const active = text.split('\n').find((l) => /\(active\)\s*\*\s*Profile/i.test(l));
  return { signedIn: Boolean(active), detail: active?.trim() };
}

let loginRunning = false;

/** Opens the Claude Console sign-in page in this computer's browser and waits for it to finish. */
export function antLogin(): Promise<{ ok: boolean; message: string }> {
  if (loginRunning) return Promise.resolve({ ok: false, message: 'A sign-in is already open in your browser.' });
  loginRunning = true;
  return new Promise((resolve) => {
    const child = spawn(antPath(), ['auth', 'login'], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const timer = setTimeout(() => child.kill(), 5 * 60_000);
    child.on('error', (e) => {
      clearTimeout(timer);
      loginRunning = false;
      resolve({ ok: false, message: `Could not start the Anthropic CLI (ant): ${e.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      loginRunning = false;
      resolve({ ok: code === 0, message: code === 0 ? 'Signed in to Claude.' : out.trim().split('\n').slice(-3).join(' ') || 'Sign-in did not finish.' });
    });
  });
}

export async function antLogout(): Promise<void> {
  await run(antPath(), ['auth', 'logout'], { timeoutMs: 20_000 });
}

// Lets people enter keys from Project setup instead of editing .env by hand.
// Values are written to .env and applied right away. Secret values are never
// sent back to the browser, only whether each one is set.
import { promises as fs } from 'node:fs';
import path from 'node:path';

export const SETTINGS = {
  ANTHROPIC_API_KEY: { secret: true },
  JIRA_BASE_URL: { secret: false },
  JIRA_EMAIL: { secret: false },
  JIRA_API_TOKEN: { secret: true },
  ATLASSIAN_CLIENT_ID: { secret: false },
  ATLASSIAN_CLIENT_SECRET: { secret: true },
} as const;
export type SettingName = keyof typeof SETTINGS;

const envFile = () => path.resolve(process.env.ENV_FILE ?? '.env');

export function readSettings() {
  return Object.fromEntries(
    (Object.keys(SETTINGS) as SettingName[]).map((k) => {
      const v = process.env[k] ?? '';
      return [k, SETTINGS[k].secret ? { set: Boolean(v) } : { set: Boolean(v), value: v }];
    }),
  );
}

export async function writeSettings(values: Record<string, unknown>) {
  const updates = Object.entries(values).filter(([k]) => k in SETTINGS) as [SettingName, unknown][];
  if (!updates.length) return;
  let text = '';
  try {
    text = await fs.readFile(envFile(), 'utf8');
  } catch (e: any) {
    if (e.code !== 'ENOENT') throw e;
  }
  for (const [k, raw] of updates) {
    const v = String(raw ?? '').trim();
    if (/[\r\n]/.test(v)) throw new Error(`${k} cannot contain line breaks`);
    const line = `${k}=${v}`;
    const re = new RegExp(`^${k}=.*$`, 'm');
    text = re.test(text) ? text.replace(re, () => line) : text.replace(/\n?$/, '\n') + line + '\n';
    if (v) process.env[k] = v;
    else delete process.env[k];
  }
  await fs.writeFile(envFile(), text, { mode: 0o600 });
}

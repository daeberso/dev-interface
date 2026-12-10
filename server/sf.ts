// Thin wrappers around the Salesforce CLI (`sf`). The app runs these itself for
// things that should be fast and predictable (listing orgs, counting metadata);
// the agents use the same CLI through their own tools for open-ended work.
import { execFile, spawn } from 'node:child_process';

export interface CmdResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

// On Windows the Salesforce CLI is a .cmd script, which Node can only start
// through the shell, so quote each argument ourselves there.
const IS_WIN = process.platform === 'win32';
const winQuote = (a: string) => `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
function prepare(cmd: string, args: string[]): [string, string[], { shell?: boolean; windowsVerbatimArguments?: boolean }] {
  if (!IS_WIN) return [cmd, args, {}];
  return [[cmd, ...args.map(winQuote)].join(' '), [], { shell: true }];
}

export function run(cmd: string, args: string[], opts: { cwd?: string; timeoutMs?: number } = {}): Promise<CmdResult> {
  const [file, fileArgs, extra] = prepare(cmd, args);
  return new Promise((resolve) => {
    execFile(
      file,
      fileArgs,
      { ...extra, cwd: opts.cwd, timeout: opts.timeoutMs ?? 120_000, maxBuffer: 50 * 1024 * 1024, env: { ...process.env, SF_DISABLE_TELEMETRY: 'true' } },
      (err, stdout, stderr) => resolve({ ok: !err, stdout: String(stdout), stderr: String(stderr || (err ? err.message : '')) }),
    );
  });
}

async function sfJson<T = any>(args: string[]): Promise<T> {
  const r = await run('sf', [...args, '--json']);
  let parsed: any;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    throw new Error((r.stderr || r.stdout || 'The Salesforce CLI returned no output').trim().slice(0, 400));
  }
  if (parsed.status !== 0) throw new Error(parsed.message ?? 'Salesforce CLI error');
  return parsed.result as T;
}

export async function sfInstalled(): Promise<boolean> {
  return (await run('sf', ['--version'], { timeoutMs: 20_000 })).ok;
}

export interface OrgInfo {
  alias?: string;
  username: string;
  instanceUrl?: string;
  isSandbox?: boolean;
  connectedStatus?: string;
}

export async function listOrgs(): Promise<OrgInfo[]> {
  const r = await sfJson<{ nonScratchOrgs?: OrgInfo[]; sandboxes?: OrgInfo[]; other?: OrgInfo[] }>(['org', 'list']);
  const seen = new Map<string, OrgInfo>();
  for (const o of [...(r.nonScratchOrgs ?? []), ...(r.sandboxes ?? []), ...(r.other ?? [])]) seen.set(o.username, o);
  return [...seen.values()];
}

/** Opens the Salesforce login page in this computer's browser and saves the org under `alias`. */
export function loginWeb(alias: string, sandbox: boolean): Promise<CmdResult> {
  return new Promise((resolve) => {
    const args = ['org', 'login', 'web', '--alias', alias, '--instance-url', sandbox ? 'https://test.salesforce.com' : 'https://login.salesforce.com'];
    const [file, fileArgs, extra] = prepare('sf', args);
    const child = spawn(file, fileArgs, { ...extra, env: { ...process.env, SF_DISABLE_TELEMETRY: 'true' } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => child.kill(), 5 * 60_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, stdout, stderr });
    });
  });
}

async function query<T = any>(alias: string, soql: string, tooling = false): Promise<T[]> {
  const args = ['data', 'query', '--target-org', alias, '--query', soql];
  if (tooling) args.push('--use-tooling-api');
  const r = await sfJson<{ records: T[] }>(args);
  return r.records ?? [];
}

async function safe<T>(fn: () => Promise<T>, fallback: T): Promise<{ value: T; error?: string }> {
  try {
    return { value: await fn() };
  } catch (e: any) {
    return { value: fallback, error: String(e.message ?? e) };
  }
}

export interface OrgFacts {
  alias: string;
  collectedAt: string;
  org?: { username?: string; instanceUrl?: string; apiVersion?: string };
  customObjects: string[];
  flows: { label: string; type: string; active: boolean }[];
  apexClassCount: number;
  orgCoveragePercent?: number;
  triggers: { name: string; object: string; active: boolean }[];
  namedCredentials: { name: string; endpoint?: string }[];
  recentChanges: { when: string; who?: string; what: string }[];
  errors: string[];
}

/** Collects the raw facts behind the Org at a glance page. Each piece fails on its own. */
export async function collectOrgFacts(alias: string): Promise<OrgFacts> {
  const errors: string[] = [];
  const note = <T>(r: { value: T; error?: string }, what: string) => {
    if (r.error) errors.push(`${what}: ${r.error}`);
    return r.value;
  };

  const [org, objects, flows, classes, coverage, triggers, creds, audit] = await Promise.all([
    safe(() => sfJson<any>(['org', 'display', '--target-org', alias]), {}),
    safe(() => sfJson<string[]>(['sobject', 'list', '--sobject', 'custom', '--target-org', alias]), []),
    safe(() => query<any>(alias, 'SELECT MasterLabel, ProcessType, ActiveVersionId FROM FlowDefinition', true), []),
    safe(() => query<any>(alias, 'SELECT Id FROM ApexClass WHERE NamespacePrefix = null', true), []),
    safe(() => query<any>(alias, 'SELECT PercentCovered FROM ApexOrgWideCoverage', true), []),
    safe(() => query<any>(alias, 'SELECT Name, TableEnumOrId, Status FROM ApexTrigger WHERE NamespacePrefix = null', true), []),
    safe(() => query<any>(alias, 'SELECT DeveloperName, Endpoint FROM NamedCredential'), []),
    safe(() => query<any>(alias, 'SELECT Display, CreatedDate, CreatedBy.Name FROM SetupAuditTrail ORDER BY CreatedDate DESC LIMIT 15'), []),
  ]);

  const o = note(org, 'Org details') as any;
  return {
    alias,
    collectedAt: new Date().toISOString(),
    org: { username: o.username, instanceUrl: o.instanceUrl, apiVersion: o.apiVersion },
    customObjects: note(objects, 'Custom objects'),
    flows: note(flows, 'Flows').map((f: any) => ({ label: f.MasterLabel, type: f.ProcessType, active: Boolean(f.ActiveVersionId) })),
    apexClassCount: note(classes, 'Apex classes').length,
    orgCoveragePercent: note(coverage, 'Test coverage')[0]?.PercentCovered,
    triggers: note(triggers, 'Triggers').map((t: any) => ({ name: t.Name, object: t.TableEnumOrId, active: t.Status === 'Active' })),
    namedCredentials: note(creds, 'Named credentials').map((c: any) => ({ name: c.DeveloperName, endpoint: c.Endpoint })),
    recentChanges: note(audit, 'Setup audit trail').map((a: any) => ({ when: a.CreatedDate, who: a.CreatedBy?.Name, what: a.Display })),
    errors,
  };
}

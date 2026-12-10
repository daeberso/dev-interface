import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import path from 'node:path';
import os from 'node:os';
import { existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as store from './store.ts';
import * as sf from './sf.ts';
import * as jira from './jira.ts';
import { readSettings, writeSettings } from './settings.ts';
import * as claude from './claude.ts';
import * as github from './github.ts';
import { ROLES, ROLE_DEFS, runAgent, ask, type Role } from './agents.ts';

const app = express();
app.use(express.json({ limit: '1mb' }));
const webDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');
app.use(express.static(webDir));

const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response) =>
  fn(req, res).catch((e) => res.status(e?.status ?? 500).json({ error: String(e?.message ?? e) }));

async function mustProject(req: Request): Promise<store.Project> {
  const p = await store.getProject(String(req.params.id));
  if (!p) throw Object.assign(new Error('Project not found'), { status: 404 });
  return p;
}

// Claude can use an API key from .env, a cloud provider, or a browser sign-in
// made with the `ant auth login` command (no key needed). All are API billing.
function claudeSignedIn(): boolean {
  if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_PROFILE) return true;
  if (process.env.CLAUDE_CODE_USE_BEDROCK || process.env.CLAUDE_CODE_USE_VERTEX || process.env.CLAUDE_CODE_USE_FOUNDRY) return true;
  const dir = process.env.ANTHROPIC_CONFIG_DIR
    ?? (process.platform === 'win32' ? path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'Anthropic') : path.join(os.homedir(), '.config', 'anthropic'));
  const creds = path.join(dir, 'credentials');
  return existsSync(creds) && readdirSync(creds).some((f) => f.endsWith('.json'));
}

// ---- Health: what's installed and connected ----------------------------------
app.get('/api/health', wrap(async (_req, res) => {
  const [sfOk, ghOk] = await Promise.all([sf.sfInstalled(), github.ghStatus().then((g) => g.signedIn)]);
  res.json({
    claude: claudeSignedIn(),
    salesforceCli: sfOk,
    github: ghOk,
    jira: jira.jiraConfigured(),
    jiraDetail: jira.jiraStatus(),
  });
}));

// ---- Settings entered from the app ----------------------------------------------
app.get('/api/settings', (_req, res) => res.json(readSettings()));

app.post('/api/settings', wrap(async (req, res) => {
  await writeSettings(req.body ?? {});
  res.json(readSettings());
}));

app.get('/api/claude/status', wrap(async (_req, res) => {
  const [installed, signin] = await Promise.all([claude.antInstalled(), claude.antSignedIn()]);
  res.json({ antInstalled: installed, signedIn: signin.signedIn, keySaved: Boolean(process.env.ANTHROPIC_API_KEY) });
}));

app.post('/api/claude/login', wrap(async (_req, res) => {
  if (!(await claude.antInstalled())) return res.status(400).json({ error: 'The Anthropic CLI (ant) is not installed on this computer yet.' });
  const r = await claude.antLogin();
  if (!r.ok) return res.status(400).json({ error: r.message });
  res.json(r);
}));

app.post('/api/claude/logout', wrap(async (_req, res) => {
  await claude.antLogout();
  res.json({ ok: true });
}));

app.get('/api/github/status', wrap(async (_req, res) => res.json({ ...(await github.ghStatus()), login: github.loginProgress() })));

app.post('/api/github/login', wrap(async (_req, res) => res.json(await github.startLogin())));

app.post('/api/github/logout', wrap(async (_req, res) => {
  await github.logout();
  res.json({ ok: true });
}));

app.post('/api/claude/check', wrap(async (_req, res) => {
  if (!claudeSignedIn()) return res.status(400).json({ error: 'No Claude key or sign-in found yet.' });
  const reply = await ask('Reply with the single word OK.');
  res.json({ ok: /ok/i.test(reply), reply: reply.slice(0, 200) });
}));

// ---- Jira sign-in (Atlassian OAuth) ---------------------------------------------
const jiraRedirect = (req: Request) => `${req.protocol}://${req.get('host')}/api/jira/callback`;

app.get('/api/jira/login', (req, res) => {
  if (!jira.oauthAvailable()) return res.status(400).send('Jira sign-in is not set up. Add ATLASSIAN_CLIENT_ID and ATLASSIAN_CLIENT_SECRET to .env (see README).');
  res.redirect(jira.authorizeUrl(jiraRedirect(req)));
});

app.get('/api/jira/callback', async (req, res) => {
  try {
    if (req.query.error) throw new Error(String(req.query.error_description ?? req.query.error));
    await jira.finishSignIn(String(req.query.code ?? ''), String(req.query.state ?? ''), jiraRedirect(req));
    res.redirect('/#/setup');
  } catch (e: any) {
    res.status(400).send(`<p style="font-family:sans-serif">${String(e.message).replace(/</g, '&lt;')}</p><p><a href="/#/setup">Back to Project setup</a></p>`);
  }
});

app.post('/api/jira/logout', wrap(async (_req, res) => {
  await jira.signOut();
  res.json({ ok: true });
}));

// ---- Salesforce orgs ------------------------------------------------------------
app.get('/api/orgs', wrap(async (_req, res) => res.json(await sf.listOrgs())));

app.post('/api/orgs/login', wrap(async (req, res) => {
  const alias = String(req.body.alias ?? '').trim();
  if (!/^[A-Za-z0-9_.-]{1,40}$/.test(alias)) return res.status(400).json({ error: 'Use letters, numbers, dots, dashes or underscores for the name.' });
  const r = await sf.loginWeb(alias, req.body.sandbox !== false);
  if (!r.ok) return res.status(400).json({ error: (r.stderr || r.stdout).slice(0, 400) || 'Login did not finish.' });
  res.json({ ok: true });
}));

// ---- Projects -------------------------------------------------------------------
app.get('/api/projects', wrap(async (_req, res) => res.json(await store.listProjects())));

app.post('/api/projects', wrap(async (req, res) => {
  const b = req.body ?? {};
  if (!b.name) return res.status(400).json({ error: 'Give the project a name.' });
  const p = await store.createProject({
    name: String(b.name),
    repoPath: String(b.repoPath ?? ''),
    githubRepo: String(b.githubRepo ?? ''),
    jiraKey: String(b.jiraKey ?? '').toUpperCase(),
    orgs: b.orgs ?? {},
    statusMap: b.statusMap ?? {},
  });
  res.json(p);
}));

app.put('/api/projects/:id', wrap(async (req, res) => {
  await mustProject(req);
  const b = req.body ?? {};
  const patch: Partial<store.Project> = {};
  for (const k of ['name', 'repoPath', 'githubRepo', 'jiraKey', 'orgs', 'statusMap'] as const) if (b[k] !== undefined) (patch as any)[k] = b[k];
  res.json(await store.updateProject(String(req.params.id), patch));
}));

app.get('/api/projects/:id/jira-statuses', wrap(async (req, res) => {
  const p = await mustProject(req);
  res.json(p.jiraKey && jira.jiraConfigured() ? await jira.listStatuses(p.jiraKey) : []);
}));

// ---- Org at a glance -------------------------------------------------------------
interface Glance {
  facts: sf.OrgFacts;
  summary: { overview: string; keyAreas: { name: string; description: string }[]; thingsToKnow: string[] } | null;
  summaryError?: string;
}

app.get('/api/projects/:id/glance/:env', wrap(async (req, res) => {
  const p = await mustProject(req);
  const env = String(req.params.env) as store.EnvName;
  const cached = await store.readCache<Glance>(`glance-${p.id}-${env}.json`);
  res.json(cached ?? null);
}));

app.post('/api/projects/:id/glance/:env', wrap(async (req, res) => {
  const p = await mustProject(req);
  const env = String(req.params.env) as store.EnvName;
  const alias = p.orgs[env];
  if (!alias) return res.status(400).json({ error: `No org is connected for ${env.toUpperCase()} yet. Connect one in Project setup.` });

  const facts = await sf.collectOrgFacts(alias);
  let summary: Glance['summary'] = null;
  let summaryError: string | undefined;
  try {
    const prompt = `You are explaining a Salesforce org to a business analyst who does not write code.
Here are facts collected from the org as JSON:
${JSON.stringify({ ...facts, flows: facts.flows.slice(0, 200), customObjects: facts.customObjects.slice(0, 300) })}

Reply with JSON only, no code fence, in this shape:
{"overview": "3 to 5 plain sentences on what this org appears to be used for and how work flows through it",
 "keyAreas": [{"name": "an object or process", "description": "one plain sentence"}],  (4 to 6 items)
 "thingsToKnow": ["one plain sentence each on risks someone should know before changing the org, such as several automations on one object, inactive flows, low test coverage"]}  (3 to 6 items)
Only state what the facts support. If something is a guess from names, say "appears to".`;
    const raw = await ask(prompt, p.repoPath);
    summary = JSON.parse(raw.replace(/^```(json)?\s*|\s*```$/g, ''));
  } catch (e: any) {
    summaryError = String(e?.message ?? e);
  }
  const glance: Glance = { facts, summary, summaryError };
  await store.writeCache(`glance-${p.id}-${env}.json`, glance);
  await store.logActivity({ projectId: p.id, role: 'ba', text: `Refreshed Org at a glance for ${env.toUpperCase()}` });
  res.json(glance);
}));

// ---- Pipeline ------------------------------------------------------------------------
app.get('/api/projects/:id/pipeline', wrap(async (req, res) => {
  const p = await mustProject(req);
  if (!jira.jiraConfigured() || !p.jiraKey) return res.json({ connected: false, issues: [] });
  const issues = await jira.searchIssues(`project = "${p.jiraKey}" AND (statusCategory != Done OR updated >= -14d) ORDER BY updated DESC`, 100);
  res.json({
    connected: true,
    jiraUrl: jira.siteUrl(),
    issues: issues.map((i) => ({ ...i, stage: p.statusMap[i.status] ?? 'backlog' })),
  });
}));

// ---- Agents ------------------------------------------------------------------------
app.get('/api/agents', (_req, res) => res.json(ROLES.map((r) => ({ id: r, name: ROLE_DEFS[r].name, summary: ROLE_DEFS[r].summary }))));

app.get('/api/projects/:id/activity', wrap(async (req, res) => {
  await mustProject(req);
  res.json(await store.recentActivity(String(req.params.id), req.query.role ? String(req.query.role) : undefined));
}));

app.post('/api/projects/:id/agents/:role/reset', wrap(async (req, res) => {
  const p = await mustProject(req);
  const sessions = { ...p.sessions };
  delete sessions[String(req.params.role)];
  await store.updateProject(p.id, { sessions });
  res.json({ ok: true });
}));

// Streams the agent's reply as Server-Sent Events.
app.post('/api/projects/:id/agents/:role/messages', wrap(async (req, res) => {
  const p = await mustProject(req);
  const role = String(req.params.role) as Role;
  if (!ROLES.includes(role)) return res.status(404).json({ error: 'Unknown agent' });
  const message = String(req.body?.text ?? '').trim();
  if (!message) return res.status(400).json({ error: 'Write a message first.' });

  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  const abort = new AbortController();
  res.on('close', () => abort.abort());
  await store.logActivity({ projectId: p.id, role, text: `You asked: ${message.slice(0, 140)}` });
  await runAgent(p, role, message, (e) => res.write(`data: ${JSON.stringify(e)}\n\n`), abort.signal);
  res.end();
}));

app.get(/^\/(?!api\/).*/, (_req, res) => res.sendFile(path.join(webDir, 'index.html')));

// Listens only on this computer by default, because the settings page can change keys.
// Set HOST=0.0.0.0 when running in a container behind a sign-in.
const port = Number(process.env.PORT ?? 4100);
const host = process.env.HOST ?? '127.0.0.1';
app.listen(port, host, () => console.log(`Dev Interface is running at http://localhost:${port}`));

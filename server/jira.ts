// Minimal Jira Cloud REST client.
// Two ways to connect:
//  1. "Sign in with Atlassian" (OAuth 2.0 three-legged). Needs ATLASSIAN_CLIENT_ID
//     and ATLASSIAN_CLIENT_SECRET from an app registered once at
//     https://developer.atlassian.com/console/myapps/. Tokens are kept in data/.
//  2. Fallback: JIRA_BASE_URL + JIRA_EMAIL + JIRA_API_TOKEN in .env.
import { promises as fs, readFileSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { DATA_DIR } from './store.ts';

interface OAuthTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  cloudId: string;
  siteUrl: string;
  siteName?: string;
}

const tokenFile = () => path.join(DATA_DIR, 'jira-oauth.json');
let oauth: OAuthTokens | undefined = (() => {
  try {
    return JSON.parse(readFileSync(tokenFile(), 'utf8')) as OAuthTokens;
  } catch {
    return undefined;
  }
})();

const SCOPES = 'read:jira-work write:jira-work read:jira-user offline_access';
const pendingStates = new Set<string>();

export function oauthAvailable(): boolean {
  return Boolean(process.env.ATLASSIAN_CLIENT_ID && process.env.ATLASSIAN_CLIENT_SECRET);
}

function tokenConfigured(): boolean {
  return Boolean(process.env.JIRA_BASE_URL && process.env.JIRA_EMAIL && process.env.JIRA_API_TOKEN);
}

export function jiraConfigured(): boolean {
  return Boolean(oauth) || tokenConfigured();
}

export function jiraStatus() {
  return {
    connected: jiraConfigured(),
    method: oauth ? 'signin' : tokenConfigured() ? 'token' : null,
    site: oauth?.siteUrl ?? (tokenConfigured() ? base() : undefined),
    canSignIn: oauthAvailable(),
  };
}

/** The Jira site address people open in a browser, for links. */
export function siteUrl(): string {
  return oauth ? oauth.siteUrl : base();
}

function base(): string {
  return (process.env.JIRA_BASE_URL ?? '').replace(/\/+$/, '');
}

export function authorizeUrl(redirectUri: string): string {
  const state = randomBytes(16).toString('hex');
  pendingStates.add(state);
  const q = new URLSearchParams({
    audience: 'api.atlassian.com',
    client_id: process.env.ATLASSIAN_CLIENT_ID ?? '',
    scope: SCOPES,
    redirect_uri: redirectUri,
    state,
    response_type: 'code',
    prompt: 'consent',
  });
  return `https://auth.atlassian.com/authorize?${q}`;
}

async function tokenRequest(body: Record<string, string>) {
  const res = await fetch('https://auth.atlassian.com/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: process.env.ATLASSIAN_CLIENT_ID, client_secret: process.env.ATLASSIAN_CLIENT_SECRET, ...body }),
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Atlassian sign-in failed: ${data.error_description ?? data.error ?? res.status}`);
  return data as { access_token: string; refresh_token?: string; expires_in: number };
}

async function saveTokens(t: OAuthTokens | undefined) {
  oauth = t;
  if (!t) return fs.rm(tokenFile(), { force: true });
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(tokenFile(), JSON.stringify(t, null, 2), { mode: 0o600 });
}

export async function finishSignIn(code: string, state: string, redirectUri: string) {
  if (!pendingStates.delete(state)) throw new Error('This sign-in link has expired. Start again from Project setup.');
  const t = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri });
  const res = await fetch('https://api.atlassian.com/oauth/token/accessible-resources', { headers: { Authorization: `Bearer ${t.access_token}`, Accept: 'application/json' } });
  const sites: any[] = await res.json();
  const wanted = base();
  const site = sites.find((s) => wanted && s.url.replace(/\/+$/, '') === wanted) ?? sites[0];
  if (!site) throw new Error('Your Atlassian account has no Jira site this app can use.');
  await saveTokens({ accessToken: t.access_token, refreshToken: t.refresh_token, expiresAt: Date.now() + t.expires_in * 1000, cloudId: site.id, siteUrl: site.url, siteName: site.name });
}

export async function signOut() {
  await saveTokens(undefined);
}

async function oauthHeader(): Promise<string> {
  if (!oauth) throw new Error('Not signed in to Jira');
  if (Date.now() > oauth.expiresAt - 60_000) {
    if (!oauth.refreshToken) throw new Error('Your Jira sign-in expired. Sign in again in Project setup.');
    try {
      const t = await tokenRequest({ grant_type: 'refresh_token', refresh_token: oauth.refreshToken });
      await saveTokens({ ...oauth, accessToken: t.access_token, refreshToken: t.refresh_token ?? oauth.refreshToken, expiresAt: Date.now() + t.expires_in * 1000 });
    } catch (e) {
      await saveTokens(undefined);
      throw new Error('Your Jira sign-in expired. Sign in again in Project setup.');
    }
  }
  return `Bearer ${oauth!.accessToken}`;
}

async function jira<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  if (!jiraConfigured()) throw new Error('Jira is not connected. Sign in to Jira in Project setup.');
  const useOAuth = Boolean(oauth);
  const url = useOAuth ? `https://api.atlassian.com/ex/jira/${oauth!.cloudId}${path}` : base() + path;
  const authorization = useOAuth
    ? await oauthHeader()
    : `Basic ${Buffer.from(`${process.env.JIRA_EMAIL}:${process.env.JIRA_API_TOKEN}`).toString('base64')}`;
  const res = await fetch(url, {
    method,
    headers: { Authorization: authorization, Accept: 'application/json', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Jira ${res.status}: ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

/** Atlassian Document Format -> plain text, good enough for agents to read. */
export function adfToText(node: any): string {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (node.type === 'text') return node.text ?? '';
  if (node.type === 'hardBreak') return '\n';
  const inner = (node.content ?? []).map(adfToText).join('');
  if (['paragraph', 'heading'].includes(node.type)) return inner + '\n';
  if (node.type === 'listItem') return '- ' + inner;
  return inner;
}

function textToAdf(text: string) {
  return {
    type: 'doc',
    version: 1,
    content: text.split(/\n{2,}/).map((para) => ({
      type: 'paragraph',
      content: para.split('\n').flatMap((line, i) => (i ? [{ type: 'hardBreak' }, { type: 'text', text: line }] : line ? [{ type: 'text', text: line }] : [])),
    })),
  };
}

export interface IssueSummary {
  key: string;
  summary: string;
  status: string;
  assignee?: string;
  type?: string;
  updated?: string;
}

export async function searchIssues(jql: string, max = 100): Promise<IssueSummary[]> {
  const r = await jira<any>('POST', '/rest/api/3/search/jql', {
    jql,
    maxResults: max,
    fields: ['summary', 'status', 'assignee', 'issuetype', 'updated'],
  });
  return (r.issues ?? []).map((i: any) => ({
    key: i.key,
    summary: i.fields?.summary,
    status: i.fields?.status?.name,
    assignee: i.fields?.assignee?.displayName,
    type: i.fields?.issuetype?.name,
    updated: i.fields?.updated,
  }));
}

export async function getIssue(key: string) {
  const i = await jira<any>('GET', `/rest/api/3/issue/${encodeURIComponent(key)}?fields=summary,description,status,assignee,issuetype,comment`);
  return {
    key: i.key,
    summary: i.fields?.summary,
    status: i.fields?.status?.name,
    type: i.fields?.issuetype?.name,
    assignee: i.fields?.assignee?.displayName,
    description: adfToText(i.fields?.description).trim(),
    comments: (i.fields?.comment?.comments ?? []).slice(-10).map((c: any) => ({ author: c.author?.displayName, body: adfToText(c.body).trim() })),
    url: `${siteUrl()}/browse/${i.key}`,
  };
}

export async function addComment(key: string, text: string) {
  await jira('POST', `/rest/api/3/issue/${encodeURIComponent(key)}/comment`, { body: textToAdf(text) });
}

export async function transitionIssue(key: string, toStatus: string): Promise<string> {
  const r = await jira<any>('GET', `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`);
  const t = (r.transitions ?? []).find((x: any) => x.to?.name?.toLowerCase() === toStatus.toLowerCase() || x.name?.toLowerCase() === toStatus.toLowerCase());
  if (!t) {
    const options = (r.transitions ?? []).map((x: any) => x.to?.name).join(', ');
    throw new Error(`${key} cannot move to "${toStatus}" from its current status. Possible statuses: ${options || 'none'}`);
  }
  await jira('POST', `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, { transition: { id: t.id } });
  return t.to?.name ?? toStatus;
}

export async function listStatuses(projectKey: string): Promise<string[]> {
  const r = await jira<any[]>('GET', `/rest/api/3/project/${encodeURIComponent(projectKey)}/statuses`);
  const names = new Set<string>();
  for (const type of r ?? []) for (const s of type.statuses ?? []) names.add(s.name);
  return [...names];
}

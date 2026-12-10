// Minimal Jira Cloud REST client (API token auth).
export function jiraConfigured(): boolean {
  return Boolean(process.env.JIRA_BASE_URL && process.env.JIRA_EMAIL && process.env.JIRA_API_TOKEN);
}

function base(): string {
  return (process.env.JIRA_BASE_URL ?? '').replace(/\/+$/, '');
}

async function jira<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  if (!jiraConfigured()) throw new Error('Jira is not connected. Add JIRA_BASE_URL, JIRA_EMAIL and JIRA_API_TOKEN to .env.');
  const auth = Buffer.from(`${process.env.JIRA_EMAIL}:${process.env.JIRA_API_TOKEN}`).toString('base64');
  const res = await fetch(base() + path, {
    method,
    headers: { Authorization: `Basic ${auth}`, Accept: 'application/json', 'Content-Type': 'application/json' },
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
    url: `${base()}/browse/${i.key}`,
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

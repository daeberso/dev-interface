// The six agents. Each one is a Claude Code session (through the Claude Agent
// SDK) with its own instructions, tools and guardrails, running in the
// project's Salesforce DX folder on this computer.
import { query, tool, createSdkMcpServer, type CanUseTool, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { type Project, updateProject, logActivity } from './store.ts';
import * as jira from './jira.ts';

export type Role = 'coordinator' | 'ba' | 'dev' | 'qa' | 'release' | 'pm';
export const ROLES: Role[] = ['coordinator', 'ba', 'dev', 'qa', 'release', 'pm'];

interface RoleDef {
  name: string;
  summary: string;
  /** Built-in Claude Code tools this agent may use. */
  tools: string[];
  /** Can it change files and run commands that change things? */
  canWrite: boolean;
  /** Which Jira actions it may take. */
  jira: Array<'read' | 'comment' | 'transition'>;
  prompt: string;
}

const READ_TOOLS = ['Read', 'Grep', 'Glob'];
const WRITE_TOOLS = ['Edit', 'Write', 'Bash', 'TodoWrite'];

export const ROLE_DEFS: Record<Role, RoleDef> = {
  coordinator: {
    name: 'Coordinator',
    summary: 'Routes your request to the right agent and keeps Jira up to date.',
    tools: [...READ_TOOLS, 'Agent', 'Task'],
    canWrite: false,
    jira: ['read', 'comment', 'transition'],
    prompt: `You are the Coordinator. Work out which SDLC stage a request belongs to and hand it to the right specialist with the Agent tool: ba (understand the org, refine stories), dev (build changes), qa (test), release (deploy to sandboxes), pm (status and reporting). Keep Jira statuses in step with the work. Report back in short, plain language a non-developer understands.`,
  },
  ba: {
    name: 'BA',
    summary: 'Explains the org and turns stories into acceptance criteria.',
    tools: [...READ_TOOLS, 'Bash'],
    canWrite: false,
    jira: ['read', 'comment'],
    prompt: `You are the Business Analyst. Explain how the org works in plain language, read Jira stories, and write clear acceptance criteria and open questions as Jira comments. You may run read-only Salesforce CLI commands (retrieve, query, describe) to understand the org. You never change metadata or code.`,
  },
  dev: {
    name: 'Dev',
    summary: 'Builds changes in the Dev sandbox and opens pull requests.',
    tools: [...READ_TOOLS, ...WRITE_TOOLS],
    canWrite: true,
    jira: ['read', 'comment', 'transition'],
    prompt: `You are the Developer. Before changing anything, retrieve the metadata you need from the Dev sandbox and propose a short numbered plan, then wait for the user to approve it. Work on a feature branch named feature/<JIRA-KEY>, deploy only to the Dev sandbox, write Apex tests for Apex changes, and open a GitHub pull request with the gh CLI that links the Jira ticket. Never push to main or master.`,
  },
  qa: {
    name: 'QA',
    summary: 'Writes and runs tests in the QA sandbox and checks acceptance criteria.',
    tools: [...READ_TOOLS, ...WRITE_TOOLS],
    canWrite: true,
    jira: ['read', 'comment', 'transition'],
    prompt: `You are QA. Deploy the pull request branch to the QA sandbox, run Apex tests, check each acceptance criterion on the Jira story, and record pass or fail per criterion in a Jira comment. Send failures back to the developer with clear steps to reproduce.`,
  },
  release: {
    name: 'Release',
    summary: 'Validates and deploys to sandboxes. Production goes through Gearset.',
    tools: [...READ_TOOLS, ...WRITE_TOOLS],
    canWrite: true,
    jira: ['read', 'comment', 'transition'],
    prompt: `You are the Release manager. You deploy to the QA and UAT sandboxes and may run a check-only validation against production (sf project deploy validate). You never deploy to production: production releases go through Gearset after a named human approves. Prepare release notes and tell the user what is ready for Gearset.`,
  },
  pm: {
    name: 'PM',
    summary: 'Tracks status, flags blockers and drafts release notes.',
    tools: [...READ_TOOLS, 'Bash'],
    canWrite: false,
    jira: ['read', 'comment'],
    prompt: `You are the Project Manager. Summarise where work stands from Jira and GitHub (gh pr list, gh pr view), flag blockers and risks, and draft stand-up notes and release notes. You only read; you never change code, metadata or ticket statuses.`,
  },
};

function projectBrief(p: Project): string {
  const orgs = Object.entries(p.orgs)
    .filter(([, a]) => a)
    .map(([env, alias]) => `${env.toUpperCase()}: --target-org ${alias}${env === 'prod' ? ' (PRODUCTION: read-only)' : ''}`)
    .join('\n');
  return `Project: ${p.name}
Jira project: ${p.jiraKey || 'not set'}
GitHub repo: ${p.githubRepo || 'not set'}
Salesforce orgs (use these aliases with the sf CLI):
${orgs || 'none connected yet'}

Rules for every agent:
- The people you work for are not necessarily developers. Explain what you did and found in plain language, briefly.
- Every change belongs to a Jira ticket. Ask for the ticket key if you don't have one.
- Never deploy to, or change data in, production. Production releases go through Gearset.
- Use the jira_* tools for Jira and the sf and gh command line tools for Salesforce and GitHub.`;
}

// ---- Guardrails --------------------------------------------------------------

const READ_ONLY_COMMANDS = [
  /^sf (org (display|list)|sobject (describe|list)|data query|project retrieve start|apex (get|list) (log|test)|apex run test|project deploy (validate|report|preview)|config get|alias list)\b/,
  /^(git (status|log|diff|show|branch|fetch)|gh (pr|issue) (list|view|status|checks))\b/,
  /^(ls|cat|head|tail|wc|grep|find|pwd|echo)\b/,
];

const ALWAYS_BLOCKED = [
  { re: /\bgit push\b.*(--force|-f\b)/, why: 'Force-pushing is not allowed.' },
  { re: /\bgit push\b.*\b(main|master)\b/, why: 'Pushing to main or master is not allowed. Open a pull request instead.' },
  { re: /\bsf org (delete|logout)\b/, why: 'Removing org connections is not allowed from the app.' },
  { re: /\brm -rf? (\/|~)/, why: 'Deleting outside the project folder is not allowed.' },
  { re: /\bsf data (delete|update|upsert|import|create)\b/, why: 'Changing record data is not allowed. Agents work with metadata.' },
];

function mentionsProd(cmd: string, p: Project): boolean {
  const alias = p.orgs.prod;
  if (!alias) return false;
  const esc = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(--target-org|-o)[ =]+["']?${esc}\\b`).test(cmd);
}

export function makeGuard(p: Project, role: Role): CanUseTool {
  return async (toolName, input, options) => {
    // Specialists started by the Coordinator run inside its session. Their tool
    // lists already limit what they can touch; here they get the write-level
    // checks (blocked commands, production read-only) rather than the
    // Coordinator's own read-only rule.
    const def = role === 'coordinator' && options?.agentID ? ROLE_DEFS.dev : ROLE_DEFS[role];
    if (toolName === 'Bash') {
      const cmd = String((input as any).command ?? '').trim();
      for (const b of ALWAYS_BLOCKED) if (b.re.test(cmd)) return { behavior: 'deny', message: b.why };
      if (mentionsProd(cmd, p) && !/^sf (org display|data query|sobject (describe|list)|project retrieve start|project deploy validate)\b/.test(cmd)) {
        return { behavior: 'deny', message: 'Production is read-only. Releases to production go through Gearset after human approval.' };
      }
      const parts = cmd.split(/&&|\|\||;|\|/).map((s) => s.trim()).filter(Boolean);
      if (!def.canWrite && !parts.every((part) => READ_ONLY_COMMANDS.some((re) => re.test(part)))) {
        return { behavior: 'deny', message: `The ${def.name} agent can only run read-only commands.` };
      }
      return { behavior: 'allow', updatedInput: input };
    }
    if ((toolName === 'Edit' || toolName === 'Write') && !def.canWrite) {
      return { behavior: 'deny', message: `The ${def.name} agent cannot change files.` };
    }
    return { behavior: 'allow', updatedInput: input };
  };
}

// ---- Jira tools for the agents ----------------------------------------------

function text(t: string) {
  return { content: [{ type: 'text' as const, text: t }] };
}

function jiraToolNames(role: Role): string[] {
  const a = ROLE_DEFS[role].jira;
  return [
    'mcp__jira__jira_get_issue',
    'mcp__jira__jira_search',
    ...(a.includes('comment') ? ['mcp__jira__jira_add_comment'] : []),
    ...(a.includes('transition') ? ['mcp__jira__jira_move_issue'] : []),
  ];
}

function jiraServer(p: Project, role: Role) {
  const allowed = ROLE_DEFS[role].jira;
  const tools = [
    tool('jira_get_issue', 'Read a Jira issue: summary, description, status and recent comments.', { key: z.string().describe('Issue key, e.g. SCR-142') }, async ({ key }) =>
      text(JSON.stringify(await jira.getIssue(key), null, 2)),
    ),
    tool('jira_search', `Search Jira with JQL. The project key is ${p.jiraKey || 'not set'}.`, { jql: z.string() }, async ({ jql }) =>
      text(JSON.stringify(await jira.searchIssues(jql, 50), null, 2)),
    ),
  ];
  if (allowed.includes('comment')) {
    tools.push(
      tool('jira_add_comment', 'Add a plain-text comment to a Jira issue.', { key: z.string(), comment: z.string() }, async ({ key, comment }) => {
        await jira.addComment(key, comment);
        return text(`Comment added to ${key}.`);
      }) as any,
    );
  }
  if (allowed.includes('transition')) {
    tools.push(
      tool('jira_move_issue', 'Move a Jira issue to another status, e.g. "In QA".', { key: z.string(), status: z.string() }, async ({ key, status }) =>
        text(`${key} moved to ${await jira.transitionIssue(key, status)}.`),
      ) as any,
    );
  }
  return createSdkMcpServer({ name: 'jira', version: '1.0.0', tools });
}

// ---- Turning tool calls into plain language ---------------------------------

export function describeTool(name: string, input: any): { text: string; detail?: string } {
  const short = (s: string) => (s.length > 120 ? s.slice(0, 117) + '…' : s);
  switch (name) {
    case 'Bash':
      return { text: input.description ? String(input.description) : 'Ran a command', detail: input.command };
    case 'Read':
      return { text: `Read ${String(input.file_path).split('/').slice(-2).join('/')}` };
    case 'Edit':
    case 'Write':
      return { text: `Changed ${String(input.file_path).split('/').slice(-2).join('/')}` };
    case 'Grep':
    case 'Glob':
      return { text: 'Searched the project files', detail: input.pattern };
    case 'Agent':
    case 'Task':
      return { text: `Asked the ${input.subagent_type ?? 'specialist'} agent: ${short(String(input.description ?? input.prompt ?? ''))}` };
    case 'TodoWrite':
      return { text: 'Updated its plan' };
    case 'mcp__jira__jira_get_issue':
      return { text: `Read ${input.key} in Jira` };
    case 'mcp__jira__jira_search':
      return { text: 'Searched Jira', detail: input.jql };
    case 'mcp__jira__jira_add_comment':
      return { text: `Commented on ${input.key} in Jira`, detail: input.comment };
    case 'mcp__jira__jira_move_issue':
      return { text: `Moved ${input.key} to ${input.status} in Jira` };
    default:
      return { text: `Used ${name}`, detail: JSON.stringify(input).slice(0, 300) };
  }
}

// ---- Running a turn ------------------------------------------------------------

export type AgentEvent =
  | { type: 'text'; text: string }
  | { type: 'activity'; text: string; detail?: string }
  | { type: 'done'; costUsd?: number }
  | { type: 'error'; message: string };

export async function runAgent(p: Project, role: Role, message: string, emit: (e: AgentEvent) => void, signal?: AbortSignal) {
  const def = ROLE_DEFS[role];
  const abort = new AbortController();
  signal?.addEventListener('abort', () => abort.abort());

  const subagents =
    role === 'coordinator'
      ? Object.fromEntries(
          (['ba', 'dev', 'qa', 'release', 'pm'] as Role[]).map((r) => [
            r,
            { description: `${ROLE_DEFS[r].name}: ${ROLE_DEFS[r].summary}`, prompt: `${ROLE_DEFS[r].prompt}\n\n${projectBrief(p)}`, tools: [...ROLE_DEFS[r].tools, ...jiraToolNames(r)] },
          ]),
        )
      : undefined;

  const q = query({
    prompt: message,
    options: {
      cwd: p.repoPath || process.cwd(),
      model: process.env.CLAUDE_MODEL || 'claude-opus-5-5',
      systemPrompt: { type: 'preset', preset: 'claude_code', append: `${def.prompt}\n\n${projectBrief(p)}` },
      tools: def.tools,
      mcpServers: { jira: jiraServer(p, role) },
      canUseTool: makeGuard(p, role),
      agents: subagents,
      settingSources: ['project'],
      resume: p.sessions[role],
      abortController: abort,
    } as any,
  });

  let sessionId: string | undefined;
  try {
    for await (const m of q as AsyncIterable<SDKMessage>) {
      if ('session_id' in m && m.session_id) sessionId = m.session_id;
      if (m.type === 'assistant' && !m.error) {
        for (const block of (m.message.content ?? []) as any[]) {
          if (block.type === 'text' && block.text?.trim() && !m.parent_tool_use_id) emit({ type: 'text', text: block.text });
          if (block.type === 'tool_use') {
            const d = describeTool(block.name, block.input ?? {});
            emit({ type: 'activity', ...d });
            await logActivity({ projectId: p.id, role, ...d });
          }
        }
      } else if (m.type === 'result') {
        if (m.subtype === 'success') emit({ type: 'done', costUsd: (m as any).total_cost_usd });
        else emit({ type: 'error', message: `The agent stopped: ${m.subtype}` });
      }
    }
  } catch (e: any) {
    emit({ type: 'error', message: String(e?.message ?? e) });
  } finally {
    if (sessionId && sessionId !== p.sessions[role]) await updateProject(p.id, { sessions: { ...p.sessions, [role]: sessionId } });
  }
}

/** One-shot, tool-free request used for summaries. */
export async function ask(prompt: string, cwd?: string): Promise<string> {
  let out = '';
  const q = query({
    prompt,
    options: { cwd: cwd || process.cwd(), model: process.env.CLAUDE_MODEL || 'claude-opus-5-5', tools: [], settingSources: [], maxTurns: 1 } as any,
  });
  for await (const m of q as AsyncIterable<SDKMessage>) {
    if (m.type === 'result') {
      if (m.subtype !== 'success') throw new Error(`Claude could not finish: ${m.subtype}`);
      out = m.result;
    }
  }
  return out;
}

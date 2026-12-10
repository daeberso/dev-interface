// Simple file-based storage. Everything lives in ./data so the app can move
// to another machine or a container by copying that folder.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const DATA_DIR = path.resolve(process.env.DATA_DIR ?? 'data');

export type EnvName = 'dev' | 'qa' | 'uat' | 'prod';
export const ENVS: EnvName[] = ['dev', 'qa', 'uat', 'prod'];

export type Stage = 'backlog' | 'refine' | 'build' | 'test' | 'uat' | 'release' | 'done';

export interface Project {
  id: string;
  name: string;
  /** Folder on this computer holding the Salesforce DX project (a clone of the GitHub repo). */
  repoPath: string;
  /** GitHub repo as owner/name. */
  githubRepo: string;
  /** Jira project key, e.g. SCR. */
  jiraKey: string;
  /** Salesforce CLI alias for each environment. Production is read-only for agents. */
  orgs: Partial<Record<EnvName, string>>;
  /** Jira status name -> SDLC stage. */
  statusMap: Record<string, Stage>;
  /** Agent chat sessions, so conversations continue where they left off. */
  sessions: Record<string, string>;
  createdAt: string;
}

export interface Activity {
  at: string;
  projectId: string;
  role: string;
  text: string;
  detail?: string;
}

const projectsFile = () => path.join(DATA_DIR, 'projects.json');
const activityFile = () => path.join(DATA_DIR, 'activity.jsonl');

async function ensureDir() {
  await fs.mkdir(DATA_DIR, { recursive: true });
}

export async function listProjects(): Promise<Project[]> {
  try {
    return JSON.parse(await fs.readFile(projectsFile(), 'utf8')) as Project[];
  } catch (e: any) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

async function saveProjects(projects: Project[]) {
  await ensureDir();
  const tmp = projectsFile() + '.tmp';
  await fs.writeFile(tmp, JSON.stringify(projects, null, 2));
  await fs.rename(tmp, projectsFile());
}

export async function getProject(id: string): Promise<Project | undefined> {
  return (await listProjects()).find((p) => p.id === id);
}

export const DEFAULT_STATUS_MAP: Record<string, Stage> = {
  'To Do': 'backlog',
  Backlog: 'backlog',
  Refinement: 'refine',
  'In Progress': 'build',
  'In QA': 'test',
  'In UAT': 'uat',
  'Ready for Release': 'release',
  Done: 'done',
};

export async function createProject(input: Omit<Project, 'id' | 'sessions' | 'createdAt'>): Promise<Project> {
  const projects = await listProjects();
  const project: Project = {
    ...input,
    statusMap: Object.keys(input.statusMap ?? {}).length ? input.statusMap : DEFAULT_STATUS_MAP,
    id: randomUUID(),
    sessions: {},
    createdAt: new Date().toISOString(),
  };
  projects.push(project);
  await saveProjects(projects);
  return project;
}

export async function updateProject(id: string, patch: Partial<Project>): Promise<Project> {
  const projects = await listProjects();
  const i = projects.findIndex((p) => p.id === id);
  if (i < 0) throw new Error('Project not found');
  projects[i] = { ...projects[i], ...patch, id };
  await saveProjects(projects);
  return projects[i];
}

export async function logActivity(a: Omit<Activity, 'at'>) {
  await ensureDir();
  await fs.appendFile(activityFile(), JSON.stringify({ at: new Date().toISOString(), ...a }) + '\n');
}

export async function recentActivity(projectId: string, role?: string, limit = 40): Promise<Activity[]> {
  try {
    const lines = (await fs.readFile(activityFile(), 'utf8')).trim().split('\n');
    const all = lines.filter(Boolean).map((l) => JSON.parse(l) as Activity);
    return all.filter((a) => a.projectId === projectId && (!role || a.role === role)).slice(-limit).reverse();
  } catch (e: any) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

export async function readCache<T>(name: string): Promise<T | undefined> {
  try {
    return JSON.parse(await fs.readFile(path.join(DATA_DIR, 'cache', name), 'utf8')) as T;
  } catch {
    return undefined;
  }
}

export async function writeCache(name: string, value: unknown) {
  await fs.mkdir(path.join(DATA_DIR, 'cache'), { recursive: true });
  await fs.writeFile(path.join(DATA_DIR, 'cache', name), JSON.stringify(value, null, 2));
}

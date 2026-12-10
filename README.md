# Dev Interface

A web app that lets your team build on Salesforce with Claude agents, without
using a terminal. It follows the team's SDLC: work starts as a Jira ticket,
changes go through GitHub pull requests, sandboxes are deployed by the app,
and production releases go through Gearset after a person approves them.

This is version 0.1, built to run on one computer. Marketing Cloud and
Tableau come later.

## What's in it

| Screen | What it does |
| --- | --- |
| Project setup | Connects a project to its Salesforce orgs (Dev, QA, UAT, Production), Jira project and GitHub repo, and maps Jira statuses to SDLC stages. |
| Org at a glance | Reads an org's metadata (objects, Flows, Apex, triggers, integrations, recent setup changes) and has Claude explain it in plain language. |
| Agent workspace | Chat with six agents: Coordinator, BA, Dev, QA, Release and PM. A side panel shows what each agent did, with the commands behind it. |
| Pipeline | Jira tickets for the project, grouped by SDLC stage. |

### Guardrails built in

- Production is read-only for every agent. The only production actions allowed are reading and a check-only validation. Production releases go through Gearset.
- BA, PM and Coordinator can only run read-only commands and cannot change files.
- No agent can push to `main`/`master`, force-push, delete org connections, or change record data.
- Every agent action is recorded in `data/activity.jsonl` and shown on screen.

## One-time setup on your computer

You need these installed once (an IT team or a developer can do this part):

1. **Node.js 20 or newer**: https://nodejs.org
2. **Salesforce CLI**: `npm install -g @salesforce/cli`
3. **GitHub CLI**, then sign in: https://cli.github.com, then `gh auth login`
4. **Git**, plus a local clone of your Salesforce project repo (a Salesforce DX project)

Then, in this folder:

```bash
npm install
cp .env.example .env
```

You can enter everything below from **Project setup, Connections** in the app instead of editing `.env`. The options are:

- Claude access, one of:
  - **Sign in to Claude button, no key:** install the Anthropic CLI (`ant`) from https://github.com/anthropics/anthropic-cli/releases. On Windows without admin rights, unzip it to `%LOCALAPPDATA%\Programs\ant` and the app finds it there. Then press "Sign in to Claude" in Project setup.
  - **API key:** set `ANTHROPIC_API_KEY` from https://console.anthropic.com.

  Either way, usage is billed to your Claude Console organization, not to a claude.ai seat.
- Jira access, one of:
  - **Sign in to Jira (recommended):** register an app once (below), put its `ATLASSIAN_CLIENT_ID` and `ATLASSIAN_CLIENT_SECRET` in `.env`, then press "Sign in to Jira" in Project setup. Each person signs in with their own Atlassian account.
  - **API token:** set `JIRA_BASE_URL`, `JIRA_EMAIL` and `JIRA_API_TOKEN` (create a token at https://id.atlassian.com/manage-profile/security/api-tokens).

### Registering the Jira sign-in app (once, about 5 minutes)

1. Go to https://developer.atlassian.com/console/myapps/ and choose **Create**, then **OAuth 2.0 integration**. Name it "Dev Interface".
2. Under **Permissions**, add **Jira API** and turn on these scopes: `read:jira-work`, `write:jira-work`, `read:jira-user`.
3. Under **Authorization**, set the callback URL to `http://localhost:4100/api/jira/callback`.
4. Under **Settings**, copy the **Client ID** and **Secret** into `.env`.

If your company restricts third-party Atlassian apps, a Jira admin may need to allow it.

## Running it

```bash
npm start
```

Then open http://localhost:4100. Everything else happens in the browser:

1. **Project setup**: name the project, enter the Jira key, GitHub repo and the folder where the Salesforce project is cloned. Connect each sandbox with the "Connect" button (it opens the Salesforce login page). Check the Jira status mapping and save.
2. **Org at a glance**: pick an environment and press "Read the org now".
3. **Agent workspace**: ask the Coordinator something like "Where is SCR-142?" or ask the BA "Write acceptance criteria for SCR-151".

## Moving it off this computer later

The app keeps everything in the `data` folder and reads settings from `.env`,
so it can move as-is. A `Dockerfile` and `docker-compose.yml` are included:

```bash
docker compose up --build
```

On a server, Salesforce logins should use a stored auth URL or JWT instead of
the browser login, and people should sign in to the app through your
company's single sign-on. Both are planned for the hosted version.

## How it works

- `server/agents.ts`: the six agents. Each runs as a Claude Code session through the Claude Agent SDK, with its own instructions, tools and guardrails, inside the project folder.
- `server/sf.ts`: Salesforce CLI calls used by Project setup and Org at a glance.
- `server/jira.ts`: Jira Cloud API calls, also given to agents as tools.
- `server/index.ts`: the web server and API.
- `web/`: the browser app (plain HTML, CSS and JavaScript, no build step).

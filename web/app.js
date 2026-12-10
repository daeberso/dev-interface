// Dev Interface front end: plain JavaScript, no build step.
const $ = (sel, el = document) => el.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmt = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
const when = (iso) => new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

async function api(path, opts = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

const ENVS = [['dev', 'Dev sandbox'], ['qa', 'QA sandbox'], ['uat', 'UAT sandbox'], ['prod', 'Production (read-only)']];
const STAGES = [['backlog', 'Backlog'], ['refine', 'Refine'], ['build', 'Build'], ['test', 'Test'], ['uat', 'UAT'], ['release', 'Ready for production'], ['done', 'Done']];
const STAGE_WHERE = { backlog: 'Not started', refine: 'BA agent', build: 'Dev sandbox', test: 'QA sandbox', uat: 'UAT sandbox', release: 'Gearset, after approval', done: 'Released' };

const state = {
  projects: [],
  projectId: localStorage.getItem('projectId') || '',
  env: 'dev',
  agent: 'coordinator',
  showCmd: false,
  busy: false,
};
const project = () => state.projects.find((p) => p.id === state.projectId);

// ---- Shell -------------------------------------------------------------------
async function loadProjects() {
  state.projects = await api('/api/projects');
  if (!project()) state.projectId = state.projects[0]?.id || '';
  const sel = $('#project-select');
  sel.innerHTML = state.projects.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('') + '<option value="__new">+ New project</option>';
  sel.value = state.projectId || '__new';
}

$('#project-select').addEventListener('change', (e) => {
  if (e.target.value === '__new') {
    state.projectId = '';
    location.hash = '#/setup';
  } else {
    state.projectId = e.target.value;
    localStorage.setItem('projectId', state.projectId);
  }
  render();
});

window.addEventListener('hashchange', render);

function render() {
  const view = (location.hash.replace('#/', '') || (project() ? 'org' : 'setup')).split('?')[0];
  document.querySelectorAll('#nav a').forEach((a) => a.classList.toggle('on', a.dataset.view === view));
  $('#top-project').textContent = project()?.name ?? 'New project';
  const views = { setup: renderSetup, org: renderOrg, agents: renderAgents, pipeline: renderPipeline };
  const titles = { setup: 'Project setup', org: 'Org at a glance', agents: 'Agent workspace', pipeline: 'Pipeline' };
  $('#title').textContent = titles[view] ?? 'Dev Interface';
  if (view !== 'setup' && !project()) {
    $('#view').innerHTML = `<div class="card stack"><h2>Set up a project first</h2><p class="muted">A project connects your Salesforce orgs, Jira and GitHub.</p><div><a class="btn primary" href="#/setup" style="display:inline-flex;align-items:center;text-decoration:none">Set up a project</a></div></div>`;
    return;
  }
  (views[view] ?? renderOrg)();
}

// ---- Project setup ---------------------------------------------------------------
async function renderSetup() {
  const p = project();
  const v = $('#view');
  v.innerHTML = '<div class="card muted">Checking what is connected…</div>';
  const [health, settings, claudeSt, ghSt, orgs, statuses] = await Promise.all([
    api('/api/health').catch(() => ({})),
    api('/api/settings').catch(() => ({})),
    api('/api/claude/status').catch(() => ({})),
    api('/api/github/status').catch(() => ({})),
    api('/api/orgs').catch(() => []),
    p ? api(`/api/projects/${p.id}/jira-statuses`).catch(() => []) : Promise.resolve([]),
  ]);
  const statusMap = { ...(p?.statusMap ?? {}) };
  const statusNames = [...new Set([...statuses, ...Object.keys(statusMap)])];
  if (!statusNames.length) statusNames.push('To Do', 'Refinement', 'In Progress', 'In QA', 'In UAT', 'Ready for Release', 'Done');
  const pill = (ok, yes, no) => `<span class="pill ${ok ? 'good' : 'bad'}">${ok ? yes : no}</span>`;
  const orgOptions = (selected) =>
    '<option value="">Not connected</option>' +
    orgs.map((o) => `<option value="${esc(o.alias || o.username)}" ${selected && (selected === o.alias || selected === o.username) ? 'selected' : ''}>${esc(o.alias ? `${o.alias} (${o.username})` : o.username)}</option>`).join('');

  v.innerHTML = `
  <div class="stack">
    <div class="card stack">
      <h2>Connections</h2>
      <p class="muted" style="margin:0">These apply to every project on this computer. Keys are saved on this computer in the app's .env file and are never shown again.</p>
      <div class="two">
        <div class="stack" style="gap:10px">
          <div class="row"><b>Claude</b> ${pill(health.claude, 'Ready', 'Not connected')}</div>
          ${claudeBox(claudeSt)}
          <div class="row"><button type="button" class="btn small" id="check-claude">Check connection</button><span id="claude-msg" class="small muted"></span></div>
          <details ${claudeSt.keySaved ? 'open' : ''}><summary>Use an API key instead</summary>
            <div class="stack" style="gap:10px;margin-top:10px">
              <div class="field"><label for="s-anthropic">Anthropic API key</label>
                <input id="s-anthropic" type="password" autocomplete="off" placeholder="${claudeSt.keySaved ? 'A key is saved. Type a new one to replace it.' : 'sk-ant-…'}">
                <span class="hint">From the Claude Console under API keys. A saved key is used instead of the sign-in.</span></div>
              <div class="row"><button type="button" class="btn small primary" id="save-claude">Save key</button>${claudeSt.keySaved ? '<button type="button" class="btn small" id="remove-claude">Remove saved key</button>' : ''}</div>
            </div>
          </details>
        </div>
        <div class="stack" style="gap:10px">
          <div class="row"><b>Jira</b> ${pill(health.jira, 'Connected', 'Not connected')}</div>
          ${jiraBox(health.jiraDetail ?? {})}
          <details><summary>Jira settings</summary>
            <div class="stack" style="gap:10px;margin-top:10px">
              <div class="field"><label for="s-jurl">Jira site</label><input id="s-jurl" value="${esc(settings.JIRA_BASE_URL?.value)}" placeholder="https://your-company.atlassian.net"></div>
              <p class="small muted" style="margin:0">For the Sign in to Jira button, register an app once (see the README) and paste its details:</p>
              <div class="field"><label for="s-cid">Atlassian app client ID</label><input id="s-cid" value="${esc(settings.ATLASSIAN_CLIENT_ID?.value)}"></div>
              <div class="field"><label for="s-csec">Atlassian app secret</label><input id="s-csec" type="password" autocomplete="off" placeholder="${settings.ATLASSIAN_CLIENT_SECRET?.set ? 'Saved. Type to replace.' : ''}"></div>
              <p class="small muted" style="margin:0">Or use an API token instead of signing in:</p>
              <div class="field"><label for="s-jemail">Jira email</label><input id="s-jemail" value="${esc(settings.JIRA_EMAIL?.value)}"></div>
              <div class="field"><label for="s-jtoken">Jira API token</label><input id="s-jtoken" type="password" autocomplete="off" placeholder="${settings.JIRA_API_TOKEN?.set ? 'Saved. Type to replace.' : ''}"></div>
              <div class="row"><button type="button" class="btn small primary" id="save-jira">Save Jira settings</button><span id="jira-msg" class="small muted"></span></div>
            </div>
          </details>
        </div>
      </div>
      <div class="grid">
        <div>Salesforce CLI ${pill(health.salesforceCli, 'Installed', 'Not installed')}</div>
        <div class="stack" style="gap:8px"><div class="row"><b>GitHub</b> ${pill(ghSt.signedIn, 'Connected', 'Not connected')}</div>${githubBox(ghSt)}</div>
      </div>
    </div>
    <form id="setup-form" class="stack">
      <div class="card stack">
        <h2>Project</h2>
        <div class="grid">
          <div class="field"><label for="f-name">Project name</label><input id="f-name" required value="${esc(p?.name)}" placeholder="Sales Cloud refresh"></div>
          <div class="field"><label for="f-jira">Jira project key</label><input id="f-jira" value="${esc(p?.jiraKey)}" placeholder="SCR"></div>
          <div class="field"><label for="f-gh">GitHub repo</label><input id="f-gh" value="${esc(p?.githubRepo)}" placeholder="your-org/sales-cloud"></div>
          <div class="field"><label for="f-path">Folder on this computer</label><input id="f-path" value="${esc(p?.repoPath)}" placeholder="/Users/you/code/sales-cloud"><span class="hint">Where the Salesforce project is cloned. Agents work here.</span></div>
        </div>
      </div>
      <div class="card stack">
        <h2>Salesforce environments</h2>
        <p class="muted" style="margin:0">Pick an org you have already connected, or connect a new one. Connecting opens the Salesforce login page in your browser.</p>
        <div class="grid">
          ${ENVS.map(([env, label]) => `
            <div class="field">
              <label for="org-${env}">${label}</label>
              <select id="org-${env}">${orgOptions(p?.orgs?.[env])}</select>
              <button type="button" class="btn small" data-connect="${env}">Connect a new ${env === 'prod' ? 'production org' : 'sandbox'}</button>
            </div>`).join('')}
        </div>
        <div id="connect-msg"></div>
      </div>
      <div class="card stack">
        <h2>Map your Jira statuses to SDLC stages</h2>
        <p class="muted" style="margin:0">${p?.jiraKey && health.jira ? 'These are the statuses in your Jira project.' : 'Connect Jira and save the project to load your real statuses.'}</p>
        <div class="scroll-x"><table class="t"><thead><tr><th scope="col" style="width:50%">Jira status</th><th scope="col" style="width:50%">SDLC stage</th></tr></thead><tbody>
          ${statusNames.map((s, i) => `<tr><th scope="row">${esc(s)}</th><td><select data-status="${esc(s)}" aria-label="Stage for ${esc(s)}">${STAGES.map(([id, l]) => `<option value="${id}" ${(statusMap[s] ?? guessStage(s)) === id ? 'selected' : ''}>${l}</option>`).join('')}</select></td></tr>`).join('')}
        </tbody></table></div>
      </div>
      <div class="row" style="justify-content:flex-end"><span id="save-msg" class="muted"></span><button class="btn primary" type="submit">${p ? 'Save changes' : 'Create project'}</button></div>
    </form>
  </div>`;

  $('#save-claude').addEventListener('click', async () => {
    const key = $('#s-anthropic').value.trim();
    if (!key) { $('#claude-msg').textContent = 'Type a key first.'; return; }
    await api('/api/settings', { method: 'POST', body: { ANTHROPIC_API_KEY: key } });
    renderSetup();
  });
  $('#gh-in')?.addEventListener('click', async () => {
    $('#gh-in').disabled = true;
    $('#gh-msg').textContent = 'Starting the GitHub sign-in…';
    try {
      const r = await api('/api/github/login', { method: 'POST' });
      $('#gh-msg').innerHTML = !r.code ? `GitHub did not give a code. What it said: <code>${esc(r.output || 'nothing')}</code>` : `Your code is <b style="font-size:18px;letter-spacing:.08em">${esc(r.code)}</b>. Enter it on the GitHub page that opened (or <a href="${esc(r.url)}" target="_blank" rel="noopener">open it here</a>) and approve. This page updates when you're done.`;
      const poll = setInterval(async () => {
        const st = await api('/api/github/status').catch(() => null);
        if (!st) return;
        if (st.signedIn) { clearInterval(poll); renderSetup(); }
        else if (!st.login?.running) { clearInterval(poll); $('#gh-msg').textContent = st.login?.message || 'Sign-in did not finish. Try again.'; $('#gh-in').disabled = false; }
      }, 3000);
    } catch (e) { $('#gh-msg').textContent = e.message; $('#gh-in').disabled = false; }
  });
  $('#gh-out')?.addEventListener('click', async () => { await api('/api/github/logout', { method: 'POST' }); renderSetup(); });
  $('#claude-in')?.addEventListener('click', async () => {
    $('#claude-in').disabled = true;
    $('#claude-msg').textContent = 'Finish signing in on the page that just opened in your browser…';
    try { await api('/api/claude/login', { method: 'POST' }); renderSetup(); }
    catch (e) { $('#claude-msg').textContent = e.message; $('#claude-in').disabled = false; }
  });
  $('#claude-out')?.addEventListener('click', async () => { await api('/api/claude/logout', { method: 'POST' }); renderSetup(); });
  $('#remove-claude')?.addEventListener('click', async () => { await api('/api/settings', { method: 'POST', body: { ANTHROPIC_API_KEY: '' } }); renderSetup(); });
  $('#check-claude').addEventListener('click', async () => {
    $('#claude-msg').textContent = 'Checking…';
    try { const r = await api('/api/claude/check', { method: 'POST' }); $('#claude-msg').textContent = r.ok ? 'Claude answered. You are connected.' : `Unexpected reply: ${r.reply}`; }
    catch (e) { $('#claude-msg').textContent = e.message; }
  });
  $('#save-jira').addEventListener('click', async () => {
    const body = { JIRA_BASE_URL: $('#s-jurl').value, ATLASSIAN_CLIENT_ID: $('#s-cid').value, JIRA_EMAIL: $('#s-jemail').value };
    if ($('#s-csec').value.trim()) body.ATLASSIAN_CLIENT_SECRET = $('#s-csec').value;
    if ($('#s-jtoken').value.trim()) body.JIRA_API_TOKEN = $('#s-jtoken').value;
    try { await api('/api/settings', { method: 'POST', body }); renderSetup(); }
    catch (e) { $('#jira-msg').textContent = e.message; }
  });
  $('#copy-cb')?.addEventListener('click', () => navigator.clipboard.writeText(`${location.origin}/api/jira/callback`));
  $('#save-oauth')?.addEventListener('click', async () => {
    const id = $('#q-cid').value.trim(), secret = $('#q-csec').value.trim();
    if (!id || !secret) { $('#oauth-msg').textContent = 'Paste both the Client ID and the Secret.'; return; }
    try { await api('/api/settings', { method: 'POST', body: { ATLASSIAN_CLIENT_ID: id, ATLASSIAN_CLIENT_SECRET: secret } }); location.href = '/api/jira/login'; }
    catch (e) { $('#oauth-msg').textContent = e.message; }
  });
  $('#jira-out')?.addEventListener('click', async () => { await api('/api/jira/logout', { method: 'POST' }); renderSetup(); });
  v.querySelectorAll('[data-connect]').forEach((b) =>
    b.addEventListener('click', async () => {
      const env = b.dataset.connect;
      const alias = prompt('Name for this org (used by the agents), for example sales-dev', `${(p?.jiraKey || 'proj').toLowerCase()}-${env}`);
      if (!alias) return;
      $('#connect-msg').innerHTML = '<div class="notice">Finish logging in to Salesforce in the browser window that just opened…</div>';
      try {
        await api('/api/orgs/login', { method: 'POST', body: { alias, sandbox: env !== 'prod' } });
        $('#connect-msg').innerHTML = `<span class="pill good">Connected ${esc(alias)}</span>`;
        const sel = $(`#org-${env}`);
        sel.insertAdjacentHTML('beforeend', `<option value="${esc(alias)}">${esc(alias)}</option>`);
        sel.value = alias;
      } catch (e) {
        $('#connect-msg').innerHTML = `<div class="notice bad">${esc(e.message)}</div>`;
      }
    }),
  );

  $('#setup-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = {
      name: $('#f-name').value.trim(),
      jiraKey: $('#f-jira').value.trim(),
      githubRepo: $('#f-gh').value.trim(),
      repoPath: $('#f-path').value.trim(),
      orgs: Object.fromEntries(ENVS.map(([env]) => [env, $(`#org-${env}`).value]).filter(([, a]) => a)),
      statusMap: Object.fromEntries([...v.querySelectorAll('[data-status]')].map((s) => [s.dataset.status, s.value])),
    };
    try {
      const saved = p ? await api(`/api/projects/${p.id}`, { method: 'PUT', body }) : await api('/api/projects', { method: 'POST', body });
      state.projectId = saved.id;
      localStorage.setItem('projectId', saved.id);
      await loadProjects();
      if (!p) location.hash = '#/org';
      else { $('#save-msg').textContent = 'Saved'; render(); }
    } catch (err) {
      $('#save-msg').textContent = err.message;
    }
  });
}

function githubBox(g) {
  if (g.signedIn) return `<div class="row"><span class="muted">Signed in${g.account ? ' as ' + esc(g.account) : ''}.</span><button type="button" class="btn small" id="gh-out">Sign out</button></div>`;
  if (g.installed) return `<div class="stack" style="gap:6px"><div><button type="button" class="btn primary" id="gh-in">Sign in to GitHub</button></div><span class="small muted" id="gh-msg">Gives the agents access to your repos so they can open pull requests.</span></div>`;
  return `<div class="small muted">Install the GitHub CLI on this computer to sign in (see the README).</div>`;
}

function claudeBox(c) {
  if (c.signedIn) return `<div class="row"><span class="muted">Signed in to Claude with your Console account.${c.keySaved ? ' A saved API key is also set and takes priority.' : ''}</span><button type="button" class="btn small" id="claude-out">Sign out</button></div>`;
  if (c.antInstalled) return `<div class="stack" style="gap:6px"><div><button type="button" class="btn primary" id="claude-in">Sign in to Claude</button></div><span class="small muted">Opens the Claude Console sign-in in your browser. No key needed. Usage is billed to your Console organization.</span></div>`;
  return `<div class="small muted">To use the Sign in to Claude button, install the Anthropic CLI (ant) on this computer (see the README). Or use an API key below.</div>`;
}

function jiraBox(j) {
  if (j.method === 'signin') return `<div class="row"><span class="muted">Signed in to Jira at ${esc(j.site)}</span><button type="button" class="btn small" id="jira-out">Sign out of Jira</button></div>`;
  if (j.method === 'token') return `<div class="muted small">Jira connected with the API token in .env (${esc(j.site)}).${j.canSignIn ? ' <a href="/api/jira/login">Sign in with Atlassian instead</a>' : ''}</div>`;
  if (j.canSignIn) return `<div class="stack" style="gap:6px"><div><a class="btn primary" href="/api/jira/login" style="display:inline-flex;align-items:center;text-decoration:none">Sign in to Jira</a></div><span class="small muted">Opens the Atlassian sign-in page. Each person signs in with their own account.</span></div>`;
  const cb = `${location.origin}/api/jira/callback`;
  return `<div class="stack" style="gap:8px">
    <div class="small">Atlassian only allows sign-in for registered apps, so this needs a one-time setup (about 5 minutes). After that it's one click for everyone.</div>
    <ol class="small" style="margin:0;padding-left:20px;line-height:1.6">
      <li><a href="https://developer.atlassian.com/console/myapps/create-3lo-app/" target="_blank" rel="noopener">Create an OAuth 2.0 app</a> named "Dev Interface".</li>
      <li>In <b>Permissions</b>, add <b>Jira API</b> and turn on <code>read:jira-work</code>, <code>write:jira-work</code> and <code>read:jira-user</code>.</li>
      <li>In <b>Authorization</b>, paste this callback URL: <code>${esc(cb)}</code> <button type="button" class="btn small" id="copy-cb">Copy</button></li>
      <li>In <b>Settings</b>, copy the Client ID and Secret into the fields below and save.</li>
    </ol>
    <div class="field"><label for="q-cid">Client ID</label><input id="q-cid"></div>
    <div class="field"><label for="q-csec">Secret</label><input id="q-csec" type="password" autocomplete="off"></div>
    <div class="row"><button type="button" class="btn small primary" id="save-oauth">Save and sign in to Jira</button><span id="oauth-msg" class="small muted"></span></div>
  </div>`;
}

function guessStage(s) {
  const t = s.toLowerCase();
  if (/done|closed|released|resolved/.test(t)) return 'done';
  if (/release|deploy|ready for prod/.test(t)) return 'release';
  if (/uat|acceptance/.test(t)) return 'uat';
  if (/qa|test|review/.test(t)) return 'test';
  if (/progress|dev|build/.test(t)) return 'build';
  if (/refine|analysis|grooming/.test(t)) return 'refine';
  return 'backlog';
}

// ---- Org at a glance -------------------------------------------------------------
async function renderOrg() {
  const p = project();
  const v = $('#view');
  const connected = ENVS.filter(([env]) => p.orgs?.[env]);
  if (!connected.length) {
    v.innerHTML = `<div class="card stack"><h2>No orgs connected yet</h2><p class="muted">Connect at least one Salesforce environment in <a href="#/setup">Project setup</a>.</p></div>`;
    return;
  }
  if (!p.orgs[state.env]) state.env = connected[0][0];
  const chips = connected.map(([env, label]) => `<button class="chip ${state.env === env ? 'on' : ''}" data-env="${env}" aria-pressed="${state.env === env}">${label}</button>`).join('');
  v.innerHTML = `<div class="stack"><div class="row" style="justify-content:space-between"><div class="chips" role="group" aria-label="Environment">${chips}</div><button class="btn primary" id="refresh">Read the org now</button></div><div id="glance"><div class="card muted">Loading…</div></div></div>`;
  v.querySelectorAll('[data-env]').forEach((b) => b.addEventListener('click', () => { state.env = b.dataset.env; renderOrg(); }));
  $('#refresh').addEventListener('click', async () => {
    $('#refresh').disabled = true;
    $('#glance').innerHTML = '<div class="card muted">Reading metadata from the org and asking Claude to summarise it. This usually takes under a minute…</div>';
    try { showGlance(await api(`/api/projects/${p.id}/glance/${state.env}`, { method: 'POST' })); }
    catch (e) { $('#glance').innerHTML = `<div class="notice bad">${esc(e.message)}</div>`; }
    $('#refresh').disabled = false;
  });
  const g = await api(`/api/projects/${p.id}/glance/${state.env}`).catch(() => null);
  if (g) showGlance(g);
  else $('#glance').innerHTML = `<div class="card stack"><h2>Not read yet</h2><p class="muted" style="margin:0">Press "Read the org now" to pull this org's metadata and get a plain-language summary.</p></div>`;
}

function showGlance(g) {
  const f = g.facts;
  const s = g.summary;
  const inactive = f.flows.filter((x) => !x.active).length;
  const activeTriggers = f.triggers.filter((t) => t.active).length;
  $('#glance').innerHTML = `
  <div class="stack">
    <div class="card stack" style="gap:10px">
      <div style="font-size:12px;font-weight:600;color:var(--accent);text-transform:uppercase;letter-spacing:.06em">In plain words · read ${esc(when(f.collectedAt))}</div>
      ${s ? `<p style="margin:0;font-size:17px;line-height:1.6;max-width:900px">${esc(s.overview)}</p>` : `<div class="notice">Claude could not summarise this org: ${esc(g.summaryError)}</div>`}
      <div><a class="btn small" href="#/agents" id="ask-ba" style="display:inline-flex;align-items:center;text-decoration:none">Ask the BA agent about this org</a></div>
    </div>
    <div class="grid">
      <div class="stat"><div class="muted small">Custom objects</div><div class="n">${f.customObjects.length}</div></div>
      <div class="stat"><div class="muted small">Flows</div><div class="n">${f.flows.length}</div><div class="small" style="color:${inactive ? 'var(--warn)' : 'var(--muted)'}">${inactive} inactive</div></div>
      <div class="stat"><div class="muted small">Apex classes</div><div class="n">${f.apexClassCount}</div><div class="small muted">${f.orgCoveragePercent != null ? `${f.orgCoveragePercent}% test coverage` : 'Coverage not available'}</div></div>
      <div class="stat"><div class="muted small">Triggers</div><div class="n">${f.triggers.length}</div><div class="small muted">${activeTriggers} active</div></div>
      <div class="stat"><div class="muted small">Named credentials</div><div class="n">${f.namedCredentials.length}</div><div class="small muted">External connections</div></div>
    </div>
    ${s ? `<div class="two">
      <div class="card"><h2>Key areas</h2>${s.keyAreas.map((k) => `<div class="list-item"><b>${esc(k.name)}</b><div class="muted" style="margin-top:2px">${esc(k.description)}</div></div>`).join('')}</div>
      <div class="card"><h2>Things to know before changing it</h2><ul style="padding-left:20px;line-height:1.5;display:flex;flex-direction:column;gap:8px">${s.thingsToKnow.map((t) => `<li>${esc(t)}</li>`).join('')}</ul></div>
    </div>` : ''}
    <div class="card"><h2>Recent setup changes</h2>${f.recentChanges.length ? f.recentChanges.map((c) => `<div class="list-item"><div>${esc(c.what)}</div><div class="muted small">${esc(c.who ?? '')} · ${esc(when(c.when))}</div></div>`).join('') : '<p class="muted">None found.</p>'}</div>
    ${f.errors.length ? `<details class="card"><summary>Some details could not be read (${f.errors.length})</summary><ul>${f.errors.map((e) => `<li class="small muted">${esc(e)}</li>`).join('')}</ul></details>` : ''}
  </div>`;
  $('#ask-ba').addEventListener('click', () => { state.agent = 'ba'; });
}

// ---- Agent workspace ----------------------------------------------------------------
const histKey = () => `chat:${state.projectId}:${state.agent}`;
const loadHist = () => JSON.parse(localStorage.getItem(histKey()) || '[]');
const saveHist = (h) => localStorage.setItem(histKey(), JSON.stringify(h.slice(-100)));
let agentsCache = null;

async function renderAgents() {
  const p = project();
  agentsCache ??= await api('/api/agents');
  const a = agentsCache.find((x) => x.id === state.agent) ?? agentsCache[0];
  $('#view').innerHTML = `
  <div class="agents">
    <div class="agent-list"><div class="muted small" style="font-weight:600;text-transform:uppercase;letter-spacing:.06em;padding:6px 8px">Agents</div>
      ${agentsCache.map((x) => `<button class="agent-btn ${x.id === a.id ? 'on' : ''}" data-agent="${x.id}"><b>${esc(x.name)}</b><span>${esc(x.summary)}</span></button>`).join('')}
    </div>
    <div class="chat">
      <div class="chat-head"><div><div style="font-weight:700;font-size:17px">${esc(a.name)} agent</div><div class="muted small">${esc(a.summary)}</div></div><button class="btn small" id="reset">Start over</button></div>
      <div class="msgs" id="msgs" aria-live="polite"></div>
      <form class="composer" id="composer"><label for="ask" class="sr-only">Message the agent</label><textarea id="ask" rows="1" placeholder="Ask a question or describe a change"></textarea><button class="btn primary" id="send">Send</button></form>
    </div>
    <div class="activity"><div class="row" style="justify-content:space-between"><h2 style="margin:0;font-size:15px">What it's doing</h2><button class="btn small" id="cmd">${state.showCmd ? 'Hide commands' : 'Show commands'}</button></div><div id="acts" class="stack" style="gap:10px"></div></div>
  </div>`;

  document.querySelectorAll('[data-agent]').forEach((b) => b.addEventListener('click', () => { state.agent = b.dataset.agent; renderAgents(); }));
  $('#cmd').addEventListener('click', () => { state.showCmd = !state.showCmd; renderAgents(); });
  $('#reset').addEventListener('click', async () => {
    await api(`/api/projects/${p.id}/agents/${state.agent}/reset`, { method: 'POST' });
    saveHist([]);
    renderAgents();
  });
  $('#ask').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#composer').requestSubmit(); } });
  $('#composer').addEventListener('submit', (e) => { e.preventDefault(); send(); });
  drawMsgs(loadHist());
  const acts = await api(`/api/projects/${p.id}/activity?role=${state.agent}`).catch(() => []);
  acts.reverse().forEach(addAct);
}

function drawMsgs(hist, typing) {
  const el = $('#msgs');
  if (!el) return;
  el.innerHTML = (hist.length ? '' : '<p class="muted">No messages yet. Ask this agent something to get started.</p>') +
    hist.map((m) => `<div class="msg ${m.me ? 'me' : 'it'}">${fmt(m.text)}</div>`).join('') +
    (typing ? '<div class="typing">Working…</div>' : '');
  el.scrollTop = el.scrollHeight;
}

function addAct(a) {
  const el = $('#acts');
  if (!el) return;
  el.insertAdjacentHTML('afterbegin', `<div class="act"><div class="when">${esc(when(a.at ?? new Date().toISOString()))}</div><div>${esc(a.text)}</div>${state.showCmd && a.detail ? `<code>${esc(a.detail)}</code>` : ''}</div>`);
}

async function send() {
  const text = $('#ask').value.trim();
  if (!text || state.busy) return;
  const p = project();
  const role = state.agent;
  const hist = loadHist();
  hist.push({ me: true, text });
  saveHist(hist);
  $('#ask').value = '';
  state.busy = true;
  $('#send').disabled = true;
  drawMsgs(hist, true);

  try {
    const res = await fetch(`/api/projects/${p.id}/agents/${role}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
    if (!res.ok || !res.body) throw new Error((await res.json().catch(() => ({}))).error || 'The agent could not start.');
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const line = buf.slice(0, i).replace(/^data: /, '');
        buf = buf.slice(i + 2);
        const ev = JSON.parse(line);
        if (ev.type === 'text') hist.push({ me: false, text: ev.text });
        if (ev.type === 'error') hist.push({ me: false, text: `Something went wrong: ${ev.message}` });
        if (ev.type === 'activity' && state.agent === role) addAct(ev);
        saveHist(hist);
        if (state.agent === role) drawMsgs(hist, ev.type !== 'done' && ev.type !== 'error');
      }
    }
  } catch (e) {
    hist.push({ me: false, text: `Something went wrong: ${e.message}` });
    saveHist(hist);
  }
  state.busy = false;
  if ($('#send')) $('#send').disabled = false;
  if (state.agent === role) drawMsgs(hist);
}

// ---- Pipeline -------------------------------------------------------------------------
async function renderPipeline() {
  const p = project();
  const v = $('#view');
  v.innerHTML = '<div class="card muted">Loading tickets from Jira…</div>';
  try {
    const data = await api(`/api/projects/${p.id}/pipeline`);
    if (!data.connected) {
      v.innerHTML = `<div class="card stack"><h2>Jira is not connected</h2><p class="muted" style="margin:0">Add your Jira details to the .env file and a Jira project key in <a href="#/setup">Project setup</a>.</p></div>`;
      return;
    }
    v.innerHTML = `<div class="stack"><p class="muted" style="margin:0">Open tickets and anything finished in the last 14 days, by stage. Production releases go through Gearset after a named approver signs off.</p>
    <div class="scroll-x"><div class="board">${STAGES.map(([id, label]) => {
      const items = data.issues.filter((i) => i.stage === id);
      return `<div class="col"><div><b>${label}</b> <span class="muted small">${items.length}</span><div class="muted small">${STAGE_WHERE[id]}</div></div>${items.map((i) => `<a class="ticket" target="_blank" rel="noopener" href="${esc(data.jiraUrl)}/browse/${esc(i.key)}"><div class="key">${esc(i.key)}</div><div style="margin-top:4px;font-weight:500;line-height:1.4">${esc(i.summary)}</div><div class="muted small" style="margin-top:6px">${esc(i.status)}${i.assignee ? ' · ' + esc(i.assignee) : ''}</div></a>`).join('')}</div>`;
    }).join('')}</div></div></div>`;
  } catch (e) {
    v.innerHTML = `<div class="notice bad">${esc(e.message)}</div>`;
  }
}

await loadProjects();
render();

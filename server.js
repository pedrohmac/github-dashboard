import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, readdir, mkdir, writeFile, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pty from 'node-pty';
import { WebSocketServer } from 'ws';

const run = promisify(execFile);
const PORT = Number(process.env.PORT) || 4600;
const HOSTS = [`localhost:${PORT}`, `127.0.0.1:${PORT}`];
const ORIGINS = HOSTS.map(h => `http://${h}`);
const WORK = join(homedir(), '.merge-desk', 'work');
const here = p => fileURLToPath(new URL(p, import.meta.url));
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const METHODS = ['squash', 'merge', 'rebase'];

const gh = async (...args) => (await run('gh', args, { maxBuffer: 32 << 20 })).stdout;
const git = (dir, ...args) => run('git', ['-C', dir, ...args]).then(r => r.stdout.trim(), () => null);
const readJson = f => readFile(f, 'utf8').then(JSON.parse, () => null);

// ---- work-axi / treehouse: find the workspace a PR was built in, so merging can retire it
const WORK_AXI_STATE = process.env.WORK_AXI_STATE || join(homedir(), '.claude', 'work-axi', 'state.json');
const POOLS = join(homedir(), '.treehouse');
export const repoFromUrl = url => url?.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/i)?.[1] ?? null;

async function workspaces() {
  const claims = Object.values((await readJson(WORK_AXI_STATE))?.claims ?? {});
  const claimed = new Set(claims.map(c => c.lease_id));
  const pools = await readdir(POOLS).catch(() => []);
  const slots = (await Promise.all(pools.map(p => readJson(join(POOLS, p, 'treehouse-state.json')))))
    .flatMap(s => s?.worktrees ?? []).filter(w => w.leased && w.lease_id && !claimed.has(w.lease_id));
  const adhoc = await Promise.all(slots.map(async w => {
    const [origin, branch, sha] = await Promise.all([
      git(w.path, 'remote', 'get-url', 'origin'), git(w.path, 'branch', '--show-current'), git(w.path, 'rev-parse', 'HEAD')]);
    return { path: w.path, lease: w.lease_id, repo: repoFromUrl(origin), branch, sha };
  }));
  return { claims, adhoc: adhoc.filter(a => a.repo) };
}

// The work-axi command that retires this PR's workspace after merge, or null.
export function cleanupFor(pr, ws) {
  const same = r => r?.toLowerCase() === pr.repo.toLowerCase();
  const c = ws.claims.find(c => same(c.repo) && Number(c.pr) === pr.num);
  if (c) return { label: `issue #${c.issue}`, args: ['--repo', pr.repo, 'finish', String(c.issue), String(pr.num)] };
  const a = ws.adhoc.find(a => same(a.repo) && (a.branch === pr.head || a.sha === pr.sha));
  if (a) return { label: a.path.replace(homedir(), '~'), args: ['--repo', pr.repo, 'finish-pr', String(pr.num), '--worktree', a.path, '--lease-id', a.lease] };
  return null;
}

// Which bucket a PR lands in. Only 'ready' can be batch-merged.
export function classify(pr) {
  if (pr.isDraft) return 'draft';
  if (pr.mergeable === 'CONFLICTING') return 'conflict';
  if (pr.mergeable !== 'MERGEABLE') return 'unknown'; // GitHub still computing
  if (pr.mergeStateStatus === 'BLOCKED') return 'blocked';
  return 'ready';
}

const PR_FIELDS = `number title url isDraft updatedAt mergeable mergeStateStatus headRefName headRefOid baseRefName
  author{login} repository{nameWithOwner owner{login}} commits(last:1){nodes{commit{statusCheckRollup{state}}}}`;

async function listPRs() {
  const me = JSON.parse(await gh('api', 'graphql', '-f', 'query=query{viewer{login organizations(first:100){nodes{login}}}}')).data.viewer;
  const owners = [me.login, ...me.organizations.nodes.map(o => o.login)];
  // ponytail: first 100 open PRs per owner; paginate if an owner ever exceeds that
  const q = owners.map((o, i) => `o${i}:search(query:${JSON.stringify(`is:pr is:open archived:false ${i ? 'org' : 'user'}:${o}`)},type:ISSUE,first:100){nodes{...on PullRequest{${PR_FIELDS}}}}`).join(' ');
  const [data, ws] = await Promise.all([gh('api', 'graphql', '-f', `query=query{${q}}`).then(o => JSON.parse(o).data), workspaces()]);
  const prs = owners.flatMap((_, i) => data[`o${i}`].nodes).map(p => ({
    repo: p.repository.nameWithOwner, owner: p.repository.owner.login, num: p.number, title: p.title, url: p.url,
    author: p.author?.login ?? 'ghost', updatedAt: p.updatedAt, head: p.headRefName, sha: p.headRefOid, base: p.baseRefName,
    mergeState: p.mergeStateStatus, checks: p.commits.nodes[0]?.commit.statusCheckRollup?.state ?? null,
    status: classify(p),
  }));
  for (const p of prs) {
    const c = cleanupFor(p, ws);
    p.cleanup = c && { label: c.label, cmd: `work-axi ${c.args.join(' ')}` };
  }
  prs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return { login: me.login, owners, prs };
}

async function mergeAll(items, method, cleanup) {
  const ws = cleanup ? await workspaces() : null;
  const results = [];
  for (const it of items) { // sequential: a merge can change mergeability of siblings in the same repo
    try {
      await gh('pr', 'merge', String(it.num), '--repo', it.repo, `--${method}`, ...(it.sha ? ['--match-head-commit', it.sha] : []));
    } catch (e) {
      results.push({ ...it, ok: false, error: (e.stderr || e.message).trim() });
      continue;
    }
    const c = ws && cleanupFor({ repo: it.repo, num: it.num, head: it.head, sha: it.sha }, ws);
    if (!c) { results.push({ ...it, ok: true }); continue; }
    try {
      // work-axi re-verifies merge, lease and a clean tree itself; it refuses rather than force.
      await run('work-axi', c.args, { cwd: homedir(), maxBuffer: 8 << 20 });
      results.push({ ...it, ok: true, cleaned: c.label });
    } catch (e) {
      results.push({ ...it, ok: true, cleanupError: `${c.label}: ${(e.stderr || e.message).trim()}` });
    }
  }
  return results;
}

// ---- Claude sessions: one PTY per PR, survives page reloads, replays scrollback on attach
const sessions = new Map();
const MAX_BUF = 512 * 1024;

const workDir = (repo, num) => join(WORK, `${repo.replace('/', '__')}__${num}`);

// Claude Code asks "trust this folder?" once per directory and every PR gets a fresh clone, so pre-accept it.
// ponytail: unlocked read-modify-write of Claude's own config; an unreadable file is left alone and the prompt just shows.
export async function trustDir(dir, file = join(process.env.CLAUDE_CONFIG_DIR || homedir(), '.claude.json')) {
  const cfg = await readJson(file);
  if (!cfg || cfg.projects?.[dir]?.hasTrustDialogAccepted) return;
  cfg.projects = { ...cfg.projects, [dir]: { ...cfg.projects?.[dir], hasTrustDialogAccepted: true } };
  await writeFile(`${file}.merge-desk`, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  await rename(`${file}.merge-desk`, file);
}

function startSession({ repo, num, base }) {
  const key = `${repo}#${num}`;
  const existing = sessions.get(key);
  if (existing && !existing.exited) return existing;
  const dir = workDir(repo, num);
  const prompt = `PR #${num} in ${repo} has merge conflicts with ${base}. Merge origin/${base} into this branch ` +
    `(do not rebase or force-push), resolve every conflict preserving the intent of both sides, run the project's ` +
    `tests/build if available, and commit the merge. Then give me a short summary and ask before running git push.`;
  // Values go through env, never interpolated into the script.
  const script = `set -e
[ -d "$MD_DIR/.git" ] || gh repo clone "$MD_REPO" "$MD_DIR"
cd "$MD_DIR"
git fetch origin --quiet
gh pr checkout "$MD_NUM" --force
exec claude "$MD_PROMPT"`;
  const s = {
    key, repo, num, dir, buf: '', exited: false, clients: new Set(),
    pty: pty.spawn(process.env.SHELL || '/bin/zsh', ['-lc', script], {
      name: 'xterm-256color', cols: 100, rows: 30, cwd: homedir(),
      env: { ...process.env, MD_DIR: dir, MD_REPO: repo, MD_NUM: String(num), MD_PROMPT: prompt },
    }),
  };
  s.pty.onData(d => {
    s.buf = (s.buf + d).slice(-MAX_BUF);
    for (const c of s.clients) c.send(JSON.stringify({ type: 'data', data: d }));
  });
  s.pty.onExit(({ exitCode }) => {
    s.exited = true;
    for (const c of s.clients) c.send(JSON.stringify({ type: 'exit', code: exitCode }));
  });
  sessions.set(key, s);
  return s;
}

const sessionInfo = s => ({ key: s.key, repo: s.repo, num: s.num, dir: s.dir, exited: s.exited });

// ---- HTTP
const STATIC = {
  '/': ['public/index.html', 'text/html'],
  '/vendor/xterm.js': ['node_modules/@xterm/xterm/lib/xterm.js', 'text/javascript'],
  '/vendor/xterm.css': ['node_modules/@xterm/xterm/css/xterm.css', 'text/css'],
  '/vendor/addon-fit.js': ['node_modules/@xterm/addon-fit/lib/addon-fit.js', 'text/javascript'],
};

const send = (res, code, body) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};
const body = async req => {
  let s = '';
  for await (const c of req) s += c;
  return JSON.parse(s || '{}');
};
// Blocks DNS rebinding (Host) and cross-site requests (Origin) from other pages in your browser.
const trusted = (req, needOrigin) => HOSTS.includes(req.headers.host) && (!needOrigin || ORIGINS.includes(req.headers.origin));

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (!trusted(req, req.method !== 'GET')) return send(res, 403, { error: 'forbidden' });
  try {
    if (req.method === 'GET' && STATIC[url.pathname]) {
      const [file, type] = STATIC[url.pathname];
      res.writeHead(200, { 'content-type': type });
      return res.end(await readFile(here(file)));
    }
    if (req.method === 'GET' && url.pathname === '/api/prs') return send(res, 200, await listPRs());
    if (req.method === 'GET' && url.pathname === '/api/sessions') return send(res, 200, [...sessions.values()].map(sessionInfo));
    if (req.method === 'POST' && url.pathname === '/api/merge') {
      const { items, method = 'squash', cleanup = true } = await body(req);
      if (!METHODS.includes(method) || !Array.isArray(items) || !items.every(i => REPO_RE.test(i.repo) && Number.isInteger(i.num) && (i.sha == null || /^[0-9a-f]{40,64}$/.test(i.sha))))
        return send(res, 400, { error: 'bad request' });
      return send(res, 200, await mergeAll(items, method, cleanup === true));
    }
    if (req.method === 'POST' && url.pathname === '/api/sessions') {
      const { repo, num, base } = await body(req);
      if (!REPO_RE.test(repo) || !Number.isInteger(num) || !/^[\w./-]+$/.test(base)) return send(res, 400, { error: 'bad request' });
      await mkdir(WORK, { recursive: true });
      await trustDir(workDir(repo, num)).catch(() => {});
      return send(res, 200, sessionInfo(startSession({ repo, num, base })));
    }
    if (req.method === 'DELETE' && url.pathname === '/api/sessions') {
      const s = sessions.get(url.searchParams.get('key'));
      if (s) { if (!s.exited) s.pty.kill(); sessions.delete(s.key); }
      return send(res, 200, { ok: true });
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    send(res, 500, { error: (e.stderr || e.message || String(e)).trim() });
  }
});

const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://x');
  const s = sessions.get(url.searchParams.get('key'));
  if (url.pathname !== '/ws' || !trusted(req, true) || !s) return socket.destroy();
  wss.handleUpgrade(req, socket, head, ws => {
    ws.send(JSON.stringify({ type: 'data', data: s.buf }));
    if (s.exited) ws.send(JSON.stringify({ type: 'exit' }));
    s.clients.add(ws);
    ws.on('close', () => s.clients.delete(ws));
    ws.on('message', raw => {
      let m;
      try { m = JSON.parse(raw); } catch { return; } // a malformed frame must not crash the server
      if (s.exited) return;
      if (m.type === 'input') s.pty.write(m.data);
      if (m.type === 'resize' && m.cols > 0 && m.rows > 0) s.pty.resize(m.cols, m.rows);
    });
  });
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  server.listen(PORT, '127.0.0.1', () => console.log(`Merge Desk → http://localhost:${PORT}`));
}

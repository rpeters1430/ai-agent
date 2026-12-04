'use strict';
// In-process tests of server.js routes, against real git and an isolated tmux server.
// The environment is set up before server.js loads, because it reads HOME, WORKSPACE, UI_PASSWORD, ... at load time.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const hasTmux = (() => { try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-server-'));
const PASSWORD = crypto.randomBytes(12).toString('hex');
const GITCONFIG = path.join(TMP, 'gitconfig');
fs.writeFileSync(GITCONFIG, '[user]\n  name = Test\n  email = test@example.com\n[init]\n  defaultBranch = main\n');
fs.mkdirSync(path.join(TMP, 'home'));
fs.mkdirSync(path.join(TMP, 'tmux'));
Object.assign(process.env, {
  HOME: path.join(TMP, 'home'), WORKSPACE: path.join(TMP, 'workspace'), UI_PASSWORD: PASSWORD,
  TRUST_PROXY: 'true', // lets each test sign in from its own X-Forwarded-For "client", so rate limits don't collide
  GH_TOKEN: '', GITHUB_TOKEN: '', GIT_CONFIG_GLOBAL: GITCONFIG, GIT_CONFIG_NOSYSTEM: '1', TMUX_TMPDIR: path.join(TMP, 'tmux'),
  HISTFILE: '/dev/null', // test shells must not write into HOME while it is being deleted
});
const WebSocket = require('ws');
const hub = require('../server');

// Stop this test's tmux server and wait until it has really exited (its shells may still be finishing).
async function killTmux() {
  try { execFileSync('tmux', ['kill-server'], { stdio: 'ignore' }); } catch { return; }
  for (let i = 0; i < 50; i++) {
    try { execFileSync('tmux', ['has-session'], { stdio: 'ignore' }); } catch { return; }
    await new Promise((r) => setTimeout(r, 100));
  }
}

let base = '', origin = '';
test.before(async () => {
  const { port } = await hub.start({ port: 0, previewPort: 0, host: '127.0.0.1', handleSignals: false });
  base = `http://127.0.0.1:${port}`;
  origin = base;
});
test.after(async () => {
  await hub.stop();
  if (hasTmux) await killTmux();
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); // the killed shells may still be writing history
});

let ipSeq = 0;
const newClient = () => `10.0.0.${++ipSeq}`;
async function call(method, p, { body, cookie, ip = '10.0.0.250', headers = {} } = {}) {
  const r = await fetch(base + p, {
    method,
    headers: { 'X-Forwarded-For': ip, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(method !== 'GET' ? { Origin: origin } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  });
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: r.status, json, text, headers: r.headers };
}
async function login(ip = newClient()) {
  const r = await call('POST', '/api/login', { body: { password: PASSWORD }, ip });
  assert.equal(r.status, 200);
  return r.headers.get('set-cookie').split(';')[0];
}

test('sign-in: wrong password, session cookie, /api/me, and the API auth gate', async () => {
  assert.equal((await call('GET', '/api/me')).json.authed, false);
  assert.equal((await call('GET', '/api/sessions')).status, 401);
  const bad = await call('POST', '/api/login', { body: { password: 'nope' }, ip: newClient() });
  assert.equal(bad.status, 401);
  const r = await call('POST', '/api/login', { body: { password: PASSWORD }, ip: newClient() });
  assert.equal(r.status, 200);
  const sc = r.headers.get('set-cookie');
  assert.match(sc, /^ah_session=[^;]+; HttpOnly; SameSite=Strict; Path=\/; Max-Age=\d+/);
  const cookie = sc.split(';')[0];
  assert.equal((await call('GET', '/api/me', { cookie })).json.authed, true);
  assert.equal((await call('GET', '/api/me', { cookie: cookie.slice(0, -2) + 'xx' })).json.authed, false, 'tampered cookie');
});

test('sign-in rate limit: 10 failures from one client → 429, other clients unaffected', async () => {
  const ip = newClient();
  const fails = await Promise.all(Array.from({ length: 10 }, () => call('POST', '/api/login', { body: { password: 'x' }, ip })));
  assert.ok(fails.every((f) => f.status === 401));
  const blocked = await call('POST', '/api/login', { body: { password: PASSWORD }, ip });
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  assert.equal((await call('POST', '/api/login', { body: { password: PASSWORD }, ip: newClient() })).status, 200);
});

test('logout revokes that session only; logout all revokes every session', async () => {
  const a = await login(), b = await login(), c = await login();
  assert.equal((await call('POST', '/api/logout', { cookie: a, body: {} })).status, 200);
  assert.equal((await call('GET', '/api/me', { cookie: a })).json.authed, false);
  assert.equal((await call('GET', '/api/me', { cookie: b })).json.authed, true);
  await call('POST', '/api/logout', { cookie: b, body: { all: true } });
  assert.equal((await call('GET', '/api/me', { cookie: b })).json.authed, false);
  assert.equal((await call('GET', '/api/me', { cookie: c })).json.authed, false);
});

test('cross-origin state changes are refused even with a valid cookie', async () => {
  const cookie = await login();
  const r = await call('POST', '/api/repos/create', { cookie, body: { name: 'csrf' }, headers: { Origin: 'http://evil.example' } });
  assert.equal(r.status, 403);
  assert.ok(!fs.existsSync(path.join(process.env.WORKSPACE, 'csrf')));
});

test('repos: create, git commit + diff, files, path safety, worktrees, delete', async () => {
  const cookie = await login();
  assert.equal((await call('POST', '/api/repos/create', { cookie, body: { name: '../escape' } })).status, 400);
  assert.equal((await call('POST', '/api/repos/create', { cookie, body: { name: 'demo' } })).status, 200);
  const dir = path.join(process.env.WORKSPACE, 'demo');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');

  let r = await call('POST', '/api/repos/demo/git/action', { cookie, body: { action: 'commit', message: 'first' } });
  assert.equal(r.status, 200, r.text);
  fs.appendFileSync(path.join(dir, 'a.txt'), 'more\n');
  r = await call('GET', '/api/repos/demo/diff', { cookie });
  assert.equal(r.json.branch, 'main');
  assert.match(r.json.diff, /\+more/);
  assert.deepEqual(r.json.files.map((f) => f.path), ['a.txt']);

  r = await call('GET', '/api/repos/local', { cookie });
  assert.deepEqual(r.json.repos.map((x) => [x.name, x.dirty]), [['demo', 1]]);

  r = await call('GET', '/api/repos/demo/file?path=a.txt', { cookie });
  assert.equal(r.json.content, 'hello\nmore\n');
  assert.equal((await call('GET', `/api/repos/demo/file?path=${encodeURIComponent('../../home/.agent-hub/sessions.json')}`, { cookie })).status, 400);
  fs.symlinkSync(path.join(process.env.HOME, '.agent-hub', 'sessions.json'), path.join(dir, 'leak.json'));
  r = await call('GET', '/api/repos/demo/file?path=leak.json', { cookie });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /symlink/);
  assert.equal((await call('GET', '/api/repos/nope/diff', { cookie })).status, 404);

  // worktrees
  r = await call('POST', '/api/repos/demo/worktrees', { cookie, body: { branch: 'feat/x' } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.name, 'feat-x');
  const wdir = path.join(process.env.WORKSPACE, '.worktrees', 'demo', 'feat-x');
  assert.ok(fs.existsSync(path.join(wdir, 'a.txt')));
  assert.equal((await call('POST', '/api/repos/demo/worktrees', { cookie, body: { branch: '-bad' } })).status, 400);
  r = await call('GET', '/api/repos/local', { cookie });
  assert.deepEqual(r.json.repos[0].worktrees.map((w) => w.branch), ['feat/x']);
  r = await call('DELETE', '/api/repos/demo/worktrees/feat-x', { cookie, body: { deleteBranch: true } });
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.note, /Deleted branch feat\/x/);
  assert.ok(!fs.existsSync(wdir));

  // delete needs the name typed back
  assert.equal((await call('DELETE', '/api/repos/demo', { cookie, body: { confirm: 'dem' } })).status, 400);
  assert.ok(fs.existsSync(dir));
  assert.equal((await call('DELETE', '/api/repos/demo', { cookie, body: { confirm: 'demo' } })).status, 200);
  assert.ok(!fs.existsSync(dir));
});

test('sessions: start a shell in a repo, list it, type into it over the terminal WebSocket, end it', { skip: !hasTmux && 'tmux not installed' }, async () => {
  const cookie = await login();
  await call('POST', '/api/repos/create', { cookie, body: { name: 'termrepo' } });
  assert.equal((await call('POST', '/api/sessions', { cookie, body: { agent: 'nope' } })).status, 400);
  assert.equal((await call('POST', '/api/sessions', { cookie, body: { agent: 'shell', repo: 'missing' } })).status, 404);
  let r = await call('POST', '/api/sessions', { cookie, body: { agent: 'shell', repo: 'termrepo' } });
  assert.equal(r.status, 200, r.text);
  const name = r.json.name;
  assert.equal(name, 'shell-termrepo');
  r = await call('GET', '/api/sessions', { cookie });
  const s = r.json.sessions.find((x) => x.name === name);
  assert.ok(s, 'listed');
  assert.equal(s.repo, 'termrepo');
  assert.equal(s.label, 'Shell');

  const wsUrl = `${base.replace('http', 'ws')}/ws/term?session=${name}&cols=100&rows=30`;
  // Another site can't open the terminal, even with the cookie.
  const evil = new WebSocket(wsUrl, { headers: { Cookie: cookie, Origin: 'http://evil.example' } });
  const evilStatus = await new Promise((resolve) => { evil.on('unexpected-response', (_q, res) => resolve(res.statusCode)); evil.on('open', () => resolve('open')); evil.on('error', () => {}); });
  assert.equal(evilStatus, 401);

  const ws = new WebSocket(wsUrl, { headers: { Cookie: cookie, Origin: origin } });
  let out = '';
  ws.on('message', (d) => { out += d.toString(); });
  await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
  await new Promise((r2) => setTimeout(r2, 500));
  ws.send(JSON.stringify({ t: 'i', d: 'echo "$((6*7))-marker $(basename $PWD)"\r' }));
  const end = Date.now() + 10000;
  while (!/42-marker termrepo/.test(out) && Date.now() < end) await new Promise((r2) => setTimeout(r2, 100));
  assert.match(out, /42-marker termrepo/, 'the shell ran in the repo and its output came back over the WebSocket');

  // Flow control: while the browser says it is behind (pause), the session's output is held back; resume delivers it.
  ws.send(JSON.stringify({ t: 'pause' }));
  await new Promise((r2) => setTimeout(r2, 200));
  ws.send(JSON.stringify({ t: 'i', d: 'echo "$((7*11))-held"\r' }));
  await new Promise((r2) => setTimeout(r2, 1200));
  assert.doesNotMatch(out, /77-held/, 'no output while paused');
  ws.send(JSON.stringify({ t: 'resume' }));
  const end2 = Date.now() + 10000;
  while (!/77-held/.test(out) && Date.now() < end2) await new Promise((r2) => setTimeout(r2, 100));
  assert.match(out, /77-held/, 'held output arrives after resume');
  ws.close();

  // Text view: the screen and scrollback as plain text.
  r = await call('GET', `/api/sessions/${name}/text?lines=500`, { cookie });
  assert.equal(r.status, 200);
  assert.match(r.json.text, /42-marker termrepo/);
  assert.equal((await call('GET', '/api/sessions/bad%20name/text', { cookie })).status, 400);
  assert.equal((await call('GET', '/api/sessions/no-such-session/text', { cookie })).status, 404);

  assert.equal((await call('DELETE', `/api/sessions/${name}`, { cookie })).json.ok, true);
  r = await call('GET', '/api/sessions', { cookie });
  assert.ok(!r.json.sessions.some((x) => x.name === name));
});

test('installable app: manifest, service worker, offline page and icons are served without signing in', async () => {
  const manifest = await call('GET', '/manifest.webmanifest');
  assert.equal(manifest.status, 200);
  assert.match(manifest.headers.get('content-type'), /manifest\+json|json/);
  const m = JSON.parse(manifest.text);
  assert.equal(m.display, 'standalone');
  assert.ok(m.icons.some((i) => i.sizes === '192x192') && m.icons.some((i) => i.sizes === '512x512'), 'install needs 192 and 512 icons');
  for (const icon of m.icons) assert.equal((await call('GET', icon.src)).status, 200, icon.src);
  const sw = await call('GET', '/sw.js');
  assert.equal(sw.status, 200);
  assert.match(sw.headers.get('content-type'), /javascript/);
  assert.match(sw.text, /\/api\//, 'the service worker leaves the API alone');
  const offline = await call('GET', '/offline.html');
  assert.equal(offline.status, 200);
  assert.doesNotMatch(offline.text, /<script/, 'no inline script: the CSP forbids it');
  const page = await call('GET', '/');
  assert.match(page.text, /rel="manifest" href="\/manifest\.webmanifest"/);
});

test('unknown routes and static UI', async () => {
  const cookie = await login();
  const page = await call('GET', '/', { cookie });
  assert.equal(page.status, 200);
  assert.match(page.text, /<script type="module" src="\/js\/main\.js"><\/script>/);
  const main = await call('GET', '/js/main.js', { cookie });
  assert.match(main.headers.get('content-type'), /javascript/);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.equal((await call('GET', '/vendor/xterm/lib/xterm.js', { cookie })).status, 200);
});

test('simultaneous Pi sessions keep their selected router window', { skip: !hasTmux && 'tmux not installed' }, async (t) => {
  const windows = { Ornith: 65536, LFM3: 32768 };
  const router = require('node:http').createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const nCtx = windows[url.searchParams.get('model')];
    if (url.pathname === '/props' && nCtx && url.searchParams.get('autoload') === 'true') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ total_slots: 2, default_generation_settings: { n_ctx: nCtx } }));
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve) => router.listen(0, '127.0.0.1', resolve));
  t.after(() => router.close());
  const cookie = await login();
  const save = await call('POST', '/api/providers', { cookie, body: {
    id: 'context-test', kind: 'llamacpp', baseUrl: `http://127.0.0.1:${router.address().port}/v1`,
    contextWindow: 8192, models: Object.keys(windows),
    contextOverrides: { LFM3: { maxOutputTokens: 4096, overheadTokens: 2048 } },
  } });
  assert.equal(save.status, 200, save.text);
  const launches = await Promise.all(Object.keys(windows).map((model) =>
    call('POST', '/api/sessions', { cookie, body: { agent: 'pi', model: `context-test/${model}` } })));
  for (const launch of launches) {
    assert.equal(launch.status, 200, launch.text);
    t.after(() => call('DELETE', `/api/sessions/${launch.json.name}`, { cookie }));
  }
  assert.notEqual(launches[0].json.name, launches[1].json.name);

  const hub = path.join(process.env.HOME, '.agent-hub');
  const models = Object.fromEntries(fs.readdirSync(hub)
    .filter((name) => name.startsWith('pi-context-'))
    .map((dir) => JSON.parse(fs.readFileSync(path.join(hub, dir, 'models.json'))).providers['context-test'].models[0])
    .map((model) => [model.id, model]));
  assert.ok(!fs.existsSync(path.join(process.env.HOME, '.pi', 'agent', 'models.json')));
  const listed = (await call('GET', '/api/sessions', { cookie })).json.sessions;
  for (const [index, id] of Object.keys(windows).entries()) {
    const launch = launches[index].json;
    const session = listed.find(({ name }) => name === launch.name);
    assert.deepEqual(session.context, launch.context);
    assert.equal(session.context.serverWindow, windows[id]);
    assert.equal(session.context.cli.context, models[id].contextWindow);
    assert.equal(session.context.cli.output, models[id].maxTokens);
  }
  assert.equal(launches[1].json.context.cli.compactAt, 26624);
});

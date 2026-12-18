'use strict';
// Update the agent CLIs from the UI. Updates go to ~/.local/tools (on the persistent home volume),
// which comes first in PATH, so they survive container rebuilds. "Reset" falls back to the image's versions.
const fs = require('fs');
const path = require('path');
const { UPDATABLE_TOOLS: TOOLS } = require('./agents');

const HOME = process.env.HOME || '/home/dev';
const PREFIX = path.join(HOME, '.local', 'tools');
const SESSION = 'update-clis';
const LATEST_TTL_MS = 30 * 60 * 1000;
const INFO_TTL_MS = 10 * 60 * 1000;
const LATEST_TIMEOUT_MS = 8000;
const latestCache = new Map(); // pkg -> { t, v }
const latestInflight = new Map(); // pkg -> Promise<string>
const VER_RE = /\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.]+)?/;
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/;
const SEARCH_DIRS = [
  path.join(PREFIX, 'bin'),
  path.join(HOME, '.local', 'bin'),
  '/opt/tools/npm/bin',
  '/opt/tools/bin',
];
const shQ = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

let ctx;

function isOutdated(installed, latestVer) {
  if (!installed || !latestVer) return false;
  if (installed === latestVer) return false;
  const a = installed.match(SEMVER_RE);
  const b = latestVer.match(SEMVER_RE);
  if (!a || !b) return true;
  for (let i = 1; i <= 3; i++) {
    const diff = Number(b[i]) - Number(a[i]);
    if (diff !== 0) return diff > 0;
  }
  if (!a[4] && b[4]) return false; // installed stable >= latest prerelease
  if (a[4] && !b[4]) return true;  // installed prerelease < latest stable
  return b[4] !== a[4];
}

async function fetchLatest(pkg) {
  const c = latestCache.get(pkg);
  if (c && Date.now() - c.t < LATEST_TTL_MS) return c.v;
  let v = '';
  const enc = pkg.replace('/', '%2F');
  const headers = { Accept: 'application/json', 'User-Agent': 'agent-hub' };
  try {
    const r = await fetch(`https://registry.npmjs.org/${enc}/latest`, { headers, signal: AbortSignal.timeout(LATEST_TIMEOUT_MS) });
    if (r.ok) v = (await r.json()).version || '';
    else {
      // Prerelease-only packages may only have next/alpha/beta dist-tags.
      const r2 = await fetch(`https://registry.npmjs.org/-/package/${enc}/dist-tags`, { headers, signal: AbortSignal.timeout(LATEST_TIMEOUT_MS) });
      if (r2.ok) {
        const dt = await r2.json();
        v = dt.latest || dt.next || dt.alpha || dt.beta || Object.values(dt)[0] || '';
      }
    }
  } catch {}
  if (v) latestCache.set(pkg, { t: Date.now(), v });
  return v || c?.v || '';
}

function latest(pkg) {
  if (!pkg) return Promise.resolve('');
  let p = latestInflight.get(pkg);
  if (!p) {
    p = fetchLatest(pkg).finally(() => latestInflight.delete(pkg));
    latestInflight.set(pkg, p);
  }
  return p;
}

async function findBin(binName) {
  const dirs = new Set([
    ...SEARCH_DIRS,
    ...(process.env.PATH || '').split(path.delimiter).filter(Boolean),
  ]);
  for (const dir of dirs) {
    const candidate = path.join(dir, binName);
    try {
      await fs.promises.access(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  return '';
}

async function readPkgVersion(binPath, pkg, key) {
  if (!binPath || !pkg) return '';
  const pkgParts = pkg.split('/');
  const candidates = [
    path.resolve(path.dirname(binPath), '..', 'lib', 'node_modules', ...pkgParts, 'package.json'),
  ];
  if (key) {
    candidates.unshift(path.join(PREFIX, 'pkgs', key, 'lib', 'node_modules', ...pkgParts, 'package.json'));
  }
  try {
    const real = await fs.promises.realpath(binPath);
    const marker = `${path.sep}node_modules${path.sep}${pkgParts.join(path.sep)}${path.sep}`;
    const idx = real.indexOf(marker);
    if (idx !== -1) {
      candidates.unshift(path.join(real.slice(0, idx + marker.length), 'package.json'));
    }
  } catch {}
  for (const p of candidates) {
    try {
      const raw = await fs.promises.readFile(p, 'utf8');
      const v = JSON.parse(raw)?.version;
      if (typeof v === 'string') {
        const m = v.match(VER_RE);
        if (m) return m[0];
      }
    } catch {}
  }
  return '';
}

async function installedVersion(t, binPath) {
  if (!binPath) return '';
  const fromPkg = await readPkgVersion(binPath, t.pkg, t.key);
  if (fromPkg) return fromPkg;
  if (!ctx?.run) return '';
  const ver = await ctx.run(binPath, ['--version'], { timeout: 15000 });
  return (ver.stdout.match(VER_RE) || [''])[0];
}

// Installed versions change only when something updates, so cache them briefly.
let infoCache = { t: 0, tools: null };
async function toolInfo(t) {
  const binName = t.bin || t.key;
  const [bin, lv] = await Promise.all([
    findBin(binName),
    t.pkg ? latest(t.pkg) : Promise.resolve(''),
  ]);
  const version = await installedVersion(t, bin);
  return {
    key: t.key, label: t.label, installed: !!bin, version, latest: lv,
    outdated: isOutdated(version, lv),
    source: bin.startsWith(PREFIX + path.sep) || bin.startsWith(PREFIX + '/') ? 'updated' : bin ? 'image' : '',
  };
}

// Re-read installed versions and ask npm for the latest ones. fresh = skip the npm cache too.
// Several tabs loading at once share one check.
let inflight = null;
function refreshInfo(fresh) {
  if (inflight) return inflight;
  if (fresh) latestCache.clear();
  inflight = (async () => {
    const tools = await Promise.all(TOOLS.map(toolInfo));
    infoCache = { t: Date.now(), tools };
    return infoCache;
  })().finally(() => { inflight = null; });
  return inflight;
}

function updateScript(keys) {
  const list = TOOLS.filter((t) => keys.includes(t.key));
  const npmTools = list.filter((t) => t.pkg);
  const lines = [
    'set -u',
    'export NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false NPM_CONFIG_AUDIT=false NPM_CONFIG_LOGLEVEL=warn NPM_CONFIG_CACHE="${TMPDIR:-/tmp}/npm-cache"',
    `mkdir -p ${shQ(PREFIX + '/bin')} ${shQ(PREFIX + '/pkgs')}`,
    'fail=0',
  ];
  if (npmTools.length) {
    lines.push(
      'stage_root="${TMPDIR:-/tmp}/npm-stage-$$"',
      'mkdir -p "$stage_root"',
      'update_npm_tool() {',
      '  local key="$1" pkg="$2"',
      '  local stage="$stage_root/$key"',
      `  local dest=${shQ(PREFIX + '/pkgs')}/"$key"`,
      `  local old=${shQ(PREFIX + '/pkgs')}/"$key.old.$$"`,
      '  echo "== npm: $pkg@latest ($key)"',
      '  rm -rf "$stage" && mkdir -p "$stage"',
      '  if ! npm install -g --no-audit --no-fund --prefer-offline --prefix "$stage" "$pkg@latest"; then',
      '    rm -rf "$stage"',
      '    return 1',
      '  fi',
      '  mv "$dest" "$old" 2>/dev/null || true',
      '  if cp -a "$stage" "$dest"; then',
      '    for b in "$dest/bin/"*; do',
      `      [ -e "$b" ] && ln -sfn "../pkgs/$key/bin/$(basename "$b")" ${shQ(PREFIX + '/bin')}/"$(basename "$b")"`,
      '    done',
      `    rm -rf "$old" "$stage" ${shQ(PREFIX + '/lib/node_modules')}/"$pkg" 2>/dev/null || true`,
      '  else',
      '    mv "$old" "$dest" 2>/dev/null || true',
      '    rm -rf "$stage"',
      '    return 1',
      '  fi',
      '}'
    );
    if (npmTools.length === 1) {
      const t = npmTools[0];
      lines.push(`update_npm_tool ${shQ(t.key)} ${shQ(t.pkg)} || fail=1`);
    } else {
      for (let i = 0; i < npmTools.length; i += 3) {
        const batch = npmTools.slice(i, i + 3);
        lines.push('pids=()');
        for (const t of batch) {
          lines.push(`update_npm_tool ${shQ(t.key)} ${shQ(t.pkg)} & pids+=($!)`);
        }
        lines.push('for p in "${pids[@]}"; do wait "$p" || fail=1; done');
      }
    }
    lines.push('rm -rf "$stage_root"');
  }
  for (const t of list.filter((x) => x.installer)) {
    lines.push(`echo; echo "== ${t.label}"`, `curl -fsSL ${shQ(t.installer)} | bash -s -- --dir ${shQ(PREFIX + '/bin')} || fail=1`);
  }
  lines.push('hash -r', 'echo; echo "== Versions now:"');
  if (npmTools.length) {
    const pkgListJson = JSON.stringify(npmTools.map((t) => ({ key: t.key, bin: t.bin || t.key, pkg: t.pkg })));
    lines.push(
      `node -e ${shQ(`const fs=require('fs'),p=require('path'),pfx=${JSON.stringify(PREFIX)};for(const t of ${pkgListJson}){let v='';for(const base of [p.join(pfx,'pkgs',t.key),pfx]){try{v=JSON.parse(fs.readFileSync(p.join(base,'lib','node_modules',...t.pkg.split('/'),'package.json'),'utf8')).version||'';if(v)break}catch{}}console.log(t.bin.padEnd(15)+(v||'?'))}`)}`
    );
  }
  for (const t of list.filter((x) => !x.pkg)) {
    const b = t.bin || t.key;
    lines.push(`printf '%-14s ' ${shQ(b)}; v="$(${b} --version 2>/dev/null | head -1)"; [ -n "$v" ] && printf '%s\\n' "$v" || (${b} --version 2>&1 | head -1)`);
  }
  lines.push('echo', 'if [ $fail = 0 ]; then echo "Done. New sessions use the new versions; restart running agents to pick them up."; else echo "Some updates failed - see above."; fi');
  return lines.join('\n');
}

function register(app, wrap, helpers) {
  ctx = helpers;

  app.get('/api/tools', wrap(async (req, res) => {
    const fresh = !!req.query.fresh;
    if (fresh || !infoCache.tools || Date.now() - infoCache.t > INFO_TTL_MS) await refreshInfo(fresh);
    const tools = infoCache.tools;
    const updating = (await ctx.run('tmux', ['has-session', '-t', `=${SESSION}`])).ok;
    res.json({ tools, updating, session: SESSION, hasUpdates: fs.existsSync(PREFIX) });
  }));

  app.post('/api/tools/update', wrap(async (req, res) => {
    const keys = Array.isArray(req.body?.tools) && req.body.tools.length ? req.body.tools.map(String) : TOOLS.map((t) => t.key);
    if (!keys.every((k) => TOOLS.some((t) => t.key === k))) throw new Error('unknown tool');
    if ((await ctx.run('tmux', ['has-session', '-t', `=${SESSION}`])).ok) return res.json({ ok: true, session: SESSION });
    latestCache.clear(); infoCache.tools = null;
    const script = `${updateScript(keys)}\necho; echo "[finished - this window stays open until you close it]"; exec bash -l`;
    const r = await ctx.run('tmux', ['new-session', '-d', '-s', SESSION, '-c', HOME, '-x', '200', '-y', '50', 'bash', '-lc', script]);
    if (!r.ok) throw new Error(r.stderr.trim() || 'tmux failed');
    await ctx.run('tmux', ['set-option', '-t', SESSION, '@agent', 'update']);
    await ctx.run('tmux', ['set-option', '-t', SESSION, '@label', 'Update CLIs']);
    res.json({ ok: true, session: SESSION });
  }));

  // Remove the updated copies and go back to the versions baked into the image.
  app.post('/api/tools/reset', wrap(async (req, res) => {
    fs.rmSync(PREFIX, { recursive: true, force: true });
    infoCache.tools = null;
    res.json({ ok: true });
  }));
}

module.exports = { register, PREFIX, isOutdated, readPkgVersion, updateScript, findBin, latest };

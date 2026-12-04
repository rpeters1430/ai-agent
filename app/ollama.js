'use strict';
// Ollama & OpenAI-compatible integration: connection settings, model discovery, and multi-CLI config generation
// for OpenCode, Pi, Claude Code, Codex, Qwen Code, and Cline.
const fs = require('fs');
const path = require('path');
const { isDeepStrictEqual } = require('node:util');
const { notFound } = require('./errors');
const { resolveContext, verifyContext, tokenCount, cliContextSettings, CACHE_TTL } = require('./context');

const HOME = process.env.HOME || '/home/dev';
const HUB_DIR = path.join(HOME, '.agent-hub');
const SETTINGS_FILE = path.join(HUB_DIR, 'settings.json');
const OPENCODE_FILE = path.join(HOME, '.config', 'opencode', 'opencode.json');
const PI_DIR = process.env.PI_CODING_AGENT_DIR || path.join(HOME, '.pi', 'agent');
const PI_MODELS_FILE = path.join(PI_DIR, 'models.json');
const PI_SETTINGS_FILE = path.join(PI_DIR, 'settings.json');
const CODEX_CONFIG_FILE = path.join(HOME, '.codex', 'config.toml');
// Last verified server context per model, so the setup check and Apply can use it without reloading the model.
const CHECKS_FILE = path.join(HUB_DIR, 'context-checks.json');
const CHECK_MAX_AGE = 7 * 24 * 60 * 60 * 1000;
const PROVIDER_ID = 'ollama';
const CODEX_PROVIDER_ID = 'ollama-hub'; // Codex 0.171 reserves "ollama" as a built-in provider ID
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*(:[A-Za-z0-9._-]+)?$/;
const DEFAULT_OLLAMA_CTX = 8192; // what Ollama uses when nothing sets num_ctx (varies by version/VRAM)

const OLLAMA_CLIS = {
  pi:       { label: 'Pi',          short: 'Pi',     protocol: 'OpenAI Chat (/v1)',        configHint: '~/.pi/agent/models.json' },
  opencode: { label: 'OpenCode',    short: 'OC',     protocol: 'OpenAI Chat (/v1)',        configHint: '~/.config/opencode/opencode.json' },
  claude:   { label: 'Claude Code', short: 'Claude', protocol: 'Anthropic (/v1/messages)', configHint: 'ANTHROPIC_BASE_URL per-session' },
  codex:    { label: 'Codex',       short: 'Codex',  protocol: 'OpenAI Responses (/v1)',   configHint: '~/.codex/config.toml (ollama-hub)' },
  qwen:     { label: 'Qwen Code',   short: 'Qwen',   protocol: 'OpenAI Chat (/v1)',        configHint: '--auth-type openai per-session' },
  cline:    { label: 'Cline',       short: 'Cline',  protocol: 'OpenAI Chat (/v1)',        configHint: 'cline auth -p openai per-session' },
};
const OLLAMA_CLI_KEYS = Object.keys(OLLAMA_CLIS);
const UNSUPPORTED_OLLAMA_CLIS = {
  gemini: { label: 'Gemini CLI',  reason: 'Uses Google Gemini / Vertex / local LiteRT-LM (no Ollama adapter)' },
  agy:    { label: 'Antigravity', reason: 'Uses Antigravity managed cloud models only' },
};

// ---------------------------------------------------------------- files ----
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw new Error(`${file} is not plain JSON (${e.message}); fix or remove it first`, { cause: e });
  }
}
function writeJson(file, data, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) fs.copyFileSync(file, file + '.bak');
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', mode ? { mode } : undefined);
  fs.renameSync(tmp, file);
}
const settings = () => readJson(SETTINGS_FILE, {});
function saveSettings(patch) { writeJson(SETTINGS_FILE, { ...settings(), ...patch }, 0o600); }

function ollamaUrl() {
  const s = settings();
  return (s.ollama?.url || process.env.OLLAMA_URL || '').replace(/\/+$/, '');
}

// ------------------------------------------------------------------ API ----
async function ollamaFetch(p, opts = {}, base = ollamaUrl()) {
  if (!base) throw new Error('No Ollama URL configured');
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), opts.timeout || 8000);
  try {
    const r = await fetch(base + p, { ...opts, signal: ctrl.signal, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } });
    if (!r.ok) throw new Error(`Ollama ${p} → HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
    return r;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`Timed out reaching ${base}`, { cause: e });
    const code = e.cause?.code || e.cause?.errors?.[0]?.code;
    if (code || e.message === 'fetch failed') {
      const hint = code === 'ECONNREFUSED' ? ' — is Ollama running with OLLAMA_HOST=0.0.0.0 on that PC?'
        : code === 'ENOTFOUND' || code === 'EAI_AGAIN' ? ' — hostname not found; try the IP address'
        : code === 'EHOSTUNREACH' || code === 'ENETUNREACH' ? ' — no route to that address from the NAS' : '';
      throw new Error(`Cannot reach ${base} (${code || e.cause?.message || 'network error'})${hint}`, { cause: e });
    }
    throw e;
  } finally { clearTimeout(t); }
}

function parseNumCtx(parameters) {
  const m = /(^|\n)\s*num_ctx\s+(\d+)/.exec(parameters || '');
  return m ? Number(m[2]) : null;
}

async function describeModel(name, base) {
  const info = await (await ollamaFetch('/api/show', { method: 'POST', body: JSON.stringify({ model: name }) }, base)).json();
  const mi = info.model_info || {};
  const ctxKey = Object.keys(mi).find((k) => k.endsWith('.context_length'));
  const caps = info.capabilities || [];
  return {
    caps,
    cloud: !!info.remote_host,
    ctxMax: ctxKey ? Number(mi[ctxKey]) : null,
    numCtx: parseNumCtx(info.parameters),
    tools: caps.includes('tools'),
    vision: caps.includes('vision'),
    thinking: caps.includes('thinking'),
    family: info.details?.family,
    params: info.details?.parameter_size,
    quant: info.details?.quantization_level,
  };
}

async function listModels() {
  const tags = await (await ollamaFetch('/api/tags')).json();
  const models = await Promise.all((tags.models || []).map(async (m) => {
    let d;
    try { d = await describeModel(m.name); } catch (e) { d = { error: e.message }; }
    const out = { name: m.name, size: m.size, modified: m.modified_at, ...d };
    out.cloud = /cloud/.test(m.name) || m.remote_host != null;
    if (d.caps) out.usage = usage(d.caps, effectiveCtx(out));
    return out;
  }));
  return models.sort((a, b) => a.name.localeCompare(b.name));
}

// Context the agent should assume: what Ollama will actually allocate.
const serverCtx = () => Number(settings().ollama?.serverCtx) || DEFAULT_OLLAMA_CTX;
const effectiveCtx = (m) => m.numCtx || serverCtx();
const ollamaOverrides = () => settings().ollama?.contextOverrides || {};

// The provider shape resolveContext() expects, for one Ollama model. num_ctx on the model is what Ollama advertises;
// models without it get the server default (OLLAMA_CONTEXT_LENGTH or Ollama's own default), detected when possible.
function ollamaContextProvider(baseUrl, model, info) {
  return {
    baseUrl,
    contextWindow: serverCtx(),
    modelMeta: { [model]: { trainingContext: info?.ctxMax, contextWindow: info?.numCtx } },
    contextOverrides: ollamaOverrides(),
  };
}

const findLoadedModel = (running, id) => running?.models?.find(({ name, model }) => [name, model].some((x) =>
  x === id || x === `${id}:latest`));

// ------------------------------------------------------- saved checks ----
function loadChecks() {
  try { return readJson(CHECKS_FILE, {}); } catch { return {}; }
}
function lastCheck(key, baseUrl, now = Date.now()) {
  const c = loadChecks()[key];
  return c && c.baseUrl === baseUrl && c.effectiveContext && now - c.checkedAt < CHECK_MAX_AGE ? c : null;
}
// Only successful checks are saved, so a failed check never hides the last good value.
function persistCheck(key, baseUrl, runtime) {
  if (!tokenCount(runtime?.effectiveContext)) return;
  const all = loadChecks();
  const prev = all[key];
  if (prev?.baseUrl === baseUrl && prev.effectiveContext === runtime.effectiveContext && runtime.checkedAt - prev.checkedAt < 60 * 60 * 1000) return;
  all[key] = {
    baseUrl, effectiveContext: runtime.effectiveContext, checkedAt: runtime.checkedAt || Date.now(),
    ...(runtime.kind ? { kind: runtime.kind } : {}),
    ...(runtime.parallelSlots ? { parallelSlots: runtime.parallelSlots } : {}),
    ...(runtime.serverBuild ? { serverBuild: runtime.serverBuild } : {}),
  };
  try {
    fs.mkdirSync(HUB_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(CHECKS_FILE + '.tmp', JSON.stringify(all, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(CHECKS_FILE + '.tmp', CHECKS_FILE);
  } catch { /* a missing cache only means the next check reloads the model */ }
}

// Ollama does not report OLLAMA_CONTEXT_LENGTH, but a model without num_ctx that Agent Hub loaded itself runs with
// exactly the server default (unless the model's own maximum capped it), so remember that as the server default.
function learnServerDefault(effective, info, model) {
  if (!effective || !info || info.numCtx || (info.ctxMax && effective >= info.ctxMax)) return;
  const s = settings();
  if (s.ollama?.serverCtx === effective && s.ollama?.serverCtxSource?.kind === 'detected') return;
  saveSettings({ ollama: { ...(s.ollama || {}), serverCtx: effective, serverCtxSource: { kind: 'detected', model, at: Date.now() } } });
}

// Limits written into saved CLI configs: the verified context when known, else the old estimate.
function savedLimits(agent, m) {
  if (m.context) return cliContextSettings(m.context)[agent];
  const c = effectiveCtx(m);
  return { context: c, output: Math.min(8192, Math.floor(c / 2)) };
}

// ----------------------------------------------------------- configure ----
function applied() {
  let oc = {}, pi = {}, piS = {};
  try { oc = readJson(OPENCODE_FILE, {}); } catch {}
  try { pi = readJson(PI_MODELS_FILE, {}); } catch {}
  try { piS = readJson(PI_SETTINGS_FILE, {}); } catch {}
  const cliModels = settings().ollama?.cliModels || {};
  const cliDefaults = settings().ollama?.cliDefaults || {};
  const customOc = [];
  for (const [pid, p] of Object.entries(oc.provider || {})) {
    if (pid === PROVIDER_ID) continue;
    for (const mid of Object.keys(p?.models || {})) customOc.push(`${pid}/${mid}`);
  }
  const customPi = [];
  for (const [pid, p] of Object.entries(pi.providers || {})) {
    if (pid === PROVIDER_ID) continue;
    for (const m of p?.models || []) if (m?.id) customPi.push(`${pid}/${m.id}`);
  }
  const customCli = settings().customCliModels || {};
  const cleanList = (arr) => (Array.isArray(arr) ? arr.filter((x) => typeof x === 'string' && MODEL_RE.test(x)) : []);
  return {
    opencode: Object.keys(oc.provider?.[PROVIDER_ID]?.models || {}),
    opencodeDefault: oc.model?.startsWith(PROVIDER_ID + '/') ? oc.model.slice(PROVIDER_ID.length + 1) : null,
    pi: (pi.providers?.[PROVIDER_ID]?.models || []).map((m) => m.id),
    piDefault: piS.defaultProvider === PROVIDER_ID ? piS.defaultModel : null,
    claude: cleanList(cliModels.claude),
    claudeDefault: cliDefaults.claude || null,
    codex: cleanList(cliModels.codex),
    codexDefault: cliDefaults.codex || null,
    qwen: cleanList(cliModels.qwen),
    qwenDefault: cliDefaults.qwen || null,
    cline: cleanList(cliModels.cline),
    clineDefault: cliDefaults.cline || null,
    availableCustom: customProviders().flatMap((p) => p.models.map((model) => `${p.id}/${model}`)),
    custom: {
      opencode: customOc,
      pi: customPi,
      claude: cleanList(customCli.claude),
      codex: cleanList(customCli.codex),
      qwen: cleanList(customCli.qwen),
      cline: cleanList(customCli.cline),
    },
  };
}

const opencodeProvider = (base, models) => ({
  npm: '@ai-sdk/openai-compatible',
  name: 'Ollama',
  options: { baseURL: `${base}/v1` },
  models: Object.fromEntries(models.map((m) => {
    const l = savedLimits('opencode', m);
    return [m.name, {
      name: `${m.name}${m.params ? ` (${m.params})` : ''}`,
      tool_call: m.tools !== false,
      reasoning: !!m.thinking,
      limit: { context: l.context, output: l.output, ...(l.input ? { input: l.input } : {}) },
    }];
  })),
});
const piProvider = (base, models) => ({
  baseUrl: `${base}/v1`,
  api: 'openai-completions',
  apiKey: 'ollama',
  models: models.map((m) => {
    const l = savedLimits('pi', m);
    return {
      id: m.name,
      name: `${m.name}${m.params ? ` (${m.params})` : ''}`,
      reasoning: !!m.thinking,
      input: m.vision ? ['text', 'image'] : ['text'],
      contextWindow: l.context,
      maxTokens: l.output,
    };
  }),
});

function buildCodexProviderToml(base, opts = {}) {
  const id = opts.id || CODEX_PROVIDER_ID;
  const name = opts.name || 'Ollama';
  const baseUrl = opts.baseUrl || `${base}/v1`;
  const lines = [
    '# --- agent-hub ollama start ---',
    `[model_providers.${id}]`,
    `name = ${JSON.stringify(name)}`,
    `base_url = ${JSON.stringify(baseUrl)}`,
    'wire_api = "responses"',
  ];
  if (opts.envKey) lines.push(`env_key = ${JSON.stringify(opts.envKey)}`);
  lines.push('# --- agent-hub ollama end ---');
  return lines.join('\n');
}

function configureOpenCode(base, models, def) {
  const cfg = readJson(OPENCODE_FILE, {});
  cfg.$schema ||= 'https://opencode.ai/config.json';
  cfg.provider ||= {};
  cfg.provider[PROVIDER_ID] = opencodeProvider(base, models);
  if (def) cfg.model = `${PROVIDER_ID}/${def}`;
  else if (cfg.model?.startsWith(PROVIDER_ID + '/') && !models.some((m) => `${PROVIDER_ID}/${m.name}` === cfg.model)) delete cfg.model;
  writeJson(OPENCODE_FILE, cfg);
}

function piCompactionForContext(ctx) {
  const n = Number(ctx);
  if (!Number.isFinite(n) || n <= 0 || n >= 100000) return null;
  const round1k = (v) => Math.round(v / 1024) * 1024;
  const reserveTokens = Math.min(16384, Math.max(4096, round1k(n * 0.3)));
  const keepRecentTokens = Math.min(16384, Math.max(2048, round1k((n - reserveTokens - 8192) * 0.5)));
  return { reserveTokens, keepRecentTokens };
}

function syncPiCompaction(providerId, modelsWithCtx) {
  const s = readJson(PI_SETTINGS_FILE, {});
  const prefix = `${providerId}/`;
  const prevOverrides = (s.compaction && typeof s.compaction.modelOverrides === 'object' && s.compaction.modelOverrides)
    ? s.compaction.modelOverrides
    : {};
  const nextOverrides = {};
  for (const [k, v] of Object.entries(prevOverrides)) {
    if (!k.startsWith(prefix)) nextOverrides[k] = v;
  }
  for (const m of modelsWithCtx || []) {
    const ov = m.context ? piCompactionSettings(m.context) : piCompactionForContext(m.contextWindow);
    if (ov) nextOverrides[`${providerId}/${m.id}`] = ov;
  }
  if (JSON.stringify(prevOverrides) === JSON.stringify(nextOverrides)) return;
  if (Object.keys(nextOverrides).length) {
    s.compaction = { ...(s.compaction || {}), modelOverrides: nextOverrides };
  } else if (s.compaction?.modelOverrides) {
    delete s.compaction.modelOverrides;
    if (!Object.keys(s.compaction).length) delete s.compaction;
  }
  writeJson(PI_SETTINGS_FILE, s);
}

function configurePi(base, models, def) {
  const cfg = readJson(PI_MODELS_FILE, {});
  cfg.$schema ||= 'https://pi.dev/schemas/models.schema.json';
  cfg.providers ||= {};
  const prov = piProvider(base, models);
  cfg.providers[PROVIDER_ID] = prov;
  writeJson(PI_MODELS_FILE, cfg);
  syncPiCompaction(PROVIDER_ID, prov.models.map((pm, i) => ({ ...pm, context: models[i].context })));
  const s = readJson(PI_SETTINGS_FILE, {});
  if (def) { s.defaultProvider = PROVIDER_ID; s.defaultModel = def; writeJson(PI_SETTINGS_FILE, s); }
  else if (s.defaultProvider === PROVIDER_ID && !models.some((m) => m.name === s.defaultModel)) {
    delete s.defaultProvider; delete s.defaultModel; writeJson(PI_SETTINGS_FILE, s);
  }
}

function saveCliList(cliKey, models, def) {
  const s = settings();
  const olm = { ...(s.ollama || {}) };
  olm.cliModels = { ...(olm.cliModels || {}), [cliKey]: models.map((m) => m.name) };
  olm.cliDefaults = { ...(olm.cliDefaults || {}) };
  if (def) olm.cliDefaults[cliKey] = def;
  else if (olm.cliDefaults[cliKey] && !models.some((m) => m.name === olm.cliDefaults[cliKey])) delete olm.cliDefaults[cliKey];
  saveSettings({ ollama: olm });
}

function configureCodex(base, models, def) {
  fs.mkdirSync(path.dirname(CODEX_CONFIG_FILE), { recursive: true });
  let existing = '';
  try { existing = fs.readFileSync(CODEX_CONFIG_FILE, 'utf8'); } catch {}
  if (fs.existsSync(CODEX_CONFIG_FILE)) fs.copyFileSync(CODEX_CONFIG_FILE, CODEX_CONFIG_FILE + '.bak');
  const cleaned = existing.replace(/\n?# --- agent-hub ollama start ---[\s\S]*?# --- agent-hub ollama end ---\n?/g, '\n').trim();
  const block = models.length ? buildCodexProviderToml(base) : '';
  const next = [cleaned, block].filter(Boolean).join('\n\n') + '\n';
  const tmp = CODEX_CONFIG_FILE + '.tmp';
  fs.writeFileSync(tmp, next);
  fs.renameSync(tmp, CODEX_CONFIG_FILE);
  saveCliList('codex', models, def);
}

function configureScopedCli(cliKey, models, def) {
  saveCliList(cliKey, models, def);
}

function shQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

// Resolves a model string (either an Ollama model or "<customProviderId>/<modelId>") to its endpoint + API key.
function resolveModelEndpoint(model) {
  if (!model) return null;
  const slash = model.indexOf('/');
  const hasProv = slash > 0 && !model.startsWith('hf.co/') && /^[a-z0-9_-]+$/.test(model.slice(0, slash));
  const prov = hasProv ? model.slice(0, slash) : PROVIDER_ID;
  const p = prov === PROVIDER_ID ? null : customProviders().find((provider) => provider.id === prov);
  const mid = p || (hasProv && prov === PROVIDER_ID) ? model.slice(slash + 1) : model;
  if (p) {
    const context = contextFor(p, mid);
    return {
      providerId: p.id,
      name: p.name || p.id,
      baseUrl: String(p.baseUrl || '').replace(/\/+$/, ''),
      apiKey: p.apiKey || p.id,
      hasKey: !!p.apiKey,
      modelId: mid,
      contextWindow: context.cliContext,
      context,
      kind: p.kind,
      vision: !!p.modelMeta?.[mid]?.vision,
      reasoning: !!p.modelMeta?.[mid]?.reasoning,
      isCustom: true,
    };
  }
  const base = ollamaUrl();
  if (!base) return null;
  return {
    providerId: PROVIDER_ID,
    name: 'Ollama',
    baseUrl: `${base}/v1`,
    ollamaBase: base,
    apiKey: 'ollama',
    modelId: mid,
    isCustom: false,
  };
}

// Builds an interactive shell command for launching any local/custom-model-capable CLI with a selected model.
function buildInteractiveCmd(agent, model, opts = {}) {
  const yolo = !!opts.yolo;
  const slash = model.indexOf('/');
  const hasProv = slash > 0 && !model.startsWith('hf.co/') && /^[a-z0-9_-]+$/.test(model.slice(0, slash));
  const ep = opts.endpoint || resolveModelEndpoint(model);
  const prov = ep?.providerId || (hasProv ? model.slice(0, slash) : PROVIDER_ID);
  const mid = ep?.modelId || (hasProv ? model.slice(slash + 1) : model);

  const launch = ep?.launch;
  const prefix = shellEnv(launch?.env || {});
  if (agent === 'opencode') return `${prefix}opencode -m ${shQuote(`${prov}/${mid}`)}`;
  if (agent === 'pi') return `${prefix}pi --provider ${shQuote(prov)} --model ${shQuote(mid)}`;

  if (!ep) throw new Error('Set the Ollama URL or add an OpenAI-compatible server in the Models tab first');

  if (agent === 'claude') {
    const anthropicBase = ep.ollamaBase || ep.baseUrl.replace(/\/v1\/?$/, '');
    const flag = yolo ? ' --dangerously-skip-permissions' : '';
    return `${shellEnv(contextLaunchSettings('claude', ep).env)}ANTHROPIC_BASE_URL=${shQuote(anthropicBase)} ANTHROPIC_AUTH_TOKEN=${shQuote(ep.apiKey)} ANTHROPIC_API_KEY=${shQuote(ep.apiKey)} claude${flag} --model ${shQuote(ep.modelId)}`;
  }
  if (agent === 'codex') {
    const flag = yolo ? ' --dangerously-bypass-approvals-and-sandbox' : '';
    const provId = ep.isCustom ? `hub-${ep.providerId}` : CODEX_PROVIDER_ID;
    const envPrefix = ep.isCustom ? `AGENT_HUB_PROVIDER_KEY=${shQuote(ep.apiKey)} ` : '';
    const provCfg = ep.isCustom
      ? `model_providers.${provId}={name=${JSON.stringify(ep.name)},base_url=${JSON.stringify(ep.baseUrl)},wire_api="responses",env_key="AGENT_HUB_PROVIDER_KEY"}`
      : `model_providers.${provId}={name="Ollama",base_url=${JSON.stringify(ep.baseUrl)},wire_api="responses"}`;
    return `${envPrefix}codex${flag} -c ${shQuote(`model_provider="${provId}"`)} -c ${shQuote(provCfg)} ${contextLaunchSettings('codex', ep).args.map(shQuote).join(' ')} -m ${shQuote(ep.modelId)}`;
  }
  if (agent === 'qwen') {
    const flag = yolo ? ' -y' : '';
    return `${shellEnv(contextLaunchSettings('qwen', ep).env)}qwen${flag} --auth-type openai --openai-base-url ${shQuote(ep.baseUrl)} --openai-api-key ${shQuote(ep.apiKey)} -m ${shQuote(ep.modelId)}`;
  }
  if (agent === 'cline') {
    const flag = yolo ? ' -y' : '';
    if (ep.context) {
      const { env, args } = contextLaunchSettings('cline', ep);
      return `${shellEnv(env)}cline${flag} ${args.map(shQuote).join(' ')} -m ${shQuote(ep.modelId)}`;
    }
    const cfgDir = path.join(HUB_DIR, `cline-session-${process.pid}-${Date.now()}`);
    return `CLINE_DIR=${shQuote(cfgDir)} cline auth -p openai -b ${shQuote(ep.baseUrl)} -k ${shQuote(ep.apiKey)} -m ${shQuote(ep.modelId)} >/dev/null 2>&1; CLINE_DIR=${shQuote(cfgDir)} cline${flag} -m ${shQuote(ep.modelId)}`;
  }
  throw new Error(`${agent} does not support local/custom models`);
}

function contextWarningCommand(warning) {
  return `echo ${shQuote(`Agent Hub: ${warning}`)} >&2`;
}

function shellEnv(env) {
  return Object.entries(env).map(([key, value]) => `${key}=${shQuote(value)} `).join('');
}

function writeVerifiedJson(file, data) {
  writeJson(file, data, 0o600);
  if (!isDeepStrictEqual(readJson(file), data)) throw new Error(`Configuration readback failed for ${path.basename(file)}`);
}

function contextLaunchSettings(agent, endpoint, dir) {
  if (endpoint?.launch?.agent === agent) return endpoint.launch;
  const env = {};
  const args = [];
  const ctx = endpoint?.context;
  if (!ctx) return { env, args };
  const limits = cliContextSettings(ctx)[agent];
  if (agent === 'claude') {
    env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(limits.context);
    env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(limits.output);
    env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = String(limits.compactPercent);
  } else if (agent === 'codex') {
    args.push('-c', `model_context_window=${limits.context}`, '-c', `model_auto_compact_token_limit=${limits.compactAt}`);
  } else if (['pi', 'opencode', 'qwen', 'cline'].includes(agent)) {
    if (!dir) {
      fs.mkdirSync(HUB_DIR, { recursive: true, mode: 0o700 });
      dir = fs.mkdtempSync(path.join(HUB_DIR, `${agent}-context-`));
      if (agent === 'pi') {
        const sessions = path.join(PI_DIR, 'sessions');
        fs.mkdirSync(sessions, { recursive: true, mode: 0o700 });
        fs.symlinkSync(sessions, path.join(dir, 'sessions'), 'dir');
      }
    }
    if (agent === 'pi') {
      env.PI_CODING_AGENT_DIR = dir;
      env.PI_OFFLINE = '1';
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      for (const name of ['extensions', 'skills', 'prompts', 'themes', 'npm', 'git']) {
        const source = path.join(PI_DIR, name);
        const target = path.join(dir, name);
        if (fs.existsSync(source) && !fs.existsSync(target)) fs.symlinkSync(source, target, 'dir');
      }
      const models = readJson(PI_MODELS_FILE, {});
      const providers = models.providers || {};
      const previous = Object.hasOwn(providers, endpoint.providerId) ? providers[endpoint.providerId] : {};
      writeVerifiedJson(path.join(dir, 'models.json'), { ...models, providers: {
        ...providers,
        [endpoint.providerId]: {
          ...previous, baseUrl: endpoint.baseUrl, api: 'openai-completions', apiKey: endpoint.apiKey,
          models: [
            ...(previous.models || []).filter((model) => model.id !== endpoint.modelId),
            customModelConfig(agent, endpoint.modelId, ctx, endpoint),
          ],
        },
      } });
      const settings = readJson(PI_SETTINGS_FILE, {});
      const compaction = settings.compaction || {};
      writeVerifiedJson(path.join(dir, 'settings.json'), {
        ...settings, defaultProvider: endpoint.providerId, defaultModel: endpoint.modelId,
        compaction: { ...compaction, enabled: true, modelOverrides: {
          ...compaction.modelOverrides,
          [`${endpoint.providerId}/${endpoint.modelId}`]: piCompactionSettings(ctx),
        } },
      });
    } else if (agent === 'opencode') {
      const config = {
        compaction: { auto: true, prune: false },
        provider: { [endpoint.providerId]: {
          npm: '@ai-sdk/openai-compatible', name: endpoint.name,
          options: { baseURL: endpoint.baseUrl },
          models: { [endpoint.modelId]: customModelConfig(agent, endpoint.modelId, ctx, endpoint) },
        } },
      };
      env.OPENCODE_CONFIG = path.join(dir, 'opencode.json');
      writeVerifiedJson(env.OPENCODE_CONFIG, config);
      // Inline configuration takes precedence over project configuration.
      // Keep the key in the private file when passing the overlay in a shell command.
      if (endpoint.hasKey) fs.writeFileSync(path.join(dir, 'api-key'), endpoint.apiKey, { mode: 0o600 });
      const inline = structuredClone(config);
      if (endpoint.hasKey) inline.provider[endpoint.providerId].options.apiKey = '{file:' + path.join(dir, 'api-key') + '}';
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify(inline);
    } else if (agent === 'qwen') {
      env.QWEN_HOME = dir;
      env.AGENT_HUB_PROVIDER_KEY = endpoint.apiKey;
      writeVerifiedJson(path.join(dir, 'settings.json'), {
        context: { autoCompactThreshold: limits.compactFraction },
        modelProviders: { openai: [{
          id: endpoint.modelId, baseUrl: endpoint.baseUrl, envKey: 'AGENT_HUB_PROVIDER_KEY',
          generationConfig: { contextWindowSize: limits.context, samplingParams: { max_tokens: limits.output } },
        }] },
      });
    } else {
      env.CLINE_DIR = dir;
      env.CLINE_DATA_DIR = path.join(dir, 'data');
      args.push('--provider', 'openai-compatible');
      env.CLINE_PROVIDER_SETTINGS_PATH = path.join(env.CLINE_DATA_DIR, 'settings', 'providers.json');
      writeVerifiedJson(env.CLINE_PROVIDER_SETTINGS_PATH, {
        version: 1,
        lastUsedProvider: 'openai-compatible',
        modes: {},
        providers: { 'openai-compatible': {
          settings: {
            provider: 'openai-compatible', baseUrl: endpoint.baseUrl, apiKey: endpoint.apiKey,
            model: endpoint.modelId, contextWindow: limits.input, maxTokens: limits.output,
          },
          updatedAt: new Date().toISOString(),
          tokenSource: 'manual',
        } },
      });
    }
  }
  return { env, args };
}

// ---------------------------------------------------------------- pulls ----
const pulls = new Map(); // name -> { status, completed, total, error, done }
async function startPull(name) {
  if (pulls.get(name) && !pulls.get(name).done) return;
  const st = { status: 'starting', completed: 0, total: 0, done: false };
  pulls.set(name, st);
  try {
    const r = await ollamaFetch('/api/pull', { method: 'POST', body: JSON.stringify({ model: name, stream: true }), timeout: 6 * 60 * 60 * 1000 });
    const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      let i; while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        const ev = JSON.parse(line);
        if (ev.error) throw new Error(ev.error);
        st.status = ev.status || st.status;
        if (ev.total) { st.total = ev.total; st.completed = ev.completed || 0; }
      }
    }
    st.status = 'success';
  } catch (e) { st.error = e.message; st.status = 'error'; }
  st.done = true;
}

// -------------------------------------------------------------- catalog ----
// ollama.com has no public catalog API, so read its search and tags pages (cached).
const catalogCache = new Map();
async function fetchCached(url, ttl = 30 * 60 * 1000) {
  const hit = catalogCache.get(url);
  if (hit && Date.now() - hit.at < ttl) return hit.body;
  const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 15000);
  try {
    const r = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'agent-hub', Accept: 'text/html' } });
    if (!r.ok) throw new Error(`ollama.com returned HTTP ${r.status}`);
    const body = await r.text();
    catalogCache.set(url, { at: Date.now(), body });
    if (catalogCache.size > 200) catalogCache.delete(catalogCache.keys().next().value);
    return body;
  } catch (e) {
    if (hit) return hit.body; // stale is better than nothing
    throw new Error(e.name === 'AbortError' ? 'ollama.com timed out' : `Could not load ollama.com (${e.message})`, { cause: e });
  } finally { clearTimeout(t); }
}
const unescape = (s) => s.replace(/<[^>]+>/g, '').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();

// What the model is good for inside Agent Hub.
function usage(caps, ctx) {
  const c = new Set(caps);
  if (c.has('embedding')) return { level: 'none', text: 'Embedding model — turns text into vectors for search/RAG. Not for chat or coding agents.' };
  if (!c.has('tools')) return { level: 'chat', text: 'Chat only — no tool calling, so coding CLIs can’t edit files or run commands with it. Fine for Q&A.' };
  const extras = [c.has('thinking') && 'reasons step by step (thinking)', c.has('vision') && 'reads screenshots/images'].filter(Boolean);
  const small = ctx && ctx < 16384;
  return {
    level: small ? 'limited' : 'agent',
    text: `Works as a coding agent across local/custom-compatible CLIs (Pi, OpenCode, Claude, Codex, Qwen, Cline) — can read/edit files and run commands${extras.length ? ', ' + extras.join(', ') : ''}.` +
      (small ? ` Its ${Math.round(ctx / 1024)}k context is small for agent work.` : ''),
  };
}

function parseSearch(html) {
  const out = [];
  for (const card of html.split('<li').slice(1)) {
    const m = /href="\/library\/([A-Za-z0-9._-]+)"/.exec(card);
    if (!m) continue; // community (namespaced) models are skipped
    const spans = [...card.matchAll(/<span\s+class="inline-flex items-center rounded-md ([^"]*)"\s*>\s*([^<]+?)\s*<\/span>/g)];
    const caps = spans.filter((s) => s[1].includes('indigo')).map((s) => s[2].trim());
    const sizes = spans.filter((s) => s[1].includes('ddf4ff')).map((s) => s[2].trim());
    const cloud = spans.some((s) => s[1].includes('cyan') && /cloud/i.test(s[2]));
    const desc = /<p class="[^"]*">([\s\S]*?)<\/p>/.exec(card);
    const ctx = /title="Context window">[\s\S]*?<span\s*>([^<]+)<\/span>/.exec(card);
    const dl = /title="([\d,]+) downloads"/.exec(card);
    const updated = /title="Updated ([^"]+)"/.exec(card);
    out.push({
      name: m[1], description: desc ? unescape(desc[1]) : '', caps, sizes, cloud,
      context: ctx ? ctx[1].trim() : null, downloads: dl ? Number(dl[1].replace(/,/g, '')) : null,
      updated: updated ? updated[1] : null, usage: usage(caps),
    });
  }
  return out;
}

function parseCtx(s) { const m = /([\d.]+)\s*([KM])/i.exec(s || ''); return m ? Math.round(Number(m[1]) * (m[2].toUpperCase() === 'M' ? 1048576 : 1024)) : null; }

function parseTags(html, name) {
  const re = new RegExp(`<a href="/library/${name.replace(/[.]/g, '\\.')}:([A-Za-z0-9._-]+)" class="md:hidden[\\s\\S]*?</a>`, 'g');
  const tags = [];
  for (const m of html.matchAll(re)) {
    const text = unescape(m[0]);
    const size = /•\s*([\d.]+\s*[KMGT]?B)\s*•/.exec(text);
    const ctx = /([\d.]+[KM])\s*context window/i.exec(text);
    const input = /•\s*((?:Text|Image|Audio|Video)(?:,\s*(?:Text|Image|Audio|Video))*)\s*input/i.exec(text);
    tags.push({
      tag: m[1], model: `${name}:${m[1]}`, size: size ? size[1].replace(/\s+/g, '') : null,
      context: ctx ? ctx[1] : null, contextTokens: parseCtx(ctx?.[1]),
      input: input ? input[1] : 'Text', latest: /\blatest\b/.test(text), cloud: /cloud/.test(m[1]),
    });
  }
  return tags;
}

const VARIANT_SIZES = [8192, 16384, 32768, 65536, 131072, 262144];

// Writes the chosen Ollama models into the targeted CLIs' configs, with each model's verified context. A model with
// no saved or live check is loaded once to read the context Ollama really allocates.
async function applyOllama(names, targets, def = '') {
  const base = ollamaUrl();
  if (!base) throw new Error('Set the Ollama URL first');
  const all = await listModels();
  const chosen = all.filter((m) => names.includes(m.name));
  const contexts = {};
  if (targets.some((t) => t === 'opencode' || t === 'pi')) {
    const running = await ollamaFetch('/api/ps').then((r) => r.json()).catch(() => null);
    for (const m of chosen) { // one at a time: each check can load a model on the Ollama PC
      let peek = await peekModelContext(m.name, { info: m, running }).catch(() => null);
      if (peek && peek.source === 'none' && !m.cloud && !m.caps?.includes('embedding')) {
        const ep = await prepareModelEndpoint(m.name).catch(() => null);
        if (ep?.context) peek = { context: ep.context };
      }
      if (peek?.context) { m.context = peek.context; contexts[m.name] = peek.context; }
    }
  }
  if (targets.includes('opencode')) configureOpenCode(base, chosen, def);
  if (targets.includes('pi')) configurePi(base, chosen, def);
  if (targets.includes('codex')) configureCodex(base, chosen, def);
  if (targets.includes('cline')) configureScopedCli('cline', chosen, def);
  if (targets.includes('claude')) configureScopedCli('claude', chosen, def);
  if (targets.includes('qwen')) configureScopedCli('qwen', chosen, def);
  return { contexts };
}

// --------------------------------------------------------------- routes ----
function register(app, wrap) {
  app.get('/api/ollama/catalog', wrap(async (req, res) => {
    const q = String(req.query.q || '').slice(0, 80);
    const c = ['tools', 'vision', 'thinking', 'embedding', 'cloud'].includes(req.query.c) ? req.query.c : '';
    const page = Math.max(1, Math.min(20, Number(req.query.p) || 1));
    const qs = new URLSearchParams({ ...(q && { q }), ...(c && { c }), ...(page > 1 && { p: String(page) }) });
    const models = parseSearch(await fetchCached(`https://ollama.com/search?${qs}`));
    res.json({ models, page, more: models.length >= 20 });
  }));

  app.get('/api/ollama/catalog/:name', wrap(async (req, res) => {
    const name = req.params.name;
    if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error('invalid model');
    const [tagsHtml, search] = await Promise.all([
      fetchCached(`https://ollama.com/library/${name}/tags`),
      fetchCached(`https://ollama.com/search?q=${encodeURIComponent(name)}`).then(parseSearch).catch(() => []),
    ]);
    const info = search.find((m) => m.name === name) || { name, caps: [], sizes: [] };
    const tags = parseTags(tagsHtml, name).map((t) => ({ ...t, usage: usage(info.caps, t.contextTokens) }));
    res.json({ ...info, tags });
  }));

  app.get('/api/ollama/pulls', wrap(async (req, res) => {
    res.json({ pulls: Object.fromEntries(pulls) });
  }));

  app.get('/api/ollama', wrap(async (req, res) => {
    const url = ollamaUrl();
    const out = {
      url, connected: false, applied: applied(), pulls: Object.fromEntries(pulls),
      serverCtx: serverCtx(), serverCtxSource: settings().ollama?.serverCtxSource || null,
      clis: OLLAMA_CLIS, unsupportedClis: UNSUPPORTED_OLLAMA_CLIS,
    };
    if (!url) return res.json(out);
    try {
      const [ver, models, ps] = await Promise.all([
        ollamaFetch('/api/version').then((r) => r.json()),
        listModels(),
        ollamaFetch('/api/ps').then((r) => r.json()).catch(() => ({ models: [] })),
      ]);
      out.version = ver.version;
      out.models = models;
      // The context each model really gets (verified, saved check, or estimate), without loading anything.
      for (const m of models) {
        if (m.error) continue;
        const peek = await peekModelContext(m.name, { info: m, running: ps }).catch(() => null);
        if (peek) m.ctx = { value: peek.context.cliContext, server: peek.context.effectiveContext, verified: peek.context.verification === 'verified', source: peek.source };
      }
      out.running = (ps.models || []).map((m) => ({
        name: m.name, size: m.size, vram: m.size_vram || 0, contextLength: m.context_length || null,
      }));
      out.connected = true;
    } catch (e) { out.error = e.message; }
    res.json(out);
  }));

  app.post('/api/ollama/url', wrap(async (req, res) => {
    const rawUrl = String(req.body?.url || '').trim();
    let url = rawUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
    if (url && !/^https?:\/\//.test(url)) url = 'http://' + url;
    if (url && !/:\d+$/.test(new URL(url).host) && new URL(url).protocol === 'http:') url += ':11434';
    if (url) {
      try {
        const v = await (await ollamaFetch('/api/version', {}, url)).json(); // must be reachable before saving
        saveSettings({ ollama: { ...(settings().ollama || {}), url } });
        return res.json({ ok: true, url, version: v.version });
      } catch (e) {
        if (/HTTP 404|HTTP 401|HTTP 403/.test(e.message) || /\/v1\/?$/.test(rawUrl)) {
          throw new Error(`${e.message} — if this is llama.cpp / LM Studio / vLLM with an API key, add it under "OpenAI-compatible / llama.cpp" below instead.`, { cause: e });
        }
        throw e;
      }
    }
    saveSettings({ ollama: { ...(settings().ollama || {}), url: '' } });
    res.json({ ok: true, url: '' });
  }));

  app.post('/api/ollama/server-ctx', wrap(async (req, res) => {
    const n = Number(req.body?.serverCtx);
    if (!Number.isInteger(n) || n < 2048 || n > 1048576) throw new Error('context must be 2048–1048576');
    saveSettings({ ollama: { ...(settings().ollama || {}), serverCtx: n, serverCtxSource: { kind: 'manual', at: Date.now() } } });
    res.json({ ok: true });
  }));

  app.post('/api/ollama/apply', wrap(async (req, res) => {
    const names = (req.body?.models || []).map(String);
    const targets = (req.body?.targets || []).filter((t) => OLLAMA_CLI_KEYS.includes(t));
    const def = req.body?.default ? String(req.body.default) : '';
    if (!targets.length) throw new Error('Pick at least one CLI target');
    if (names.some((n) => !MODEL_RE.test(n)) || (def && !names.includes(def))) throw new Error('invalid model selection');
    const { contexts } = await applyOllama(names, targets, def);
    res.json({ ok: true, applied: applied(), contexts });
  }));

  // Copy a model with a bigger num_ctx so agents get enough context for tool calls.
  app.post('/api/ollama/variant', wrap(async (req, res) => {
    const from = String(req.body?.model || '');
    const ctx = Number(req.body?.num_ctx || 32768);
    if (!MODEL_RE.test(from) || !VARIANT_SIZES.includes(ctx)) throw new Error('invalid request');
    const [repo, tag = 'latest'] = from.split(':');
    const name = `${repo}:${tag.replace(/-ctx\d+k$/, '')}-ctx${ctx / 1024}k`;
    const r = await ollamaFetch('/api/create', { method: 'POST', body: JSON.stringify({ model: name, from, parameters: { num_ctx: ctx }, stream: false }), timeout: 5 * 60 * 1000 });
    const body = await r.json().catch(() => ({}));
    if (body.error) throw new Error(body.error);
    res.json({ ok: true, name });
  }));

  app.post('/api/ollama/pull', wrap(async (req, res) => {
    const name = String(req.body?.model || '').trim();
    if (!MODEL_RE.test(name)) throw new Error('invalid model name');
    startPull(name);
    res.json({ ok: true });
  }));

  app.delete('/api/ollama/models', wrap(async (req, res) => {
    const name = String(req.body?.model || '');
    if (!MODEL_RE.test(name)) throw new Error('invalid model name');
    await ollamaFetch('/api/delete', { method: 'DELETE', body: JSON.stringify({ model: name }) });
    res.json({ ok: true });
  }));

  // ---- Custom OpenAI-Compatible Providers (LM Studio, llama.cpp, vLLM, OpenRouter, DeepSeek, etc.) ----
  const PROV_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
  const maskKey = (k) => (!k ? '' : k.length <= 8 ? '••••' : `${k.slice(0, 4)}••••${k.slice(-4)}`);

  app.get('/api/providers', wrap(async (req, res) => {
    const list = customProviders().map((p) => ({ ...p, apiKey: maskKey(p.apiKey), hasKey: !!p.apiKey, contexts: Object.fromEntries(p.models.map((m) => [m, contextFor(p, m)])) }));
    res.json({ providers: list, applied: applied() });
  }));

  app.post('/api/providers/discover', wrap(async (req, res) => {
    let baseUrl = String(req.body?.baseUrl || '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//.test(baseUrl)) throw new Error('Base URL must start with http:// or https://');
    const id = String(req.body?.id || '').trim().toLowerCase();
    let apiKey = String(req.body?.apiKey || '').trim();
    if (!apiKey || apiKey.includes('••••')) {
      apiKey = customProviders().find((p) => p.id === id)?.apiKey || '';
    }
    const { models, modelMeta, kind, router } = await fetchProviderModels(baseUrl, apiKey);
    res.json({ ok: true, models, modelMeta, kind, router });
  }));

  app.post('/api/providers', wrap(async (req, res) => {
    const b = req.body || {};
    const id = String(b.id || '').trim().toLowerCase();
    if (!PROV_ID_RE.test(id) || id === PROVIDER_ID) throw new Error('Provider ID must be lowercase letters/digits/-/_ (and not "ollama")');
    const name = String(b.name || id).trim().slice(0, 60);
    const baseUrl = String(b.baseUrl || '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//.test(baseUrl)) throw new Error('Base URL must start with http:// or https://');
    const list = customProviders();
    const prev = list.find((p) => p.id === id);
    let apiKey = b.apiKey === undefined ? (prev?.apiKey || '') : String(b.apiKey || '').trim();
    if (apiKey.includes('••••')) apiKey = prev?.apiKey || '';
    const ctxLen = Math.max(4096, Math.min(1048576, Number(b.contextWindow) || 32768));
    const models = (Array.isArray(b.models) ? b.models : String(b.models || '').split(/[\n,]+/))
      .map((s) => String(s).trim()).filter(Boolean);
    if (models.some((m) => !MODEL_RE.test(m))) throw new Error('One or more model IDs contain invalid characters');
    const uniqueModels = [...new Set(models)];
    const prevMeta = sanitizeModelMeta(prev?.baseUrl === baseUrl ? prev.modelMeta : null);
    const incomingMeta = b.modelMeta !== undefined ? sanitizeModelMeta(b.modelMeta) : {};
    const mergedMeta = Object.create(null);
    for (const m of uniqueModels) {
      const merged = { ...(prevMeta[m] || {}), ...(incomingMeta[m] || {}) };
      if (Object.keys(merged).length) mergedMeta[m] = merged;
    }
    const entry = {
      id, name, baseUrl, apiKey, contextWindow: ctxLen, models: uniqueModels,
      // The form's "llama-swap" type is llama.cpp behind a llama-swap router.
      kind: b.kind === 'llamacpp' || b.kind === 'llamaswap' || (b.kind === undefined && prev?.kind === 'llamacpp') ? 'llamacpp' : 'openai',
      router: b.kind === 'llamaswap' || (b.kind === undefined && prev?.router === 'llamaswap') ? 'llamaswap' : null,
      contextOverrides: Object.fromEntries(uniqueModels.flatMap((model) => {
        const raw = b.contextOverrides ?? prev?.contextOverrides ?? {};
        const value = Object.hasOwn(raw, model) ? raw[model] : null;
        const contextWindow = parsePositiveCtx(value?.contextWindow);
        const maxOutputTokens = tokenCount(value?.maxOutputTokens);
        const overheadTokens = tokenCount(value?.overheadTokens);
        return contextWindow || maxOutputTokens || overheadTokens
          ? [[model, { contextWindow, maxOutputTokens, overheadTokens }]] : [];
      })),
      ...(Object.keys(mergedMeta).length ? { modelMeta: mergedMeta } : {}),
    };
    const next = list.filter((p) => p.id !== id).concat(entry);
    saveSettings({ customProviders: next });
    res.json({ ok: true, provider: { ...entry, apiKey: maskKey(entry.apiKey), hasKey: !!entry.apiKey } });
  }));

  app.post('/api/providers/:id/apply', wrap(async (req, res) => {
    const id = String(req.params.id || '').toLowerCase();
    const p = customProviders().find((x) => x.id === id);
    if (!p) throw notFound('provider not found');
    const targets = (Array.isArray(req.body?.targets) && req.body.targets.length ? req.body.targets : OLLAMA_CLI_KEYS)
      .filter((t) => OLLAMA_CLI_KEYS.includes(t));
    if (!targets.length) throw new Error('Pick at least one CLI target');
    if (!p.models.length) throw new Error('Add at least one model ID to this provider first');
    const result = await applyCustomProvider(p, targets);
    const scopedTargets = ['claude', 'codex', 'qwen', 'cline'].filter((t) => targets.includes(t));
    if (scopedTargets.length) {
      const s = settings();
      const customCliModels = { ...(s.customCliModels || {}) };
      for (const t of scopedTargets) {
        const prev = Array.isArray(customCliModels[t]) ? customCliModels[t].filter((x) => !x.startsWith(`${id}/`)) : [];
        customCliModels[t] = [...prev, ...p.models.map((m) => `${id}/${m}`)];
      }
      saveSettings({ customCliModels });
    }
    res.json({ ok: true, applied: applied(), synced: result.synced, syncError: result.syncError });
  }));

  app.post('/api/providers/:id/context', wrap(async (req, res) => {
    const p = customProviders().find((item) => item.id === req.params.id);
    const model = req.body?.model;
    if (!p?.models.includes(model)) throw notFound('model not found');
    await prepareModelEndpoint(`${p.id}/${model}`);
    const context = contextFor(customProviders().find((provider) => provider.id === p.id) || p, model);
    res.json({ context, launchSettings: cliContextSettings(context), configured: configuredContext(p.id, model) });
  }));

  app.delete('/api/providers/:id', wrap(async (req, res) => {
    const id = String(req.params.id || '').toLowerCase();
    const s = settings();
    const customCliModels = { ...(s.customCliModels || {}) };
    for (const k of Object.keys(customCliModels)) {
      if (Array.isArray(customCliModels[k])) customCliModels[k] = customCliModels[k].filter((x) => !x.startsWith(`${id}/`));
    }
    saveSettings({ customProviders: customProviders().filter((p) => p.id !== id), customCliModels });
    try {
      const oc = readJson(OPENCODE_FILE, {});
      if (oc.provider?.[id]) { delete oc.provider[id]; writeJson(OPENCODE_FILE, oc); }
    } catch {}
    try {
      const pi = readJson(PI_MODELS_FILE, {});
      if (pi.providers?.[id]) { delete pi.providers[id]; writeJson(PI_MODELS_FILE, pi); }
    } catch {}
    try { syncPiCompaction(id, []); } catch {}
    res.json({ ok: true, applied: applied() });
  }));
}

function customProviders() {
  return Array.isArray(settings().customProviders) ? settings().customProviders : [];
}

function parsePositiveCtx(val) {
  const n = Number(val);
  return Number.isInteger(n) && n >= 1024 && n <= 2097152 ? n : null;
}

// llama-swap copies each model's config metadata into /v1/models under meta.llamaswap (and adds its own keys there).
const isLlamaSwapEntry = (raw) => (!!raw?.meta?.llamaswap && typeof raw.meta.llamaswap === 'object') || /^llama-?swap$/i.test(raw?.owned_by || '');

function extractProviderModelMeta(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || raw.name || '').trim();
  if (!id || !MODEL_RE.test(id)) return null;
  const llama = raw.owned_by === 'llamacpp';
  // llama-swap: top-level context_window/context_length is what it discovered from the upstream /props
  // (default_generation_settings.n_ctx: the window ONE request gets). meta.n_ctx is the total across all parallel
  // slots, so it is never used. meta.llamaswap.context_window is the user's own config value, a last resort.
  const swap = isLlamaSwapEntry(raw);
  const candidates = swap ? [raw.context_window, raw.context_length, raw.meta?.llamaswap?.context_window] : llama ? [raw.meta?.n_ctx] : [
    raw.context_window,
    raw.context_length,
    raw.max_model_len,
    raw.contextWindow,
    raw.max_context_length,
    raw.meta?.n_ctx,
    raw.meta?.llamaswap?.context_window,
    raw.meta?.llamaswap?.n_ctx,
  ];
  let contextWindow = null;
  for (const c of candidates) {
    const parsed = parsePositiveCtx(c);
    if (parsed) { contextWindow = parsed; break; }
  }
  const modalities = Array.isArray(raw.architecture?.input_modalities) ? raw.architecture.input_modalities : [];
  const vision = Boolean(raw.capabilities?.vision || modalities.includes('image'));
  const reasoning = Boolean(raw.capabilities?.reasoning || raw.capabilities?.thinking);
  const meta = {};
  if (contextWindow) meta.contextWindow = contextWindow;
  const trainingContext = parsePositiveCtx(raw.meta?.n_ctx_train ?? (llama && !swap ? raw.context_length : null));
  if (trainingContext) meta.trainingContext = trainingContext;
  if (vision) meta.vision = true;
  if (reasoning) meta.reasoning = true;
  return { id, meta };
}

function parseProviderModelsPayload(body) {
  const raw = Array.isArray(body?.data) ? body.data : (Array.isArray(body) ? body : []);
  const ids = [];
  const modelMeta = Object.create(null);
  for (const item of raw) {
    const parsed = extractProviderModelMeta(item);
    if (!parsed) continue;
    ids.push(parsed.id);
    if (Object.keys(parsed.meta).length) modelMeta[parsed.id] = parsed.meta;
  }
  const result = { models: [...new Set(ids)].sort(), modelMeta };
  if (raw.some((item) => item?.owned_by === 'llamacpp')) result.kind = 'llamacpp';
  // llama-swap in front of llama-server answers /props?model=…&autoload=… like llama.cpp's router mode.
  if (raw.some(isLlamaSwapEntry)) { result.kind = 'llamacpp'; result.router = 'llamaswap'; }
  else if (raw.length) result.router = null;
  return result;
}

function sanitizeModelMeta(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = Object.create(null);
  for (const [mid, m] of Object.entries(raw)) {
    if (!MODEL_RE.test(mid) || !m || typeof m !== 'object') continue;
    const entry = {};
    const ctx = parsePositiveCtx(m.contextWindow);
    if (ctx) entry.contextWindow = ctx;
    const training = parsePositiveCtx(m.trainingContext);
    if (training) entry.trainingContext = training;
    if (m.vision === true) entry.vision = true;
    if (m.reasoning === true) entry.reasoning = true;
    if (Object.keys(entry).length) out[mid] = entry;
  }
  return out;
}

async function fetchProviderModels(baseUrl, apiKey, timeoutMs = 15000) {
  const r = await fetch(`${baseUrl}/models`, {
    headers: { Accept: 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`Provider /models returned HTTP ${r.status}`);
  const result = parseProviderModelsPayload(await r.json());
  if (/llama\.cpp/i.test(r.headers.get('server') || '')) result.kind = 'llamacpp';
  return result;
}

function customModelConfig(agent, model, context, { vision, reasoning } = {}) {
  const shared = { name: model, ...(reasoning ? { reasoning: true } : {}) };
  const limits = cliContextSettings(context)[agent];
  if (agent === 'pi') {
    return {
      id: model, ...shared, input: vision ? ['text', 'image'] : ['text'],
      contextWindow: limits.context, maxTokens: limits.output,
    };
  }
  return { ...shared, tool_call: true, limit: {
    context: limits.context, output: limits.output,
    ...(limits.input ? { input: limits.input } : {}),
  } };
}

async function applyCustomProvider(p, targets = ['opencode', 'pi'], opts = {}) {
  let synced = false;
  let syncError = '';
  const savedMeta = sanitizeModelMeta(p.modelMeta);
  const mergedMeta = { ...savedMeta };
  let kind = p.kind;
  let router = p.router;
  if (opts.sync !== false) {
    try {
      const live = await fetchProviderModels(p.baseUrl, p.apiKey, opts.timeoutMs || 5000);
      synced = true;
      kind = live.kind || kind;
      if (live.router !== undefined) router = live.router;
      for (const m of p.models) {
        if (live.modelMeta[m]) {
          mergedMeta[m] = live.modelMeta[m];
        } else if (live.models.includes(m)) {
          delete mergedMeta[m];
        }
      }
    } catch (e) {
      syncError = e.message;
    }
  }
  const cleanMeta = Object.create(null);
  for (const m of p.models) {
    if (mergedMeta[m] && Object.keys(mergedMeta[m]).length) cleanMeta[m] = mergedMeta[m];
  }
  const updatedProvider = {
    ...p,
    ...(kind ? { kind } : {}),
    ...(router !== undefined ? { router } : {}),
    ...(Object.keys(cleanMeta).length ? { modelMeta: cleanMeta } : {}),
  };
  if (!Object.keys(cleanMeta).length) delete updatedProvider.modelMeta;
  if (synced) {
    const list = customProviders();
    const next = list.map((x) => (x.id === p.id && x.baseUrl === p.baseUrl && x.apiKey === p.apiKey
      ? { ...x, ...(kind ? { kind } : {}), ...(router !== undefined ? { router } : {}), modelMeta: cleanMeta } : x));
    saveSettings({ customProviders: next });
  }

  const resolved = p.models.map((id) => ({
    id, meta: cleanMeta[id], context: bestContext(updatedProvider, id),
  }));

  if (targets.includes('opencode')) {
    const cfg = readJson(OPENCODE_FILE, {});
    cfg.$schema ||= 'https://opencode.ai/config.json';
    cfg.provider ||= {};
    cfg.provider[p.id] = {
      npm: '@ai-sdk/openai-compatible',
      name: p.name,
      options: { baseURL: p.baseUrl, ...(p.apiKey ? { apiKey: p.apiKey } : {}) },
      models: Object.fromEntries(resolved.map(({ id, context, meta }) => [id, customModelConfig('opencode', id, context, meta)])),
    };
    writeJson(OPENCODE_FILE, cfg);
  }
  if (targets.includes('pi')) {
    const cfg = readJson(PI_MODELS_FILE, {});
    cfg.$schema ||= 'https://pi.dev/schemas/models.schema.json';
    cfg.providers ||= {};
    cfg.providers[p.id] = {
      baseUrl: p.baseUrl,
      api: 'openai-completions',
      apiKey: p.apiKey || p.id,
      models: resolved.map(({ id, context, meta }) => customModelConfig('pi', id, context, meta)),
    };
    writeJson(PI_MODELS_FILE, cfg);
    syncPiCompaction(p.id, resolved);
  }
  return { applied: applied(), synced, ...(syncError ? { syncError } : {}), provider: updatedProvider };
}

const observations = new Map();
const verifying = new Map();
const observationKey = (p, model) => JSON.stringify([p.id, p.baseUrl, p.apiKey || '', model]);

function rememberObservation(key, runtime) {
  const previous = observations.get(key);
  runtime.lastVerifiedContext = previous?.effectiveContext || previous?.lastVerifiedContext;
  observations.delete(key);
  if (observations.size >= 256) observations.delete(observations.keys().next().value);
  observations.set(key, runtime);
  return runtime;
}

function configuredContext(provider, model) {
  const pi = readJson(PI_MODELS_FILE, {}).providers?.[provider]?.models?.find((entry) => entry.id === model);
  const oc = readJson(OPENCODE_FILE, {}).provider?.[provider]?.models?.[model]?.limit;
  return {
    pi: pi ? { context: pi.contextWindow, output: pi.maxTokens } : null,
    opencode: oc || null,
  };
}

function contextFor(p, model) {
  const runtime = observations.get(observationKey(p, model));
  const provider = runtime?.modelMeta ? { ...p, modelMeta: { ...p.modelMeta, [model]: runtime.modelMeta[model] } } : p;
  return resolveContext(provider, model, runtime);
}

// Like contextFor, but falls back to the last saved check (up to CHECK_MAX_AGE) instead of an estimate.
// For saved configs and the check screen only: launches always re-verify.
function bestContext(p, model) {
  const ctx = contextFor(p, model);
  if (ctx.verification === 'verified') return ctx;
  const last = lastCheck(`${p.id}/${model}`, p.baseUrl);
  if (!last) return ctx;
  return resolveContext({ ...p, kind: last.kind || p.kind }, model, { ...last, model }, Date.now(), CHECK_MAX_AGE);
}

// The context a model would get right now, without loading it. source says where the server value came from:
// 'loaded' (Ollama has it in memory: /api/ps), 'live' (checked in the last few minutes), 'last-check' (saved check),
// or 'none' (nothing verified: the context is an estimate).
async function peekModelContext(model, { info, running } = {}) {
  const ep = resolveModelEndpoint(model);
  if (!ep) return null;
  if (ep.isCustom) {
    const p = customProviders().find((x) => x.id === ep.providerId);
    const live = contextFor(p, ep.modelId);
    if (live.verification === 'verified') return { endpoint: ep, context: live, source: 'live' };
    // llama.cpp (and llama-swap) answer /props?autoload=false only for a model already in memory, without loading
    // or swapping anything, so a running model is verified for free.
    if (p.kind === 'llamacpp') {
      const runtime = await verifyContext(p, ep.modelId, { autoload: false, timeoutMs: 2500 }).catch(() => null);
      if (runtime?.effectiveContext) {
        runtime.kind ||= 'llamacpp';
        runtime.router = p.router;
        persistCheck(`${p.id}/${ep.modelId}`, p.baseUrl, runtime);
        rememberObservation(observationKey(p, ep.modelId), runtime);
        return { endpoint: ep, context: contextFor(p, ep.modelId), source: 'loaded' };
      }
    }
    const ctx = bestContext(p, ep.modelId);
    return { endpoint: ep, context: ctx, source: ctx.verification === 'verified' ? 'last-check' : 'none' };
  }
  if (info === undefined) info = await describeModel(ep.modelId, ep.ollamaBase).catch(() => null);
  if (running === undefined) running = await ollamaFetch('/api/ps', {}, ep.ollamaBase).then((r) => r.json()).catch(() => null);
  const key = `${PROVIDER_ID}/${ep.modelId}`;
  const prov = ollamaContextProvider(ep.baseUrl, ep.modelId, info);
  const loaded = tokenCount(findLoadedModel(running, ep.modelId)?.context_length);
  let obs = null, source = 'none', maxAge;
  if (loaded) {
    obs = { model: ep.modelId, baseUrl: ep.baseUrl, effectiveContext: loaded, checkedAt: Date.now() };
    source = 'loaded';
    persistCheck(key, ep.baseUrl, obs);
  } else {
    const mem = observations.get(observationKey({ id: PROVIDER_ID, baseUrl: ep.baseUrl }, ep.modelId));
    const last = lastCheck(key, ep.baseUrl);
    if (mem?.effectiveContext && Date.now() - mem.checkedAt < CACHE_TTL) { obs = mem; source = 'live'; }
    else if (last) { obs = { ...last, model: ep.modelId }; source = 'last-check'; maxAge = CHECK_MAX_AGE; }
  }
  return { endpoint: ep, context: resolveContext(prov, ep.modelId, obs, Date.now(), maxAge), source, info };
}

// Per-model limits set on the check screen. contextWindow can only lower the window: a verified server context
// always caps it. Pass nulls to go back to following the server.
function setContextOverride(model, { contextWindow, maxOutputTokens } = {}) {
  const ep = resolveModelEndpoint(model);
  if (!ep) throw notFound('model not found');
  const limits = { contextWindow: parsePositiveCtx(contextWindow), maxOutputTokens: tokenCount(maxOutputTokens) };
  const keep = limits.contextWindow || limits.maxOutputTokens;
  const merge = (prev = {}) => {
    const next = { ...prev };
    delete next[ep.modelId];
    if (keep) next[ep.modelId] = { ...(prev[ep.modelId]?.overheadTokens ? { overheadTokens: prev[ep.modelId].overheadTokens } : {}), ...limits };
    return next;
  };
  if (ep.isCustom) {
    saveSettings({ customProviders: customProviders().map((p) => (p.id === ep.providerId ? { ...p, contextOverrides: merge(p.contextOverrides) } : p)) });
  } else {
    const s = settings();
    saveSettings({ ollama: { ...(s.ollama || {}), contextOverrides: merge(s.ollama?.contextOverrides) } });
  }
}

async function readProviderContext(provider, model) {
  // router undefined = never detected (providers saved before llama-swap detection): read /v1/models once.
  if (provider.kind !== 'llamacpp' || provider.router === undefined) {
    try {
      const live = await fetchProviderModels(provider.baseUrl, provider.apiKey, 3000);
      provider.kind = live.kind || provider.kind;
      if (live.router !== undefined) provider.router = live.router;
      if (live.models.includes(model)) provider.modelMeta = { ...provider.modelMeta, [model]: live.modelMeta[model] || {} };
    } catch { /* /props can still identify the runtime. */ }
  }
  const knownLlama = provider.kind === 'llamacpp';
  let runtime = await verifyContext(provider, model, knownLlama ? {} : { autoload: false, timeoutMs: 3000 });
  if (!knownLlama && runtime.kind === 'llamacpp' && !runtime.effectiveContext) {
    runtime = await verifyContext(provider, model);
  }
  return { runtime, kind: provider.kind, router: provider.router };
}

// Saves server type details found while verifying, so later reads skip the detection.
function rememberProviderType(id, kind, router) {
  const list = customProviders();
  const p = list.find((x) => x.id === id);
  if (!p || ((!kind || p.kind === kind) && (router === undefined || p.router === router))) return;
  saveSettings({ customProviders: list.map((x) => (x.id === id ? { ...x, ...(kind ? { kind } : {}), ...(router !== undefined ? { router } : {}) } : x)) });
}

async function prepareModelEndpoint(model, agent, { dir } = {}) {
  const endpoint = resolveModelEndpoint(model);
  if (!endpoint) return null;
  if (endpoint.isCustom) {
    const provider = customProviders().find((p) => p.id === endpoint.providerId);
    const key = observationKey(provider, endpoint.modelId);
    const previous = observations.get(key);
    if (!verifying.has(key)) {
      const probe = { ...provider, kind: previous?.kind || provider.kind };
      const pending = readProviderContext(probe, endpoint.modelId)
        .then(({ runtime, kind, router }) => {
          runtime.kind ||= kind;
          runtime.router = router;
          runtime.modelMeta = probe.modelMeta;
          rememberProviderType(provider.id, runtime.kind, router);
          persistCheck(`${provider.id}/${endpoint.modelId}`, provider.baseUrl, runtime);
          return rememberObservation(key, runtime);
        }).finally(() => verifying.delete(key));
      verifying.set(key, pending);
    }
    const runtime = await verifying.get(key);
    const saved = customProviders().find((p) => p.id === endpoint.providerId);
    if (!saved || key !== observationKey(saved, endpoint.modelId)) {
      throw new Error('Provider changed during context verification. Retry the selection.');
    }
    const resolved = { ...saved, kind: runtime.kind || saved.kind, router: runtime.router !== undefined ? runtime.router : saved.router, modelMeta: runtime.modelMeta };
    endpoint.context = resolveContext(resolved, endpoint.modelId, runtime);
    endpoint.contextWindow = endpoint.context.cliContext;
    endpoint.vision = !!resolved.modelMeta?.[endpoint.modelId]?.vision;
    endpoint.reasoning = !!resolved.modelMeta?.[endpoint.modelId]?.reasoning;
  } else {
    const readRunning = () => ollamaFetch('/api/ps', {}, endpoint.ollamaBase).then((res) => res.json());
    const findLoaded = (running) => findLoadedModel(running, endpoint.modelId);
    let loadedByHub = false;
    const [info, running] = await Promise.all([
      describeModel(endpoint.modelId, endpoint.ollamaBase).catch(() => null),
      readRunning().catch(() => null),
    ]);
    let loaded = findLoaded(running);
    let error = 'Ollama has no live context metadata for this model.';
    // An empty generate request loads the selected local model without
    // running inference, so /api/ps can report its effective context.
    if (running && !loaded && info && !info.cloud && !info.caps.includes('embedding') && !/[-:]cloud$/.test(endpoint.modelId)) {
      try {
        const response = await ollamaFetch('/api/generate', {
          method: 'POST', timeout: 30000, body: JSON.stringify({ model: endpoint.modelId, prompt: '', stream: false }),
        }, endpoint.ollamaBase);
        await response.json();
        loaded = findLoaded(await readRunning());
        loadedByHub = !!loaded;
      } catch (err) {
        error += ` ${err.message}`;
      }
    }
    const effectiveContext = tokenCount(loaded?.context_length);
    const runtime = rememberObservation(observationKey({ id: PROVIDER_ID, baseUrl: endpoint.baseUrl }, endpoint.modelId), {
      model: endpoint.modelId, baseUrl: endpoint.baseUrl, effectiveContext, checkedAt: Date.now(),
      error: effectiveContext ? null : error,
    });
    persistCheck(`${PROVIDER_ID}/${endpoint.modelId}`, endpoint.baseUrl, runtime);
    if (loadedByHub) learnServerDefault(effectiveContext, info, endpoint.modelId);
    endpoint.context = resolveContext(ollamaContextProvider(endpoint.baseUrl, endpoint.modelId, info), endpoint.modelId, runtime);
    endpoint.contextWindow = endpoint.context.cliContext;
    endpoint.vision = info?.vision;
    endpoint.reasoning = info?.thinking;
  }
  if (agent === 'claude' && /(?:^|[./])claude-(?:\d|(?:opus|sonnet|haiku|fable)-\d)/i.test(endpoint.modelId)) {
    const warning = 'Claude Code may use its built-in context window for recognized Claude model IDs. Verify the effective window in Claude Code.';
    endpoint.context.warning = [endpoint.context.warning, warning].filter(Boolean).join(' ');
  }
  if (agent === 'cline') {
    const warning = 'Cline can use a CLI-managed output limit even when the requested limit is saved.';
    endpoint.context.warning = [endpoint.context.warning, warning].filter(Boolean).join(' ');
  }
  if (agent) endpoint.launch = { agent, ...contextLaunchSettings(agent, endpoint, dir) };
  return endpoint;
}

function piCompactionSettings(context) {
  const { reserve, keepRecent } = cliContextSettings(context).pi;
  return { reserveTokens: reserve, keepRecentTokens: keepRecent };
}

module.exports = {
  register, applied, MODEL_RE, PROVIDER_ID, CODEX_PROVIDER_ID,
  OLLAMA_CLIS, OLLAMA_CLI_KEYS, UNSUPPORTED_OLLAMA_CLIS,
  ollamaUrl, resolveModelEndpoint, describeModel, opencodeProvider, piProvider,
  buildCodexProviderToml, buildInteractiveCmd,
  parseNumCtx, parseCtx, parseSearch, parseTags, usage, effectiveCtx,
  extractProviderModelMeta, parseProviderModelsPayload, piCompactionForContext,
  applyCustomProvider, prepareModelEndpoint, piCompactionSettings, contextLaunchSettings, shellEnv, customModelConfig, contextWarningCommand,
  applyOllama, peekModelContext, setContextOverride, configuredContext, customProviders, listModels, ollamaFetch,
  serverCtx, settings, VARIANT_SIZES,
};

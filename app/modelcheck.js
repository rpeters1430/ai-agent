'use strict';
// Model setup check: for every Ollama and OpenAI-compatible model, compares the context the server really runs with
// what each CLI is given (at launch and in its saved config), and adds tool support and Lab results.
// Every finding can carry a fix the UI offers as a button:
//   check  load/verify the model now        sync   rewrite saved Pi/OpenCode configs with the verified values
//   raise  give the server a bigger context  test   run the CLI Compatibility Lab
const ollama = require('./ollama');
const modeltest = require('./modeltest');
const { cliContextSettings } = require('./context');
const { notFound } = require('./errors');

// Coding CLIs send 6k–10k+ tokens of system prompt and tool schemas before the first user message.
const MIN_AGENT_CTX = 16384;
const RANK = { ok: 0, info: 0, unknown: 1, warn: 2, bad: 3 };
const worst = (levels) => levels.reduce((a, b) => (RANK[b] > RANK[a] ? b : a), 'ok');
const k = (n) => (n >= 1024 ? `${Math.round(n / 1024)}k` : String(n));
const SAVED_CONFIG_CLIS = ['pi', 'opencode']; // the only CLIs whose saved config holds a context size

function judgeCli(agent, ctx, caps, saved, test) {
  const expected = cliContextSettings(ctx)[agent];
  const label = ollama.OLLAMA_CLIS[agent].label;
  const notes = [];
  const add = (level, text, fix) => notes.push({ level, text, ...(fix ? { fix } : {}) });
  if (caps.tools === false) add('bad', 'The model has no tool calling, which coding agents need.');
  let savedMatch = null;
  if (saved) {
    const diffs = [];
    if (saved.context !== expected.context) diffs.push(`window ${saved.context ?? 'not set'} instead of ${expected.context}`);
    if (expected.output && saved.output !== expected.output) diffs.push(`output ${saved.output ?? 'not set'} instead of ${expected.output}`);
    if (agent === 'opencode' && expected.input && saved.input !== expected.input) diffs.push(`input ${saved.input ?? 'not set'} instead of ${expected.input}`);
    savedMatch = !diffs.length;
    if (diffs.length) {
      add('warn', `Saved ${label} settings have ${diffs.join(', ')}. Sessions started from Agent Hub still get the right values, but ${label} started on its own uses the saved settings.`, 'sync');
    }
  }
  let testSummary = null;
  if (test) {
    const testedAt = test.context?.cliContext || null;
    testSummary = {
      verdict: test.verdict, text: test.text, mode: test.mode || 'coding', at: test.at, secs: test.secs,
      maxPromptTokens: test.maxPromptTokens || 0, testedContext: testedAt,
    };
    if (test.verdict === 'partial') add('warn', `Lab: ${test.text}`, 'test');
    else if (test.verdict !== 'pass') add('bad', `Lab: ${test.text}`, 'test');
    if (testedAt && testedAt !== ctx.cliContext) {
      add('warn', `Tested with a ${k(testedAt)} window, but it gets ${k(ctx.cliContext)} now. Re-test to confirm.`, 'test');
    }
    if (test.maxPromptTokens && test.maxPromptTokens > ctx.compactAt) {
      add('warn', `The Lab run's largest prompt (${k(test.maxPromptTokens)}) went past the point where the CLI summarizes older messages (${k(ctx.compactAt)}), so real sessions will summarize often. A bigger context helps.`, 'raise');
    }
  } else {
    add('unknown', 'Not tested in the Lab yet.', 'test');
  }
  return { expected, saved, savedMatch, test: testSummary, status: worst(notes.map((n) => n.level)), notes };
}

function modelIssues(ctx, caps, source, kind) {
  const issues = [];
  const add = (level, text, fix) => issues.push({ level, text, ...(fix ? { fix } : {}) });
  if (ctx.verification === 'advertised' && kind === 'llamaswap' && !ctx.overrideContext) {
    // llama-swap's listing value is the per-request window it read from llama-server's /props when the model last
    // loaded, so it is trustworthy; a live check only matters after the llama-swap config changed.
    add('info', `llama-swap reports ${k(ctx.cliContext)} tokens per request, read when it last loaded this model. Check now reads it live (llama-swap loads the model, which can unload another).`, 'check');
  } else if (ctx.verification !== 'verified' && kind === 'openai' && (ctx.verification === 'advertised' || ctx.overrideContext)) {
    // Generic OpenAI-compatible servers (OpenRouter, vLLM, LM Studio) have no endpoint that reports the live context.
    add('info', `This server can't report its live context, so Agent Hub uses ${k(ctx.cliContext)} (${ctx.overrideContext ? 'your limit' : 'what the server advertises'}).`);
  } else if (ctx.verification !== 'verified') {
    const basis = ctx.overrideContext ? 'your limit' : ctx.verification === 'advertised' ? 'what the server advertises' : 'a fallback estimate';
    add('warn', `The server's real context for this model isn't verified yet, so Agent Hub assumes ${k(ctx.cliContext)} (${basis}).${ctx.error ? ` Last check: ${ctx.error}` : ''}`, 'check');
  } else if (source === 'last-check') {
    add('info', `Using the last check from ${new Date(ctx.checkedAt).toLocaleString()}. Check again if you changed the server.`, 'check');
  }
  if (caps.tools === false) add('bad', 'This model has no tool calling. Coding agents need it to read and edit files.');
  if (ctx.cliContext < MIN_AGENT_CTX) {
    add('warn', `Only ${k(ctx.cliContext)} tokens. Coding CLIs use 6k–10k+ for their system prompt and tools, so tool calls fail or the CLI has to summarize the conversation constantly. Give the server at least 32k.`, 'raise');
  }
  if (ctx.effectiveContext && ctx.overrideContext && ctx.overrideContext > ctx.effectiveContext) {
    add('info', `Your ${k(ctx.overrideContext)} limit is above what the server runs (${k(ctx.effectiveContext)}), so CLIs get ${k(ctx.effectiveContext)}.`);
  }
  if (ctx.effectiveContext && ctx.overrideContext && ctx.overrideContext < ctx.effectiveContext) {
    add('info', `You limited CLIs to ${k(ctx.overrideContext)} of the server's ${k(ctx.effectiveContext)}.`);
  }
  if (ctx.effectiveContext && ctx.trainingContext && ctx.effectiveContext > ctx.trainingContext) {
    add('warn', `The server runs ${k(ctx.effectiveContext)}, more than the model was trained for (${k(ctx.trainingContext)}). Answers may get worse near the end of the window.`);
  }
  if ((kind === 'llamacpp' || kind === 'llamaswap') && ctx.parallelSlots > 1) {
    add('info', `llama.cpp splits its context across ${ctx.parallelSlots} parallel slots; each request gets ${k(ctx.effectiveContext || ctx.cliContext)}.`);
  }
  return issues;
}

function savedConfigs(providerId, modelId) {
  try { return ollama.configuredContext(providerId, modelId); } catch { return { pi: null, opencode: null }; }
}

function buildReport({ key, modelId, providerId, providerName, kind, peek, caps, configuredIn, raiseSizes, results, override }) {
  const ctx = peek.context;
  const saved = savedConfigs(providerId, modelId);
  const clis = Object.fromEntries(ollama.OLLAMA_CLI_KEYS.map((agent) => [
    agent, judgeCli(agent, ctx, caps, SAVED_CONFIG_CLIS.includes(agent) ? saved[agent] : null, results?.[agent]),
  ]));
  const issues = modelIssues(ctx, caps, peek.source, kind);
  const counts = { ok: 0, warn: 0, bad: 0, unknown: 0 };
  for (const c of Object.values(clis)) counts[c.status]++;
  return {
    needsCheck: issues.some((i) => i.fix === 'check' && i.level === 'warn'),
    key, model: modelId, providerId, providerName, kind, source: peek.source, context: ctx, caps, configuredIn,
    raiseSizes, clis, issues, counts, status: worst(issues.map((i) => i.level)),
    override: { contextWindow: override?.contextWindow || null, maxOutputTokens: override?.maxOutputTokens || null },
  };
}

function ollamaRaiseSizes(ctx, info) {
  if (info?.cloud) return [];
  return ollama.VARIANT_SIZES.filter((s) => s > (ctx.effectiveContext || ctx.cliContext) && (!info?.ctxMax || s <= info.ctxMax));
}

const isEmbeddingOnly = (m) => m.caps?.includes('embedding') && !m.caps.includes('completion');

function ollamaReport(m, peek, applied, results) {
  return buildReport({
    key: m.name, modelId: m.name, providerId: ollama.PROVIDER_ID, providerName: 'Ollama', kind: 'ollama', peek,
    caps: { tools: m.tools ?? null, vision: !!m.vision, thinking: !!m.thinking, params: m.params || null, size: m.size || null, cloud: !!m.cloud, trainingContext: m.ctxMax || null, numCtx: m.numCtx || null },
    configuredIn: ollama.OLLAMA_CLI_KEYS.filter((a) => (applied[a] || []).includes(m.name)),
    raiseSizes: ollamaRaiseSizes(peek.context, m),
    results: results[m.name],
    override: ollama.settings().ollama?.contextOverrides?.[m.name],
  });
}

function customReport(p, modelId, peek, applied, results) {
  const key = `${p.id}/${modelId}`;
  const meta = p.modelMeta?.[modelId] || {};
  return buildReport({
    key, modelId, providerId: p.id, providerName: p.name || p.id, peek,
    kind: p.router === 'llamaswap' ? 'llamaswap' : peek.context.parallelSlots || p.kind === 'llamacpp' ? 'llamacpp' : 'openai',
    caps: { tools: null, vision: !!meta.vision, thinking: !!meta.reasoning, trainingContext: meta.trainingContext || null },
    configuredIn: ollama.OLLAMA_CLI_KEYS.filter((a) => (applied.custom?.[a] || []).includes(key)),
    raiseSizes: [],
    results: results[key],
    override: p.contextOverrides?.[modelId],
  });
}

async function allReports() {
  const results = modeltest.getResults();
  const applied = ollama.applied();
  const models = [];
  const url = ollama.ollamaUrl();
  const server = {
    url, connected: false, serverCtx: ollama.serverCtx(), serverCtxSource: ollama.settings().ollama?.serverCtxSource || null,
  };
  if (url) {
    try {
      const [list, running] = await Promise.all([
        ollama.listModels(),
        ollama.ollamaFetch('/api/ps').then((r) => r.json()).catch(() => null),
      ]);
      server.connected = true;
      for (const m of list) {
        if (isEmbeddingOnly(m) || m.error) continue;
        const peek = await ollama.peekModelContext(m.name, { info: m, running });
        if (peek) models.push(ollamaReport(m, peek, applied, results));
      }
    } catch (e) { server.error = e.message; }
  }
  // Re-read each server's /v1/models (load-free): picks up contexts llama-swap discovered since, and the server type.
  for (const p of ollama.customProviders()) await ollama.applyCustomProvider(p, [], { timeoutMs: 3000 }).catch(() => {});
  for (const p of ollama.customProviders()) {
    for (const modelId of p.models) {
      const peek = await ollama.peekModelContext(`${p.id}/${modelId}`).catch(() => null);
      if (peek) models.push(customReport(p, modelId, peek, applied, results));
    }
  }
  return { models, server };
}

async function reportFor(model) {
  const ep = ollama.resolveModelEndpoint(model);
  if (!ep) throw notFound('model not found');
  const results = modeltest.getResults();
  const applied = ollama.applied();
  if (ep.isCustom) {
    const p = ollama.customProviders().find((x) => x.id === ep.providerId);
    if (!p?.models.includes(ep.modelId)) throw notFound('model not found');
    return customReport(p, ep.modelId, await ollama.peekModelContext(model), applied, results);
  }
  const m = (await ollama.listModels()).find((x) => x.name === ep.modelId);
  if (!m) throw notFound('model not found on the Ollama server');
  return ollamaReport(m, await ollama.peekModelContext(m.name, { info: m }), applied, results);
}

// Rewrites the saved Pi/OpenCode entries that hold this model, with verified contexts.
async function syncSaved(model) {
  const ep = ollama.resolveModelEndpoint(model);
  if (!ep) throw notFound('model not found');
  const a = ollama.applied();
  if (ep.isCustom) {
    const p = ollama.customProviders().find((x) => x.id === ep.providerId);
    if (!p) throw notFound('provider not found');
    const targets = SAVED_CONFIG_CLIS.filter((t) => (a.custom?.[t] || []).some((x) => x.startsWith(`${p.id}/`)));
    if (targets.length) await ollama.applyCustomProvider(p, targets);
    return targets;
  }
  const targets = SAVED_CONFIG_CLIS.filter((t) => (a[t] || []).includes(ep.modelId));
  for (const t of targets) await ollama.applyOllama(a[t], [t]); // the default model stays as it is
  return targets;
}

function register(app, wrap) {
  app.get('/api/models/check', wrap(async (req, res) => {
    const { models, server } = await allReports();
    res.json({ models, ollama: server, clis: ollama.OLLAMA_CLIS, lab: modeltest.getQueueState(), minAgentContext: MIN_AGENT_CTX });
  }));

  const modelParam = (req) => {
    const model = String(req.body?.model || '');
    if (!ollama.MODEL_RE.test(model)) throw new Error('invalid model');
    return model;
  };

  // Verify now: loads the model if needed and reads the context the server really allocates.
  app.post('/api/models/check', wrap(async (req, res) => {
    const model = modelParam(req);
    const ep = await ollama.prepareModelEndpoint(model);
    if (!ep) throw notFound('model not found');
    res.json({ report: await reportFor(model) });
  }));

  // Set or clear a per-model limit, then bring the saved configs in line with it.
  app.post('/api/models/context', wrap(async (req, res) => {
    const model = modelParam(req);
    const { contextWindow = null, maxOutputTokens = null } = req.body || {};
    for (const [name, v] of [['context', contextWindow], ['output', maxOutputTokens]]) {
      if (v !== null && v !== '' && !(Number.isInteger(Number(v)) && Number(v) >= 1024 && Number(v) <= 2097152)) {
        throw new Error(`${name} must be a whole number of tokens between 1024 and 2097152`);
      }
    }
    ollama.setContextOverride(model, { contextWindow, maxOutputTokens });
    const synced = await syncSaved(model);
    res.json({ report: await reportFor(model), synced });
  }));

  app.post('/api/models/sync', wrap(async (req, res) => {
    const model = modelParam(req);
    const synced = await syncSaved(model);
    res.json({ report: await reportFor(model), synced });
  }));
}

module.exports = { register, judgeCli, modelIssues, buildReport, allReports, reportFor, syncSaved, MIN_AGENT_CTX };

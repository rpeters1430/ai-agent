'use strict';
// Context & compatibility check: saved CLI configs get the context the server really runs, the server default is
// detected, overrides sync into saved configs, and the report flags mismatches with the right fixes.
// HOME is set before the modules load, because they read it at load time.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-modelcheck-'));
process.env.HOME = HOME;
delete process.env.PI_CODING_AGENT_DIR;
delete process.env.OLLAMA_URL;
const ollama = require('../ollama');
const modelcheck = require('../modelcheck');
const { resolveContext } = require('../context');

test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const verified = (n) => resolveContext({ baseUrl: 'u', contextWindow: 8192 }, 'm', { model: 'm', baseUrl: 'u', effectiveContext: n, checkedAt: Date.now() });

test('judgeCli flags a saved-config mismatch, a Lab test at another context, and prompts past the compaction point', () => {
  const ctx = verified(32768); // reply 8192 + overhead 4096 reserved, so it compacts at 20480
  assert.equal(ctx.compactAt, 20480);
  const c = modelcheck.judgeCli('pi', ctx, { tools: true }, { context: 8192, output: 4096 },
    { verdict: 'pass', text: 'ok', context: { cliContext: 8192 }, maxPromptTokens: 30000, at: 1, secs: 5 });
  assert.equal(c.savedMatch, false);
  assert.equal(c.status, 'warn');
  assert.deepEqual(c.notes.map((n) => n.fix), ['sync', 'test', 'raise']);

  const good = modelcheck.judgeCli('pi', ctx, { tools: true }, { context: 32768, output: 8192 },
    { verdict: 'pass', text: 'ok', context: { cliContext: 32768 }, maxPromptTokens: 9000, at: 1, secs: 5 });
  assert.equal(good.savedMatch, true);
  assert.equal(good.status, 'ok');
  assert.equal(modelcheck.judgeCli('codex', ctx, { tools: true }, null, undefined).status, 'unknown');
  assert.equal(modelcheck.judgeCli('codex', ctx, { tools: false }, null, undefined).status, 'bad');
  assert.equal(modelcheck.judgeCli('qwen', ctx, { tools: true }, null, { verdict: 'loop', text: 'looped' }).status, 'bad');
});

test('modelIssues asks to verify an estimate and to raise a context too small for coding CLIs', () => {
  const estimate = resolveContext({ baseUrl: 'u', contextWindow: 8192 }, 'm');
  assert.deepEqual(modelcheck.modelIssues(estimate, { tools: true }, 'none', 'ollama').map((i) => i.fix), ['check', 'raise']);
  assert.deepEqual(modelcheck.modelIssues(verified(65536), { tools: true }, 'live', 'ollama'), []);
  assert.equal(modelcheck.modelIssues(verified(65536), { tools: false }, 'live', 'ollama')[0].level, 'bad');
  // A generic OpenAI-compatible server can't be verified; its advertised context is an info note, not a "check" fix.
  const advertised = resolveContext({ baseUrl: 'u', contextWindow: 8192, modelMeta: { m: { contextWindow: 65536 } } }, 'm');
  assert.equal(advertised.verification, 'advertised');
  assert.deepEqual(modelcheck.modelIssues(advertised, { tools: null }, 'none', 'openai').map((i) => i.level), ['info']);
});

test('llama-swap: detected from /v1/models, per-request context trusted, loaded models verified for free, Check loads', async (t) => {
  // Like llama-swap in front of llama-server. 'coder' was loaded before: llama-swap discovered its per-request window
  // (32768, from /props) while meta.n_ctx is the total over 4 parallel slots. 'big' was never loaded.
  const props = { coder: { total_slots: 4, default_generation_settings: { n_ctx: 32768 } }, big: { total_slots: 1, default_generation_settings: { n_ctx: 65536 } } };
  const loaded = new Set();
  const propsRequests = [];
  const listing = { data: [
    { id: 'coder', object: 'model', owned_by: 'llama-swap', context_length: 32768, context_window: 32768, meta: { llamaswap: { context_window: 999999 }, n_ctx: 131072 } },
    { id: 'big', object: 'model', owned_by: 'llama-swap', meta: { llamaswap: {} } },
  ] };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/v1/models') return res.end(JSON.stringify(listing));
    if (url.pathname === '/props') {
      const model = url.searchParams.get('model'), autoload = url.searchParams.get('autoload');
      propsRequests.push(`${model}:${autoload}`);
      if (!loaded.has(model) && autoload === 'false') return res.writeHead(409).end('{"error":"model not loaded"}');
      loaded.add(model);
      return res.end(JSON.stringify(props[model]));
    }
    res.writeHead(404).end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());

  const parsed = ollama.parseProviderModelsPayload(listing);
  assert.equal(parsed.kind, 'llamacpp');
  assert.equal(parsed.router, 'llamaswap');
  assert.equal(parsed.modelMeta.coder.contextWindow, 32768, 'per-request window, not the 4-slot total or the config label');
  assert.equal(parsed.modelMeta.big, undefined);

  // Saved before llama-swap detection existed, as a generic OpenAI-compatible server.
  const SETTINGS = path.join(HOME, '.agent-hub', 'settings.json');
  fs.mkdirSync(path.dirname(SETTINGS), { recursive: true });
  fs.writeFileSync(SETTINGS, JSON.stringify({ customProviders: [{
    id: 'swap', name: 'llama-swap', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: '', contextWindow: 8192, models: ['coder', 'big'], kind: 'openai',
  }] }));

  const { models } = await modelcheck.allReports();
  const saved = JSON.parse(fs.readFileSync(SETTINGS, 'utf8')).customProviders[0];
  assert.equal(saved.kind, 'llamacpp');
  assert.equal(saved.router, 'llamaswap');
  const coder = models.find((m) => m.key === 'swap/coder'), big = models.find((m) => m.key === 'swap/big');
  assert.equal(coder.kind, 'llamaswap');
  assert.equal(coder.context.cliContext, 32768);
  assert.equal(coder.needsCheck, false);
  assert.ok(!coder.issues.some((i) => i.level === 'warn'));
  assert.equal(big.needsCheck, true);
  assert.equal(big.context.cliContext, 8192);
  assert.ok(!propsRequests.some((r) => !r.endsWith(':false')), 'opening the report never makes llama-swap load a model');

  // Check now on the unloaded model: llama-swap loads it and the real window is used.
  await ollama.prepareModelEndpoint('swap/big');
  let r = await modelcheck.reportFor('swap/big');
  assert.equal(r.context.verification, 'verified');
  assert.equal(r.context.cliContext, 65536);
  assert.deepEqual(propsRequests.filter((x) => !x.endsWith(':false')), ['big:true']);

  // Once llama-swap has a model in memory, the report verifies it without loading anything.
  loaded.add('coder');
  r = await modelcheck.reportFor('swap/coder');
  assert.equal(r.source, 'loaded');
  assert.equal(r.context.effectiveContext, 32768);
  assert.equal(r.context.parallelSlots, 4);
  assert.ok(r.issues.some((i) => /4 parallel slots/.test(i.text)));
  assert.deepEqual(propsRequests.filter((x) => !x.endsWith(':false')), ['big:true']);
});

test('Apply saves the context Ollama really runs, detects the server default, and overrides sync into saved configs', async (t) => {
  let loaded = 0; // what /api/ps reports for the model (0 = not in memory)
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    requests.push(url.pathname);
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'coder:7b', size: 1 }] }));
    if (url.pathname === '/api/show') {
      // No num_ctx, so Ollama uses its server default (OLLAMA_CONTEXT_LENGTH), which only shows once loaded.
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'llama.context_length': 131072 }, parameters: 'temperature 0.2', details: { parameter_size: '7B' } }));
    }
    if (url.pathname === '/api/ps') return res.end(JSON.stringify({ models: loaded ? [{ name: 'coder:7b', context_length: loaded }] : [] }));
    if (url.pathname === '/api/generate') { req.resume(); req.on('end', () => { loaded = 65536; res.end('{"done":true}'); }); return; }
    res.writeHead(404).end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  fs.mkdirSync(path.join(HOME, '.agent-hub'), { recursive: true });
  const SETTINGS = path.join(HOME, '.agent-hub', 'settings.json');
  fs.writeFileSync(SETTINGS, JSON.stringify({ ollama: { url: `http://127.0.0.1:${server.address().port}` } }));
  const OC = path.join(HOME, '.config', 'opencode', 'opencode.json');
  const PI = path.join(HOME, '.pi', 'agent', 'models.json');
  const ocLimit = () => JSON.parse(fs.readFileSync(OC, 'utf8')).provider.ollama.models['coder:7b'].limit;
  const piModel = () => JSON.parse(fs.readFileSync(PI, 'utf8')).providers.ollama.models.find((m) => m.id === 'coder:7b');

  // Nothing verified yet: the report shows the 8192 fallback and asks for a check. Reporting never loads a model.
  let { models } = await modelcheck.allReports();
  assert.equal(models.length, 1);
  assert.equal(models[0].source, 'none');
  assert.equal(models[0].context.cliContext, 8192);
  assert.ok(models[0].issues.some((i) => i.fix === 'check'));
  assert.ok(!requests.includes('/api/generate'));

  // Apply loads the unverified model once and writes the real 64k window, not the 8k guess.
  await ollama.applyOllama(['coder:7b'], ['opencode', 'pi']);
  assert.equal(requests.filter((p) => p === '/api/generate').length, 1);
  assert.equal(ocLimit().context, 65536);
  assert.equal(piModel().contextWindow, 65536);
  const s = JSON.parse(fs.readFileSync(SETTINGS, 'utf8')).ollama;
  assert.equal(s.serverCtx, 65536);
  assert.equal(s.serverCtxSource.kind, 'detected');
  const checks = JSON.parse(fs.readFileSync(path.join(HOME, '.agent-hub', 'context-checks.json'), 'utf8'));
  assert.equal(checks['ollama/coder:7b'].effectiveContext, 65536);

  // Unloaded again: the report still knows the verified value, and the saved configs match it.
  loaded = 0;
  let r = await modelcheck.reportFor('coder:7b');
  assert.equal(r.context.verification, 'verified');
  assert.equal(r.context.effectiveContext, 65536);
  assert.equal(r.clis.pi.savedMatch, true);
  assert.equal(r.clis.opencode.savedMatch, true);
  assert.deepEqual(r.configuredIn, ['pi', 'opencode']);

  // A limit below the server context is applied to the saved configs too, without loading the model again.
  ollama.setContextOverride('coder:7b', { contextWindow: 32768 });
  assert.deepEqual((await modelcheck.syncSaved('coder:7b')).sort(), ['opencode', 'pi']);
  assert.equal(ocLimit().context, 32768);
  assert.equal(piModel().contextWindow, 32768);
  r = await modelcheck.reportFor('coder:7b');
  assert.equal(r.context.cliContext, 32768);
  assert.equal(r.override.contextWindow, 32768);
  assert.equal(requests.filter((p) => p === '/api/generate').length, 1);

  // A hand-edited saved config is reported as a mismatch with a sync fix, and sync repairs it.
  const pi = JSON.parse(fs.readFileSync(PI, 'utf8'));
  pi.providers.ollama.models[0].contextWindow = 8192;
  fs.writeFileSync(PI, JSON.stringify(pi));
  r = await modelcheck.reportFor('coder:7b');
  assert.equal(r.clis.pi.savedMatch, false);
  assert.ok(r.clis.pi.notes.some((n) => n.fix === 'sync'));
  await modelcheck.syncSaved('coder:7b');
  assert.equal(piModel().contextWindow, 32768);

  // Clearing the limit follows the server again; a limit above the server is capped.
  ollama.setContextOverride('coder:7b', { contextWindow: 262144 });
  assert.equal((await modelcheck.reportFor('coder:7b')).context.cliContext, 65536);
  ollama.setContextOverride('coder:7b', {});
  r = await modelcheck.reportFor('coder:7b');
  assert.equal(r.context.cliContext, 65536);
  assert.equal(r.override.contextWindow, null);
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveContext, verifyContext } = require('../context');

const provider = {
  kind: 'llamacpp', baseUrl: 'http://router.test/v1', contextWindow: 32768,
  modelMeta: { a: { trainingContext: 131072, contextWindow: 65536 } },
  contextOverrides: { a: { contextWindow: 49152, maxOutputTokens: 4096 } },
};

test('selected router model uses reported per-slot context without dividing by slot count', async () => {
  const requests = [];
  const runtime = await verifyContext(provider, 'a', { request: async (url) => {
    requests.push(String(url));
    return Response.json({ total_slots: 4, default_generation_settings: { n_ctx: 32768 } });
  } });
  const ctx = resolveContext(provider, 'a', runtime);
  assert.deepEqual(requests, ['http://router.test/props?model=a&autoload=true']);
  assert.equal(ctx.effectiveContext, 32768);
  assert.equal(ctx.trainingContext, 131072);
  assert.equal(ctx.allocatedContext, null);
  assert.equal(ctx.parallelSlots, 4);
  assert.equal(ctx.cliContext, 32768);
  assert.equal(ctx.maxOutputTokens, 4096);
  assert.equal(ctx.verification, 'verified');
});

test('missing or stale runtime data and model switching have explicit status', async () => {
  const runtime = await verifyContext(provider, 'a', { request: async () => Response.json({ n_ctx_train: 131072 }) });
  assert.equal(runtime.error, 'llama.cpp /props did not report a per-slot context');
  assert.equal(resolveContext(provider, 'a', runtime).verification, 'unverified');
  assert.equal(resolveContext(provider, 'b', runtime).cliContext, 32768);
  const stale = { ...runtime, error: undefined, effectiveContext: 16384, checkedAt: 1 };
  assert.equal(resolveContext(provider, 'a', stale).verification, 'stale');
  assert.equal(resolveContext(provider, 'a', stale).effectiveContext, null);
  assert.equal(resolveContext({ ...provider, baseUrl: 'http://other.test/v1' }, 'a', stale).verification, 'unverified');
});

test('generic providers keep advertised context and use fallback for undiscovered models', () => {
  const generic = { ...provider, kind: 'openai', contextOverrides: {} };
  assert.equal(resolveContext(generic, 'a').cliContext, 65536);
  assert.equal(resolveContext(generic, 'b').cliContext, 32768);
});

test('router discovery stays load-free and launches revalidate only the selected model', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const http = require('node:http');
  const requests = [];
  let aContext = 32768;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    requests.push(url.pathname === '/props' ? url.searchParams.get('model') : url.pathname);
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/v1/models') {
      res.end(JSON.stringify({ data: [
        { id: 'a', owned_by: 'llamacpp', context_length: 131072 }, { id: 'b', owned_by: 'llamacpp' },
      ] }));
    } else if (url.pathname === '/props') {
      const nCtx = url.searchParams.get('model') === 'a' ? aContext : 16384;
      res.end(JSON.stringify(nCtx ? { total_slots: 4, default_generation_settings: { n_ctx: nCtx } } : {}));
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-context-'));
  const origHome = process.env.HOME;
  const origPiDir = process.env.PI_CODING_AGENT_DIR;
  process.env.HOME = home;
  delete process.env.PI_CODING_AGENT_DIR;
  t.after(() => {
    process.env.HOME = origHome;
    if (origPiDir !== undefined) process.env.PI_CODING_AGENT_DIR = origPiDir;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const ollama = require('../ollama');
  const { buildCliCommand } = require('../modeltest');
  const saved = { ...provider, id: 'edge', name: 'Edge', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, models: ['a', 'b'] };
  fs.mkdirSync(path.join(home, '.agent-hub'));
  fs.writeFileSync(path.join(home, '.agent-hub', 'settings.json'), JSON.stringify({ customProviders: [saved] }));

  const applied = await ollama.applyCustomProvider(saved);
  assert.deepEqual(requests, ['/v1/models']);
  assert.deepEqual(applied.provider.modelMeta.a, { trainingContext: 131072 });
  const endpoint = await ollama.prepareModelEndpoint('edge/a', 'pi');
  assert.deepEqual(requests, ['/v1/models', 'a']);
  assert.equal(endpoint.context.cliContext, 32768);
  const piModels = path.join(home, '.pi', 'agent', 'models.json');
  const configured = JSON.parse(fs.readFileSync(piModels)).providers.edge.models[0];
  assert.equal(configured.contextWindow, 32768);
  assert.equal(configured.maxTokens, 4096);

  const dir = fs.mkdtempSync(path.join(home, 'lab-'));
  const builds = Object.fromEntries(ollama.OLLAMA_CLI_KEYS.map((agent) => [
    agent, buildCliCommand(agent, 'edge/a', endpoint, {}, dir, home, 'task'),
  ]));
  assert.equal(JSON.parse(fs.readFileSync(path.join(builds.pi.env.PI_CODING_AGENT_DIR, 'models.json'))).providers.edge.models[0].maxTokens, 4096);
  assert.deepEqual(JSON.parse(fs.readFileSync(builds.opencode.env.OPENCODE_CONFIG)).provider.edge.models.a.limit, { context: 32768, output: 4096, input: 24576 });
  assert.equal(builds.claude.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '32768');
  assert.ok(builds.codex.cmd.includes('model_context_window=32768'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(builds.qwen.env.QWEN_HOME, 'settings.json'))).modelProviders.openai[0].generationConfig.contextWindowSize, 32768);
  const cline = JSON.parse(fs.readFileSync(path.join(builds.cline.env.CLINE_DIR, 'data', 'settings', 'providers.json')));
  assert.equal(cline.providers['openai-compatible'].settings.contextWindow, endpoint.context.compactAt);

  assert.equal((await ollama.prepareModelEndpoint('edge/b', null)).context.cliContext, 16384);
  aContext = 12288;
  assert.equal((await ollama.prepareModelEndpoint('edge/a', null)).context.cliContext, 12288);
  aContext = 0;
  await assert.rejects(() => ollama.prepareModelEndpoint('edge/a', 'pi'), /Could not verify llama\.cpp context/);
});

test('CLI settings distinguish the verified window from input, output and compaction budgets', () => {
  const { cliContextSettings } = require('../context');
  const p = { ...provider, contextOverrides: { a: { maxOutputTokens: 4096, overheadTokens: 2048 } } };
  const ctx = resolveContext(p, 'a', {
    model: 'a', baseUrl: p.baseUrl, effectiveContext: 32768, checkedAt: Date.now(),
  });
  const settings = cliContextSettings(ctx);
  assert.equal(ctx.overheadTokens, 2048);
  assert.equal(ctx.compactAt, 26624);
  for (const agent of ['pi', 'opencode', 'claude', 'codex', 'qwen']) {
    assert.equal(settings[agent].context, 32768);
  }
  assert.equal(settings.cline.context, null);
  assert.equal(settings.cline.input, 26624);
  assert.equal(settings.codex.output, null);
  assert.equal(settings.pi.reserve, 6144);
  assert.equal(settings.claude.compactPercent, 81);
});

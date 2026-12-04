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

test('rejects a reported context that disagrees with exposed llama.cpp slots', async () => {
  const runtime = await verifyContext(provider, 'a', { request: async (url) => url.pathname === '/props'
    ? Response.json({
        total_slots: 2, build_info: 'b9000', endpoint_slots: true,
        default_generation_settings: { n_ctx: 65536 },
      })
    : Response.json([{ id: 0, n_ctx: 32768 }, { id: 1, n_ctx: 32768 }]),
  });
  const context = resolveContext(provider, 'a', runtime);
  assert.equal(context.serverBuild, 'b9000');
  assert.equal(context.effectiveContext, null);
  assert.match(context.warning, /disagrees with the runtime slot context/);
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
  let ornithContext = 65536;
  let ollamaContext = 0;
  let ollamaLoadContext = 65536;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    requests.push(url.pathname === '/props' ? url.searchParams.get('model') : url.pathname);
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/v1/models') {
      res.end(JSON.stringify({ data: [
        { id: 'Ornith', owned_by: 'llamacpp', context_length: 131072 }, { id: 'LFM3', owned_by: 'llamacpp' },
      ] }));
    } else if (url.pathname === '/props') {
      const nCtx = url.searchParams.get('model') === 'Ornith' ? ornithContext : 32768;
      res.end(JSON.stringify(nCtx ? { total_slots: 4, default_generation_settings: { n_ctx: nCtx } } : {}));
    } else if (url.pathname === '/api/show') {
      res.end(JSON.stringify({ parameters: 'num_ctx 32768', capabilities: ['tools'] }));
    } else if (url.pathname === '/api/generate') {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks));
        if (body.model === 'qwen3:8b' && body.prompt === '') ollamaContext = ollamaLoadContext;
        res.end(JSON.stringify({ done: true }));
      });
    } else if (url.pathname === '/api/ps') {
      res.end(JSON.stringify({ models: ollamaContext ? [{ name: 'qwen3:8b', context_length: ollamaContext }] : [] }));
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
  const saved = {
    ...provider, id: 'edge', name: 'Edge', kind: 'openai',
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    models: ['Ornith', 'LFM3'], modelMeta: {},
    contextOverrides: { Ornith: { maxOutputTokens: 4096 } },
  };
  fs.mkdirSync(path.join(home, '.agent-hub'));
  fs.writeFileSync(path.join(home, '.agent-hub', 'settings.json'), JSON.stringify({ customProviders: [saved], ollama: { url: saved.baseUrl.slice(0, -3) } }));
  assert.deepEqual(ollama.applied().availableCustom, ['edge/Ornith', 'edge/LFM3']);
  await ollama.applyCustomProvider(saved, []);
  assert.deepEqual(requests, ['/v1/models']);

  const endpoint = await ollama.prepareModelEndpoint('edge/Ornith', 'pi');
  assert.equal(endpoint.context.verification, 'verified');
  assert.equal(endpoint.context.cliContext, 65536);
  assert.equal(endpoint.context.trainingContext, 131072);
  const modelConfig = (launch) => JSON.parse(fs.readFileSync(path.join(launch.env.PI_CODING_AGENT_DIR, 'models.json')));
  assert.equal(modelConfig(endpoint.launch).providers.edge.models[0].contextWindow, 65536);
  assert.equal(modelConfig(endpoint.launch).providers.edge.models[0].maxTokens, 4096);
  assert.ok(!fs.existsSync(path.join(home, '.pi', 'agent', 'models.json')));

  const lfm = await ollama.prepareModelEndpoint('edge/LFM3', 'pi');
  assert.equal(modelConfig(lfm.launch).providers.edge.models[0].contextWindow, 32768);
  const [ornithAgain, lfmAgain] = await Promise.all([
    ollama.prepareModelEndpoint('edge/Ornith', 'pi'),
    ollama.prepareModelEndpoint('edge/LFM3', 'pi'),
  ]);
  assert.equal(modelConfig(ornithAgain.launch).providers.edge.models[0].contextWindow, 65536);
  assert.equal(modelConfig(lfmAgain.launch).providers.edge.models[0].contextWindow, 32768);
  assert.equal(modelConfig(endpoint.launch).providers.edge.models[0].contextWindow, 65536);
  assert.notEqual(ornithAgain.launch.env.PI_CODING_AGENT_DIR, lfmAgain.launch.env.PI_CODING_AGENT_DIR);
  assert.deepEqual(requests.filter((item) => item !== '/v1/models').sort(), ['LFM3', 'LFM3', 'Ornith', 'Ornith']);

  const dir = fs.mkdtempSync(path.join(home, 'lab-'));
  const builds = Object.fromEntries(ollama.OLLAMA_CLI_KEYS.map((agent) => [
    agent, buildCliCommand(agent, 'edge/Ornith', endpoint, {}, dir, home, 'task'),
  ]));
  assert.equal(modelConfig(builds.pi).providers.edge.models[0].maxTokens, 4096);
  assert.deepEqual(JSON.parse(fs.readFileSync(builds.opencode.env.OPENCODE_CONFIG)).provider.edge.models.Ornith.limit, { context: 65536, output: 4096, input: 57344 });
  assert.equal(builds.claude.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '65536');
  assert.ok(builds.codex.cmd.includes('model_context_window=65536'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(builds.qwen.env.QWEN_HOME, 'settings.json'))).modelProviders.openai[0].generationConfig.contextWindowSize, 65536);
  const cline = JSON.parse(fs.readFileSync(path.join(builds.cline.env.CLINE_DIR, 'data', 'settings', 'providers.json')));
  assert.equal(cline.providers['openai-compatible'].settings.contextWindow, endpoint.context.compactAt);

  ornithContext = 49152;
  assert.equal((await ollama.prepareModelEndpoint('edge/Ornith', 'pi')).context.cliContext, 49152);
  ornithContext = 0;
  const fallback = await ollama.prepareModelEndpoint('edge/Ornith', 'pi');
  assert.equal(fallback.context.verification, 'unverified');
  assert.equal(fallback.context.lastVerifiedContext, 49152);
  assert.match(fallback.context.warning, /fallback estimate/);
  assert.equal(modelConfig(fallback.launch).providers.edge.models[0].contextWindow, 32768);

  requests.length = 0;
  const ollamaLaunch = await ollama.prepareModelEndpoint('qwen3:8b', 'pi');
  assert.equal(ollamaLaunch.context.effectiveContext, 65536);
  assert.equal(modelConfig(ollamaLaunch.launch).providers.ollama.models[0].contextWindow, 65536);
  ollamaContext = 0;
  ollamaLoadContext = 0;
  const ollamaFallback = await ollama.prepareModelEndpoint('qwen3:8b', 'pi');
  assert.equal(ollamaFallback.context.verification, 'advertised');
  assert.equal(ollamaFallback.context.cliContext, 32768);
  assert.match(ollamaFallback.context.warning, /no live context metadata/);
  assert.deepEqual(requests.sort(), ['/api/generate', '/api/generate', '/api/ps', '/api/ps', '/api/ps', '/api/ps', '/api/show', '/api/show']);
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

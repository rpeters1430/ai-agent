'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MODEL_RE, parseNumCtx, parseCtx, parseSearch, parseTags, usage, opencodeProvider, piProvider,
  OLLAMA_CLI_KEYS, CODEX_PROVIDER_ID, buildCodexProviderToml, buildInteractiveCmd,
  parseProviderModelsPayload, piCompactionForContext,
} = require('../ollama');

test('MODEL_RE accepts valid tags and rejects shell metacharacters', () => {
  assert.equal(MODEL_RE.test('qwen2.5-coder:14b'), true);
  assert.equal(MODEL_RE.test('hf.co/org/model:q4_k_m'), true);
  assert.equal(MODEL_RE.test('llama3.1'), true);
  assert.equal(MODEL_RE.test("qwen' ; rm -rf /"), false);
  assert.equal(MODEL_RE.test('model with spaces'), false);
  assert.equal(MODEL_RE.test('-leading-dash'), false);
});

test('parseNumCtx and parseCtx parse Ollama parameters and sizes', () => {
  assert.equal(parseNumCtx('temperature 0.2\nnum_ctx 32768\ntop_p 0.9'), 32768);
  assert.equal(parseNumCtx('temperature 0.2'), null);
  assert.equal(parseCtx('32K'), 32768);
  assert.equal(parseCtx('1M'), 1048576);
  assert.equal(parseCtx(''), null);
});

test('usage classifies embedding, chat-only, limited context, and agent-ready models', () => {
  assert.equal(usage(['embedding'], 8192).level, 'none');
  assert.equal(usage(['completion'], 32768).level, 'chat');
  assert.equal(usage(['tools'], 4096).level, 'limited');
  assert.equal(usage(['tools', 'thinking', 'vision'], 32768).level, 'agent');
});

test('parseSearch extracts model cards from ollama.com search HTML', () => {
  const html = `
    <ul>
      <li>
        <a href="/library/qwen2.5-coder">
          <p class="desc">Code &amp; tool calling model</p>
          <span class="inline-flex items-center rounded-md bg-indigo-50">tools</span>
          <span class="inline-flex items-center rounded-md bg-[#ddf4ff]">7b</span>
          <span class="inline-flex items-center rounded-md bg-[#ddf4ff]">14b</span>
          <div title="Context window"><span>32K</span></div>
          <span title="1,234,567 downloads">1.2M</span>
          <span title="Updated 2 weeks ago">2w</span>
        </a>
      </li>
      <li>
        <a href="/library/user/community-model">ignored</a>
      </li>
    </ul>`;
  const models = parseSearch(html);
  assert.equal(models.length, 1);
  assert.equal(models[0].name, 'qwen2.5-coder');
  assert.equal(models[0].description, 'Code & tool calling model');
  assert.deepEqual(models[0].caps, ['tools']);
  assert.deepEqual(models[0].sizes, ['7b', '14b']);
  assert.equal(models[0].context, '32K');
  assert.equal(models[0].downloads, 1234567);
  assert.equal(models[0].usage.level, 'agent');
});

test('parseTags extracts tag rows from ollama.com tags HTML', () => {
  const html = `
    <a href="/library/qwen2.5-coder:14b" class="md:hidden block">
      qwen2.5-coder:14b latest • 9.0GB • 32K context window • Text input
    </a>
    <a href="/library/qwen2.5-coder:7b-cloud" class="md:hidden block">
      qwen2.5-coder:7b-cloud • 4.7GB • 128K context window • Text, Image input
    </a>`;
  const tags = parseTags(html, 'qwen2.5-coder');
  assert.equal(tags.length, 2);
  assert.equal(tags[0].tag, '14b');
  assert.equal(tags[0].size, '9.0GB');
  assert.equal(tags[0].contextTokens, 32768);
  assert.equal(tags[0].latest, true);
  assert.equal(tags[0].cloud, false);
  assert.equal(tags[1].cloud, true);
  assert.equal(tags[1].input, 'Text, Image');
});

test('opencodeProvider and piProvider build valid provider schemas', () => {
  const models = [{ name: 'qwen2.5-coder:14b', params: '14B', tools: true, thinking: true, vision: false, numCtx: 32768 }];
  const oc = opencodeProvider('http://10.0.0.5:11434', models);
  assert.equal(oc.options.baseURL, 'http://10.0.0.5:11434/v1');
  assert.equal(oc.models['qwen2.5-coder:14b'].limit.context, 32768);
  assert.equal(oc.models['qwen2.5-coder:14b'].reasoning, true);

  const pi = piProvider('http://10.0.0.5:11434', models);
  assert.equal(pi.baseUrl, 'http://10.0.0.5:11434/v1');
  assert.equal(pi.models[0].id, 'qwen2.5-coder:14b');
  assert.equal(pi.models[0].contextWindow, 32768);
  assert.deepEqual(pi.models[0].input, ['text']);
});

test('multi-CLI Ollama builders generate valid Codex TOML and Cline interactive commands', () => {
  assert.deepEqual(OLLAMA_CLI_KEYS, ['pi', 'opencode', 'claude', 'codex', 'qwen', 'cline']);
  const toml = buildCodexProviderToml('http://10.0.0.5:11434');
  assert.match(toml, new RegExp(`\\[model_providers\\.${CODEX_PROVIDER_ID}\\]`));
  assert.match(toml, /base_url = "http:\/\/10\.0\.0\.5:11434\/v1"/);
  assert.match(toml, /wire_api = "responses"/);

  const orig = process.env.OLLAMA_URL;
  process.env.OLLAMA_URL = 'http://10.0.0.5:11434';
  try {
    const cmd = buildInteractiveCmd('cline', 'qwen3:8b', { yolo: true });
    assert.match(cmd, /cline auth -p openai/);
    assert.match(cmd, /http:\/\/10\.0\.0\.5:11434\/v1/);
    assert.match(cmd, /cline -y -m 'qwen3:8b'/);
  } finally {
    if (orig === undefined) delete process.env.OLLAMA_URL;
    else process.env.OLLAMA_URL = orig;
  }
});

test('parseProviderModelsPayload extracts per-model context and capabilities from llama-swap/vLLM/LM Studio', () => {
  const payload = {
    data: [
      {
        id: 'Ornith-1.5-9B-Q8_0',
        context_length: 65536,
        context_window: 65536,
        capabilities: { function_calling: true, vision: true },
        meta: { n_ctx: 65536, llamaswap: { type: 'model', upstream: 'llama-server' } },
      },
      {
        id: 'unloaded-with-meta',
        meta: { llamaswap: { type: 'model', context_window: 49152, n_ctx: 49152 } },
      },
      {
        id: 'vllm-reasoning',
        max_model_len: 32768,
        capabilities: { reasoning: true },
      },
      {
        id: 'plain-model',
      },
    ],
  };
  const { models, modelMeta } = parseProviderModelsPayload(payload);
  assert.deepEqual(models, ['Ornith-1.5-9B-Q8_0', 'plain-model', 'unloaded-with-meta', 'vllm-reasoning']);
  assert.deepEqual(modelMeta['Ornith-1.5-9B-Q8_0'], { contextWindow: 65536, vision: true });
  assert.deepEqual(modelMeta['unloaded-with-meta'], { contextWindow: 49152 });
  assert.deepEqual(modelMeta['vllm-reasoning'], { contextWindow: 32768, reasoning: true });
  assert.equal(modelMeta['plain-model'], undefined);
});

test('piCompactionForContext scales reserveTokens and keepRecentTokens for small/medium windows', () => {
  const c16 = piCompactionForContext(16384);
  assert.equal(c16.reserveTokens, 5120);
  assert.equal(c16.keepRecentTokens, 2048);

  const c32 = piCompactionForContext(32768);
  assert.equal(c32.reserveTokens, 10240);
  assert.equal(c32.keepRecentTokens, 7168);
  // Trigger (22528) leaves >4096 safety room and >8900 system + keepRecentTokens so cut point exists
  assert.ok(32768 - c32.reserveTokens < 32768 - 4096);
  assert.ok(32768 - c32.reserveTokens - 9000 > c32.keepRecentTokens);

  const c64 = piCompactionForContext(65536);
  assert.equal(c64.reserveTokens, 16384);
  assert.equal(c64.keepRecentTokens, 16384);

  assert.equal(piCompactionForContext(131072), null);
});

test('applyCustomProvider syncs live /v1/models context and writes Pi compaction overrides', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const http = require('http');
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-prov-test-'));
  const srv = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        data: [
          { id: 'big-64k', context_window: 65536, capabilities: { vision: true } },
          { id: 'small-32k', meta: { llamaswap: { context_window: 32768 } } },
        ],
      }));
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const origHome = process.env.HOME;
  const origPiDir = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.HOME = tmpHome;
    delete process.env.PI_CODING_AGENT_DIR;
    delete require.cache[require.resolve('../ollama')];
    const mod = require('../ollama');
    const provider = {
      id: 'llama',
      name: 'llama',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: '',
      contextWindow: 32768,
      models: ['big-64k', 'small-32k', 'fallback-only'],
    };
    fs.mkdirSync(path.join(tmpHome, '.agent-hub'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, '.agent-hub', 'settings.json'), JSON.stringify({ customProviders: [provider] }));

    const result = await mod.applyCustomProvider(provider, ['opencode', 'pi'], { sync: true });
    assert.equal(result.synced, true);

    const piModels = JSON.parse(fs.readFileSync(path.join(tmpHome, '.pi', 'agent', 'models.json'), 'utf8'));
    const byId = Object.fromEntries(piModels.providers.llama.models.map((m) => [m.id, m]));
    assert.equal(byId['big-64k'].contextWindow, 65536);
    assert.deepEqual(byId['big-64k'].input, ['text', 'image']);
    assert.equal(byId['small-32k'].contextWindow, 32768);
    assert.equal(byId['fallback-only'].contextWindow, 32768);

    const oc = JSON.parse(fs.readFileSync(path.join(tmpHome, '.config', 'opencode', 'opencode.json'), 'utf8'));
    assert.equal(oc.provider.llama.models['big-64k'].limit.context, 65536);
    assert.equal(oc.provider.llama.models['small-32k'].limit.context, 32768);

    const piSettings = JSON.parse(fs.readFileSync(path.join(tmpHome, '.pi', 'agent', 'settings.json'), 'utf8'));
    assert.deepEqual(piSettings.compaction.modelOverrides['llama/big-64k'], { reserveTokens: 12288, keepRecentTokens: 16384 });
    assert.deepEqual(piSettings.compaction.modelOverrides['llama/small-32k'], { reserveTokens: 12288, keepRecentTokens: 10240 });
  } finally {
    srv.close();
    process.env.HOME = origHome;
    if (origPiDir !== undefined) process.env.PI_CODING_AGENT_DIR = origPiDir;
    delete require.cache[require.resolve('../ollama')];
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

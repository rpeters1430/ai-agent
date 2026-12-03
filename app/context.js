'use strict';

const CACHE_TTL = 5 * 60 * 1000;

function tokenCount(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function resolveContext(provider, model, observation, now = Date.now()) {
  const meta = Object.hasOwn(provider.modelMeta || {}, model) ? provider.modelMeta[model] : {};
  const override = Object.hasOwn(provider.contextOverrides || {}, model) ? provider.contextOverrides[model] : {};
  const llama = provider.kind === 'llamacpp';
  const cached = llama && observation?.model === model && observation.baseUrl === provider.baseUrl ? observation : null;
  const stale = cached?.effectiveContext && now - cached.checkedAt >= CACHE_TTL;
  const effectiveContext = stale ? null : cached?.effectiveContext || null;
  const advertisedContext = tokenCount(meta.contextWindow);
  const overrideContext = tokenCount(override.contextWindow);
  const fallback = tokenCount(provider.contextWindow) || 32768;
  const assumed = overrideContext || (!llama && advertisedContext) || fallback;
  const cliContext = effectiveContext ? Math.min(effectiveContext, overrideContext || effectiveContext) : assumed;
  const maxOutputTokens = Math.max(1, Math.min(tokenCount(override.maxOutputTokens) || 8192, Math.floor(cliContext / 2)));
  // Leave room for the next turn, including system and tool-schema overhead
  // when a CLI reports only conversation tokens in its compaction estimate.
  const overheadOverride = tokenCount(override.overheadTokens);
  const overhead = Math.min(
    Math.max(0, cliContext - maxOutputTokens - 1),
    overheadOverride ?? Math.min(4096, Math.floor(cliContext / 8)),
  );
  const reserveTokens = Math.min(cliContext - 1, maxOutputTokens + overhead);
  return {
    trainingContext: tokenCount(meta.trainingContext),
    allocatedContext: null,
    parallelSlots: effectiveContext ? cached.parallelSlots || null : null,
    effectiveContext,
    advertisedContext,
    overrideContext,
    cliContext,
    maxOutputTokens,
    reserveTokens,
    overheadTokens: overhead,
    compactAt: cliContext - reserveTokens,
    verification: effectiveContext ? 'verified' : stale ? 'stale' : advertisedContext && !llama ? 'advertised' : 'unverified',
    checkedAt: cached?.checkedAt || null,
    lastVerifiedContext: cached?.effectiveContext || cached?.lastVerifiedContext || null,
    error: cached?.error || null,
  };
}

async function verifyContext(provider, model, { request = fetch, timeoutMs = 30000 } = {}) {
  const result = { model, baseUrl: provider.baseUrl };
  const url = new URL(provider.baseUrl);
  url.pathname = url.pathname.replace(/(?:\/v1)?\/?$/, '/props');
  url.search = '';
  url.hash = '';
  url.searchParams.set('model', model);
  url.searchParams.set('autoload', 'true');
  try {
    const response = await request(url, {
      headers: { Accept: 'application/json', ...(provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {}) },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`llama.cpp /props returned HTTP ${response.status}`);
    const props = await response.json();
    // llama.cpp reports slot_n_ctx here. total_slots is a count, and the
    // implementation may share KV cache or cap a slot below its allocation.
    result.effectiveContext = tokenCount(props?.default_generation_settings?.n_ctx);
    result.parallelSlots = tokenCount(props?.total_slots);
    if (!result.effectiveContext) throw new Error('llama.cpp /props did not report a per-slot context');
  } catch (err) {
    result.error = err.message;
  }
  return { ...result, checkedAt: Date.now() };
}

// These are the settings Hub supplies. Each CLI can compact earlier using
// its own prompt accounting, and some only expose an input limit.
function cliContextSettings(ctx) {
  const context = ctx.cliContext;
  const output = ctx.maxOutputTokens;
  return {
    pi: {
      context, output, compactAt: ctx.compactAt, reserve: ctx.reserveTokens,
      keepRecent: Math.max(1, Math.min(16384, Math.floor(ctx.compactAt / 2))),
    },
    opencode: { context, output, input: ctx.effectiveContext ? ctx.compactAt : null },
    claude: {
      context, output, compactPercent: Math.max(1, Math.floor(100 * ctx.compactAt / context)),
    },
    codex: { context, output: null, compactAt: ctx.compactAt },
    qwen: { context, output, compactFraction: ctx.compactAt / context },
    cline: { context: null, output, input: ctx.compactAt },
  };
}

module.exports = { resolveContext, verifyContext, tokenCount, cliContextSettings };

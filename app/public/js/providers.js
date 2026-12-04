// Custom OpenAI-compatible providers (llama.cpp, LM Studio, vLLM, OpenRouter).
import { $, api, busy, h, m3Confirm } from './core.js';
import { OLLAMA_CLIS_ORDER } from './agentinfo.js';
import { ollamaState, renderLaunchModels } from './ollama.js';
import { showNoticeToast } from './upload.js';

function fmtCtx(n) {
  if (!n) return '';
  return n >= 1048576 && n % 1048576 === 0 ? `${n / 1048576}M`
    : n >= 1024 ? `${Math.round(n / 1024)}k` : String(n);
}

function summarizeProviderCtx(p) {
  const contexts = Object.values(p.contexts || {});
  const limits = [...new Set(contexts.map((ctx) => ctx.cliContext))].sort((a, b) => a - b);
  if (!limits.length) return fmtCtx(p.contextWindow || 32768);
  const range = limits.length === 1 ? fmtCtx(limits[0]) : `${fmtCtx(limits[0])}–${fmtCtx(limits.at(-1))}`;
  return `${range} ctx · ${contexts.filter((ctx) => ctx.verification === 'verified').length}/${p.models.length} verified`;

}

function describeContext(ctx, configured, usage, launchSettings) {
  const count = (n) => n?.toLocaleString() ?? 'unknown';
  const lines = [
    `${ctx.verification} · Resolved window ${count(ctx.cliContext)} · reserved output ${count(ctx.maxOutputTokens)} · overhead ${count(ctx.overheadTokens)}`,
    `Server per sequence ${count(ctx.effectiveContext)} · allocated ${count(ctx.allocatedContext)} · training ${count(ctx.trainingContext)} · slots ${count(ctx.parallelSlots)}`,
    `Advertised ${count(ctx.advertisedContext)} · override ${count(ctx.overrideContext)} · compaction budget ${count(ctx.compactAt)}`,
  ];
  if (ctx.checkedAt) lines.push(`Last check ${new Date(ctx.checkedAt).toLocaleString()}`);
  if (!ctx.effectiveContext && ctx.lastVerifiedContext) lines.push(`Previously verified ${count(ctx.lastVerifiedContext)} tokens`);
  if (ctx.serverBuild) lines.push('Server build ' + ctx.serverBuild);
  if (ctx.warning) lines.push(ctx.warning);
  if (ctx.effectiveContext && ctx.overrideContext > ctx.effectiveContext) lines.push('The requested override exceeds the server limit and was capped.');
  if (ctx.effectiveContext && ctx.advertisedContext && ctx.effectiveContext !== ctx.advertisedContext) lines.push('Advertised context differs from verified context.');
  if (ctx.effectiveContext && ctx.effectiveContext !== ctx.cliContext) lines.push('CLI budget is below the server limit.');
  for (const [agent, limits] of Object.entries(configured || {})) {
    if (!limits) continue;
    const mismatch = limits.context !== ctx.cliContext || limits.output !== ctx.maxOutputTokens;
    lines.push(`${agent} saved config ${count(limits.context)} context / ${count(limits.output)} output${mismatch ? ' · differs from resolved limits' : ''}`);
  }
  for (const [agent, limits] of Object.entries(launchSettings || {})) {
    const fields = [
      limits.context && `${count(limits.context)} window`,
      limits.input && `${count(limits.input)} input cap`,
      limits.output ? `${count(limits.output)} output cap` : 'CLI-managed output',
      limits.compactAt && `${count(limits.compactAt)} compaction target`,
      limits.compactPercent && `${limits.compactPercent}% compaction setting`,
      limits.compactFraction && `${new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 }).format(limits.compactFraction)} compaction setting`,
    ].filter(Boolean);
    lines.push(`${agent} · ${fields.join(' · ')}`);
  }
  for (const [agent, stats] of Object.entries(usage || {})) {
    if (stats.maxPromptTokens > 0) {
      lines.push(`${agent} last Lab test · peak prompt ${count(stats.maxPromptTokens)} · total input ${count(stats.totalInputTokens)} · total output ${count(stats.totalOutputTokens)}`);
    }
  }
  return lines.join('\n');
}

function contextDiagnostics(provider) {
  const model = h('select', { 'aria-label': 'Model for context diagnostics' },
    ...provider.models.map((id) => h('option', { value: id }, id)));
  const status = h('pre', { class: 'small muted', style: 'white-space:pre-wrap', 'aria-live': 'polite' });
  const diagnostics = new Map();
  const render = () => {
    const saved = diagnostics.get(model.value);
    const context = saved?.context || provider.contexts?.[model.value];
    status.textContent = context ? describeContext(context, saved?.configured, saved?.usage, saved?.launchSettings) : '';
  };
  model.addEventListener('change', render);
  render();
  return h('details', {},
    h('summary', {}, 'Context diagnostics'),
    model,
    h('button', { type: 'button', onclick: (e) => busy(e.target, async () => {
      const selected = model.value;
      const [result, tests] = await Promise.all([
        api('POST', `/api/providers/${encodeURIComponent(provider.id)}/context`, { model: selected }),
        api('GET', '/api/ollama/tests').catch(() => null),
      ]);
      diagnostics.set(selected, { ...result, usage: tests?.results?.[`${provider.id}/${selected}`] });
      if (model.value === selected) render();
    }) }, provider.kind === 'llamacpp' ? 'Verify selected model' : 'Check configured limits'),
    status);
}

let customProvidersState = [];
async function loadCustomProviders() {
  const box = $('#customProviders');
  if (!box) return;
  const d = await api('GET', '/api/providers');
  customProvidersState = d.providers || [];
  if (ollamaState) { ollamaState.applied = d.applied; renderLaunchModels(); }
  box.replaceChildren();
  if (!customProvidersState.length) {
    box.append(h('p', { class: 'small muted', style: 'margin:0' }, 'No custom servers added yet. Click ＋ above to connect llama.cpp (with optional API key), LM Studio, vLLM, or OpenRouter.'));
    return;
  }
  for (const p of customProvidersState) {
    box.append(h('div', { class: 'item' },
      h('div', { class: 'top' },
        h('span', { class: 'name' }, p.name),
        h('span', { class: 'badge' }, p.id),
        p.hasKey && h('span', { class: 'badge live' }, 'API key'),
        h('span', { class: 'spacer' }),
        h('span', { class: 'meta' }, `${p.models.length} model(s) · ${summarizeProviderCtx(p)}`)),
      h('div', { class: 'meta' }, p.baseUrl),
      p.models.length > 0 && contextDiagnostics(p),
      h('div', { class: 'actions' },
        h('button', { class: 'tonal', onclick: (e) => busy(e.target, async () => {
          const r = await api('POST', `/api/providers/${encodeURIComponent(p.id)}/apply`, { targets: OLLAMA_CLIS_ORDER });
          ollamaState.applied = r.applied; renderLaunchModels();
          showNoticeToast('Provider applied', `${p.name} models configured for all local-capable CLIs.`);
        }) }, 'Apply to all CLIs'),
        h('button', { onclick: () => openProviderDlg(p) }, 'Edit'),
        h('button', { onclick: (e) => busy(e.target, async () => {
          if (!(await m3Confirm('Remove provider?', `Remove "${p.name}" from Agent Hub and all CLIs?`, { okLabel: 'Remove', danger: true }))) return;
          const r = await api('DELETE', `/api/providers/${encodeURIComponent(p.id)}`);
          ollamaState.applied = r.applied; renderLaunchModels();
          await loadCustomProviders();
        }) }, 'Delete'))));
  }
}

function openProviderDlg(p) {
  const f = $('#providerForm');
  f.id.value = p?.id || '';
  f.id.readOnly = !!p;
  f.name.value = p?.name || '';
  f.baseUrl.value = p?.baseUrl || '';
  f.apiKey.value = p?.hasKey ? p.apiKey : '';
  f.contextWindow.value = String(p?.contextWindow || 32768);
  f.kind.value = p?.kind || 'openai';
  f.contextOverrides.value = Object.entries(p?.contextOverrides || {}).map(([id, limits]) =>
    `${id}, ${limits.contextWindow || ''}, ${limits.maxOutputTokens || ''}, ${limits.overheadTokens || ''}`).join('\n');
  f.models.value = (p?.models || []).join('\n');
  f.dataset.modelMeta = JSON.stringify(p?.modelMeta || {});
  f.dataset.metadataUrl = f.baseUrl.value;
  $('#providerDiscoverMsg').textContent = '';
  $('#providerDlg').showModal();
}

export { loadCustomProviders, openProviderDlg };

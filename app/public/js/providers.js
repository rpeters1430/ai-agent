// Custom OpenAI-compatible providers (llama.cpp, LM Studio, vLLM, OpenRouter).
import { $, api, busy, h, m3Confirm } from './core.js';
import { OLLAMA_CLIS_ORDER } from './agentinfo.js';
import { ollamaState, renderLaunchModels } from './ollama.js';
import { showNoticeToast } from './upload.js';
import { openModelCheck } from './modelcheck.js';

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
      p.models.length > 0 && h('div', { class: 'row wrap' },
        h('button', { type: 'button', class: 'tonal', style: 'font-size:11px;padding:3px 8px', onclick: () => openModelCheck(`${p.id}/${p.models[0]}`) }, 'Check context & CLIs…')),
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
  f.kind.value = p?.router === 'llamaswap' ? 'llamaswap' : p?.kind || 'openai';
  f.contextOverrides.value = Object.entries(p?.contextOverrides || {}).map(([id, limits]) =>
    `${id}, ${limits.contextWindow || ''}, ${limits.maxOutputTokens || ''}, ${limits.overheadTokens || ''}`).join('\n');
  f.models.value = (p?.models || []).join('\n');
  f.dataset.modelMeta = JSON.stringify(p?.modelMeta || {});
  f.dataset.metadataUrl = f.baseUrl.value;
  $('#providerDiscoverMsg').textContent = '';
  $('#providerDlg').showModal();
}

export { loadCustomProviders, openProviderDlg };

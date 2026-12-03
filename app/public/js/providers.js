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
  const meta = p.modelMeta || {};
  const ctxs = [...new Set((p.models || []).map((m) => meta[m]?.contextWindow || p.contextWindow || 32768))].sort((a, b) => a - b);
  if (!ctxs.length) return fmtCtx(p.contextWindow || 32768);
  const range = ctxs.length === 1 ? fmtCtx(ctxs[0]) : `${fmtCtx(ctxs[0])}–${fmtCtx(ctxs[ctxs.length - 1])}`;
  const detected = (p.models || []).filter((m) => meta[m]?.contextWindow).length;
  return detected ? `${range} ctx (${detected}/${p.models.length} from server)` : `${range} ctx (fallback)`;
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
  f.models.value = (p?.models || []).join('\n');
  f.dataset.modelMeta = JSON.stringify(p?.modelMeta || {});
  $('#providerDiscoverMsg').textContent = '';
  $('#providerDlg').showModal();
}

export { loadCustomProviders, openProviderDlg };

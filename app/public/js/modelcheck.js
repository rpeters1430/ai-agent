// Model setup check: is each local/custom model set up right for the coding CLIs? A card per model with a plain
// verdict; tapping one opens three steps (server context → what the CLIs get → works with each CLI) and the fixes:
// check now, sync saved settings, test in the Lab, and (advanced) change the window or give the server more context.
import { state } from './state.js';
import { $, api, busy, h, m3Confirm, showDialog } from './core.js';
import { AGENT_LABEL, AGENT_SHORT, OLLAMA_CLIS_ORDER } from './agentinfo.js';
import { ago } from './automations.js';
import { loadOllama, ollamaState } from './ollama.js';
import { openOllamaLab } from './lab.js';
import { closeMobileSheet } from './nav.js';
import { showNoticeToast } from './upload.js';

let data = null;      // GET /api/models/check
let selected = null;  // report key shown in the detail view
let labTimer = null;
let labSig = '';

const num = (n) => (n == null ? '—' : Number(n).toLocaleString());
const kTok = (n) => (n == null ? '—' : n >= 1048576 && n % 1048576 === 0 ? `${n / 1048576}M` : n >= 1024 ? `${Math.round(n / 1024)}k` : String(n));
const KIND = { ollama: 'Ollama', llamaswap: 'llama-swap', llamacpp: 'llama.cpp', openai: 'OpenAI-compatible' };
const findReport = (key) => data?.models.find((m) => m.key === key) || null;
function putReport(r) {
  const i = data.models.findIndex((m) => m.key === r.key);
  if (i >= 0) data.models[i] = r; else data.models.push(r);
}
const actionable = (r) => r.issues.filter((i) => i.level === 'warn' || i.level === 'bad');
const savedOutOfDate = (r) => OLLAMA_CLIS_ORDER.filter((a) => r.clis[a].savedMatch === false);

// One plain-language verdict per model.
function verdict(r) {
  const bad = r.issues.find((i) => i.level === 'bad');
  if (bad) return { cls: 'bad', icon: '✗', title: 'Won\'t work for coding', text: bad.text, fix: bad.fix };
  if (r.needsCheck) return { cls: 'idle', icon: '?', title: 'Not checked yet', text: 'Agent Hub hasn\'t read this model\'s context from the server yet.', fix: 'check' };
  const warn = r.issues.find((i) => i.level === 'warn');
  if (warn) return { cls: 'warn', icon: '!', title: 'Needs attention', text: warn.text, fix: warn.fix };
  const stale = savedOutOfDate(r);
  if (stale.length) return { cls: 'warn', icon: '!', title: 'Saved settings out of date', text: `${stale.map((a) => AGENT_LABEL[a]).join(' and ')} saved a different context. Fix it with one tap.`, fix: 'sync' };
  const passed = OLLAMA_CLIS_ORDER.filter((a) => r.clis[a].test?.verdict === 'pass' && r.clis[a].status === 'ok');
  return {
    cls: 'live', icon: '✓', title: 'Ready',
    text: passed.length ? `Context matches the server. Tested OK with ${passed.map((a) => AGENT_LABEL[a]).join(', ')}.`
      : 'Context matches the server. Run a quick test to confirm tool calls work with your CLIs.',
    fix: passed.length ? null : 'test',
  };
}

const CHIP = {
  ok: { cls: 'live', icon: '✓' }, info: { cls: 'live', icon: '✓' }, warn: { cls: 'warn', icon: '!' },
  bad: { cls: 'bad', icon: '✗' }, unknown: { cls: 'idle', icon: '·' },
};
function cliChip(r, agent) {
  const c = r.clis[agent], s = CHIP[c.status] || CHIP.unknown;
  const tip = `${AGENT_LABEL[agent]}: ${c.test ? `Lab ${c.test.verdict === 'pass' ? 'passed' : c.test.text}` : 'not tested yet'}${c.notes.filter((n) => n.level !== 'unknown').map((n) => `. ${n.text}`).join('')}`;
  return h('span', { class: `mc-chip ${s.cls}`, title: tip }, h('b', { 'aria-hidden': 'true' }, s.icon), AGENT_SHORT[agent]);
}

async function openModelCheck(key) {
  closeMobileSheet();
  selected = key || null;
  const dlg = $('#modelCheckDlg');
  if (!dlg.open) dlg.showModal();
  if (!data) $('#mcList').replaceChildren(h('p', { class: 'small muted mc-empty' }, 'Reading your models and their context…'));
  await load();
}

async function load() {
  try {
    data = await api('GET', '/api/models/check');
  } catch (e) {
    $('#mcList').replaceChildren(h('p', { class: 'err small mc-empty' }, e.message));
    return;
  }
  if (selected && !findReport(selected)) selected = null;
  render();
  watchLab();
}

function render() {
  if (!$('#modelCheckDlg').open || !data) return;
  const r = selected && findReport(selected);
  $('#mcListView').classList.toggle('hidden', !!r);
  $('#mcDetail').classList.toggle('hidden', !r);
  if (r) renderDetail(r); else renderList();
}

// ---------------------------------------------------------------- list ----
function renderList() {
  const models = data.models;
  const box = $('#mcList');
  const counts = { live: 0, warn: 0, bad: 0, idle: 0 };
  for (const r of models) counts[verdict(r).cls]++;
  const parts = [
    counts.live && `${counts.live} ready`,
    (counts.warn + counts.bad) && `${counts.warn + counts.bad} need${counts.warn + counts.bad === 1 ? 's' : ''} attention`,
    counts.idle && `${counts.idle} not checked yet`,
  ].filter(Boolean);
  $('#mcSummary').replaceChildren(
    models.length ? h('span', { class: 'mc-summary-text' }, parts.join(' · ')) : null,
    serverLine());
  const unchecked = models.filter((m) => m.needsCheck).length;
  $('#mcCheckAll').textContent = unchecked ? `Check ${unchecked} model${unchecked === 1 ? '' : 's'}` : 'Check all again';
  $('#mcCheckAll').classList.toggle('hidden', !models.length);
  if (!models.length) {
    box.replaceChildren(h('p', { class: 'small muted mc-empty' },
      data.ollama.url ? (data.ollama.connected ? 'No chat models on the Ollama server yet.' : `Ollama isn't reachable: ${data.ollama.error || 'unknown error'}`)
        : 'No local models yet. Connect an Ollama server or add an OpenAI-compatible / llama.cpp / llama-swap server in the Models pane.'));
    return;
  }
  box.replaceChildren(...models.map((r) => {
    const v = verdict(r), ctx = r.context;
    return h('article', { class: `mc-card ${v.cls}`, tabindex: '0', role: 'button', 'aria-label': `${r.model}: ${v.title}. Open details.`,
      onclick: () => select(r.key), onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(r.key); } } },
    h('div', { class: 'mc-card-head' },
      h('span', { class: 'mc-model', title: r.key }, r.model),
      h('span', { class: 'badge' }, KIND[r.kind] || r.providerName),
      r.caps.params && h('span', { class: 'badge' }, r.caps.params)),
    h('div', { class: 'mc-verdict' },
      h('span', { class: `mc-vicon ${v.cls}`, 'aria-hidden': 'true' }, v.icon),
      h('div', {}, h('b', {}, v.title), h('div', { class: 'small mc-vtext' }, v.text))),
    h('div', { class: 'small muted' },
      `Context ${kTok(ctx.cliContext)} tokens${r.source === 'none' ? ' (estimate)' : ''} · auto-summarizes at ${kTok(ctx.compactAt)}`),
    h('div', { class: 'mc-chips' }, ...OLLAMA_CLIS_ORDER.map((a) => cliChip(r, a))),
    v.fix && h('div', { class: 'mc-card-act' }, fixButton(v.fix, r, { stop: true })));
  }));
}

function serverLine() {
  const s = data.ollama;
  if (!s.url) return null;
  const src = s.serverCtxSource;
  return h('span', { class: 'small muted' },
    s.connected ? `Ollama default for models without num_ctx: ${num(s.serverCtx)} tokens ${src?.kind === 'detected' ? `(detected ${ago(src.at)})` : src?.kind === 'manual' ? '(set by hand)' : '(not detected yet)'}`
      : `Ollama is offline: ${s.error || 'not reachable'}`);
}

function select(key) {
  selected = key;
  render();
  $('#mcDetail').scrollTop = 0;
}

// -------------------------------------------------------------- detail ----
function renderDetail(r) {
  const box = $('#mcDetail');
  box.replaceChildren(
    h('div', { class: 'mc-detail-head' },
      h('button', { type: 'button', class: 'link mc-back', onclick: () => { selected = null; render(); } }, '← All models'),
      h('div', { class: 'mc-title' },
        h('h4', { class: 'mc-model' }, r.model),
        h('div', { class: 'small muted' }, [KIND[r.kind] || r.providerName, r.providerName !== KIND[r.kind] && r.providerName, r.caps.params, r.caps.thinking && 'thinking', r.caps.vision && 'vision'].filter(Boolean).join(' · ')))),
    todoBox(r),
    stepServer(r),
    stepClis(r),
    stepTests(r),
    advanced(r));
}

function todoBox(r) {
  const items = actionable(r).map((i) => ({ text: i.text, fix: i.fix, level: i.level }));
  const stale = savedOutOfDate(r);
  if (stale.length) items.push({ level: 'warn', fix: 'sync', text: `Saved ${stale.map((a) => AGENT_LABEL[a]).join(' and ')} settings have a different context. They're used when you start that CLI outside Agent Hub.` });
  if (!items.length) {
    const v = verdict(r);
    return h('div', { class: `mc-todo ${v.cls === 'live' ? 'ok' : ''}` }, h('b', {}, v.cls === 'live' ? '✓ Nothing to fix.' : v.title), ' ', v.text);
  }
  return h('div', { class: 'mc-todo' },
    h('b', {}, items.length === 1 ? 'One thing to fix' : `${items.length} things to fix`),
    h('ol', {}, ...items.map((i) => h('li', { class: i.level }, h('span', {}, i.text), i.fix && fixButton(i.fix, r)))));
}

function step(n, title, ...body) {
  return h('section', { class: 'mc-step' }, h('div', { class: 'mc-step-h' }, h('span', { class: 'mc-step-n' }, String(n)), h('h5', {}, title)), ...body);
}

function stepServer(r) {
  const ctx = r.context;
  const status = r.source === 'loaded' ? ['live', 'Verified just now (model is loaded)']
    : r.source === 'live' ? ['live', 'Verified a moment ago']
      : r.source === 'last-check' ? ['ok', `Verified ${ctx.checkedAt ? ago(ctx.checkedAt) : 'earlier'}`]
        : ctx.verification === 'advertised' ? ['warn', 'Reported by the server, not checked live'] : ['warn', 'Not checked: this is a guess'];
  const facts = [
    ctx.trainingContext && `model trained for ${num(ctx.trainingContext)}`,
    r.caps.numCtx && `num_ctx ${num(r.caps.numCtx)} on the model`,
    ctx.parallelSlots > 1 && `${ctx.parallelSlots} parallel slots (each request gets this window)`,
    ctx.serverBuild && `build ${ctx.serverBuild}`,
  ].filter(Boolean);
  return step(1, 'How much the server gives this model',
    h('div', { class: 'mc-big' },
      h('span', { class: 'mc-num' }, ctx.effectiveContext ? `${num(ctx.effectiveContext)} tokens` : `${num(ctx.cliContext)} tokens?`),
      h('span', { class: `badge ${status[0]}` }, status[1])),
    h('p', { class: 'small muted' }, 'The context window: how much text (code, chat, tool output) the model can hold at once.',
      facts.length ? ` ${facts.join(' · ')}.` : ''),
    h('div', {}, h('button', { type: 'button', class: 'tonal', onclick: (e) => busy(e.target, () => checkNow(r.key)) },
      r.source === 'none' ? 'Check now' : 'Check again')));
}

function stepClis(r) {
  const ctx = r.context;
  const total = Math.max(ctx.effectiveContext || 0, ctx.cliContext);
  const pct = (n) => `${Math.max(0, (100 * n) / total).toFixed(2)}%`;
  const reserve = ctx.cliContext - ctx.compactAt;
  const unused = total - ctx.cliContext;
  const stale = savedOutOfDate(r);
  const match = !ctx.effectiveContext ? ['warn', 'Can\'t compare until the server is checked']
    : ctx.cliContext === ctx.effectiveContext ? ['live', '✓ Matches the server']
      : ['ok', `You limited it to ${kTok(ctx.cliContext)} of ${kTok(ctx.effectiveContext)}`];
  return step(2, 'What your coding CLIs get',
    h('div', { class: 'mc-big' }, h('span', { class: 'mc-num' }, `${num(ctx.cliContext)} tokens`), h('span', { class: `badge ${match[0]}` }, match[1])),
    h('p', { class: 'small' }, `When a conversation reaches ${num(ctx.compactAt)} tokens, the CLI summarizes older messages to make room. The last ${num(reserve)} are kept free for the model's reply and the CLI's instructions.`),
    h('div', { class: 'mc-bar', role: 'img', 'aria-label': `Conversation up to ${num(ctx.compactAt)} tokens, ${num(reserve)} kept free${unused > 0 ? `, ${num(unused)} unused` : ''}` },
      h('span', { class: 'mc-seg use', style: `width:${pct(ctx.compactAt)}` }),
      h('span', { class: 'mc-seg reserve', style: `width:${pct(reserve)}` }),
      unused > 0 && h('span', { class: 'mc-seg unused', style: `width:${pct(unused)}` })),
    h('div', { class: 'mc-legend small' },
      h('span', {}, h('i', { class: 'mc-key use' }), 'conversation'),
      h('span', {}, h('i', { class: 'mc-key reserve' }), `kept free (reply ${kTok(ctx.maxOutputTokens)} + instructions ${kTok(ctx.overheadTokens)})`),
      unused > 0 && h('span', {}, h('i', { class: 'mc-key unused' }), 'unused because of your limit')),
    h('div', { class: 'mc-saved small' },
      h('span', {}, 'Saved Pi / OpenCode settings: '),
      stale.length ? h('span', { class: 'badge warn' }, `out of date in ${stale.map((a) => AGENT_SHORT[a]).join(', ')}`)
        : r.configuredIn.some((a) => a === 'pi' || a === 'opencode') ? h('span', { class: 'badge ok' }, '✓ up to date') : h('span', { class: 'muted' }, 'not saved (only used at launch)'),
      stale.length ? h('button', { type: 'button', class: 'tonal', onclick: (e) => busy(e.target, () => syncNow(r.key)) }, 'Fix saved settings') : null));
}

function stepTests(r) {
  const lab = data.lab || {};
  const rows = OLLAMA_CLIS_ORDER.map((agent) => {
    const c = r.clis[agent];
    const running = lab.running?.model === r.key && lab.running.agent === agent;
    const queued = lab.queue?.some((q) => q.model === r.key && q.agent === agent);
    const state_ = running ? ['warn', 'Testing now…'] : queued ? ['idle', 'Waiting to test']
      : !c.test ? ['idle', 'Not tested']
        : c.test.verdict === 'pass' ? ['live', `Passed in ${c.test.secs}s`] : c.test.verdict === 'partial' ? ['warn', 'Partly worked'] : ['bad', 'Failed'];
    const notes = c.notes.filter((n) => n.level !== 'unknown' && !(c.test && n.text === `Lab: ${c.test.text}`));
    return h('div', { class: 'mc-test-row' },
      h('div', { class: 'mc-test-name' }, AGENT_LABEL[agent]),
      h('div', { class: 'mc-test-state' },
        h('span', { class: `lab-pill ${state_[0]}` }, state_[1]),
        c.test && c.test.verdict !== 'pass' && h('div', { class: 'small muted' }, c.test.text),
        ...notes.map((n) => h('div', { class: 'small muted' }, n.text))),
      h('button', { type: 'button', class: 'link', disabled: running || queued || r.caps.tools === false, onclick: (e) => busy(e.target, () => queueTests(r, [agent])) }, c.test ? 'Re-test' : 'Test'));
  });
  return step(3, 'Does it work with each CLI?',
    h('p', { class: 'small muted' }, 'A Lab test gives the model a small coding task through the CLI and checks it uses tools and finishes cleanly. It takes about a minute per CLI.'),
    h('div', { class: 'mc-tests' }, ...rows),
    h('div', { class: 'row wrap' },
      h('button', { type: 'button', class: 'tonal', disabled: r.caps.tools === false, onclick: (e) => busy(e.target, () => queueTests(r, OLLAMA_CLIS_ORDER)) }, 'Test with all CLIs'),
      r.kind === 'ollama' && h('button', { type: 'button', class: 'link', onclick: () => { $('#modelCheckDlg').close(); openOllamaLab({ model: r.key, agent: 'pi' }); } }, 'Open the Lab')));
}

function advanced(r) {
  const ctx = r.context;
  const follow = h('input', { type: 'radio', name: 'mcMode', value: 'follow', checked: !r.override.contextWindow });
  const fixed = h('input', { type: 'radio', name: 'mcMode', value: 'fixed', checked: !!r.override.contextWindow });
  const win = h('input', { type: 'number', min: '1024', step: '1024', class: 'mc-numin', 'aria-label': 'Fixed window in tokens',
    value: String(r.override.contextWindow || ctx.effectiveContext || ctx.cliContext), oninput: () => { fixed.checked = true; } });
  const out = h('input', { type: 'number', min: '1024', step: '1024', class: 'mc-numin', placeholder: 'auto', 'aria-label': 'Reply limit in tokens',
    value: r.override.maxOutputTokens ? String(r.override.maxOutputTokens) : '' });
  const save = h('button', { type: 'submit', class: 'primary' }, 'Save');
  const form = h('form', { class: 'stack mc-form', onsubmit: (e) => {
    e.preventDefault();
    busy(save, async () => {
      const res = await api('POST', '/api/models/context', {
        model: r.key, contextWindow: fixed.checked ? Number(win.value) : null, maxOutputTokens: out.value ? Number(out.value) : null,
      });
      putReport(res.report); render();
      showNoticeToast('Saved', res.synced.length ? `New sessions use it, and the saved ${res.synced.map((a) => AGENT_LABEL[a]).join(' and ')} settings were updated.` : 'New sessions use it.');
    });
  } },
  h('label', { class: 'mc-radio' }, follow, h('span', {}, h('b', {}, 'Match the server'), h('span', { class: 'muted' }, ' — recommended. Always uses what the server really runs.'))),
  h('label', { class: 'mc-radio' }, fixed, h('span', {}, h('b', {}, 'Use a smaller window: '), win, ' tokens',
    h('span', { class: 'muted' }, ctx.effectiveContext ? ` (can't go above the server's ${num(ctx.effectiveContext)})` : ' (enter what your server is started with)'))),
  h('label', { class: 'mc-radio' }, h('span', { class: 'mc-radio-pad' }), h('span', {}, 'Reply limit: ', out, ' tokens', h('span', { class: 'muted' }, ` (blank: ${num(Math.min(8192, Math.floor(ctx.cliContext / 2)))})`))),
  h('div', {}, save));
  return h('details', { class: 'mc-adv' },
    h('summary', {}, 'Advanced: change the context'),
    h('div', { class: 'stack', style: 'gap:14px' }, form, serverHelp(r)));
}

function serverHelp(r) {
  const ctx = r.context;
  const head = h('b', {}, 'Give the server a bigger context');
  if (r.kind === 'ollama') {
    if (r.caps.cloud) return h('div', { class: 'small muted' }, 'Cloud models run on ollama.com; their context is fixed there.');
    const sizes = r.raiseSizes || [];
    const pick = h('select', { 'aria-label': 'New context size' }, ...sizes.map((s) => h('option', { value: String(s), selected: s === 32768 || (s === sizes[0] && !sizes.includes(32768)) }, `${kTok(s)} tokens`)));
    const replace = h('input', { type: 'checkbox', checked: r.configuredIn.length > 0 });
    return h('div', { class: 'stack small', style: 'gap:8px' }, head,
      h('div', {}, 'Ollama sets the context when it loads a model: the model\'s ', h('code', {}, 'num_ctx'), ', otherwise ', h('code', {}, 'OLLAMA_CONTEXT_LENGTH'), ' on the Ollama PC. More context uses more memory there.'),
      sizes.length ? h('div', { class: 'row wrap' },
        h('span', {}, 'Make a copy of this model with'), pick,
        h('button', { type: 'button', class: 'tonal', onclick: (e) => busy(e.target, () => createVariant(r, Number(pick.value), replace.checked)) }, 'Create copy'))
        : h('div', { class: 'muted' }, ctx.trainingContext ? `It already runs at the model's maximum (${num(ctx.trainingContext)}).` : 'No bigger size available.'),
      sizes.length && r.configuredIn.length > 0 && h('label', { class: 'row' }, replace, `Use the copy instead in ${r.configuredIn.map((a) => AGENT_SHORT[a]).join(', ')}`),
      h('div', { class: 'muted' }, 'Or set OLLAMA_CONTEXT_LENGTH on the Ollama PC, restart Ollama, then tap Check again.'));
  }
  if (r.kind === 'llamaswap') {
    return h('div', { class: 'stack small', style: 'gap:6px' }, head,
      h('div', {}, 'In llama-swap\'s config.yaml, add ', h('code', {}, '--ctx-size <tokens>'), ' to this model\'s ', h('code', {}, 'cmd'), '. With ', h('code', {}, '--parallel N'),
        ' each request only gets tokens ÷ N, so use ', h('code', {}, '--parallel 1'), ' for a single coding agent.'),
      h('div', { class: 'muted' }, 'llama-swap uses the new setting after a restart (or right away with --watch-config). Then tap Check again. A metadata: context_window entry is only a label.'));
  }
  if (r.kind === 'llamacpp') {
    return h('div', { class: 'stack small', style: 'gap:6px' }, head,
      h('div', {}, 'Start llama-server with ', h('code', {}, '-c <tokens>'), '. With ', h('code', {}, '--parallel N'), ' each request gets tokens ÷ N. Restart it, then tap Check again.'));
  }
  return h('div', { class: 'small muted' }, 'This server can\'t report its context, so Agent Hub can\'t check it. Enter the window your server really has under "Use a smaller window" so the CLIs summarize in time.');
}

function fixButton(fix, r, { stop = false } = {}) {
  const wrap = (fn) => (e) => { if (stop) e.stopPropagation(); return busy(e.target, fn); };
  if (fix === 'check') return h('button', { type: 'button', class: 'tonal', onclick: wrap(() => checkNow(r.key)) }, 'Check now');
  if (fix === 'sync') return h('button', { type: 'button', class: 'tonal', onclick: wrap(() => syncNow(r.key)) }, 'Fix saved settings');
  if (fix === 'test') return h('button', { type: 'button', class: 'tonal', disabled: r.caps.tools === false, onclick: wrap(() => queueTests(r, OLLAMA_CLIS_ORDER)) }, 'Test with all CLIs');
  if (fix === 'raise') {
    return h('button', { type: 'button', class: 'tonal', onclick: (e) => {
      if (stop) e.stopPropagation();
      if (selected !== r.key) select(r.key);
      const adv = $('#mcDetail .mc-adv');
      if (adv) { adv.open = true; adv.scrollIntoView({ block: 'start', behavior: 'smooth' }); }
    } }, 'Give it more context');
  }
  return null;
}

// ------------------------------------------------------------- actions ----
async function checkNow(key) {
  const res = await api('POST', '/api/models/check', { model: key });
  putReport(res.report); render();
}

async function checkUnverified() {
  const todo = data.models.filter((m) => m.needsCheck);
  const list = todo.length ? todo : data.models;
  const loading = list.filter((m) => m.kind === 'ollama' || m.kind === 'llamaswap' || m.kind === 'llamacpp').length;
  if (loading > 1 && !(await m3Confirm('Check models on the server?',
    `This loads ${loading} models one at a time to read their real context. It can take a while and may unload or swap out what is in memory now.`, { okLabel: 'Check' }))) return;
  const prog = $('#mcProgress');
  prog.classList.remove('hidden');
  const failed = [];
  try {
    for (const [i, m] of list.entries()) {
      prog.textContent = `Checking ${i + 1} of ${list.length}: ${m.model}…`;
      try { await checkNow(m.key); } catch (e) { failed.push(`${m.key}: ${e.message}`); }
    }
  } finally {
    prog.classList.add('hidden');
  }
  if (failed.length) showDialog('Some checks failed', failed.join('\n'));
}

async function syncNow(key) {
  const res = await api('POST', '/api/models/sync', { model: key });
  putReport(res.report); render();
  showNoticeToast('Saved settings fixed', res.synced.length ? `Updated ${res.synced.map((a) => AGENT_LABEL[a]).join(' and ')}.` : 'This model isn\'t saved in Pi or OpenCode.');
}

async function queueTests(r, agents) {
  await api('POST', '/api/ollama/tests', { model: r.key, agents, mode: state.labMode });
  data.lab = await api('GET', '/api/ollama/tests').then((t) => ({ queue: t.queue, running: t.running })).catch(() => data.lab);
  render();
  watchLab();
  showNoticeToast('Test started', `Testing ${r.model} with ${agents.length === 1 ? AGENT_LABEL[agents[0]] : `${agents.length} CLIs`}. This page updates when each test finishes.`);
}

async function createVariant(r, size, replace) {
  const { name } = await api('POST', '/api/ollama/variant', { model: r.key, num_ctx: size });
  if (replace && r.configuredIn.length) {
    const a = ollamaState.applied || (await api('GET', '/api/ollama')).applied || {};
    for (const agent of r.configuredIn) {
      const models = [...new Set([...(a[agent] || []).filter((m) => m !== r.key), name])];
      const def = a[`${agent}Default`] === r.key ? name : undefined;
      await api('POST', '/api/ollama/apply', { models, targets: [agent], default: def });
    }
  }
  selected = name;
  await load();
  await checkNow(name).catch(() => {});
  loadOllama().catch(() => {});
  showNoticeToast('Copy created', `${name} runs with ${size.toLocaleString()} tokens${replace && r.configuredIn.length ? ` and replaces ${r.key} in ${r.configuredIn.map((x) => AGENT_LABEL[x]).join(', ')}` : ''}.`);
}

// While Lab tests for these models run, refresh when one finishes.
function watchLab() {
  clearTimeout(labTimer);
  const busyNow = data?.lab?.running || data?.lab?.queue?.length;
  if (!busyNow || !$('#modelCheckDlg').open) return;
  labTimer = setTimeout(async () => {
    if (!$('#modelCheckDlg').open) return;
    const t = await api('GET', '/api/ollama/tests').catch(() => null);
    if (!t) return watchLab();
    const sig = JSON.stringify([t.running?.model, t.running?.agent, t.queue.length]);
    if (sig !== labSig) { labSig = sig; await load(); } else { data.lab = { queue: t.queue, running: t.running }; render(); watchLab(); }
  }, 4000);
}

function init() {
  $('#openModelCheck')?.addEventListener('click', () => openModelCheck());
  $('#mcClose')?.addEventListener('click', () => $('#modelCheckDlg').close());
  $('#mcRefresh')?.addEventListener('click', (e) => busy(e.target, load));
  $('#mcCheckAll')?.addEventListener('click', (e) => busy(e.target, checkUnverified));
  $('#modelCheckDlg')?.addEventListener('close', () => { clearTimeout(labTimer); loadOllama().catch(() => {}); });
}

export { openModelCheck, init };

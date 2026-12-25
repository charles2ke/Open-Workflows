const STORAGE_KEY = 'open-workflows-v1';
const defaults = {
  name: 'Customer feedback digest',
  steps: [
    { id: 'trigger', type: 'trigger', name: 'New feedback received', description: 'Start with customer feedback entered below.', config: 'The product is easy to use, but I would love faster reporting.' },
    { id: 'summarize', type: 'agent', name: 'Summarize feedback', description: 'Create a concise summary of the feedback.', config: 'Summarize the key points and identify the overall sentiment.' },
    { id: 'condition', type: 'condition', name: 'Check sentiment', description: 'Continue when the feedback contains text.', config: 'Continue if feedback is not empty' },
    { id: 'action', type: 'action', name: 'Send to team', description: 'Prepare the digest for your team.', config: 'Customer experience team' },
  ],
  versions: [],
  runs: [],
  memory: [],
};
const types = {
  trigger: { label: 'TRIGGER', icon: 'ϟ', detail: 'Starting point', field: 'Sample feedback' },
  agent: { label: 'AI AGENT', icon: '✦', detail: 'Process information', field: 'Instructions' },
  condition: { label: 'CONDITION', icon: '⑂', detail: 'Decision point', field: 'Rule' },
  action: { label: 'ACTION', icon: '➤', detail: 'Output', field: 'Destination label' },
  memory: { label: 'MEMORY', icon: '◈', detail: 'Remember between runs', field: 'Memory key' },
};
const copy = value => JSON.parse(JSON.stringify(value));
const escapeHTML = value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
const Versions = window.WorkflowVersions;
const Runner = window.WorkflowRunner;
const Memory = window.WorkflowMemory;
const NL2Flow = window.WorkflowNL2Flow;
const id = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
// Versions are kept under their own key and written only when they change, so
// saving an edit does not rewrite every saved snapshot of a large workflow.
// Workflows saved before this change keep their versions in STORAGE_KEY.
const VERSIONS_KEY = `${STORAGE_KEY}-versions`;
const versionIds = versions => versions.map(version => version.id).join('\n');
let savedVersionIds = null;
// True while versions are still stored inside STORAGE_KEY (the older format).
let versionsInMainKey = false;
// Drops steps, runs and versions that the page cannot show, so a damaged save
// does not stop the studio from loading.
const isObject = value => Boolean(value) && typeof value === 'object';
const cleanSteps = steps => steps.filter(step => isObject(step) && Object.hasOwn(types, step.type)).map(step => ({ ...step, id: String(step.id ?? id()), name: String(step.name ?? ''), description: String(step.description ?? ''), config: String(step.config ?? '') }));
let state;
try {
  const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
  if (isObject(saved) && !Array.isArray(saved.versions)) {
    let versions = null;
    try { versions = JSON.parse(localStorage.getItem(VERSIONS_KEY)); } catch {}
    saved.versions = Array.isArray(versions) ? versions : [];
    savedVersionIds = versionIds(saved.versions.filter(isObject));
  } else if (isObject(saved)) versionsInMainKey = true;
  state = isObject(saved) && Array.isArray(saved.steps) && Array.isArray(saved.runs) ? saved : copy(defaults);
} catch {
  state = copy(defaults);
}
state.name = String(state.name ?? '');
state.steps = cleanSteps(state.steps);
state.runs = state.runs.filter(isObject);
state.versions = state.versions.filter(version => isObject(version) && Array.isArray(version.steps)).map(version => ({ ...version, steps: cleanSteps(version.steps) }));
state.memory = Memory.cleanMemory(state.memory);
let selectedId = state.steps[1]?.id || state.steps[0]?.id;
let currentView = 'editor';
let zoom = 100;
let evaluation = null;
let testInput = null;
let breakpoints = new Set();
let debugLimit = null;
let debugResult = null;
const $ = selector => document.querySelector(selector);
let saveTimer = null;
const save = () => {
  clearTimeout(saveTimer);
  saveTimer = null;
  try {
    const { versions, ...workflow } = state;
    const ids = versionIds(versions);
    if (ids !== savedVersionIds) {
      try {
        localStorage.setItem(VERSIONS_KEY, JSON.stringify(versions));
      } catch (error) {
        // Moving versions out of the older format briefly stores them twice. If
        // that does not fit, keep saving everything in one key as before.
        if (!versionsInMainKey) throw error;
        localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
        updateSaveStatus(true);
        return true;
      }
      savedVersionIds = ids;
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(workflow));
    versionsInMainKey = false;
    updateSaveStatus(true);
    return true;
  } catch {
    updateSaveStatus(false);
    return false;
  }
};
// Typing saves after a short pause instead of on every keystroke, so large
// workflows stay responsive. Pending changes are flushed when the page is hidden.
const scheduleSave = () => {
  if (saveTimer === null) updateSaveStatus(false);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 300);
};
const flushSave = () => { if (saveTimer !== null) save(); };
addEventListener('pagehide', flushSave);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushSave(); });
// One formatter for every date: creating one per call is slow in long lists.
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const date = value => {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? 'Unknown date' : dateFormat.format(parsed);
};
let toastTimer;
function toast(message) {
  const element = $('#toast');
  element.textContent = message;
  element.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => element.classList.remove('show'), 3000);
}
function updateSaveStatus(saved) {
  $('#save-status').innerHTML = saved ? '<span>✓</span> Saved locally' : '<span>!</span> Not saved';
  $('#canvas-save-status').innerHTML = saved ? '<span class="green-dot"></span> All changes saved' : '<span class="save-warning">!</span> Changes not saved';
  $('#save-status').classList.toggle('unsaved', !saved);
  $('#canvas-save-status').classList.toggle('unsaved', !saved);
}
function saveWithFeedback(message) {
  toast(save() ? message : 'Changes not saved. Check browser storage.');
}
function render(focusId) {
  $('#workflow-title').textContent = state.name;
  $('#breadcrumb-name').textContent = state.name;
  $('#run-count').textContent = state.runs.length;
  $('#memory-count').textContent = state.memory.length;
  document.querySelectorAll('.view').forEach(element => element.classList.add('hidden'));
  $(`#${currentView}-view`).classList.remove('hidden');
  document.querySelectorAll('[data-view]').forEach(element => {
    const active = element.dataset.view === currentView;
    element.classList.toggle('active', active);
    if (element.getAttribute('role') === 'tab') element.setAttribute('aria-selected', String(active));
  });
  if (currentView === 'editor') renderEditor(focusId);
  if (currentView === 'activity') renderActivity();
  if (currentView === 'evaluation') renderEvaluation();
  if (currentView === 'monitor') renderMonitor();
  if (currentView === 'test') renderTest();
  if (currentView === 'memory') renderMemory(focusId);
}
// The canvas keeps one button and one connector per step and only adds,
// removes, moves or updates the ones that changed, instead of rebuilding every
// step on each change. This keeps large workflows responsive.
const flowNodes = new Map();
function updateFlowNode(item, step) {
  if (item.type !== step.type) {
    const type = types[step.type];
    item.icon.className = `node-icon ${step.type}`;
    item.icon.textContent = type.icon;
    item.label.textContent = type.label;
    item.type = step.type;
  }
  if (item.name !== step.name) { item.title.textContent = step.name; item.name = step.name; }
}
// Each step has a button and the connector above it; the style sheet hides the
// connector above the first step. The last connector leads to the Add a step
// button.
function syncFlow() {
  const flow = $('#flow');
  if (!$('#add-step')) flow.innerHTML = '<div class="connector"><span>+</span></div><button class="add-step" id="add-step" data-focus-id="add-step">＋ &nbsp; Add a step</button>';
  // Step ids should be unique; a duplicate still gets its own button.
  const seen = new Set();
  const keys = state.steps.map((step, index) => {
    const key = seen.has(step.id) ? `${step.id}\n${index}` : step.id;
    seen.add(key);
    return key;
  });
  const current = new Set(keys);
  for (const [key, item] of flowNodes) {
    if (!current.has(key)) { item.connector.remove(); item.node.remove(); flowNodes.delete(key); }
  }
  let cursor = flow.firstElementChild;
  state.steps.forEach((step, index) => {
    let item = flowNodes.get(keys[index]);
    if (!item) {
      const connector = document.createElement('div');
      connector.className = 'connector';
      connector.innerHTML = '<span>+</span>';
      const node = document.createElement('button');
      node.className = 'flow-node';
      node.dataset.step = step.id;
      node.dataset.focusId = `step-${step.id}`;
      node.innerHTML = '<span class="node-icon"></span><span class="node-copy"><small></small><strong></strong></span><span class="node-dots">···</span>';
      item = { connector, node, icon: node.firstChild, label: node.querySelector('small'), title: node.querySelector('strong'), type: null, name: null };
      flowNodes.set(keys[index], item);
    }
    updateFlowNode(item, step);
    item.node.classList.toggle('selected', step.id === selectedId);
    if (item.connector === cursor) cursor = item.node.nextElementSibling;
    else { flow.insertBefore(item.connector, cursor); flow.insertBefore(item.node, cursor); }
  });
}
function renderEditor(focusId) {
  const flow = $('#flow');
  const details = $('#step-details');
  const activeElement = document.activeElement;
  const editorHadFocus = flow.contains(activeElement) || details.contains(activeElement);
  const focusTarget = focusId || (editorHadFocus ? activeElement.dataset.focusId : null);
  const findFocus = target => {
    if (target?.startsWith('step-')) return flowNodes.get(target.slice(5))?.node;
    if (target === 'add-step') return $('#add-step');
    return [...details.querySelectorAll('[data-focus-id]')].find(element => element.dataset.focusId === target);
  };
  const restoreFocus = () => {
    if (!focusTarget) return;
    const target = findFocus(focusTarget);
    (target?.disabled ? findFocus(`step-${selectedId}`) : target)?.focus();
  };
  syncFlow();
  applyZoom();
  const step = state.steps.find(item => item.id === selectedId);
  if (!step) {
    $('#step-details').innerHTML = '<p class="empty">Select a step to edit its details.</p>';
    restoreFocus();
    return;
  }
  const type = types[step.type];
  const index = state.steps.indexOf(step);
  $('#step-details').innerHTML = `<div class="detail-type"><span class="node-icon ${step.type}">${type.icon}</span><span><strong>${escapeHTML(step.name)}</strong><small>${type.detail}</small></span></div>
    <label class="field"><span>Step name</span><input id="step-name" value="${escapeHTML(step.name)}" maxlength="80"></label>
    <label class="field"><span>Description</span><textarea id="step-description">${escapeHTML(step.description)}</textarea></label>
    <div class="detail-divider"></div>
    <label class="field"><span>${type.field}</span><textarea id="step-config">${escapeHTML(step.config)}</textarea><div class="field-hint">${step.type === 'condition' ? 'This local preview checks whether feedback is non-empty.' : step.type === 'agent' ? 'Instructions are saved with the step. The local preview uses a simple text summary, not an AI model.' : step.type === 'action' ? 'The local preview prepares an output; it does not send a message.' : step.type === 'memory' ? 'Run workflow saves the output of the previous step under this key, replacing the value saved before, and passes it on unchanged. Live test only shows the saved value. Manage saved values in the Memory tab.' : 'This text is used as input when you run the local preview.'}</div></label>
    <div class="detail-divider"></div><div class="detail-bottom"><button class="button secondary" id="move-up" data-focus-id="move-up" ${index === 0 ? 'disabled' : ''}>↑ Move up</button><button class="button secondary" id="move-down" data-focus-id="move-down" ${index === state.steps.length - 1 ? 'disabled' : ''}>↓ Move down</button><button class="button secondary" id="delete-step" data-focus-id="delete-step">Delete</button></div>`;
  ['name', 'description', 'config'].forEach(field => $(`#step-${field}`).addEventListener('input', event => {
    step[field] = event.target.value;
    evaluation = null;
    scheduleSave();
    const item = flowNodes.get(step.id);
    if (item) updateFlowNode(item, step);
    if (field === 'name') $('.detail-type strong').textContent = step.name;
  }));
  $('#move-up').onclick = () => moveStep(index, -1);
  $('#move-down').onclick = () => moveStep(index, 1);
  $('#delete-step').onclick = () => {
    state.steps.splice(index, 1);
    selectedId = state.steps[Math.min(index, state.steps.length - 1)]?.id;
    evaluation = null;
    save(); render(selectedId ? `step-${selectedId}` : 'add-step');
  };
  restoreFocus();
}
function moveStep(index, direction) {
  const target = index + direction;
  [state.steps[index], state.steps[target]] = [state.steps[target], state.steps[index]];
  evaluation = null;
  save(); render();
}
function addStep(type) {
  const [name, description, config] = NL2Flow.TEMPLATES[type];
  const step = { id: id(), type, name, description, config };
  state.steps.push(step);
  selectedId = step.id;
  currentView = 'editor';
  evaluation = null;
  const saved = save();
  render(`step-${step.id}`);
  toast(saved ? `${name} added to your workflow` : 'Changes not saved. Check browser storage.');
}
function openModal(title, content) {
  $('#modal-title').textContent = title;
  $('#modal-content').innerHTML = content;
  $('#modal').showModal();
}
function renderActivity() {
  $('#activity-view').innerHTML = `<div class="panel"><h2>Run history</h2><p>Review local workflow previews and their output.</p><div class="list">${state.runs.length ? state.runs.map(run => `<div class="list-row"><div><strong>${escapeHTML(run.name)}</strong><p>${escapeHTML(date(run.at))} · ${run.steps} steps processed</p><p>${escapeHTML(run.output)}</p></div><span class="badge">${escapeHTML(run.status)}</span></div>`).join('') : '<div class="empty">No runs yet. Run your workflow to see its history here.</div>'}</div></div>`;
}
function renderEvaluation() {
  $('#evaluation-view').innerHTML = `<div class="panel"><h2>Evaluations</h2><p>Check whether your workflow is ready for a local preview.</p><div style="margin-top:20px"><button class="button primary" id="evaluate-button">Run evaluation</button></div>${evaluation ? `<div class="evaluation-result">${evaluation.map(item => `${item.ok ? '✓' : '○'} &nbsp; ${escapeHTML(item.text)}`).join('<br>')}</div>` : '<div class="empty">No evaluation yet. Run a check to see your results.</div>'}</div>`;
  $('#evaluate-button').onclick = () => {
    evaluation = [
      { ok: state.steps[0]?.type === 'trigger', text: 'Workflow starts with a trigger' },
      { ok: state.steps.some(step => step.type === 'action'), text: 'Workflow has an output action' },
      { ok: state.steps.every(step => step.name.trim()), text: 'Every step has a name' },
      { ok: Boolean(state.steps.find(step => step.type === 'trigger')?.config.trim()), text: 'Sample feedback is provided' },
    ];
    renderEvaluation();
  };
}
function renderMonitor() {
  const completed = state.runs.filter(run => run.status === 'Completed').length;
  const rate = state.runs.length ? `${Math.round(completed / state.runs.length * 100)}%` : '—';
  $('#monitor-view').innerHTML = `<div class="panel"><h2>Monitoring dashboard</h2><p>A snapshot of workflow previews in this browser.</p><div class="metrics"><div class="metric"><small>Total runs</small><strong>${state.runs.length}</strong></div><div class="metric"><small>Completed runs</small><strong>${completed}</strong></div><div class="metric"><small>Completion rate</small><strong>${rate}</strong></div></div><h3>Recent activity</h3><div class="list">${state.runs.length ? state.runs.slice(0, 5).map(run => `<div class="list-row"><div><strong>${escapeHTML(run.name)}</strong><p>${escapeHTML(date(run.at))}</p></div><span class="badge">${escapeHTML(run.status)}</span></div>`).join('') : '<div class="empty">Your activity will appear here after your first run.</div>'}</div></div>`;
}
function renderMemory(focusId) {
  const count = state.memory.length;
  const rows = state.memory.map(entry => `<div class="list-row memory-row"><div><strong>${escapeHTML(entry.key)}</strong><p class="memory-value">${escapeHTML(entry.value || '(empty)')}</p><p>Updated ${escapeHTML(date(entry.at))}</p></div><div class="version-actions"><button class="button secondary" data-edit-memory="${escapeHTML(entry.key)}" aria-label="Edit ${escapeHTML(entry.key)}">Edit</button><button class="button secondary" data-forget-memory="${escapeHTML(entry.key)}" aria-label="Delete ${escapeHTML(entry.key)}">Delete</button></div></div>`).join('');
  $('#memory-view').innerHTML = `<div class="panel"><h2>Memory</h2><p>Values this workflow remembers between runs. When you run the workflow, each Memory step saves the output of the step before it under its key. Live test shows saved values but does not change them. Memory is stored in this browser and keeps up to ${Memory.MAX_ENTRIES} keys; when it is full, the key updated longest ago is removed.</p><form class="memory-form" id="memory-form"><input id="memory-key" maxlength="${Memory.MAX_KEY_LENGTH}" aria-label="Memory key" placeholder="Key" required><textarea id="memory-value" maxlength="${Memory.MAX_VALUE_LENGTH}" aria-label="Value" placeholder="Value" rows="2"></textarea><button class="button primary" type="submit" data-focus-id="memory-save">Save</button></form><div class="memory-summary"><span id="memory-usage">${count} of ${Memory.MAX_ENTRIES} keys used</span><button class="button secondary" id="memory-clear" data-focus-id="memory-clear" ${count ? '' : 'disabled'}>Clear memory</button></div><div class="list">${rows || '<div class="empty">Nothing remembered yet. Add a Memory step and run the workflow, or save a value above.</div>'}</div></div>`;
  $('#memory-form').onsubmit = event => {
    event.preventDefault();
    const key = Memory.normalizeKey($('#memory-key').value);
    if (!key) { toast('Enter a key to save'); $('#memory-key').focus(); return; }
    state.memory = Memory.remember(state.memory, key, $('#memory-value').value);
    const saved = save();
    render('memory-key');
    toast(saved ? `Saved “${key}” to memory` : 'Changes not saved. Check browser storage.');
  };
  $('#memory-clear').onclick = () => {
    if (!confirm(`Clear all ${count} remembered values? This cannot be undone.`)) return;
    state.memory = [];
    const saved = save();
    render();
    $('#memory-key').focus();
    toast(saved ? 'Memory cleared' : 'Changes not saved. Check browser storage.');
  };
  if (focusId) $(`#${focusId}`)?.focus();
}
function runWorkflow() {
  const result = Runner.runSteps(state.steps, undefined, { memory: state.memory });
  if (result.error) { toast(result.error); return; }
  state.memory = result.memory;
  state.runs.unshift({ id: id(), name: state.name, at: new Date().toISOString(), status: result.status, steps: result.steps, output: result.output });
  state.runs = state.runs.slice(0, 100);
  const saved = save();
  currentView = 'activity'; render();
  toast(saved ? 'Local preview finished' : 'Preview finished, but changes were not saved.');
}
const sampleInput = () => (state.steps[0]?.type === 'trigger' ? state.steps[0].config : '');
function renderTestResult() {
  cancelAnimationFrame(testFrame);
  const debugging = debugLimit !== null;
  const result = Runner.runSteps(state.steps, testInput ?? sampleInput(), debugging ? { limit: debugLimit, memory: state.memory } : { memory: state.memory });
  debugResult = result;
  const paused = result.status === 'Paused';
  const focusedBreakpoint = document.activeElement?.dataset?.breakpoint;
  const statusClass = result.status === 'Completed' ? '' : 'warning';
  const pausedStep = paused ? result.trace[result.paused] : null;
  const summary = paused ? `Next: step ${result.paused + 1}, ${escapeHTML(pausedStep.name)} · ${result.steps} of ${result.trace.length} steps processed` : `${result.steps} of ${result.trace.length} steps processed${debugging ? ' · Debug run finished' : ''}`;
  const io = item => (debugging && (item.status !== 'Pending' || result.trace.indexOf(item) === result.paused) && item.status !== 'Skipped' ? `<p class="debug-input"><span>Input</span> ${escapeHTML(item.input || '—')}</p>` : '');
  const label = (item, index) => (paused && index === result.paused ? 'Paused here' : item.status);
  const variables = debugging ? `<div class="debug-variables"><small>VARIABLES</small><dl>${Object.entries(result.variables).map(([name, value]) => `<dt>${escapeHTML(name)}</dt><dd>${escapeHTML(value || '(empty)')}</dd>`).join('')}</dl></div>` : '';
  $('#test-result').innerHTML = result.error ? `<p class="empty">${escapeHTML(result.error)}</p>` : `<div class="test-summary"><span class="badge ${statusClass}">${escapeHTML(result.status)}</span> ${summary}</div><ol class="test-trace">${result.trace.map((item, index) => `<li class="test-step ${item.status.toLowerCase()}${paused && index === result.paused ? ' current' : ''}"><button class="breakpoint ${breakpoints.has(item.id) ? 'on' : ''}" data-breakpoint="${escapeHTML(item.id)}" aria-pressed="${breakpoints.has(item.id)}" aria-label="Breakpoint on ${escapeHTML(item.name)}" title="Toggle breakpoint"></button><span class="node-icon ${escapeHTML(item.type)}">${types[item.type]?.icon ?? ''}</span><div><strong>${escapeHTML(item.name)}</strong> <small>${escapeHTML(label(item, index))}</small>${io(item)}<p>${escapeHTML(item.output || '—')}</p></div></li>`).join('')}</ol>${variables}<div class="test-output"><small>${paused ? 'OUTPUT SO FAR' : 'FINAL OUTPUT'}</small><p>${escapeHTML(result.output || '(empty)')}</p></div>`;
  if (focusedBreakpoint) [...document.querySelectorAll('[data-breakpoint]')].find(element => element.dataset.breakpoint === focusedBreakpoint)?.focus();
  $('#debug-start').hidden = debugging;
  ['#debug-step', '#debug-continue', '#debug-restart', '#debug-stop'].forEach(selector => { $(selector).hidden = !debugging; });
  $('#debug-start').disabled = Boolean(result.error);
  $('#debug-step').disabled = $('#debug-continue').disabled = !paused;
}
function startDebugging() {
  const first = Runner.nextPause(state.steps, -1, breakpoints);
  debugLimit = first < state.steps.length ? first : 0;
  renderTestResult();
}
let testFrame;
function renderTest() {
  const usesSample = testInput === null;
  $('#test-view').innerHTML = `<div class="panel"><h2>Live test</h2><p>Try your workflow with different input. Results update as you type and are not added to run history or saved to memory.</p><label class="field test-input"><span>Test input</span><textarea id="test-input" placeholder="Enter feedback to test with...">${escapeHTML(testInput ?? sampleInput())}</textarea></label><div class="test-actions"><button class="button secondary" id="test-reset" ${usesSample ? 'disabled' : ''}>Use sample feedback</button></div><div class="debug-toolbar" role="toolbar" aria-label="Debugger"><strong>Debugger</strong><button class="button primary" id="debug-start">▷ Start debugging</button><button class="button secondary" id="debug-step">↓ Step</button><button class="button secondary" id="debug-continue">▷ Continue</button><button class="button secondary" id="debug-restart">↻ Restart</button><button class="button secondary" id="debug-stop">■ Stop debugging</button><span class="debug-hint">Click the circle next to a step to set a breakpoint. Debugging pauses at the first breakpoint, or before the first step if none are set.</span></div><div id="test-result" aria-live="polite"></div></div>`;
  $('#test-input').addEventListener('input', event => {
    testInput = event.target.value;
    $('#test-reset').disabled = false;
    cancelAnimationFrame(testFrame);
    testFrame = requestAnimationFrame(renderTestResult);
  });
  $('#test-reset').onclick = () => { testInput = null; renderTest(); $('#test-input').focus(); };
  $('#debug-start').onclick = () => { startDebugging(); (debugResult.status === 'Paused' ? $('#debug-step') : $('#debug-restart')).focus(); };
  $('#debug-restart').onclick = startDebugging;
  const advance = limitFor => () => {
    if (!Number.isInteger(debugResult?.paused)) return;
    debugLimit = limitFor(debugResult.paused);
    renderTestResult();
    if (document.activeElement?.disabled || document.activeElement === document.body) $('#debug-restart').focus();
  };
  $('#debug-step').onclick = advance(paused => paused + 1);
  $('#debug-continue').onclick = advance(paused => Runner.nextPause(state.steps, paused, breakpoints));
  $('#debug-stop').onclick = () => { debugLimit = null; renderTestResult(); $('#debug-start').focus(); };
  $('#test-result').onclick = event => {
    const toggle = event.target.closest('[data-breakpoint]');
    if (!toggle) return;
    const stepId = toggle.dataset.breakpoint;
    if (!breakpoints.delete(stepId)) breakpoints.add(stepId);
    renderTestResult();
  };
  renderTestResult();
}
document.addEventListener('click', event => {
  const view = event.target.closest('[data-view]');
  if (view) { currentView = view.dataset.view; render(); return; }
  const node = event.target.closest('[data-step]');
  if (node) { selectedId = node.dataset.step; renderEditor(); return; }
  if (event.target.closest('#add-step')) {
    openModal('Add a step', '<p>Choose the kind of step to add to your workflow.</p><div class="list"><button class="button secondary" data-add="trigger">ϟ &nbsp; Trigger</button> <button class="button secondary" data-add="agent">✦ &nbsp; Agent</button> <button class="button secondary" data-add="condition">⑂ &nbsp; Condition</button> <button class="button secondary" data-add="action">➤ &nbsp; Action</button> <button class="button secondary" data-add="memory">◈ &nbsp; Memory</button></div>');
  }
  const add = event.target.closest('[data-add]');
  if (add) { $('#modal').close(); addStep(add.dataset.add); }
  const editMemory = event.target.closest('[data-edit-memory]');
  if (editMemory) {
    const entry = Memory.recall(state.memory, editMemory.dataset.editMemory);
    if (entry) { $('#memory-key').value = entry.key; $('#memory-value').value = entry.value; $('#memory-value').focus(); }
  }
  const forgetMemory = event.target.closest('[data-forget-memory]');
  if (forgetMemory) {
    const key = forgetMemory.dataset.forgetMemory;
    state.memory = Memory.forget(state.memory, key);
    const saved = save();
    render();
    $('#memory-key').focus();
    toast(saved ? `Deleted “${key}” from memory` : 'Changes not saved. Check browser storage.');
  }
  const restore = event.target.closest('[data-restore]');
  if (restore) {
    const version = Versions.findVersion(state.versions, restore.dataset.restore);
    if (version) {
      const backup = Versions.restoreVersion(state, version.id, { id: id() });
      selectedId = state.steps[0]?.id;
      evaluation = null;
      const saved = save();
      $('#modal').close();
      currentView = 'editor';
      render(selectedId ? `step-${selectedId}` : 'add-step');
      toast(!saved ? 'Changes not saved. Check browser storage.' : backup ? `Version ${version.number} restored. Unsaved changes were kept as Version ${backup.number}.` : `Version ${version.number} restored`);
    }
  }
  const remove = event.target.closest('[data-delete-version]');
  if (remove) {
    const version = Versions.findVersion(state.versions, remove.dataset.deleteVersion);
    if (version && confirm(`Delete Version ${version.number}? This cannot be undone.`)) {
      Versions.deleteVersion(state, version.id);
      const saved = save();
      renderVersions();
      toast(saved ? `Version ${version.number} deleted` : 'Changes not saved. Check browser storage.');
    }
  }
});
$('#run-button').onclick = runWorkflow;
$('#close-modal').onclick = () => $('#modal').close();
function changeDetails(diff) {
  if (!Versions.hasChanges(diff)) return '<p>Identical to the current workflow.</p>';
  const names = items => items.map(escapeHTML).join(', ');
  return `<ul class="version-changes">${[
    diff.renamed ? `<li>Workflow renamed to “${escapeHTML(state.name)}”</li>` : '',
    diff.added.length ? `<li>Added: ${names(diff.added)}</li>` : '',
    diff.removed.length ? `<li>Removed: ${names(diff.removed)}</li>` : '',
    diff.edited.length ? `<li>Edited: ${names(diff.edited)}</li>` : '',
    diff.reordered ? '<li>Steps reordered</li>' : '',
  ].join('')}</ul>`;
}
function renderVersions() {
  const base = Versions.baseVersion(state);
  const pending = base ? Versions.diffWorkflows(base, state) : null;
  const unsaved = !base || Versions.hasChanges(pending);
  const status = !base ? 'No versions saved yet. Save one to start tracking changes.' : unsaved ? `Unsaved changes since Version ${base.number}: ${Versions.summarizeChanges(pending)}.` : `Current workflow matches Version ${base.number}.`;
  const rows = state.versions.map((version, index) => {
    const previous = state.versions[index + 1];
    const changes = previous ? `Changes: ${Versions.summarizeChanges(Versions.diffWorkflows(previous, version))}` : 'Oldest saved version';
    const current = !unsaved && version.id === base.id;
    return `<div class="list-row version-row"><div><strong>Version ${escapeHTML(version.number)}</strong>${current ? ' <span class="badge">Current</span>' : ''}${version.note ? `<p class="version-note">${escapeHTML(version.note)}</p>` : ''}<p>${escapeHTML(date(version.at))} · ${version.steps.length} steps · ${escapeHTML(changes)}</p><details><summary>Compare with current workflow</summary>${changeDetails(Versions.diffWorkflows(version, state))}</details></div><div class="version-actions"><button class="button secondary" data-restore="${escapeHTML(version.id)}">Restore</button><button class="button secondary" data-delete-version="${escapeHTML(version.id)}" aria-label="Delete Version ${escapeHTML(version.number)}">Delete</button></div></div>`;
  }).join('');
  $('#modal-content').innerHTML = `<p>Save a snapshot of your workflow with a note about what changed, compare versions with your current workflow, or restore a previous version. Restoring keeps any unsaved changes as a new version. Versions are stored in this browser.</p><p class="version-status ${unsaved ? 'unsaved' : ''}" id="version-status">${escapeHTML(status)}</p><form class="version-form" id="version-form"><input id="version-note" maxlength="${Versions.MAX_NOTE_LENGTH}" aria-label="Version note" placeholder="Describe what changed (optional)"><button class="button primary" type="submit">Save current version</button></form><div class="list">${rows || '<div class="empty">No saved versions yet.</div>'}</div>`;
  $('#version-form').onsubmit = event => {
    event.preventDefault();
    if (base && !unsaved) { toast(`No changes since Version ${base.number}`); return; }
    const version = Versions.saveVersion(state, { id: id(), note: $('#version-note').value });
    $('#modal').close();
    saveWithFeedback(`Version ${version.number} saved`);
  };
}
$('#versions-button').onclick = () => {
  openModal('Version history', '');
  renderVersions();
};
$('#prompt-form').onsubmit = event => {
  event.preventDefault();
  const reply = $('#assistant-reply');
  const result = NL2Flow.interpret($('#prompt').value, state, { id });
  reply.classList.toggle('error', !result.ok);
  if (!result.ok) { reply.textContent = result.error; return; }
  $('#prompt').value = '';
  state.name = result.workflow.name;
  state.steps = result.workflow.steps;
  if (result.selectedId) selectedId = result.selectedId;
  else if (!state.steps.some(step => step.id === selectedId)) selectedId = undefined;
  let message = result.message;
  if (result.changed) {
    evaluation = null;
    if (!save()) message += ' Changes not saved. Check browser storage.';
  }
  reply.textContent = message;
  currentView = 'editor';
  render();
};
function applyZoom() {
  $('#flow').style.zoom = `${zoom}%`;
  $('#zoom-label').textContent = `${zoom}%`;
}
function changeZoom(value) { zoom = Math.max(70, Math.min(120, value)); applyZoom(); }
$('#zoom-in').onclick = () => changeZoom(zoom + 10);
$('#zoom-out').onclick = () => changeZoom(zoom - 10);
$('#fit-canvas').onclick = $('#fit-button').onclick = () => changeZoom(100);
$('#reset-button').onclick = () => {
  if (confirm('Reset the demo? This removes your local workflow, versions, run history and memory.')) {
    state = copy(defaults); selectedId = 'summarize'; evaluation = null; testInput = null; breakpoints = new Set(); debugLimit = null;
    const saved = save();
    render('step-summarize');
    toast(saved ? 'Demo reset' : 'Changes not saved. Check browser storage.');
  }
};
$('#help-button').onclick = $('#header-help').onclick = () => openModal('Welcome to Open Workflows', '<p>Select a step on the canvas to edit it. Add steps with the button or describe a change to the assistant: it can add steps (“add a condition after step 1”), show them (“show the steps”), update them (“rename step 2 to Triage”, “move the condition up”) and delete them (“delete the last step”). Run workflow creates a local preview; it does not call an AI model or send messages. Memory steps remember a value between runs; view, edit and clear it in the Memory tab. Save versions and view your run history in this browser.</p>');
$('#embed-button').onclick = () => {
  const code = `<iframe src="${location.origin}${location.pathname}?embed" title="Open Workflows canvas" width="100%" height="640" style="border:0;max-width:100%"></iframe>`;
  openModal('Embed the workflow canvas', `<p>Paste this code into any web page to show only the workflow canvas, where visitors can view the steps, add steps and zoom. It works in desktop, tablet and mobile browsers. Add <code>&amp;theme=light</code> or <code>&amp;theme=dark</code> to the address to choose a theme. Workflows changed in an embedded canvas are saved in the visitor's browser; most current browsers keep them separate for each site that embeds it.</p><textarea class="embed-code" id="embed-code" readonly aria-label="Embed code">${escapeHTML(code)}</textarea><div class="embed-actions"><button class="button primary" id="copy-embed">Copy code</button></div><p id="embed-status" role="status" aria-live="polite"></p>`);
  const embedCode = $('#embed-code');
  const status = $('#embed-status');
  $('#copy-embed').onclick = () => {
    const fallback = () => { embedCode.select(); status.textContent = 'Select the code and copy it'; };
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(code).then(() => { status.textContent = 'Embed code copied'; }, fallback);
    else fallback();
  };
};
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]').content = theme === 'light' ? '#f4f5fb' : '#07080f';
  $('#theme-toggle').setAttribute('aria-label', `Switch to ${theme === 'light' ? 'dark' : 'light'} theme`);
}
$('#theme-toggle').onclick = () => {
  const theme = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  applyTheme(theme);
  try { localStorage.setItem('open-workflows-theme', theme); } catch {}
};
applyTheme(document.documentElement.dataset.theme === 'light' ? 'light' : 'dark');
render();

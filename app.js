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
  condition: { label: 'CONDITION', icon: '⑂', detail: 'Decision point', field: 'Note' },
  action: { label: 'ACTION', icon: '➤', detail: 'Output', field: 'Destination label' },
  memory: { label: 'MEMORY', icon: '◈', detail: 'Remember between runs', field: 'Memory key' },
  else: { label: 'OTHERWISE', icon: '↳', detail: 'When the condition does not pass', field: null },
  merge: { label: 'MERGE', icon: '∪', detail: 'Where paths continue together', field: null },
  loop: { label: 'LOOP', icon: '↻', detail: 'Repeat for every item', field: 'Items' },
  code: { label: 'CODE', icon: '{}', detail: 'Transform with JavaScript', field: 'JavaScript' },
  approval: { label: 'APPROVAL', icon: '✓', detail: 'Wait for a person', field: 'Question' },
  workflow: { label: 'SUB-WORKFLOW', icon: '▣', detail: 'Run another workflow', field: 'Workflow name' },
  error: { label: 'ERROR PATH', icon: '!', detail: 'Runs when a step fails', field: null },
};
const copy = value => JSON.parse(JSON.stringify(value));
const escapeHTML = value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
const Versions = window.WorkflowVersions;
const Runner = window.WorkflowRunner;
const Memory = window.WorkflowMemory;
const NL2Flow = window.WorkflowNL2Flow;
const Schema = window.WorkflowSchema;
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
const cleanSteps = steps => steps.filter(step => isObject(step) && Object.hasOwn(types, step.type)).map(step => ({ ...Object.fromEntries(Object.entries(step).filter(([, value]) => value !== null && value !== undefined).map(([key, value]) => [key, String(value)])), id: String(step.id ?? id()), name: String(step.name ?? ''), description: String(step.description ?? ''), config: String(step.config ?? '') }));
function cleanWorkflow(saved) {
  return {
    ...saved,
    id: String(saved.id || id()),
    name: String(saved.name ?? ''),
    tags: Schema.cleanTags(saved.tags),
    steps: cleanSteps(saved.steps),
    runs: (Array.isArray(saved.runs) ? saved.runs : []).filter(isObject),
    versions: (Array.isArray(saved.versions) ? saved.versions : []).filter(version => isObject(version) && Array.isArray(version.steps)).map(version => ({ ...version, steps: cleanSteps(version.steps) })),
    memory: Memory.cleanMemory(saved.memory),
  };
}
let state;
// True when the workflow has no id in storage yet. It is saved once at the start,
// so that all tabs agree which workflow it is.
let needsId = false;
try {
  const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
  if (isObject(saved) && !Array.isArray(saved.versions)) {
    let versions = null;
    try { versions = JSON.parse(localStorage.getItem(VERSIONS_KEY)); } catch {}
    saved.versions = Array.isArray(versions) ? versions : [];
    savedVersionIds = versionIds(saved.versions.filter(isObject));
  } else if (isObject(saved)) versionsInMainKey = true;
  const usable = isObject(saved) && Array.isArray(saved.steps) && Array.isArray(saved.runs);
  needsId = saved === null || (usable && !saved.id);
  state = usable ? saved : copy(defaults);
} catch {
  state = copy(defaults);
}
state = cleanWorkflow(state);
loadLibrary();
const undoLog = window.WorkflowHistory.createHistory(state);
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
// True after a save failed: the page has changes that are not in storage.
let unsaved = false;
const save = () => {
  clearTimeout(saveTimer);
  saveTimer = null;
  unsaved = true;
  syncStorage();
  let before;
  try {
    if (!claimStorage()) throw new Error('The storage is full');
    const { versions, ...workflow } = state;
    const ids = versionIds(versions);
    if (ids !== savedVersionIds) {
      before = localStorage.getItem(VERSIONS_KEY);
      try {
        localStorage.setItem(VERSIONS_KEY, JSON.stringify(versions));
      } catch (error) {
        // Moving versions out of the older format briefly stores them twice. If
        // that does not fit, keep saving everything in one key as before.
        if (!versionsInMainKey) throw error;
        localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
        unclaimed = null;
        rememberStorage();
        unsaved = false;
        updateSaveStatus(true);
        return true;
      }
      savedVersionIds = ids;
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(workflow));
    versionsInMainKey = false;
    unclaimed = null;
    rememberStorage();
    unsaved = false;
    updateSaveStatus(true);
    return true;
  } catch {
    // The stored workflow was not replaced, so its versions must stay as well.
    if (before !== undefined) {
      savedVersionIds = null;
      try { if (before === null) localStorage.removeItem(VERSIONS_KEY); else localStorage.setItem(VERSIONS_KEY, before); } catch {}
    }
    rememberStorage();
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
// Call after each change to the name or steps, so it can be undone. Changes with
// the same `group`, such as typing in one field, are undone together.
function changed(group) {
  evaluation = null;
  undoLog.record(state, group);
  updateUndoButtons();
}
function updateUndoButtons() {
  $('#undo-button').disabled = !undoLog.canUndo;
  $('#redo-button').disabled = !undoLog.canRedo;
}
function timeTravel(direction) {
  const earlier = undoLog[direction]();
  if (!earlier) return;
  const nameError = workflowNameError(earlier.name, state, allWorkflows());
  if (nameError) {
    undoLog[direction === 'undo' ? 'redo' : 'undo']();
    toast(nameError);
    return;
  }
  const focus = document.activeElement?.id;
  Object.assign(state, earlier);
  if (!state.steps.some(step => step.id === selectedId)) selectedId = state.steps[0]?.id;
  evaluation = null;
  const saved = save();
  render();
  if (['undo-button', 'redo-button'].includes(focus)) {
    const button = focus === 'undo-button' ? $('#undo-button') : $('#redo-button');
    (button.disabled ? $(focus === 'undo-button' ? '#redo-button' : '#undo-button') : button).focus();
  }
  if (!saved) toast(NOT_SAVED);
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
  updateUndoButtons();
  if (currentView === 'editor') renderEditor(focusId);
  if (currentView === 'library') renderLibrary();
  if (currentView === 'automation') renderAutomation();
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
function updateFlowNode(item, step, { depth, problem }) {
  if (item.type !== step.type) {
    const type = types[step.type];
    item.icon.className = `node-icon ${step.type}`;
    item.icon.textContent = type.icon;
    item.label.textContent = type.label;
    item.type = step.type;
  }
  if (item.depth !== depth) { item.node.style.setProperty('--depth', Math.min(depth, 5)); item.depth = depth; }
  if (item.problem !== problem) {
    item.node.classList.toggle('invalid', Boolean(problem));
    item.node.title = problem;
    item.note.textContent = problem ? 'Needs attention' : '';
    item.problem = problem;
  }
  if (item.name !== step.name) { item.title.textContent = step.name; item.name = step.name; }
}
// The first problem and the depth of every step. Steps in a branch, loop or
// error path are indented.
function layoutOf(steps) {
  const problems = new Map();
  for (const { index, message } of Schema.problems(steps, { workflows: allWorkflows() })) if (!problems.has(index)) problems.set(index, message);
  return Schema.structure(steps).depth.map((depth, index) => ({ depth, problem: problems.get(index) || '' }));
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
  const layout = layoutOf(state.steps);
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
      node.innerHTML = '<span class="node-icon"></span><span class="node-copy"><small></small><strong></strong><em></em></span><span class="node-dots">···</span>';
      item = { connector, node, icon: node.firstChild, label: node.querySelector('small'), title: node.querySelector('strong'), note: node.querySelector('em'), type: null, name: null, depth: null, problem: '' };
      flowNodes.set(keys[index], item);
    }
    updateFlowNode(item, step, layout[index]);
    item.node.classList.toggle('selected', step.id === selectedId);
    if (item.connector === cursor) cursor = item.node.nextElementSibling;
    else { flow.insertBefore(item.connector, cursor); flow.insertBefore(item.node, cursor); }
  });
}
function hintFor(step) {
  if (step.type === 'trigger') return step.start ? 'This text is the sample input for previews. The workflow starts this way after you publish it in the Automation tab.' : 'This text is used as input when you run the local preview.';
  if (step.type === 'agent') return 'Instructions are saved with the step. Runs use a simple text summary, not an AI model.';
  if (step.type === 'condition') return 'The note is for people. The test below decides whether the workflow continues. Upper and lower case count as the same.';
  if (step.type === 'action') return step.kind ? 'Previews do not send anything. The automation server performs this action when the workflow is published.' : 'Prepares an output from this text and the previous output. Nothing is sent.';
  if (step.type === 'memory') return 'Run workflow saves the output of the previous step under this key, replacing the value saved before, and passes it on unchanged. Live test only shows the saved value. Manage saved values in the Memory tab.';
  if (step.type === 'loop') return 'A JSON list or one item per line; empty means the previous output. The steps up to Merge run once for every item as {{item}}.';
  if (step.type === 'code') return 'Return the new output. You can read input, feedback, item, vars and steps. The code cannot reach the page, network or files.';
  if (step.type === 'approval') return 'Run workflow waits in Run history until someone approves or rejects. Rejecting ends the run.';
  if (step.type === 'workflow') return 'The name of a workflow in your library. Its final output becomes the output of this step.';
  if (step.type === 'merge') return 'After a branch, continues with the path that ran. After a loop, joins the outputs of all items, one per line.';
  if (step.type === 'else') return 'The steps from here to Merge run when the condition above does not pass.';
  return 'The steps below run only when a step above fails after its retries. Use {{error.step}} and {{error.message}}.';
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
  const usesMainText = type.field && !(step.type === 'action' && step.kind);
  const control = ({ key, label, options, placeholder = '', multiline }) => {
    const attributes = `data-setting="${key}" data-focus-id="setting-${key}"`;
    if (options) return `<label class="field"><span>${label}</span><select ${attributes}>${options.map(([value, text]) => `<option value="${escapeHTML(value)}" ${value === (step[key] || '') ? 'selected' : ''}>${escapeHTML(text)}</option>`).join('')}</select></label>`;
    if (multiline) return `<label class="field"><span>${label}</span><textarea ${attributes} placeholder="${escapeHTML(placeholder)}">${escapeHTML(step[key])}</textarea></label>`;
    return `<label class="field"><span>${label}</span><input ${attributes} placeholder="${escapeHTML(placeholder)}" value="${escapeHTML(step[key])}"></label>`;
  };
  const mainText = step.type === 'workflow'
    ? `<input id="step-config" list="workflow-names" value="${escapeHTML(step.config)}"><datalist id="workflow-names">${library.map(item => `<option value="${escapeHTML(item.name)}"></option>`).join('')}</datalist>`
    : `<textarea id="step-config" ${step.type === 'code' ? 'class="code-input" spellcheck="false"' : ''}>${escapeHTML(step.config)}</textarea>`;
  const settings = Schema.fieldsOf(step);
  $('#step-details').innerHTML = `<div class="detail-type"><span class="node-icon ${step.type}">${type.icon}</span><span><strong>${escapeHTML(step.name)}</strong><small>${type.detail}</small></span></div>
    <p class="step-problem" id="step-problem" role="status"></p>
    <label class="field"><span>Step name</span><input id="step-name" value="${escapeHTML(step.name)}" maxlength="80"></label>
    <label class="field"><span>Description</span><textarea id="step-description">${escapeHTML(step.description)}</textarea></label>
    <div class="detail-divider"></div>
    ${usesMainText ? `<label class="field"><span>${type.field}</span>${mainText}</label>` : ''}<div class="field-hint">${hintFor(step)}</div>
    ${settings.map(control).join('')}
    ${usesMainText || settings.length ? '<details class="references" id="references"><summary>Use results of other steps</summary><div></div></details>' : ''}
    <div class="detail-divider"></div><div class="detail-bottom"><button class="button secondary" id="move-up" data-focus-id="move-up" ${index === 0 ? 'disabled' : ''}>↑ Move up</button><button class="button secondary" id="move-down" data-focus-id="move-down" ${index === state.steps.length - 1 ? 'disabled' : ''}>↓ Move down</button><button class="button secondary" id="delete-step" data-focus-id="delete-step">Delete</button></div>`;
  const showProblem = problem => { const element = $('#step-problem'); if (element.textContent !== problem) element.textContent = problem; };
  showProblem(layoutOf(state.steps)[index].problem);
  const edit = (field, value) => {
    if (step.type === 'condition' && field === 'otherwise' && (step.otherwise === 'branch') !== (value === 'branch')) {
      changeConditionBranch(state.steps, index, value === 'branch');
    }
    if (value === '' && !['name', 'description', 'config'].includes(field)) delete step[field];
    else step[field] = value;
    changed(`${step.id}/${field}`);
    scheduleSave();
    // An edit can also fix or break references in other steps.
    const layout = layoutOf(state.steps);
    state.steps.forEach((item, at) => { const node = flowNodes.get(item.id); if (node) updateFlowNode(node, item, layout[at]); });
    showProblem(layout[index].problem);
    if (field === 'name') $('.detail-type strong').textContent = step.name;
  };
  const isReferenceField = element => element?.tagName === 'TEXTAREA' || (element?.tagName === 'INPUT' && ['text', 'search', 'url', 'tel', 'password'].includes(element.type));
  let lastField = [$('#step-config'), ...details.querySelectorAll('textarea[data-setting],input[data-setting]')].find(isReferenceField);
  const watch = (element, field) => {
    element.addEventListener('focus', () => { if (field !== 'name' && field !== 'description' && isReferenceField(element)) lastField = element; });
    element.addEventListener('input', () => {
      edit(field, element.value);
      // Choosing an option can show or hide other settings.
      if (element.tagName === 'SELECT' || field === 'retries') { const shown = Schema.fieldsOf(step).map(item => item.key).join(); if (shown !== settings.map(item => item.key).join() || field === 'kind' || field === 'otherwise') renderEditor(`setting-${field}`); }
    });
  };
  ['name', 'description', 'config'].forEach(field => { const element = $(`#step-${field}`); if (element) watch(element, field); });
  details.querySelectorAll('[data-setting]').forEach(element => watch(element, element.dataset.setting));
  const references = $('#references');
  if (references) {
    references.ontoggle = () => {
      if (!references.open) return;
      const names = Schema.slugs(state.steps).slice(0, index).filter((_, at) => !['else', 'merge', 'error'].includes(state.steps[at].type));
      const saved = state.steps.slice(0, index).map(item => (item.saveAs || '').trim()).filter(Boolean);
      const all = [...new Set(['feedback', 'output', ...(Schema.structure(state.steps).depth[index] ? ['item', 'index', 'error.message', 'error.step'] : []), ...saved, ...names])];
      const example = names.length ? `${names.at(-1)}.output.id` : 'feedback.id';
      references.lastElementChild.innerHTML = `<p>Click to insert. Add a field of a JSON result after a dot, for example {{${example}}}.</p>${all.map(name => `<button type="button" class="tag" data-reference="{{${escapeHTML(name)}}}">${escapeHTML(name)}</button>`).join(' ')}`;
    };
    references.onclick = event => {
      const button = event.target.closest('[data-reference]');
      if (!button || !lastField) return;
      lastField.setRangeText(button.dataset.reference, lastField.selectionStart, lastField.selectionEnd, 'end');
      lastField.dispatchEvent(new Event('input', { bubbles: true }));
      lastField.focus();
    };
  }
  $('#move-up').onclick = () => moveStep(index, -1);
  $('#move-down').onclick = () => moveStep(index, 1);
  $('#delete-step').onclick = () => {
    state.steps = Schema.removeStep(state.steps, index);
    selectedId = state.steps[Math.min(index, state.steps.length - 1)]?.id;
    changed();
    save(); render(selectedId ? `step-${selectedId}` : 'add-step');
  };
  restoreFocus();
}
function moveStep(index, direction) {
  const target = index + direction;
  [state.steps[index], state.steps[target]] = [state.steps[target], state.steps[index]];
  changed();
  save(); render();
}
function changeConditionBranch(steps, index, branch) {
  if (branch) {
    const [name, description, config] = NL2Flow.TEMPLATES.merge;
    steps.splice(index + 1, 0, { id: id(), type: 'merge', name, description, config });
  } else {
    const block = Schema.structure(steps).blocks.get(index);
    for (const at of [block?.end, block?.otherwise].filter(Number.isInteger).sort((a, b) => b - a)) steps.splice(at, 1);
  }
}
// Adds one or more kinds of steps. They go after the selected step when it is
// part of a branch, loop or error path, and otherwise at the end.
function addSteps(kinds) {
  if (kinds.includes('error') && state.steps.some(step => step.type === 'error')) { toast('This workflow already has an error path'); return; }
  const steps = kinds.map(type => { const [name, description, config] = NL2Flow.TEMPLATES[type]; return { id: id(), type, name, description, config, ...(kinds.length === 3 && type === 'condition' ? { otherwise: 'branch' } : {}) }; });
  const { depth } = Schema.structure(state.steps);
  const at = state.steps.findIndex(step => step.id === selectedId);
  const inside = at !== -1 && (depth[at] > 0 || Schema.opensBlock(state.steps[at]) || ['else', 'error'].includes(state.steps[at].type));
  state.steps.splice(kinds[0] === 'error' ? state.steps.length : inside ? at + 1 : Schema.endOf(state.steps), 0, ...steps);
  selectedId = steps[0].id;
  currentView = 'editor';
  changed();
  const saved = save();
  render(`step-${steps[0].id}`);
  toast(saved ? `${steps[0].name} added to your workflow` : NOT_SAVED);
}
function openModal(title, content) {
  $('#modal-title').textContent = title;
  $('#modal-content').innerHTML = content;
  $('#modal').showModal();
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
    const problems = Schema.problems(state.steps, { workflows: allWorkflows() });
    evaluation.push(...(problems.length ? problems.map(problem => ({ ok: false, text: `Step ${problem.index + 1}: ${problem.message}` })) : [{ ok: true, text: 'Every step is set up completely' }]));
    renderEvaluation();
  };
}
function renderMonitor() {
  const completed = state.runs.filter(run => run.status === 'Completed').length;
  const rate = state.runs.length ? `${Math.round(completed / state.runs.length * 100)}%` : '—';
  $('#monitor-view').innerHTML = `<div class="panel"><h2>Monitoring dashboard</h2><p>A snapshot of workflow previews in this browser.</p><div class="metrics"><div class="metric"><small>Total runs</small><strong>${state.runs.length}</strong></div><div class="metric"><small>Completed runs</small><strong>${completed}</strong></div><div class="metric"><small>Completion rate</small><strong>${rate}</strong></div></div><h3>Recent activity</h3><div class="list">${state.runs.length ? state.runs.slice(0, 5).map(run => `<div class="list-row"><div><strong>${escapeHTML(run.name)}</strong><p>${escapeHTML(date(run.at))}</p></div>${badge(run.status)}</div>`).join('') : '<div class="empty">Your activity will appear here after your first run.</div>'}</div></div>`;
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
  $('#memory-clear').onclick = async () => {
    if (!await confirmed(`Clear all ${count} remembered values? This cannot be undone.`)) return;
    state.memory = [];
    const saved = save();
    render();
    $('#memory-key').focus();
    toast(saved ? 'Memory cleared' : 'Changes not saved. Check browser storage.');
  };
  if (focusId) $(`#${focusId}`)?.focus();
}
const sampleInput = () => (state.steps[0]?.type === 'trigger' ? state.steps[0].config : '');
const testOptions = () => ({ memory: state.memory, workflows: allWorkflows() });
// The steps a debug run goes through, with one entry for each round of a loop.
const debugPath = () => Runner.executedSteps(Runner.runSteps(state.steps, testInput ?? sampleInput(), testOptions()));
// Rows of the Variables view: variables, then the results of finished steps.
function variableRows(result) {
  const show = value => (typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value ?? ''));
  const rows = Object.entries(result.variables).flatMap(([name, value]) => (name === 'error' ? Object.entries(value).map(([key, text]) => [`error.${key}`, text]) : [[name, value]]));
  for (const [name, { output, input, status, ...fields }] of Object.entries(result.references)) rows.push([name, output], ...Object.entries(fields).map(([key, value]) => [`${name}.${key}`, value]));
  return rows.map(([name, value]) => `<dt>${escapeHTML(name)}</dt><dd>${escapeHTML(show(value) || '(empty)')}</dd>`).join('');
}
function renderTestResult() {
  cancelAnimationFrame(testFrame);
  const debugging = debugLimit !== null;
  const result = Runner.runSteps(state.steps, testInput ?? sampleInput(), { ...testOptions(), ...(debugging ? { limit: debugLimit } : {}) });
  debugResult = result;
  const paused = result.status === 'Paused';
  const focusedBreakpoint = document.activeElement?.dataset?.breakpoint;
  const statusClass = result.status === 'Completed' ? '' : 'warning';
  const pausedStep = paused ? result.trace[result.paused] : null;
  const summary = paused ? `Next: step ${result.paused + 1}, ${escapeHTML(pausedStep.name)} · ${result.steps} of ${result.trace.length} steps processed` : `${result.steps} of ${result.trace.length} steps processed${debugging ? ' · Debug run finished' : ''}`;
  const io = (item, index) => (debugging && (item.status !== 'Pending' || index === result.paused) && item.status !== 'Skipped' ? `<p class="debug-input"><span>Input</span> ${escapeHTML(item.input || '—')}</p>` : '');
  const label = (item, index) => `${paused && index === result.paused ? 'Paused here' : item.status}${item.round ? ` · ${item.round}` : ''}`;
  const variables = debugging ? `<div class="debug-variables"><small>VARIABLES</small><dl>${variableRows(result)}</dl></div>` : '';
  $('#test-result').innerHTML = result.error ? `<p class="empty">${escapeHTML(result.error)}</p>` : `<div class="test-summary"><span class="badge ${statusClass}">${escapeHTML(result.status)}</span> ${summary}</div><ol class="test-trace">${result.trace.map((item, index) => `<li class="test-step ${traceClass(item.status)}${paused && index === result.paused ? ' current' : ''}"><button class="breakpoint ${breakpoints.has(item.id) ? 'on' : ''}" data-breakpoint="${escapeHTML(item.id)}" aria-pressed="${breakpoints.has(item.id)}" aria-label="Breakpoint on ${escapeHTML(item.name)}" title="Toggle breakpoint"></button><span class="node-icon ${escapeHTML(item.type)}">${types[item.type]?.icon ?? ''}</span><div><strong>${escapeHTML(item.name)}</strong> <small>${escapeHTML(label(item, index))}</small>${io(item, index)}<p>${escapeHTML(item.output || '—')}</p>${attemptsOf(item)}${childTrace(item)}</div></li>`).join('')}</ol>${variables}<div class="test-output"><small>${paused ? 'OUTPUT SO FAR' : 'FINAL OUTPUT'}</small><p>${escapeHTML(result.output || '(empty)')}</p></div>`;
  if (focusedBreakpoint) [...document.querySelectorAll('[data-breakpoint]')].find(element => element.dataset.breakpoint === focusedBreakpoint)?.focus();
  $('#debug-start').hidden = debugging;
  ['#debug-step', '#debug-continue', '#debug-restart', '#debug-stop'].forEach(selector => { $(selector).hidden = !debugging; });
  $('#debug-start').disabled = Boolean(result.error);
  $('#debug-step').disabled = $('#debug-continue').disabled = !paused;
}
function startDebugging() {
  const path = debugPath();
  const first = Runner.nextPause(path, -1, breakpoints);
  debugLimit = first < path.length ? first : 0;
  renderTestResult();
}
let testFrame;
function renderTest() {
  const usesSample = testInput === null;
  $('#test-view').innerHTML = `<div class="panel"><h2>Live test</h2><p>Try your workflow with different input. Results update as you type and are not added to run history or saved to memory. Actions are not performed; choose in Step details how they behave in previews.</p><label class="field test-input"><span>Test input</span><textarea id="test-input" placeholder="Enter feedback to test with...">${escapeHTML(testInput ?? sampleInput())}</textarea></label><div class="test-actions"><button class="button secondary" id="test-reset" ${usesSample ? 'disabled' : ''}>Use sample feedback</button></div><div class="debug-toolbar" role="toolbar" aria-label="Debugger"><strong>Debugger</strong><button class="button primary" id="debug-start">▷ Start debugging</button><button class="button secondary" id="debug-step">↓ Step</button><button class="button secondary" id="debug-continue">▷ Continue</button><button class="button secondary" id="debug-restart">↻ Restart</button><button class="button secondary" id="debug-stop">■ Stop debugging</button><span class="debug-hint">Click the circle next to a step to set a breakpoint. Debugging pauses at the first breakpoint, or before the first step if none are set.</span></div><div id="test-result" aria-live="polite"></div></div>`;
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
    debugLimit = limitFor(debugResult.steps);
    renderTestResult();
    if (document.activeElement?.disabled || document.activeElement === document.body) $('#debug-restart').focus();
  };
  $('#debug-step').onclick = advance(done => done + 1);
  $('#debug-continue').onclick = advance(done => Runner.nextPause(debugPath(), done, breakpoints));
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
document.addEventListener('click', async event => {
  const view = event.target.closest('[data-view]');
  if (view) { currentView = view.dataset.view; render(); return; }
  const node = event.target.closest('[data-step]');
  if (node) { selectedId = node.dataset.step; renderEditor(); return; }
  if (event.target.closest('#add-step')) {
    const groups = [
      ['Steps', [['trigger', 'Trigger'], ['agent', 'Agent'], ['action', 'Action'], ['code', 'Code'], ['memory', 'Memory'], ['approval', 'Approval'], ['workflow', 'Sub-workflow']]],
      ['Flow', [['condition', 'Condition'], ['condition,else,merge', 'Branch'], ['loop,merge', 'Loop'], ['error', 'Error path']]],
    ];
    openModal('Add a step', `<p>Choose the kind of step to add to your workflow.</p>${groups.map(([title, kinds]) => `<h3>${title}</h3><div class="list">${kinds.map(([kind, label]) => `<button class="button secondary" data-add="${kind}">${types[kind.split(',')[0]].icon} &nbsp; ${label}</button>`).join(' ')}</div>`).join('')}<p>A branch and a loop come with the steps that close them. Condition alone stops the workflow when it does not pass.</p>`);
  }
  const add = event.target.closest('[data-add]');
  if (add) { $('#modal').close(); addSteps(add.dataset.add.split(',')); }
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
      const nameError = workflowNameError(typeof version.name === 'string' ? version.name : state.name, state, allWorkflows());
      if (nameError) { toast(nameError); return; }
      const backup = Versions.restoreVersion(state, version.id, { id: id() });
      selectedId = state.steps[0]?.id;
      changed();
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
    if (version && await confirmed(`Delete Version ${version.number}? This cannot be undone.`)) {
      Versions.deleteVersion(state, version.id);
      const saved = save();
      renderVersions();
      toast(saved ? `Version ${version.number} deleted` : 'Changes not saved. Check browser storage.');
    }
  }
});
$('#run-button').onclick = () => runWorkflow();
$('#share-button').onclick = openShare;
$('#undo-button').onclick = () => timeTravel('undo');
$('#redo-button').onclick = () => timeTravel('redo');
document.addEventListener('keydown', event => {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || currentView !== 'editor' || $('#modal').open) return;
  // Text fields have their own undo.
  if (event.target.closest?.('input,textarea,select')) return;
  const key = event.key.toLowerCase();
  if (key !== 'z' && key !== 'y') return;
  event.preventDefault();
  timeTravel(key === 'y' || event.shiftKey ? 'redo' : 'undo');
});
$('#close-modal').onclick = () => $('#modal').close();
function changeDetails(diff, name = state.name) {
  if (!Versions.hasChanges(diff)) return '<p>Identical to the current workflow.</p>';
  const names = items => items.map(escapeHTML).join(', ');
  return `<ul class="version-changes">${[
    diff.renamed ? `<li>Workflow renamed to “${escapeHTML(name)}”</li>` : '',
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
  if ($('#use-ai').checked && server) { askModel($('#prompt').value.trim()); return; }
  const reply = $('#assistant-reply');
  const result = NL2Flow.interpret($('#prompt').value, state, { id });
  reply.classList.toggle('error', !result.ok);
  if (!result.ok) { reply.textContent = result.error; return; }
  const nameError = workflowNameError(result.workflow.name ?? state.name, state, allWorkflows());
  if (nameError) { reply.classList.add('error'); reply.textContent = nameError; return; }
  $('#prompt').value = '';
  state.name = result.workflow.name;
  state.steps = result.workflow.steps;
  if (result.selectedId) selectedId = result.selectedId;
  else if (!state.steps.some(step => step.id === selectedId)) selectedId = undefined;
  let message = result.message;
  if (result.changed) {
    changed();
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
function resetWorkflow() {
  const nameError = workflowNameError(defaults.name, state, allWorkflows());
  if (nameError) { toast(nameError); return false; }
  const previous = state;
  state = cleanWorkflow({ ...copy(defaults), id: state.id });
  const saved = save();
  if (saved) {
    undoLog.reset(state); selectedId = 'summarize'; evaluation = null; testInput = null; breakpoints = new Set(); debugLimit = null;
    dropRunDetails(previous.runs);
  } else state = previous;
  render('step-summarize');
  toast(saved ? 'Demo reset' : 'Changes not saved. Check browser storage.');
  return saved;
}
$('#reset-button').onclick = async () => {
  if (await confirmed('Reset this workflow to the demo? This removes its steps, versions, run history and memory. Other workflows in your library do not change.')) resetWorkflow();
};
$('#help-button').onclick = $('#header-help').onclick = () => openModal('Welcome to Open Workflows', '<p>Select a step on the canvas to edit it. Add steps with the button or describe a change to the assistant: it can add steps (“add a condition after step 1”), show them (“show the steps”), update them (“rename step 2 to Triage”, “move the condition up”) and delete them (“delete the last step”). Run workflow creates a local preview; it does not call an AI model or send messages. Use results of earlier steps with references such as {{output}} or {{summarize_feedback}}. Undo and redo with Ctrl+Z and Ctrl+Shift+Z. Find templates and your other workflows in the Library, share or export with Share, and publish to your own server in Automation. Memory steps remember a value between runs; view, edit and clear it in the Memory tab. Save versions and view your run history in this browser.</p>');
$('#embed-button').onclick = () => {
  const code = `<iframe src="${location.origin}${location.pathname}?embed" title="Open Workflows canvas" width="100%" height="640" style="border:0;max-width:100%"></iframe>`;
  openModal('Embed the workflow canvas', `<p>Paste this code into any web page to show only the workflow canvas, where visitors can view the steps, add steps and zoom. It works in desktop, tablet and mobile browsers. Add <code>&amp;theme=light</code> or <code>&amp;theme=dark</code> to the address to choose a theme. Workflows changed in an embedded canvas are saved in the visitor's browser; most current browsers keep them separate for each site that embeds it.</p><textarea class="embed-code" id="embed-code" readonly aria-label="Embed code">${escapeHTML(code)}</textarea><div class="embed-actions"><button class="button primary" id="copy-embed">Copy code</button></div><p id="embed-status" role="status" aria-live="polite"></p>`);
  const embedCode = $('#embed-code');
  const status = $('#embed-status');
  $('#copy-embed').onclick = () => {
    copyText(code, embedCode, status, 'Embed code copied');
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
if (needsId) save();
render();
updateAssistant();
openSharedLink();
addEventListener('hashchange', openSharedLink);

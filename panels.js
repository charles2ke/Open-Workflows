// The workflow library, sharing, run details and automation views. A classic
// script that is loaded before app.js and uses its state and helpers when the
// functions below are called.
const RUN_DETAILS_KEY = 'open-workflows-v1-run-details';
const LIBRARY_KEY = 'open-workflows-v1-library';
const NOT_SAVED = 'Changes not saved. Check browser storage.';
const STATUS_OK = ['Completed'];
const badge = status => `<span class="badge ${STATUS_OK.includes(status) ? '' : 'warning'}">${escapeHTML(status)}</span>`;

// --- Workflow library -------------------------------------------------------
// The open workflow is saved under STORAGE_KEY and the others in LIBRARY_KEY.
// An entry with the id of the open workflow is an older copy and is ignored.
let library = [];
let librarySearch = '';
const allWorkflows = () => [state, ...library];
function writeLibrary(entries) {
  try { localStorage.setItem(LIBRARY_KEY, JSON.stringify(entries)); } catch { return false; }
  rememberStorage();
  return true;
}
function readLibrary() {
  let saved = [];
  try { saved = JSON.parse(localStorage.getItem(LIBRARY_KEY)); } catch {}
  return (Array.isArray(saved) ? saved : []).filter(item => isObject(item) && Array.isArray(item.steps)).map(cleanWorkflow);
}
function loadLibrary() {
  library = readLibrary().filter(item => item.id !== state.id);
  rememberStorage();
}
// Other tabs use the same storage and can have another workflow open. What was
// last read or written is remembered, so their changes are noticed and read
// before this tab writes.
let knownStorage = [];
// The library to write before the open workflow is saved, because STORAGE_KEY
// holds a workflow that another tab has open. Null when it holds this one.
let unclaimed = null;
const readStorage = () => { try { return [STORAGE_KEY, VERSIONS_KEY, LIBRARY_KEY].map(key => localStorage.getItem(key)); } catch { return knownStorage; } };
function rememberStorage() { knownStorage = readStorage(); }
// Reads what other tabs changed. With `adopt`, a newer copy of the open workflow
// replaces this one unless it has unsaved changes. Returns whether anything changed.
function syncStorage({ adopt = false } = {}) {
  const current = readStorage();
  if (current.every((value, index) => value === knownStorage[index])) return false;
  knownStorage = current;
  let main = null;
  try {
    main = JSON.parse(current[0]);
    if (isObject(main) && !Array.isArray(main.versions)) main.versions = JSON.parse(current[1]);
  } catch {}
  main = isObject(main) && Array.isArray(main.steps) ? cleanWorkflow(main) : null;
  let entries = readLibrary();
  if (main) entries = [main, ...entries.filter(item => item.id !== main.id)];
  unclaimed = main && main.id !== state.id ? entries : null;
  library = entries.filter(item => item.id !== state.id);
  savedVersionIds = null;
  const latest = entries.find(item => item.id === state.id);
  if (adopt && latest && saveTimer === null && !unsaved) {
    const edited = JSON.stringify([latest.name, latest.steps]) !== JSON.stringify([state.name, state.steps]);
    Object.assign(state, latest);
    if (edited) changed();
    if (!state.steps.some(step => step.id === selectedId)) selectedId = state.steps[0]?.id;
  }
  return true;
}
// Keeps the workflow of another tab in the library before this tab replaces it.
// `save` clears `unclaimed` once it has replaced it.
function claimStorage() {
  return !unclaimed || writeLibrary(unclaimed);
}
// Saves a changed library. While STORAGE_KEY holds a workflow of another tab,
// the open workflow is only in the library, so it is written there as well.
function saveLibrary(entries) {
  const stored = unclaimed ? [state, ...entries] : entries;
  if (!writeLibrary(stored)) return false;
  library = entries;
  if (!unclaimed) return true;
  unclaimed = stored;
  return save();
}
// Asks before something is removed. While the question is open the browser does
// not deliver what other tabs save, so it gets a moment to do so afterwards.
const confirmed = async message => {
  if (!confirm(message)) return false;
  await new Promise(resolve => setTimeout(resolve, 100));
  syncStorage({ adopt: true });
  return true;
};
function refreshFromStorage() {
  // The automation view has forms that must not be cleared while in use.
  if (syncStorage({ adopt: true }) && currentView !== 'automation') render();
}
addEventListener('storage', event => { if (event.key === null || [STORAGE_KEY, VERSIONS_KEY, LIBRARY_KEY].includes(event.key)) refreshFromStorage(); });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refreshFromStorage(); });
const newWorkflow = ({ name, tags = [], steps }) => ({ id: id(), name, tags, steps, versions: [], runs: [], memory: [] });
// Opens another workflow. The library is written first, so a full browser
// storage never loses the workflow that was open.
function switchTo(next, { keep = true, add = [] } = {}) {
  syncStorage();
  clearTimeout(saveTimer);
  saveTimer = null;
  const previous = state;
  const before = library;
  const claim = unclaimed;
  const known = knownStorage[2];
  const entries = [...(keep ? [previous] : []), ...add, ...library];
  const stored = entries.some(item => item.id === next.id) ? entries : [next, ...entries];
  if (!writeLibrary(stored)) { save(); toast(NOT_SAVED); return false; }
  if (claim) unclaimed = stored;
  state = next;
  library = entries.filter(item => item.id !== next.id);
  savedVersionIds = null;
  if (!save()) {
    state = previous;
    library = before;
    savedVersionIds = null;
    unclaimed = claim && [previous, ...before];
    if (!writeLibrary([previous, ...before])) {
      try { if (known === null) localStorage.removeItem(LIBRARY_KEY); else localStorage.setItem(LIBRARY_KEY, known); } catch {}
      rememberStorage();
    }
    save();
    toast(NOT_SAVED);
    return false;
  }
  selectedId = state.steps[1]?.id || state.steps[0]?.id;
  evaluation = null; testInput = null; breakpoints = new Set(); debugLimit = null;
  undoLog.reset(state);
  currentView = 'editor';
  render();
  return true;
}
const uniqueName = name => Schema.mergeImport({ name, tags: [], steps: [], workflows: [] }, allWorkflows()).workflow.name;
const nestedWorkflows = workflows => {
  const found = [];
  const add = items => (items || []).forEach(item => {
    if (found.includes(item)) return;
    found.push(item);
    add(item.workflows);
  });
  add(workflows);
  return found;
};
const workflowRenameBlocker = (workflow, workflows) => nestedWorkflows(workflows).find(item => item.steps?.some(step => step.type === 'workflow' && Schema.sameName(step.config, workflow.name)));
const workflowNameConflict = (name, workflow, workflows) => nestedWorkflows(workflows).find(item => item !== workflow && Schema.sameName(item.name, name));
const workflowNameError = (name, workflow, workflows) => {
  if (workflowNameConflict(name, workflow, workflows)) return 'Another workflow already has this name';
  if (!Schema.sameName(name, workflow.name)) {
    const caller = workflowRenameBlocker(workflow, workflows);
    if (caller) return `Cannot rename this workflow while “${caller.name}” calls it`;
  }
  return '';
};
// Adds an imported file or template to the library and opens it.
function addImported(imported) {
  syncStorage({ adopt: true });
  const { workflow, added } = Schema.mergeImport(imported, allWorkflows());
  const opened = switchTo(newWorkflow(workflow), { add: added.map(newWorkflow) });
  if (opened) toast(`“${workflow.name}” added to your library`);
  return opened;
}
// Checks the text of a file. Returns null and shows why when it cannot be used.
function readFile(text) {
  try { return Schema.importWorkflow(text, { id }); } catch (error) { toast(`Not imported: ${error.message}`); return null; }
}
function importFile(input) {
  const [file] = input.files;
  input.value = '';
  if (!file) return;
  if (file.size > Schema.MAX_FILE * 4) { toast('Not imported: The file is too large'); return; }
  file.text().then(text => { const imported = readFile(text); if (imported && addImported(imported)) $('#modal').close(); }, () => toast('Not imported: The file cannot be read'));
}

const tagList = tags => (tags.length ? `<span class="tags">${tags.map(tag => `<span class="tag">${escapeHTML(tag)}</span>`).join('')}</span>` : '');
function renderLibraryList() {
  const words = librarySearch.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = allWorkflows().filter(item => { const content = [item.name, ...item.tags].join('\n').toLowerCase(); return words.every(word => content.includes(word)); });
  $('#library-list').innerHTML = matches.map(item => `<div class="list-row"><div><strong>${escapeHTML(item.name)}</strong>${item === state ? ' <span class="badge">Open</span>' : ''} ${tagList(item.tags)}<p>${item.steps.length} step${item.steps.length === 1 ? '' : 's'} · ${item.runs.length} run${item.runs.length === 1 ? '' : 's'}</p></div><div class="version-actions"><button class="button secondary" data-library="open" data-id="${escapeHTML(item.id)}">Open</button><button class="button secondary" data-library="edit" data-id="${escapeHTML(item.id)}" aria-label="Edit name and tags of ${escapeHTML(item.name)}">Name and tags</button><button class="button secondary" data-library="copy" data-id="${escapeHTML(item.id)}" aria-label="Duplicate ${escapeHTML(item.name)}">Duplicate</button><button class="button secondary" data-library="delete" data-id="${escapeHTML(item.id)}" aria-label="Delete ${escapeHTML(item.name)}">Delete</button></div></div>`).join('') || '<div class="empty">No workflow matches your search.</div>';
}
function renderLibrary() {
  $('#library-view').innerHTML = `<div class="panel"><div class="panel-heading"><div><h2>Workflow library</h2><p>Your workflows in this browser. Export the ones you want to keep safe or move.</p></div><div class="heading-actions"><button class="button secondary" id="library-import">Import a file</button><button class="button primary" id="library-new">＋ New workflow</button></div></div><input type="file" id="library-file" accept=".json,application/json" hidden><input class="text-input" id="library-search" type="search" aria-label="Search workflows by name or tag" placeholder="Search by name or tag" value="${escapeHTML(librarySearch)}"><div class="list" id="library-list"></div></div>
    <div class="panel"><h2>Templates</h2><p>Start from a working example. It is added to your library as a new workflow.</p><div class="template-grid">${WorkflowTemplates.map(template => `<div class="template"><strong>${escapeHTML(template.name)}</strong><p>${escapeHTML(template.description)}</p>${tagList(template.tags)}<button class="button secondary" data-template="${escapeHTML(template.id)}" aria-label="Use the template ${escapeHTML(template.name)}">Use template</button></div>`).join('')}</div></div>`;
  renderLibraryList();
  $('#library-search').oninput = event => { librarySearch = event.target.value; renderLibraryList(); };
  $('#library-import').onclick = () => $('#library-file').click();
  $('#library-file').onchange = event => importFile(event.target);
  $('#library-new').onclick = () => {
    syncStorage({ adopt: true });
    const [name, description, config] = NL2Flow.TEMPLATES.trigger;
    if (switchTo(newWorkflow({ name: uniqueName('New workflow'), steps: [{ id: id(), type: 'trigger', name, description, config }] }))) toast('New workflow created');
  };
  $('#library-view').onclick = event => {
    const template = event.target.closest('[data-template]');
    if (template) { addImported(Schema.importWorkflow({ format: 'open-workflows', version: 1, ...WorkflowTemplates.find(item => item.id === template.dataset.template) }, { id })); return; }
    const button = event.target.closest('[data-library]');
    if (button) syncStorage({ adopt: true });
    const item = button && allWorkflows().find(workflow => workflow.id === button.dataset.id);
    if (item) libraryAction(button.dataset.library, item);
  };
}
const duplicateWorkflow = item => {
  const name = uniqueName(item.name);
  return newWorkflow({
    name,
    tags: [...item.tags],
    steps: item.steps.map(step => ({
      ...step,
      id: id(),
      ...(step.type === 'workflow' && Schema.sameName(step.config, item.name) ? { config: name } : {}),
    })),
  });
};
async function libraryAction(action, item) {
  if (action === 'open') { if (item === state) { currentView = 'editor'; render(); } else switchTo(item); }
  if (action === 'copy') { if (switchTo(duplicateWorkflow(item))) toast('Workflow duplicated'); }
  if (action === 'delete') {
    if (!await confirmed(`Delete “${item.name}” with its versions, run history and memory? This cannot be undone.`)) return;
    // Another tab can have changed or deleted it while the question was open.
    item = allWorkflows().find(workflow => workflow.id === item.id);
    if (!item) { renderLibraryList(); toast('Workflow deleted'); return; }
    if (item === state) {
      const next = library[0] || newWorkflow(copy(defaults));
      if (!switchTo(next, { keep: false })) return;
      currentView = 'library'; render();
    } else {
      const saved = saveLibrary(library.filter(workflow => workflow !== item));
      renderLibraryList();
      if (!saved) { toast(NOT_SAVED); return; }
    }
    dropRunDetails(item.runs);
    toast('Workflow deleted');
  }
  if (action === 'edit') {
    openModal('Name and tags', `<form id="library-form"><label class="field"><span>Name</span><input id="library-name" maxlength="${Schema.MAX_NAME}" value="${escapeHTML(item.name)}" required></label><label class="field"><span>Tags, separated by commas</span><input id="library-tags" value="${escapeHTML(item.tags.join(', '))}" placeholder="feedback, weekly"></label><div class="embed-actions"><button class="button primary" type="submit">Save</button></div></form>`);
    $('#library-form').onsubmit = event => {
      event.preventDefault();
      const name = $('#library-name').value.trim();
      if (!name) return;
      syncStorage({ adopt: true });
      item = allWorkflows().find(workflow => workflow.id === item.id);
      if (!item) { $('#modal').close(); renderLibraryList(); toast('This workflow was deleted in another tab'); return; }
      const workflows = allWorkflows();
      const nameError = workflowNameError(name, item, workflows);
      if (nameError) { toast(nameError); return; }
      item.name = name;
      item.tags = Schema.cleanTags($('#library-tags').value.split(','));
      if (item === state) changed();
      const saved = item === state ? save() : saveLibrary(library);
      $('#modal').close();
      render();
      toast(saved ? 'Name and tags saved' : NOT_SAVED);
    };
  }
}

// --- Export, import and share links ----------------------------------------
function copyText(text, element, status, done) {
  const fallback = () => { element.select(); status.textContent = 'Select the text and copy it'; };
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(() => { status.textContent = done; }, fallback);
  else fallback();
}
function openShare() {
  let data;
  try { data = Schema.exportWorkflow(state, allWorkflows()); } catch (error) { toast(`Cannot share this workflow: ${error.message}`); return; }
  const link = `${location.origin}${location.pathname}${Schema.encodeShare(data)}`;
  const included = data.workflows.length ? ` It includes ${data.workflows.length === 1 ? 'the workflow it calls' : `the ${data.workflows.length} workflows it calls`}.` : '';
  openModal('Share or export', `<p>A file or link contains the steps with their texts, including sample data. It does not contain run history, versions, memory or credentials.${included}</p><h3>File</h3><div class="share-actions"><button class="button primary" id="export-file">Export as JSON</button><button class="button secondary" id="import-button">Import a file</button><input type="file" id="import-file" accept=".json,application/json" hidden></div><h3>Link</h3><p>Anyone with this link can see the workflow and add a copy to their library.${link.length > 8000 ? ' This workflow makes a long link, which some apps cut off. A file is safer.' : ''}</p><textarea class="embed-code" id="share-link" readonly aria-label="Share link">${escapeHTML(link)}</textarea><div class="embed-actions"><button class="button secondary" id="copy-share">Copy link</button></div><p id="share-status" role="status" aria-live="polite"></p>`);
  $('#export-file').onclick = () => {
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${Schema.slug(state.name).replace(/_/g, '-')}.json`;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    $('#share-status').textContent = 'File exported';
  };
  $('#import-button').onclick = () => $('#import-file').click();
  $('#import-file').onchange = event => importFile(event.target);
  $('#copy-share').onclick = () => copyText(link, $('#share-link'), $('#share-status'), 'Link copied');
}
// Offers to add the workflow of a share link. Nothing changes until confirmed.
function openSharedLink() {
  let text;
  try { text = Schema.decodeShare(location.hash); } catch (error) { toast(`Not imported: ${error.message}`); }
  if (location.hash.startsWith('#workflow=')) history.replaceState(null, '', location.pathname + location.search);
  const imported = text && readFile(text);
  if (!imported) return;
  openModal('Add a shared workflow?', `<p><strong>${escapeHTML(imported.name)}</strong> has ${imported.steps.length} step${imported.steps.length === 1 ? '' : 's'}${imported.workflows.length ? ` and includes ${imported.workflows.length} more workflow${imported.workflows.length === 1 ? '' : 's'}` : ''}. It is added to your library; your other workflows do not change.</p><div class="embed-actions"><button class="button secondary" id="shared-cancel">Cancel</button><button class="button primary" id="shared-add">Add to my library</button></div>`);
  $('#shared-cancel').onclick = () => $('#modal').close();
  $('#shared-add').onclick = () => { $('#modal').close(); addImported(imported); };
}

// --- Run details, approval and replay --------------------------------------
// Details of the latest runs and of runs that wait for approval are kept apart
// from the workflow, so saving an edit does not write them again.
const MAX_DETAILS = 10;
const MAX_TRACE = 300;
const MAX_RUN_INPUT = 2000;
const MAX_SAVED_RUNS = 100;
function trimRunHistory(runs) {
  let finished = 0;
  return runs.filter(run => run.status === 'Waiting' || ++finished <= MAX_SAVED_RUNS);
}
function readRunDetails() {
  try { const saved = JSON.parse(localStorage.getItem(RUN_DETAILS_KEY)); return Array.isArray(saved) ? saved.filter(isObject) : []; } catch { return []; }
}
function writeRunDetails(entries) {
  let recent = 0;
  const kept = entries.filter(entry => entry.pending || ++recent <= MAX_DETAILS);
  for (const attempt of [kept, kept.filter((entry, index) => entry.pending || index === 0), kept.filter(entry => entry.pending)]) {
    try { localStorage.setItem(RUN_DETAILS_KEY, JSON.stringify(attempt)); return attempt.length === kept.length; } catch {}
  }
  return false;
}
const dropRunDetails = runs => { const gone = new Set(runs.map(run => run.id)); writeRunDetails(readRunDetails().filter(entry => !gone.has(entry.id))); };
const cut = value => (value.length > 500 ? `${value.slice(0, 500)}…` : value);
const compactTrace = trace => trace.slice(0, MAX_TRACE).map(({ id: _, variables, children, ...item }) => ({ ...item, input: cut(item.input), output: cut(item.output), ...(children ? { children: compactTrace(children) } : {}) }));
function runWorkflow(input) {
  const source = typeof input === 'string' ? input : undefined;
  const snapshot = { steps: state.steps, workflows: allWorkflows().map(({ name, steps }) => ({ name, steps })), memory: state.memory };
  const result = Runner.runSteps(snapshot.steps, source, { memory: snapshot.memory, workflows: snapshot.workflows, approvals: 'ask' });
  if (result.error) { toast(result.error); return; }
  const text = source ?? state.steps[0].config;
  const run = { id: id(), name: state.name, at: new Date().toISOString(), ...(text.length <= MAX_RUN_INPUT ? { input: text } : {}) };
  state.runs = [run, ...state.runs];
  finishRun(run, result, { ...snapshot, input: text });
}
function finishRun(run, result, snapshot) {
  const previousRun = { ...run };
  const previousRuns = state.runs;
  const previousMemory = state.memory;
  const previousDetails = previousRun.status === 'Waiting' ? readRunDetails() : null;
  Object.assign(run, { status: result.status, steps: result.steps, output: cut(result.output), ...(result.failure ? { failure: `${result.failure.step}: ${result.failure.message}` } : {}) });
  const waiting = result.status === 'Waiting';
  if (waiting) {
    run.waiting = result.waiting.message;
    run.occurrenceId = String(result.journal.length);
  } else {
    delete run.waiting;
    delete run.occurrenceId;
  }
  const calls = new Set(Schema.dependencies(snapshot.steps, snapshot.workflows));
  const details = { id: run.id, trace: compactTrace(result.trace), more: Math.max(result.trace.length - MAX_TRACE, 0), ...(waiting ? { pending: { ...snapshot, workflows: snapshot.workflows.filter(item => calls.has(item)), journal: result.journal, memoryCheckpointed: true } } : {}) };
  let kept = true;
  // Without its details, a waiting run could never continue.
  const keptDetails = () => writeRunDetails([details, ...readRunDetails().filter(entry => entry.id !== run.id)]);
  const lost = waiting && (kept = keptDetails(), readRunDetails().find(entry => entry.id === run.id)?.pending?.journal.length !== result.journal.length);
  if (lost) {
    delete run.waiting;
    Object.assign(run, { status: 'Failed', failure: 'Browser storage is full, so this run could not wait for approval' });
    dropRunDetails([run]);
  }
  if (!lost) for (const { key, value } of result.remembered) state.memory = Memory.remember(state.memory, key, value);
  state.runs = trimRunHistory(state.runs);
  const saved = save();
  if (saved && !waiting) kept = keptDetails();
  if (!saved) {
    for (const key of Object.keys(run)) delete run[key];
    Object.assign(run, previousRun);
    state.runs = previousRun.status === undefined ? previousRuns.filter(item => item !== run) : previousRuns;
    state.memory = previousMemory;
    if (previousDetails) writeRunDetails(previousDetails);
  }
  if (!saved && waiting && !previousDetails) dropRunDetails([run]);
  currentView = 'activity'; render();
  toast(!saved ? 'Run changes were not saved; the previous state was restored.' : lost ? `${run.failure}.` : waiting ? 'The run is waiting for approval' : kept ? 'Local preview finished' : 'Local preview finished. Browser storage is almost full, so some run details were not kept.');
}
function decideRun(run, approved, note, occurrenceId) {
  syncStorage({ adopt: true });
  const pending = readRunDetails().find(entry => entry.id === run.id)?.pending;
  if (!pending) { toast('The details of this run are no longer available'); return; }
  if (typeof occurrenceId !== 'string' || occurrenceId !== String(pending.journal.length)) {
    toast('This approval has changed. Refresh run history before deciding.');
    return;
  }
  run = state.runs.find(item => item.id === run.id);
  if (!run || run.status !== 'Waiting') { toast('This run is no longer waiting for a decision'); return; }
  const options = { ...pending, approvals: 'ask' };
  const previous = pending.memoryCheckpointed ? [] : Runner.runSteps(pending.steps, pending.input, { ...options, rememberAfter: -1 }).remembered.filter(({ key }) =>
    JSON.stringify(Memory.recall(pending.memory, key)) === JSON.stringify(Memory.recall(state.memory, key)));
  const result = Runner.runSteps(pending.steps, pending.input, { ...options, journal: [...pending.journal, { ok: true, approved, note }], rememberAfter: pending.journal.length });
  result.remembered = [...previous, ...result.remembered];
  finishRun(run, result, pending);
}
const TRACE_OK = ['Done', 'Passed', 'Approved'];
const traceClass = status => status.toLowerCase().replace(/\s+/g, '-');
const childTrace = item => (item.children?.length ? `<details class="child-trace"><summary>${item.children.length} steps of the sub-workflow</summary>${traceList(item.children)}</details>` : '');
const attemptsOf = item => (item.attempts > 1 ? `<p>${item.attempts} tries${item.errors?.length ? ` · ${escapeHTML([...new Set(item.errors)].join(' · '))}` : ''}</p>` : '');
const traceList = trace => `<ol class="run-trace">${trace.map(item => `<li class="test-step ${traceClass(item.status)}"><div><strong>${escapeHTML(item.name)}</strong> <small class="${TRACE_OK.includes(item.status) ? '' : 'attention'}">${escapeHTML(item.status)}${item.round ? ` · ${escapeHTML(item.round)}` : ''}</small>${['Skipped', 'Pending'].includes(item.status) ? '' : `<p class="debug-input"><span>Input</span> ${escapeHTML(item.input || '—')}</p><p class="debug-input"><span>Output</span> ${escapeHTML(item.output || '—')}</p>${attemptsOf(item)}${childTrace(item)}`}</div></li>`).join('')}</ol>`;
// A run of this browser (`source` is "local") or of the automation server.
const runMarkup = (run, source) => `<div class="list-row run-row" data-run="${escapeHTML(run.id)}" data-source="${source}" data-occurrence-id="${escapeHTML(source === 'server' ? run.waiting?.occurrenceId ?? '' : run.occurrenceId ?? '')}"><div class="run-main"><strong>${escapeHTML(run.name)}</strong><p>${escapeHTML(date(run.at || run.startedAt))} · ${source === 'server' ? `Started by ${escapeHTML({ webhook: 'webhook', schedule: 'schedule' }[run.trigger] || 'a person')}` : `${run.steps} steps processed`}</p>${run.status === 'Waiting' ? `<p class="run-question">${escapeHTML((typeof run.waiting === 'string' ? run.waiting : run.waiting?.message) || 'This run is waiting for your decision.')}</p>${source === 'server' && !run.waiting?.occurrenceId ? '<p class="run-failure">This server must be updated before a decision can be sent.</p>' : `<div class="run-decision"><input class="text-input" aria-label="Note for the decision" placeholder="Note (optional)" maxlength="500"><button class="button primary" data-decide="yes">Approve</button><button class="button secondary" data-decide="no">Reject</button></div>`}` : `<p>${escapeHTML(run.output)}</p>`}${run.failure ? `<p class="run-failure">${escapeHTML(typeof run.failure === 'string' ? run.failure : [run.failure.step, run.failure.message].filter(Boolean).join(': '))}</p>` : ''}<div class="run-details" hidden></div></div><div class="run-side">${badge(run.status)}<button class="button secondary" data-run-details aria-expanded="false">Details</button>${source === 'local' ? '<button class="button secondary" data-replay>Replay</button>' : ''}</div></div>`;
const runRow = (run, source) => {
  if (source === 'local' && run.status === 'Waiting' && run.occurrenceId === undefined) {
    const pending = readRunDetails().find(entry => entry.id === run.id)?.pending;
    if (pending) {
      const result = Runner.runSteps(pending.steps, pending.input, { ...pending, approvals: 'ask' });
      run = { ...run, status: result.status, waiting: result.waiting?.message, occurrenceId: String(pending.journal.length) };
    }
  }
  return runMarkup(run, source);
};
function renderActivity() {
  $('#activity-view').innerHTML = `<div class="panel"><h2>Run history</h2><p>Review local workflow previews and their output. Step details are kept for the latest ${MAX_DETAILS} runs.</p><div class="list">${state.runs.length ? state.runs.map(run => runRow(run, 'local')).join('') : '<div class="empty">No runs yet. Run your workflow to see its history here.</div>'}</div></div>${server ? '<div class="panel"><h2>Automation server runs</h2><p>Runs started by webhooks, schedules or a person on the connected server.</p><div class="list" id="server-runs"></div></div>' : ''}`;
  if (server) { shownRuns = null; refreshServerRuns(); }
  $('#activity-view').onclick = event => {
    const row = event.target.closest('[data-run]');
    if (!row) return;
    const isServer = row.dataset.source === 'server';
    const run = (isServer ? server?.runs || [] : state.runs).find(item => String(item.id) === row.dataset.run);
    if (!run) return;
    const decision = event.target.closest('[data-decide]');
    if (decision) {
      const note = row.querySelector('.run-decision input').value.trim();
      if (isServer) act(() => api('POST', `runs/${run.id}/decision`, { approved: decision.dataset.decide === 'yes', note, occurrenceId: row.dataset.occurrenceId }), 'Decision sent').then(() => { shownRuns = null; refreshServerRuns(); });
      else decideRun(run, decision.dataset.decide === 'yes', note, row.dataset.occurrenceId);
    }
    if (event.target.closest('[data-replay]')) openReplay(run);
    const toggle = event.target.closest('[data-run-details]');
    if (toggle) {
      const details = row.querySelector('.run-details');
      details.hidden = !details.hidden;
      toggle.setAttribute('aria-expanded', String(!details.hidden));
      if (details.hidden) return;
      const show = found => { details.innerHTML = found ? `${found.input !== undefined ? `<p class="debug-input"><span>Run input</span> ${escapeHTML(found.input || '—')}</p>` : ''}${traceList(found.trace)}${found.more ? `<p>${found.more} more steps are not shown.</p>` : ''}` : '<p>The step details of this run are no longer kept.</p>'; };
      if (isServer) api('GET', `runs/${run.id}`).then(show, error => { details.textContent = error.message; });
      else { const found = readRunDetails().find(entry => entry.id === run.id); show(found && { ...found, input: run.input }); }
    }
  };
}
function openReplay(run) {
  const known = typeof run.input === 'string';
  openModal('Replay this run', `<p>Run the current version of this workflow again with the same or changed input. The result is added to run history.${known ? '' : ' The input of this run was not kept, so the sample feedback is shown.'}</p><label class="field"><span>Input</span><textarea id="replay-input">${escapeHTML(known ? run.input : sampleInput())}</textarea></label><div class="embed-actions"><button class="button secondary" id="replay-test">Open in live test</button><button class="button primary" id="replay-run">Run again</button></div>`);
  $('#replay-test').onclick = () => { testInput = $('#replay-input').value; debugLimit = null; $('#modal').close(); currentView = 'test'; render(); };
  $('#replay-run').onclick = () => { const input = $('#replay-input').value; $('#modal').close(); runWorkflow(input); };
}

// --- Automation server ------------------------------------------------------
// The token is kept in memory only and is gone when the page is reloaded.
let server = null;
let shownRuns = null;
async function api(method, path, body, token = server?.token) {
  let response;
  try {
    response = await fetch(`api/${path}`, { method, headers: { Authorization: ['Bearer', token].join(' '), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  } catch { throw new Error('The server cannot be reached'); }
  let value = null;
  try { value = await response.json(); } catch {}
  if (!value || (response.status === 404 && !value.error)) throw new Error('There is no automation server at this address. Start your own copy with AUTOMATION_TOKEN and DATA_DIR to use one');
  if (!response.ok) {
    if (response.status === 401 && server) { server = null; if (['automation', 'activity'].includes(currentView)) render(); }
    throw new Error(value.error || `The server answered ${response.status}`);
  }
  return value;
}
// Runs a request and reports the result. Resolves to undefined after a problem.
async function act(request, message) {
  try { const value = await request(); if (message) toast(message); return value ?? true; } catch (error) { toast(error.message); return undefined; }
}
async function refreshServerRuns() {
  const list = $('#server-runs');
  if (!server || !list || currentView !== 'activity') return;
  try {
    const runs = await api('GET', 'runs');
    if (!server || !list.isConnected) return;
    server.runs = runs;
    const content = JSON.stringify(runs);
    // Rows someone is using (open details or a note being written) stay as they are.
    const inUse = list.querySelector('.run-details:not([hidden])') || list.contains(document.activeElement) || [...list.querySelectorAll('.run-decision input')].some(input => input.value);
    if (content !== shownRuns && (shownRuns === null || !inUse)) { shownRuns = content; list.innerHTML = runs.map(run => runRow(run, 'server')).join('') || '<div class="empty">No runs yet.</div>'; }
  } catch (error) { if (list.isConnected && shownRuns === null) list.innerHTML = `<div class="empty">${escapeHTML(error.message)}</div>`; }
}
setInterval(() => { if (server && document.visibilityState === 'visible') refreshServerRuns(); }, 3000);

const CREDENTIAL_FIELDS = {
  http: ['HTTP header', [['origin', 'Server address', 'https://api.example.com'], ['header', 'Header name', 'Authorization'], ['value', 'Header value', '', 'password']]],
  slack: ['Slack webhook', [['url', 'Incoming webhook address', 'https://hooks.slack.com/services/…', 'password']]],
  email: ['Email (SMTP)', [['host', 'Mail server', 'smtp.example.com'], ['port', 'Port', '465'], ['security', 'Encryption: tls, starttls or none', 'tls'], ['user', 'User name', ''], ['password', 'Password', '', 'password'], ['from', 'Sender address', 'bot@example.com']]],
  ai: ['AI assistant', [['url', 'Chat completions address', 'https://api.openai.com/v1/chat/completions'], ['model', 'Model', ''], ['key', 'API key', '', 'password']]],
};
let automationTurn = 0;
async function renderAutomation() {
  const view = $('#automation-view');
  const turn = ++automationTurn;
  if (!server) {
    view.innerHTML = `<div class="panel"><h2>Automation</h2><p>Publish workflows to your own Open Workflows server, so they run when a webhook is called or on a schedule, send HTTP requests, Slack messages and email, and wait for approval. The page alone only previews workflows.</p><form id="server-form" class="server-form"><label class="field"><span>Automation token of this server</span><input id="server-token" type="password" autocomplete="off" required></label><button class="button primary" type="submit">Connect</button></form><p id="server-status" class="run-failure" role="status" aria-live="polite"></p><p class="field-hint">The token is the server's AUTOMATION_TOKEN setting. This page keeps it only until it is closed or reloaded.</p></div>`;
    $('#server-form').onsubmit = async event => {
      event.preventDefault();
      const token = $('#server-token').value.trim();
      try {
        const status = await api('GET', 'status', undefined, token);
        server = { token, status, runs: [] };
        updateAssistant();
        render();
      } catch (error) { if ($('#server-status')) $('#server-status').textContent = error.message; }
    };
    return;
  }
  let data;
  try { data = await Promise.all([api('GET', 'status'), api('GET', 'workflows'), api('GET', 'credentials')]); } catch (error) { toast(error.message); return; }
  if (turn !== automationTurn || !server || currentView !== 'automation') return;
  const [status, workflows, credentials] = data;
  server.status = status;
  updateAssistant();
  const starts = item => (item.start === 'schedule' ? `Schedule <code>${escapeHTML(item.cron)}</code> UTC · next run ${escapeHTML(item.nextRun ? date(item.nextRun) : 'never')}` : item.start === 'webhook' ? 'Starts when its webhook is called' : 'Starts when someone clicks Run now');
  const isPublished = workflows.some(item => item.id === state.id);
  view.innerHTML = `<div class="panel"><div class="panel-heading"><div><h2>Automation</h2><p>Connected. Runs appear in Run history.</p></div><div class="heading-actions"><button class="button secondary" id="server-disconnect">Disconnect</button><button class="button primary" id="server-publish">${isPublished ? 'Publish changes' : 'Publish this workflow'}</button></div></div><p id="publish-status" role="status" aria-live="polite"></p><div class="list">${workflows.map(item => `<div class="list-row run-row"><div class="run-main"><strong>${escapeHTML(item.name)}</strong>${item.id === state.id ? ' <span class="badge">Open</span>' : ''}<p>${starts(item)}</p><p>Published ${escapeHTML(date(item.publishedAt))}</p>${item.hook ? `<label class="hook"><span>Webhook address: send a POST request here. Keep it private.</span><input class="text-input" readonly value="${escapeHTML(new URL(item.hook, document.baseURI).href)}"></label>` : ''}</div><div class="run-side"><button class="button secondary" data-server="run" data-id="${escapeHTML(item.id)}">Run now</button><button class="button secondary" data-server="remove" data-id="${escapeHTML(item.id)}" data-name="${escapeHTML(item.name)}">Unpublish</button></div></div>`).join('') || '<div class="empty">Nothing is published yet.</div>'}</div></div>
    <div class="panel"><h2>Credentials</h2><p>${status.credentials ? 'Stored encrypted on the server. They cannot be read back here and are never part of a workflow. Action steps use them by name.' : 'Set CREDENTIALS_KEY on the server to store credentials.'}</p>${status.credentials ? `<form id="credential-form" class="credential-form"><label class="field"><span>Name</span><input id="credential-name" maxlength="60" placeholder="Team Slack" required></label><label class="field"><span>Type</span><select id="credential-type">${Object.entries(CREDENTIAL_FIELDS).map(([value, [label]]) => `<option value="${value}">${label}</option>`).join('')}</select></label><div id="credential-fields"></div><button class="button primary" type="submit">Save credential</button></form>` : ''}<div class="list">${credentials.map(item => `<div class="list-row"><div><strong>${escapeHTML(item.name)}</strong><p>${escapeHTML(CREDENTIAL_FIELDS[item.type]?.[0] ?? item.type)} · saved ${escapeHTML(date(item.updatedAt))}</p></div><button class="button secondary" data-server="forget" data-name="${escapeHTML(item.name)}" aria-label="Delete the credential ${escapeHTML(item.name)}">Delete</button></div>`).join('') || (status.credentials ? '<div class="empty">No credentials yet.</div>' : '')}</div></div>`;
  $('#server-disconnect').onclick = () => { server = null; updateAssistant(); render(); };
  $('#server-publish').onclick = async () => {
    const [problem] = Schema.problems(state.steps, { workflows: allWorkflows() });
    if (problem) { toast(`Step ${problem.index + 1}: ${problem.message}`); return; }
    const result = await act(() => api('PUT', `workflows/${encodeURIComponent(state.id)}`, Schema.exportWorkflow(state, allWorkflows())), 'Workflow published');
    if (!result) return;
    await renderAutomation();
    if (result.missingCredentials.length && $('#publish-status')) $('#publish-status').textContent = `Add these credentials below before it runs: ${result.missingCredentials.join(', ')}`;
  };
  view.onclick = async event => {
    const button = event.target.closest('[data-server]');
    if (!button) return;
    const { server: action, id: workflowId, name } = button.dataset;
    if (action === 'run' && await act(() => api('POST', `workflows/${workflowId}/run`, {}), 'Run started')) { currentView = 'activity'; render(); }
    if (action === 'remove' && confirm(`Unpublish “${name}”? Its webhook address stops working.`) && await act(() => api('DELETE', `workflows/${workflowId}`), 'Workflow unpublished')) renderAutomation();
    if (action === 'forget' && confirm(`Delete the credential “${name}”?`) && await act(() => api('DELETE', `credentials/${encodeURIComponent(name)}`), 'Credential deleted')) renderAutomation();
  };
  if (!status.credentials) return;
  const type = $('#credential-type');
  type.onchange = () => { $('#credential-fields').innerHTML = CREDENTIAL_FIELDS[type.value][1].map(([key, label, placeholder, kind = 'text']) => `<label class="field"><span>${label}</span><input data-credential="${key}" type="${kind}" autocomplete="off" placeholder="${placeholder}"></label>`).join(''); };
  type.onchange();
  $('#credential-form').onsubmit = async event => {
    event.preventDefault();
    const values = Object.fromEntries([...document.querySelectorAll('[data-credential]')].map(input => [input.dataset.credential, input.value]));
    if (await act(() => api('PUT', `credentials/${encodeURIComponent($('#credential-name').value.trim())}`, { type: type.value, values }), 'Credential saved')) renderAutomation();
  };
}

// --- Optional AI assistant --------------------------------------------------
function updateAssistant() {
  const available = Boolean(server?.status.assistant);
  $('#assistant-ai').hidden = !available;
  if (!available) $('#use-ai').checked = false;
}
const AI_SETTING_LABELS = {
  type: 'Step type', name: 'Step name', description: 'Description', config: 'Instructions',
  kind: 'Action', method: 'Method', url: 'Destination URL', body: 'Request body',
  to: 'Recipient', subject: 'Subject', message: 'Message', credential: 'Credential',
  start: 'Trigger', cron: 'Schedule', left: 'Value to check', operator: 'Condition',
  right: 'Compare with', otherwise: 'Branch behavior', saveAs: 'Save output as',
  retries: 'Retries', retryDelay: 'Retry delay', onError: 'Error handling',
  preview: 'Preview behavior', input: 'Input',
};
function aiChangeDetails(before, after) {
  const rows = [];
  const value = item => item === undefined ? '<em>Not set</em>' :
    `<pre style="white-space:pre-wrap;overflow-wrap:anywhere;margin:0">${escapeHTML(item === null || item === '' ? '(empty)' : String(item))}</pre>`;
  const row = (label, oldValue, newValue) => `<tr><th scope="row">${escapeHTML(label)}</th><td>${value(oldValue)}</td><td>${value(newValue)}</td></tr>`;
  const table = (step, changes, oldStep, newStep) => {
    const body = changes.map(key => row(
      key === 'config' && (oldStep?.type === 'code' || newStep?.type === 'code') ? 'Code' : AI_SETTING_LABELS[key] || key.replace(/[A-Z]/g, letter => ` ${letter}`).replace(/^./, letter => letter.toUpperCase()),
      oldStep?.[key], newStep?.[key],
    )).join('');
    return `<section><h4>${escapeHTML(step)}</h4><table class="ai-change-table"><thead><tr><th>Setting</th><th>Current</th><th>Proposed</th></tr></thead><tbody>${body}</tbody></table></section>`;
  };
  if (before.name !== after.name) {
    rows.push(`<section><h4>Workflow</h4><table class="ai-change-table"><thead><tr><th>Setting</th><th>Current</th><th>Proposed</th></tr></thead><tbody>${row('Workflow name', before.name, after.name)}</tbody></table></section>`);
  }

  const oldSteps = new Map(before.steps.map(step => [step.id, step]));
  const newSteps = new Map(after.steps.map(step => [step.id, step]));
  for (const step of after.steps) {
    const oldStep = oldSteps.get(step.id);
    if (!oldStep) {
      rows.push(table(`Added step: ${step.name}`, Object.keys(step).filter(key => key !== 'id'), undefined, step));
      continue;
    }
    const keys = [...new Set([...Object.keys(oldStep), ...Object.keys(step)])]
      .filter(key => key !== 'id' && (oldStep[key] ?? '') !== (step[key] ?? ''));
    if (keys.length) rows.push(table(`Edited step: ${step.name}`, keys, oldStep, step));
  }
  for (const step of before.steps) {
    if (!newSteps.has(step.id)) rows.push(table(`Removed step: ${step.name}`, Object.keys(step).filter(key => key !== 'id'), step, undefined));
  }
  if (Versions.diffWorkflows(before, after).reordered) rows.push('<p>Step order changed.</p>');
  return `<div class="ai-change-details"><p>Review every changed setting before applying:</p>${rows.join('')}</div>`;
}
function aiStoredWorkflow(workflowId) {
  const [main, versions, entries] = readStorage();
  const parse = value => { try { return JSON.parse(value); } catch { return null; } };
  const saved = parse(main);
  const library = parse(entries);
  const workflow = saved?.id === workflowId ? saved : (Array.isArray(library) ? library : []).find(item => item?.id === workflowId);
  if (!workflow) return null;
  const { versions: embeddedVersions, ...other } = workflow;
  return JSON.stringify([other, embeddedVersions ?? (workflow === saved ? parse(versions) : null)]);
}
// Asks the server's model for a changed workflow and shows the difference.
// Nothing changes until Apply is clicked.
async function askModel(prompt) {
  const reply = $('#assistant-reply');
  const button = $('#prompt-form button');
  const target = state;
  const before = JSON.stringify([state.name, state.steps]);
  const storedBefore = aiStoredWorkflow(state.id);
  reply.classList.remove('error');
  reply.textContent = 'Asking the AI model…';
  button.disabled = true;
  try {
    const result = await api('POST', 'assist', { prompt, workflow: Schema.exportWorkflow(state) });
    if (result.question) { reply.textContent = result.question; return; }
    if (state !== target || JSON.stringify([state.name, state.steps]) !== before) throw new Error('The workflow changed while waiting. Try again');
    // Steps that kept their type and name keep their id, so they count as edited.
    const free = [...state.steps];
    const steps = Schema.importWorkflow(result.workflow, { id }).steps.map(step => {
      const at = free.findIndex(item => item.type === step.type && item.name === step.name);
      return at === -1 ? step : { ...step, id: free.splice(at, 1)[0].id };
    });
    const proposal = { name: result.workflow.name, steps };
    const nameError = workflowNameError(proposal.name, state, allWorkflows());
    if (nameError) throw new Error(nameError);
    const diff = Versions.diffWorkflows(state, proposal);
    if (!Versions.hasChanges(diff)) { reply.textContent = 'The AI model suggested no changes.'; return; }
    reply.textContent = `Suggested: ${Versions.summarizeChanges(diff)}.`;
    openModal('Apply these changes?', `<p>Suggested by the AI model. Review the current and proposed settings before applying them. You can undo them afterwards.</p>${aiChangeDetails(state, proposal)}<div class="embed-actions"><button class="button secondary" id="ai-cancel">Cancel</button><button class="button primary" id="ai-apply">Apply</button></div>`);
    $('#ai-cancel').onclick = () => $('#modal').close();
    $('#ai-apply').onclick = () => {
      syncStorage({ adopt: true });
      if (state !== target || JSON.stringify([state.name, state.steps]) !== before || aiStoredWorkflow(target.id) !== storedBefore) {
        $('#modal').close();
        reply.classList.add('error');
        reply.textContent = 'The workflow changed while waiting. Try again';
        render();
        return;
      }
      const nameError = workflowNameError(proposal.name, state, allWorkflows());
      if (nameError) { reply.classList.add('error'); reply.textContent = nameError; return; }
      $('#modal').close();
      Object.assign(state, proposal);
      if (!state.steps.some(step => step.id === selectedId)) selectedId = state.steps[0]?.id;
      changed();
      $('#prompt').value = '';
      reply.textContent = `Applied: ${Versions.summarizeChanges(diff)}.${save() ? '' : ` ${NOT_SAVED}`}`;
      currentView = 'editor';
      render();
    };
  } catch (error) {
    reply.classList.add('error');
    reply.textContent = error.message;
  } finally { button.disabled = false; }
}

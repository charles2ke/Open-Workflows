// Describes workflows: the step types and their settings, how blocks (branches,
// loops and the error path) are formed by the step list, {{references}} between
// steps, and the file format for export, import and share links. Loaded by the
// page as a classic script after cron.js and sandbox.js (exposed as
// `WorkflowSchema`) and by Node via require.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./cron'), require('./sandbox'));
  else root.WorkflowSchema = factory(root.WorkflowCron, root.WorkflowSandbox);
})(typeof self !== 'undefined' ? self : this, (Cron, Sandbox) => {
  const FORMAT = 'open-workflows';
  const FORMAT_VERSION = 1;
  const MAX_STEPS = 500;
  const MAX_FIELD = 100000;
  const MAX_NAME = 80;
  const MAX_FILE = 2000000;
  const MAX_TAGS = 10;
  const MAX_TAG = 30;
  const MAX_WORKFLOWS = 20;
  const MAX_RETRIES = 5;
  const MAX_RETRY_DELAY = 300;

  const TYPES = ['trigger', 'agent', 'condition', 'action', 'memory', 'else', 'merge', 'loop', 'code', 'approval', 'workflow', 'error'];
  const OPERATORS = {
    not_empty: 'is not empty',
    empty: 'is empty',
    equals: 'equals',
    not_equals: 'does not equal',
    contains: 'contains',
    not_contains: 'does not contain',
    greater: 'is greater than',
    less: 'is less than',
    matches: 'matches pattern',
  };
  const NO_VALUE = ['not_empty', 'empty'];
  // The settings a step can have besides its name, description and main text
  // (config). All values are text; a missing setting means the first option.
  const only = (key, ...values) => step => values.includes(step[key] || '');
  const remote = only('kind', 'http', 'slack', 'email');
  const canRetry = step => step.type === 'action' && remote(step);
  const PREVIEW = { key: 'preview', label: 'In previews', options: [['', 'Pretend it works'], ['fail_once', 'Fail the first try'], ['fail', 'Always fail']], when: remote };
  const FIELDS = {
    trigger: [
      { key: 'start', label: 'Starts', options: [['', 'When someone clicks Run'], ['webhook', 'When a webhook is called'], ['schedule', 'On a schedule']] },
      { key: 'cron', label: 'Schedule (UTC)', placeholder: '0 9 * * 1-5', when: only('start', 'schedule') },
    ],
    condition: [
      { key: 'left', label: 'Value to check', placeholder: '{{feedback}}' },
      { key: 'operator', label: 'Test', options: Object.entries(OPERATORS).map(([value, label], index) => [index ? value : '', label]) },
      { key: 'right', label: 'Compare with', when: step => !NO_VALUE.includes(step.operator || 'not_empty') },
      { key: 'otherwise', label: 'If it does not pass', options: [['', 'Stop the workflow'], ['branch', 'Continue after Otherwise or Merge']] },
    ],
    action: [
      { key: 'kind', label: 'What it does', options: [['', 'Prepare an output only'], ['http', 'Send an HTTP request'], ['slack', 'Post to Slack'], ['email', 'Send an email']] },
      { key: 'method', label: 'Method', options: [['', 'POST'], ['GET', 'GET'], ['PUT', 'PUT'], ['PATCH', 'PATCH'], ['DELETE', 'DELETE']], when: only('kind', 'http') },
      { key: 'url', label: 'Address', placeholder: 'https://api.example.com/items', when: only('kind', 'http') },
      { key: 'body', label: 'Body', multiline: true, placeholder: '{"text": "{{output}}"}', when: only('kind', 'http') },
      { key: 'to', label: 'To', placeholder: 'team@example.com', when: only('kind', 'email') },
      { key: 'subject', label: 'Subject', placeholder: 'Workflow result', when: only('kind', 'email') },
      { key: 'message', label: 'Message', multiline: true, placeholder: '{{output}}', when: only('kind', 'slack', 'email') },
      { key: 'credential', label: 'Credential name', placeholder: 'As saved on the server', when: remote },
      { key: 'sample', label: 'Sample response for previews', multiline: true, placeholder: '{"ok": true}', when: only('kind', 'http') },
      PREVIEW,
    ],
    approval: [{ key: 'preview', label: 'In live tests', options: [['', 'Approve'], ['fail', 'Reject']] }],
    workflow: [{ key: 'input', label: 'Input', multiline: true, placeholder: '{{output}}' }],
  };
  const COMMON = [
    { key: 'saveAs', label: 'Save output as variable', placeholder: 'For example: summary', when: step => !['else', 'error'].includes(step.type) },
    { key: 'retries', label: 'Retries if it fails', placeholder: '0', when: canRetry },
    { key: 'retryDelay', label: 'Seconds before the first retry (doubles each time)', placeholder: '1', when: step => canRetry(step) && Number(step.retries) > 0 },
    { key: 'onError', label: 'If it still fails', options: [['', 'Go to the error path or stop'], ['continue', 'Continue with the next step']], when: step => ['condition', 'action', 'code', 'loop', 'workflow'].includes(step.type) },
  ];
  // The settings to show for a step, and the ones it can store.
  const allFields = type => [...(FIELDS[type] || []), ...COMMON];
  const fieldsOf = step => allFields(step.type).filter(field => !field.when || field.when(step));

  const list = value => (Array.isArray(value) ? value : []);
  const text = value => String(value ?? '');
  const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  const lines = value => text(value).trim().toLowerCase();
  const opensBlock = step => step.type === 'loop' || (step.type === 'condition' && step.otherwise === 'branch');

  // Matches each branch or loop with its Otherwise and Merge steps. Returns the
  // depth of every step, `blocks` (start index → { otherwise, end }), the index
  // of the error path (or -1), and `problems` ({ index, message }).
  function structure(steps) {
    const depth = [];
    const blocks = new Map();
    const problems = [];
    const open = [];
    let errorAt = -1;
    const closeAll = () => { while (open.length) { const index = open.pop(); problems.push({ index, message: `“${text(steps[index].name)}” needs a Merge step after it` }); } };
    list(steps).forEach((step, index) => {
      const current = open.at(-1);
      if (step.type === 'else') {
        depth.push(Math.max(open.length - 1, 0) + (errorAt === -1 ? 0 : 1));
        if (current === undefined || steps[current].type !== 'condition') problems.push({ index, message: 'Otherwise belongs between a branching condition and its Merge step' });
        else if (blocks.get(current).otherwise !== null) problems.push({ index, message: 'The condition already has an Otherwise step' });
        else blocks.get(current).otherwise = index;
      } else if (step.type === 'merge') {
        depth.push(Math.max(open.length - 1, 0) + (errorAt === -1 ? 0 : 1));
        if (current === undefined) problems.push({ index, message: 'Merge has no branch or loop to close' });
        else { blocks.get(current).end = index; open.pop(); }
      } else if (step.type === 'error') {
        closeAll();
        depth.push(0);
        if (errorAt !== -1) problems.push({ index, message: 'A workflow can have only one error path' });
        else errorAt = index;
      } else {
        depth.push(open.length + (errorAt === -1 ? 0 : 1));
        if (opensBlock(step)) { open.push(index); blocks.set(index, { otherwise: null, end: null }); }
      }
    });
    closeAll();
    return { depth, blocks, errorAt, problems };
  }

  // Removes a step. Its Otherwise and Merge steps go with a branch or loop, so
  // the steps inside stay and the workflow can still run.
  function removeStep(steps, index) {
    if (list(steps)[index]?.type === 'error') return list(steps).slice(0, index);
    const block = structure(steps).blocks.get(index);
    const removed = new Set([index, block?.otherwise, block?.end]);
    return list(steps).filter((_, at) => !removed.has(at));
  }
  // Where new steps go by default: at the end, but before the error path.
  const endOf = steps => { const at = list(steps).findIndex(step => step.type === 'error'); return at === -1 ? list(steps).length : at; };

  // Names used in references. “Summarize feedback” is {{summarize_feedback}}.
  const RESERVED = ['feedback', 'output', 'item', 'index', 'error', 'memory', 'steps', 'vars', 'input'];
  const slug = name => text(name).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '') || 'step';
  function slugs(steps) {
    const used = new Set(RESERVED);
    return list(steps).map(step => {
      const base = slug(step.name);
      let name = base;
      for (let number = 2; used.has(name); number++) name = `${base}_${number}`;
      used.add(name);
      return name;
    });
  }
  const REFERENCE = /\{\{([^{}]*)\}\}/g;
  const VARIABLE = /^[\p{L}_][\p{L}\p{N}_]*$/u;
  const referencesIn = value => [...text(value).matchAll(REFERENCE)].map(match => match[1].trim());
  // The texts of a step in which references are replaced.
  function templatesOf(step) {
    const operator = Object.hasOwn(OPERATORS, step.operator || '') ? step.operator : 'not_empty';
    const values = step.type === 'condition' ? [step.left, ...(NO_VALUE.includes(operator) ? [] : [step.right])]
      : step.type === 'action' ? (step.kind === 'http' ? [step.url, step.body] : step.kind === 'slack' ? [step.message] : step.kind === 'email' ? [step.to, step.subject, step.message] : [step.config])
        : step.type === 'loop' || step.type === 'approval' ? [step.config]
          : step.type === 'workflow' ? [step.input] : [];
    return values.map(text);
  }

  const sameName = (a, b) => lines(a) === lines(b);
  const findWorkflow = (workflows, name) => list(workflows).find(workflow => sameName(workflow.name, name));
  // The fixed part of an address, or null when it is not a web address or a
  // reference could change the server it points to.
  function originOf(url) {
    const match = /^https?:\/\/[^/?#{}\\\s@]+(?=[/?#]|$)/i.exec(text(url).trim());
    try { return match ? new URL(match[0]).origin : null; } catch { return null; }
  }

  // Lists what must be fixed before a workflow can run as designed, as
  // { index, id, message }. `workflows` are the workflows it may call.
  function problems(steps, { workflows = null } = {}) {
    steps = list(steps);
    const found = [];
    const add = (index, message) => found.push({ index, id: steps[index]?.id, message });
    if (steps[0]?.type !== 'trigger') found.push({ index: 0, id: steps[0]?.id, message: 'The first step must be a trigger' });
    if (steps.length > MAX_STEPS) found.push({ index: MAX_STEPS, message: `A workflow can have up to ${MAX_STEPS} steps` });
    for (const problem of structure(steps).problems) add(problem.index, problem.message);
    const stepNames = new Set(slugs(steps));
    const known = new Set([...RESERVED.filter(name => !['steps', 'vars', 'input'].includes(name)), ...stepNames, ...steps.map(step => text(step.saveAs).trim()).filter(Boolean)]);
    steps.forEach((step, index) => {
      if (step.type === 'trigger' && step.start === 'schedule') {
        if (!text(step.cron).trim()) add(index, 'Enter a schedule');
        else try { if (!Cron.next(step.cron)) add(index, 'The schedule never happens'); } catch (error) { add(index, error.message); }
      }
      if (step.type === 'condition' && step.operator === 'matches') {
        if (!text(step.right)) add(index, 'Enter a pattern');
        else if (!referencesIn(step.right).length) try { Sandbox.compilePattern(step.right); } catch (error) { add(index, error.message); }
      }
      if (step.type === 'code') {
        const problem = text(step.config).trim() ? Sandbox.check(step.config) : 'Enter the code to run';
        if (problem) add(index, problem);
      }
      if (step.type === 'action' && step.kind === 'http' && !originOf(step.url)) add(index, 'Enter an address that starts with https:// or http:// and a server name. References can follow the server name');
      if (step.type === 'action' && step.kind === 'email' && !text(step.to).trim()) add(index, 'Enter who to email');
      if (step.type === 'action' && ['slack', 'email'].includes(step.kind) && !text(step.credential).trim()) add(index, 'Enter the name of the credential to use');
      if (step.type === 'workflow') {
        if (!text(step.config).trim()) add(index, 'Choose the workflow to run');
        else if (workflows && !findWorkflow(workflows, step.config)) add(index, `There is no workflow named “${text(step.config).trim()}”`);
      }
      const variable = text(step.saveAs).trim();
      if (variable && (!VARIABLE.test(variable) || RESERVED.includes(variable))) add(index, `“${variable}” cannot be a variable name. Use letters, numbers and _`);
      if (variable && stepNames.has(variable)) add(index, `“${variable}” cannot be a variable name because it matches a step reference`);
      for (const field of [['retries', MAX_RETRIES], ['retryDelay', MAX_RETRY_DELAY]]) {
        const value = text(step[field[0]]).trim();
        if (value && canRetry(step) && !(/^\d+$/.test(value) && Number(value) <= field[1])) add(index, `${field[0] === 'retries' ? 'Retries' : 'Seconds before a retry'} must be a number from 0 to ${field[1]}`);
      }
      for (const reference of new Set(templatesOf(step).flatMap(referencesIn))) {
        if (!known.has(reference.split('.')[0].trim())) add(index, `{{${reference}}} does not match a step or variable`);
      }
    });
    return found;
  }

  // Export and import. Only known settings are written and read, so nothing
  // else that is stored with a workflow (runs, memory) can end up in a file.
  const cleanTags = tags => [...new Map(list(tags).map(tag => text(tag).trim().replace(/\s+/g, ' ').slice(0, MAX_TAG)).filter(Boolean).map(tag => [tag.toLowerCase(), tag])).values()].slice(0, MAX_TAGS);
  function exportStep(step) {
    const result = { type: step.type, name: text(step.name), description: text(step.description), config: step.type === 'action' && remote(step) ? '' : text(step.config) };
    const fields = step.type === 'action' ? fieldsOf(step) : allFields(step.type);
    for (const { key } of fields) if (step[key] !== undefined && step[key] !== '') result[key] = text(step[key]);
    return result;
  }
  // The workflows `steps` call, directly or through others.
  function dependencies(steps, workflows) {
    const found = [];
    const visit = current => {
      for (const step of list(current)) {
        if (step.type !== 'workflow') continue;
        const workflow = findWorkflow(workflows, step.config);
        if (workflow && !found.includes(workflow)) { found.push(workflow); visit(workflow.steps); }
      }
    };
    visit(steps);
    return found;
  }
  function exportWorkflow(workflow, workflows = []) {
    const one = item => ({ name: text(item.name), tags: cleanTags(item.tags), steps: list(item.steps).map(exportStep) });
    const used = dependencies(workflow.steps, workflows).filter(item => item !== workflow);
    if (used.length > MAX_WORKFLOWS) throw new Error(`A workflow can include up to ${MAX_WORKFLOWS} sub-workflows. Reduce the number it calls, including indirect calls`);
    const data = { format: FORMAT, version: FORMAT_VERSION, ...one(workflow), workflows: used.map(one) };
    for (const item of [data, ...data.workflows]) {
      if (item.steps.length > MAX_STEPS) throw new Error(`“${item.name}” has more than ${MAX_STEPS} steps`);
      for (const [index, step] of item.steps.entries()) {
        if (Object.values(step).some(value => typeof value === 'string' && value.length > MAX_FIELD)) {
          throw new Error(`Step ${index + 1} of “${item.name}” has too much text`);
        }
      }
    }
    const serialized = JSON.stringify(data, null, 2);
    if (serialized.length > MAX_FILE) throw new Error('The file is too large');
    importWorkflow(serialized);
    return data;
  }

  const reject = message => { throw new Error(message); };
  function importOne(source, makeId, where) {
    if (!isObject(source)) reject(`${where} is not a workflow`);
    if (typeof source.name !== 'string' || !source.name.trim()) reject(`${where} has no name`);
    if (!Array.isArray(source.steps) || !source.steps.length) reject(`${where} has no steps`);
    if (source.steps.length > MAX_STEPS) reject(`${where} has more than ${MAX_STEPS} steps`);
    if (source.tags !== undefined && !Array.isArray(source.tags)) reject(`${where} has invalid tags`);
    const steps = source.steps.map((step, index) => {
      const label = `Step ${index + 1} of “${source.name.trim().slice(0, MAX_NAME)}”`;
      if (!isObject(step) || !TYPES.includes(step.type)) reject(`${label} has an unknown type`);
      const result = { id: makeId(), type: step.type };
      const read = (key, required) => {
        if (step[key] === undefined && !required) return;
        if (step[key] !== undefined && typeof step[key] !== 'string') reject(`${label} has an invalid ${key}`);
        if (text(step[key]).length > MAX_FIELD) reject(`${label} has too much text`);
        result[key] = text(step[key]);
      };
      ['name', 'description', 'config'].forEach(key => read(key, true));
      result.name = result.name.slice(0, MAX_NAME);
      for (const { key, options } of allFields(step.type)) {
        read(key);
        // The default is stored as an empty value; its name, such as POST, is fine too.
        if (options && options.some(([value, label]) => !value && label === result[key])) result[key] = '';
        if (options && result[key] && !options.some(([value]) => value === result[key])) reject(`${label} has an unknown ${key}`);
      }
      if (/^\s*https?:\/\/[^/?#]*@/i.test(result.url || '')) reject(`${label} has a user name or password in its address. Use a credential instead`);
      return result;
    });
    return { name: source.name.trim().slice(0, MAX_NAME), tags: cleanTags(source.tags), steps };
  }
  // Reads an exported file. Returns { name, tags, steps, workflows } with new
  // step ids, or throws an Error with a readable message. Nothing is changed.
  function importWorkflow(source, { id } = {}) {
    let count = 0;
    const makeId = id || (() => `step-${++count}`);
    let data = source;
    if (typeof source === 'string') {
      if (source.length > MAX_FILE) reject('The file is too large');
      try { data = JSON.parse(source); } catch { reject('The file is not valid JSON'); }
    }
    if (!isObject(data) || data.format !== FORMAT) reject('This is not an Open Workflows file');
    if (data.version !== FORMAT_VERSION) reject('This file was made by a different version of Open Workflows');
    if (data.workflows !== undefined && (!Array.isArray(data.workflows) || data.workflows.length > MAX_WORKFLOWS)) reject('The file has an invalid list of workflows');
    const main = importOne(data, makeId, 'The file');
    const workflows = list(data.workflows).map((item, index) => importOne(item, makeId, `Included workflow ${index + 1}`));
    if (new Set(workflows.map(item => lines(item.name))).size !== workflows.length) reject('The file includes two workflows with the same name');
    return { ...main, workflows };
  }
  // Prepares an imported file for a library that may already have workflows
  // with the same names: identical ones are reused, others are renamed and the
  // steps that call them are updated. Returns { workflow, added }.
  function mergeImport(imported, existing) {
    const content = workflow => JSON.stringify(list(workflow.steps).map(exportStep));
    const names = new Set(list(existing).map(workflow => lines(workflow.name)));
    const unique = name => {
      let result = name;
      for (let number = 2; names.has(lines(result)); number++) result = `${name.slice(0, MAX_NAME - 5)} (${number})`;
      names.add(lines(result));
      return result;
    };
    const mainName = unique(imported.name);
    const mainKey = lines(imported.name);
    const mainRenamed = mainName !== imported.name;
    const helperCollision = imported.workflows.some(workflow => lines(workflow.name) === mainKey);
    const renamed = new Map();
    if (mainRenamed && !helperCollision) renamed.set(mainKey, mainName);
    // A workflow is reused only when everything it calls is reused as well.
    const reused = new Map(imported.workflows.filter(workflow => {
      const match = findWorkflow(existing, workflow.name);
      return match && content(match) === content(workflow) &&
        !(mainRenamed && !helperCollision && workflow.steps.some(step => step.type === 'workflow' && sameName(step.config, imported.name)));
    }).map(workflow => [lines(workflow.name), workflow]));
    const included = new Set(imported.workflows.map(workflow => lines(workflow.name)));
    const callsOther = workflow => workflow.steps.some(step => step.type === 'workflow' && included.has(lines(step.config)) && !reused.has(lines(step.config)));
    for (let size = -1; size !== reused.size;) {
      size = reused.size;
      for (const [name, workflow] of reused) if (callsOther(workflow)) reused.delete(name);
    }
    const added = [];
    for (const workflow of imported.workflows) {
      if (reused.has(lines(workflow.name))) continue;
      const name = unique(workflow.name);
      if (name !== workflow.name) renamed.set(lines(workflow.name), name);
      added.push({ ...workflow, name });
    }
    const point = workflow => ({ ...workflow, steps: workflow.steps.map(step => (step.type === 'workflow' && renamed.has(lines(step.config)) ? { ...step, config: renamed.get(lines(step.config)) } : step)) });
    return { workflow: point({ name: mainName, tags: imported.tags, steps: imported.steps }), added: added.map(point) };
  }

  // Share links carry the exported workflow after the #, which browsers do not
  // send to the server.
  function encodeShare(data) {
    const bytes = new TextEncoder().encode(JSON.stringify(data));
    let binary = '';
    for (let at = 0; at < bytes.length; at += 8192) binary += String.fromCharCode(...bytes.subarray(at, at + 8192));
    return `#workflow=${btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
  }
  // Returns the text of the file in a share link, or null when `hash` has none.
  function decodeShare(hash) {
    const match = /^#workflow=(.*)$/.exec(text(hash));
    if (!match) return null;
    if (match[1].length > MAX_FILE * 2) reject('The link is too long');
    try {
      const binary = atob(match[1].replace(/-/g, '+').replace(/_/g, '/'));
      return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(binary, character => character.charCodeAt(0)));
    } catch { return reject('The link is incomplete or damaged'); }
  }

  return { TYPES, OPERATORS, RESERVED, MAX_STEPS, MAX_NAME, MAX_FILE, MAX_RETRIES, MAX_RETRY_DELAY, REFERENCE, settingsOf: allFields, fieldsOf, canRetry, opensBlock, structure, removeStep, endOf, slug, slugs, originOf, sameName, findWorkflow, problems, cleanTags, exportStep, exportWorkflow, dependencies, importWorkflow, mergeImport, encodeShare, decodeShare };
});

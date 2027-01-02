// Natural language to workflow changes (NL2Flow). Turns short instructions
// such as “add a condition after step 1”, “show the steps”, “rename step 2 to
// Triage” or “delete the last step” into create, read, update and delete
// operations on a workflow. It matches keywords and simple phrases; it does not
// call an AI model. Loaded by the page as a classic script (exposed as
// `WorkflowNL2Flow`) and by Node tests via require.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./schema'));
  else root.WorkflowNL2Flow = factory(root.WorkflowSchema);
})(typeof self !== 'undefined' ? self : this, Schema => {
  const MAX_NAME_LENGTH = 80;
  const HINT = 'Try “add a condition after step 1”, “show the steps”, “rename step 2 to Triage” or “delete the last step”.';
  const TEMPLATES = {
    trigger: ['New trigger', 'Start the workflow with sample input.', ''],
    agent: ['Summarize feedback', 'Create a concise summary of the feedback.', 'Summarize the key points.'],
    condition: ['Check feedback', 'Continue when the feedback contains text.', 'Continue if feedback is not empty'],
    action: ['Send notification', 'Prepare a notification.', 'Team'],
    memory: ['Remember result', 'Save the output so the next run can see it.', 'Last result'],
    else: ['Otherwise', 'Runs when the condition does not pass.', ''],
    merge: ['Merge', 'Paths continue together from here.', ''],
    loop: ['For each item', 'Repeat the steps up to Merge for every item.', '{{output}}'],
    code: ['Transform with code', 'Change the output with JavaScript.', 'return input.trim();'],
    approval: ['Ask for approval', 'Wait for a person to approve or reject.', 'Continue with this result?\n{{output}}'],
    workflow: ['Run another workflow', 'Use a workflow from your library as a step.', ''],
    error: ['If something fails', 'The steps below run when a step fails.', ''],
  };
  const LABELS = { trigger: 'Trigger', agent: 'AI agent', condition: 'Condition', action: 'Action', memory: 'Memory', else: 'Otherwise', merge: 'Merge', loop: 'Loop', code: 'Code', approval: 'Approval', workflow: 'Sub-workflow', error: 'Error path' };
  const TYPE_WORDS = [
    ['condition', /\b(conditions?|check\w*|filter\w*|if|branch\w*)\b/],
    ['action', /\b(notif\w*|notify|messages?|send\w*|e-?mail\w*|slack|actions?|output\w*|post\w*)\b/],
    ['trigger', /\b(triggers?|start\w*|receiv\w*|webhooks?)\b/],
    ['memory', /\b(memory|memories|remember\w*|recall\w*)\b/],
    ['agent', /\b(summar\w*|agents?|ai|analy\w*|sentiment|classif\w*|translat\w*|extract\w*)\b/],
    ['approval', /\b(approvals?|approve)\b/],
    ['loop', /\b(loops?|for each|iterate|repeat)\b/],
    ['workflow', /\bsub-?\s?workflows?\b/],
    ['error', /\berror (?:path|handler|handling)\b/],
    ['merge', /\b(merge|rejoin)\b/],
    ['else', /\b(otherwise|else)\b/],
    ['code', /\b(code|javascript|script|transform)\b/],
  ];
  const LEADING_TYPE = /^(?:(?:a|an|the|another)\s+)?(conditions?|branches|branch|actions?|notifications?|messages?|e-?mails?|triggers?|webhooks?|memory|memories|(?:ai\s+)?agents?|approvals?|loops?|sub-?\s?workflows?|error\s+(?:path|handler|handling)|merge|otherwise|else|code|javascript|script)\b/i;
  const RULE = /^(?:continue\s+)?(?:(?:if|when|that|whether)\s+)?(?:the\s+)?(feedback|output|\{\{[^{}]+\}\})\s+(is not empty|is empty|does not contain|contains|does not equal|equals|is greater than|is more than|is less than|matches pattern|matches)\s*(.*)$/i;
  const RULE_OPERATORS = { 'is not empty': '', 'is empty': 'empty', 'does not contain': 'not_contains', contains: 'contains', 'does not equal': 'not_equals', equals: 'equals', 'is greater than': 'greater', 'is more than': 'greater', 'is less than': 'less', 'matches pattern': 'matches', matches: 'matches' };
  const VERBS = [
    ['create', /\b(add|create|insert|append|new)\b/],
    ['read', /\b(list|show|read|describe|view|display|what|which|select|open|find)\b/],
    ['update', /\b(rename|change|set|update|edit|move)\b/],
    ['delete', /\b(delete|remove|drop)\b/],
  ];
  const ORDINALS = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'];
  const FIELDS = /\b(name|title|description|configuration|config|instructions?|rule|destination|label|sample(?:\s+(?:feedback|input))?|prompt)\b/;
  // A Memory step's key. Matched only when no other field is named, so steps
  // called, for example, “Key points” can still be edited.
  const KEY_FIELD = /\b((?:memory\s+)?key)\b/;
  const QUOTE = /"(\d+)"/;

  const list = value => (Array.isArray(value) ? value : []);
  const text = value => String(value ?? '');
  const quoteMark = value => `“${value}”`;
  const capitalize = value => value.charAt(0).toUpperCase() + value.slice(1);
  const clean = value => value.trim().replace(/^(?:the|a|an)\s+/i, '').replace(/[\s.!?]+$/, '').trim();
  const fieldOf = word => (/^(name|title)$/.test(word) ? 'name' : word === 'description' ? 'description' : 'config');
  const fieldLabel = { name: 'name', description: 'description', config: 'settings' };

  // Reads “feedback contains urgent” as a condition's test, or returns null.
  function parseRule(value) {
    const match = RULE.exec(text(value).trim());
    if (!match) return null;
    const operator = RULE_OPERATORS[match[2].toLowerCase()];
    const right = match[3].trim().replace(/^["“](.*)["”]$/, '$1');
    if ((operator === '' || operator === 'empty') === Boolean(right)) return null;
    return { left: match[1].startsWith('{{') ? match[1] : `{{${match[1].toLowerCase()}}}`, operator, right };
  }

  function typeOf(value) {
    const lower = text(value).toLowerCase();
    return TYPE_WORDS.find(([, pattern]) => pattern.test(lower))?.[0] || null;
  }

  function containsWholeName(value, name) {
    let start = text(value).indexOf(name);
    while (start !== -1) {
      const before = Array.from(text(value).slice(0, start)).at(-1);
      const after = Array.from(text(value).slice(start + name.length))[0];
      const isWord = character => character && /[\p{L}\p{N}_]/u.test(character);
      if (!isWord(before) && !isWord(after)) return true;
      start = text(value).indexOf(name, start + 1);
    }
    return false;
  }

  // Finds the step a phrase refers to: a quoted name, a step name, a number
  // (“step 2”, “2nd”), an ordinal (“the last step”, “the second condition”), a
  // unique partial name or a unique step type. Returns { index } or { error }.
  function findStep(steps, phrase, quotes = []) {
    steps = list(steps);
    const restored = text(phrase).replace(new RegExp(QUOTE, 'g'), (_, n) => `"${quotes[n] ?? ''}"`);
    const quoted = text(phrase).match(QUOTE);
    const lower = text(phrase).toLowerCase().replace(new RegExp(QUOTE, 'g'), ' ').replace(/\s+/g, ' ').trim();
    const shown = clean(restored) || 'that';
    if (!steps.length) return { error: 'The workflow has no steps yet. Try “add a trigger”.' };
    const names = steps.map(step => text(step.name).trim().toLowerCase());
    const pick = (indexes, label) => {
      if (indexes.length === 1) return { index: indexes[0] };
      if (indexes.length > 1) return { error: `${indexes.length} steps match ${label}. Say which one, for example “step ${indexes[0] + 1}”.` };
      return null;
    };
    if (quoted) {
      const name = text(quotes[quoted[1]]).trim().toLowerCase();
      const exact = names.flatMap((item, index) => (item === name ? [index] : []));
      const partial = names.flatMap((item, index) => (name && containsWholeName(item, name) ? [index] : []));
      return pick(exact, quoteMark(quotes[quoted[1]])) || pick(partial, quoteMark(quotes[quoted[1]])) || { error: `No step is named ${quoteMark(quotes[quoted[1]])}.` };
    }
    const longest = Math.max(0, ...names.filter(name => name && containsWholeName(lower, name)).map(name => name.length));
    if (longest) {
      const found = pick(names.flatMap((name, index) => (name.length === longest && containsWholeName(lower, name) ? [index] : [])), quoteMark(clean(restored)));
      if (found) return found;
    }
    const number = lower.match(/(?:\bstep|#|\bnumber|\bno\.?)\s*(\d+)\b/) || lower.match(/^(\d+)$/);
    const type = typeOf(lower);
    const ordinal = lower.match(new RegExp(`\\b(?:(\\d+)(?:st|nd|rd|th)|(${ORDINALS.join('|')}|last|final))\\b`));
    if (number || ordinal) {
      const byType = type && !number;
      const pool = byType ? steps.flatMap((step, index) => (step.type === type ? [index] : [])) : steps.map((_, index) => index);
      const position = number ? Number(number[1]) : ordinal[1] ? Number(ordinal[1]) : /^(last|final)$/.test(ordinal[2]) ? pool.length : ORDINALS.indexOf(ordinal[2]) + 1;
      if (position >= 1 && position <= pool.length) return { index: pool[position - 1] };
      return { error: byType ? `There is no ${shown}; the workflow has ${pool.length} ${LABELS[type].toLowerCase()} step${pool.length === 1 ? '' : 's'}.` : `There is no step ${position}; the workflow has ${steps.length} step${steps.length === 1 ? '' : 's'}.` };
    }
    const partialText = lower.replace(/^(?:the|a|an)\s+/, '').replace(/\s+(?:step|node)$/, '').trim();
    if (partialText.length >= 3) {
      const partial = names.flatMap((name, index) => (containsWholeName(name, partialText) ? [index] : []));
      if (partial.length) return pick(partial, quoteMark(partialText));
    }
    if (type) {
      const matches = steps.flatMap((step, index) => (step.type === type ? [index] : []));
      return pick(matches, `the ${LABELS[type].toLowerCase()} type`) || { error: `The workflow has no ${LABELS[type].toLowerCase()} step.` };
    }
    return { error: `No step matches ${quoteMark(shown)}. Use a step name in quotes or a number, for example “step 2”.` };
  }

  function describe(step, index) {
    const config = text(step.config).trim();
    return `Step ${index + 1} · ${LABELS[step.type] || step.type} · ${text(step.name)}${config ? ` — ${config}` : ''}`;
  }

  function outline(steps) {
    if (!steps.length) return 'The workflow has no steps yet. Try “add a trigger”.';
    return `The workflow has ${steps.length} step${steps.length === 1 ? '' : 's'}: ${steps.map((step, index) => `${index + 1}. ${text(step.name)} (${LABELS[step.type] || step.type})`).join(' → ')}`;
  }

  // Reads one “add …” clause and returns the step to create plus where to put
  // it. `steps` already includes steps created by earlier clauses.
  function createClause(clause, steps, quotes, makeId) {
    let rest = clause.replace(/^(?:and\s+)?(?:then\s+)?(?:(?:add|create|insert|append)\s+)?/i, '').trim();
    let at = null;
    const anchor = rest.match(/\b(after|before)\s+(.+)$/i);
    if (anchor) {
      const found = findStep(steps, anchor[2], quotes);
      if (found.error) return found;
      at = found.index + (anchor[1].toLowerCase() === 'after' ? 1 : 0);
      rest = rest.slice(0, anchor.index).trim();
    } else if (/\bat\s+the\s+(?:start|beginning|top)\b/i.test(rest)) {
      at = 0;
      rest = rest.replace(/\bat\s+the\s+(?:start|beginning|top)\b/i, ' ').trim();
    } else if (/\bat\s+the\s+(?:end|bottom)\b/i.test(rest)) {
      at = steps.length;
      rest = rest.replace(/\bat\s+the\s+(?:end|bottom)\b/i, ' ').trim();
    }
    let name = null;
    const explicitType = rest.match(LEADING_TYPE)?.[1];
    // “a condition if feedback contains "urgent"”: the quote is a value, not a name.
    const ruleText = rest.match(/\b(?:if|when|that|whether)\s+(.+)$/i);
    const rule = ruleText && (explicitType ? typeOf(explicitType) : typeOf(rest.slice(0, ruleText.index))) === 'condition' ? parseRule(ruleText[1].replace(new RegExp(QUOTE, 'g'), (_, n) => `"${quotes[n]}"`)) : null;
    const ruleWords = rule ? `Continue if ${ruleText[1].replace(new RegExp(QUOTE, 'g'), (_, n) => quotes[n])}` : '';
    if (rule) rest = rest.slice(0, ruleText.index);
    const quoted = rest.match(QUOTE);
    if (quoted) {
      name = quotes[quoted[1]];
      rest = rest.replace(QUOTE, ' ');
    } else {
      const called = rest.match(/\b(?:called|named|titled)\s+(.+)$/i);
      if (called) { name = called[1].trim(); rest = rest.slice(0, called.index); }
    }
    const kindPhrase = rest.split(/\b(?:to|for|that|which)\b/i, 1)[0];
    const kindType = typeOf(kindPhrase);
    const intent = rest.match(/\b(?:memory|memories|remember\w*|recall\w*|actions?|notif\w*|messages?|send\w*|e-?mail\w*|slack|post\w*)\b/i);
    const type = (explicitType && typeOf(explicitType)) || kindType || (intent && typeOf(intent[0])) || typeOf(rest) || (name && typeOf(name));
    if (!type) return { error: `Couldn't tell what kind of step to add from ${quoteMark(clause.trim())}. Add a trigger, summary, condition, notification or memory.` };
    const branches = type === 'condition' && /\bbranch(?:es|ing)?\b/i.test(rest);
    let [defaultName, description, config] = TEMPLATES[type];
    if (type === 'action') {
      const connectors = [...rest.matchAll(/\b(?:to|for)\s+(?:the\s+)?/gi)];
      const firstTarget = connectors[0] && rest.slice(connectors[0].index + connectors[0][0].length);
      const startsTask = value => /^(?:notifying|notify|sending|send|posting|post|e-?mailing|e-?mail|messaging|message)\b\s+/i.test(value);
      const targetConnector = startsTask(firstTarget || '') ? connectors[1] : connectors[0];
      const target = targetConnector && rest.slice(targetConnector.index + targetConnector[0].length).trim();
      if (target && !startsTask(target)) config = capitalize(target);
      if (!target && !connectors.length) {
        const label = rest.match(/^(?:(?:a|an|the)\s+)?(.+?)\s+(?:notifications?|messages?|e-?mails?|actions?|outputs?)\b/i);
        if (label && typeOf(label[1])) config = capitalize(label[1].trim());
      }
    }
    if (type === 'agent') {
      const task = rest.match(/\b(?:to|that|which)\s+(.+)$/i);
      if (task) config = `${capitalize(task[1].trim())}.`;
    }
    const step = { id: makeId(), type, name: (name || defaultName).trim().slice(0, MAX_NAME_LENGTH) || defaultName, description, config: ruleWords || config, ...rule, ...(branches ? { otherwise: 'branch' } : {}) };
    // Branches and loops are added with the steps that close them.
    const closing = (branches ? ['else', 'merge'] : type === 'loop' ? ['merge'] : []).map(kind => { const [title, about, setting] = TEMPLATES[kind]; return { id: makeId(), type: kind, name: title, description: about, config: setting }; });
    return { steps: [step, ...closing], at };
  }

  function create(body, workflow, quotes, makeId) {
    const steps = workflow.steps.slice();
    const clauses = body.split(/\s*(?:[,;]|\band\s+then\b|\bthen\b|\band\s+(?=(?:a|an|another)\b))\s*/i).filter(clause => clause.trim());
    if (!clauses.length) return { ok: false, error: `Say what to add. ${HINT}` };
    const added = [];
    let next = null;
    for (const clause of clauses) {
      const result = createClause(clause, steps, quotes, makeId);
      if (result.error) return { ok: false, error: result.error };
      if (result.steps.some(step => step.type === 'error') && steps.some(step => step.type === 'error')) {
        return { ok: false, error: 'This workflow already has an error path.' };
      }
      const index = result.at ?? next ?? Schema.endOf(steps);
      steps.splice(index, 0, ...result.steps);
      added.push(...result.steps);
      // Steps that follow a new branch or loop in the same instruction go inside it.
      next = index + 1;
    }
    const names = added.map(step => quoteMark(step.name)).join(', ');
    const where = steps.length > added.length ? ` as step ${steps.indexOf(added[0]) + 1}` : '';
    return { ok: true, action: 'create', changed: true, workflow: { ...workflow, steps }, selectedId: added[added.length - 1].id, message: `Added ${added.length === 1 ? names : `${added.length} steps: ${names}`}${added.length === 1 ? where : ''}.` };
  }

  function read(body, workflow, quotes) {
    const steps = workflow.steps;
    const subject = body.replace(/\b(?:all|the|steps?|workflow|flow|is|are|in|does|do|it|me|of)\b/gi, ' ').replace(/[\s.!?]+/g, ' ').trim();
    if (!subject) return { ok: true, action: 'read', changed: false, workflow, selectedId: null, message: outline(steps) };
    const found = findStep(steps, body, quotes);
    if (found.error) return { ok: false, error: found.error };
    const step = steps[found.index];
    return { ok: true, action: 'read', changed: false, workflow, selectedId: step.id, message: describe(step, found.index) };
  }

  function update(verb, body, workflow, quotes, restore) {
    const steps = workflow.steps.slice();
    if (verb === 'move') {
      let match;
      let target = null;
      let refText = body;
      if ((match = body.match(/^(.*?)\s+(up|down)$/i))) refText = match[1];
      else if ((match = body.match(/^(.*?)\s+to\s+(?:the\s+)?(top|start|beginning|end|bottom)$/i))) refText = match[1];
      else if ((match = body.match(/^(.*?)\s+to\s+(?:position|step)\s+(\d+)$/i))) refText = match[1];
      else if ((match = body.match(/^(.*?)\s+(before|after)\s+(.+)$/i))) refText = match[1];
      else return { ok: false, error: 'Say where to move it, for example “move step 3 up” or “move the condition after step 1”.' };
      const found = findStep(steps, refText, quotes);
      if (found.error) return { ok: false, error: found.error };
      const [step] = steps.splice(found.index, 1);
      const where = match[2].toLowerCase();
      if (where === 'up') target = Math.max(0, found.index - 1);
      else if (where === 'down') target = Math.min(steps.length, found.index + 1);
      else if (/^(top|start|beginning)$/.test(where)) target = 0;
      else if (/^(end|bottom)$/.test(where)) target = steps.length;
      else if (/^\d+$/.test(where)) target = Math.min(Math.max(Number(where), 1), steps.length + 1) - 1;
      else {
        const anchor = findStep(workflow.steps, match[3], quotes);
        if (anchor.error) return { ok: false, error: anchor.error };
        if (anchor.index === found.index) return { ok: false, error: 'A step can’t be moved relative to itself.' };
        target = anchor.index - (anchor.index > found.index ? 1 : 0) + (where === 'after' ? 1 : 0);
      }
      steps.splice(target, 0, step);
      const changed = target !== found.index;
      return { ok: true, action: 'update', changed, workflow: { ...workflow, steps }, selectedId: step.id, message: changed ? `Moved ${quoteMark(step.name)} to step ${target + 1}.` : `${quoteMark(step.name)} is already step ${target + 1}.` };
    }
    let refText;
    let field;
    let value;
    if (verb === 'rename') {
      const match = body.match(/^(.*?)\s+(?:to|as)\s+(.*)$/i);
      if (!match) return { ok: false, error: 'Say the new name, for example “rename step 2 to Triage”.' };
      [, refText, value] = match;
      field = 'name';
    } else {
      const separators = [...body.matchAll(/\s+to\s+/gi)];
      const toMatch = separators.find(separator => {
        const lower = body.toLowerCase();
        const insideName = steps.some(step => {
          const name = text(step.name).trim().toLowerCase();
          if (!name || !containsWholeName(lower, name)) return false;
          let start = lower.indexOf(name);
          while (start !== -1) {
            if (start <= separator.index && start + name.length >= separator.index + separator[0].length) return true;
            start = lower.indexOf(name, start + 1);
          }
          return false;
        });
        if (insideName) return false;
        const reference = body.slice(0, separator.index).toLowerCase();
        return FIELDS.test(reference) || KEY_FIELD.test(reference);
      });
      const reference = toMatch && body.slice(0, toMatch.index).toLowerCase();
      const fieldMatch = reference && (reference.match(FIELDS) || reference.match(KEY_FIELD));
      if (!fieldMatch || !toMatch) return { ok: false, error: 'Say what to change and the new value, for example “set the destination of step 4 to Sales team” or “change the name of step 2 to Triage”.' };
      field = fieldOf(fieldMatch[1]);
      const toIndex = toMatch.index;
      refText = `${body.slice(0, fieldMatch.index)} ${body.slice(fieldMatch.index + fieldMatch[0].length, toIndex)}`.replace(/\b(?:of|for)\b|'s\b/gi, ' ');
      value = body.slice(toIndex + toMatch[0].length);
    }
    value = restore(value).trim().replace(/^["“](.*)["”]$/, '$1').trim();
    if (!value) return { ok: false, error: 'Say the new value after “to”.' };
    if (field === 'name' && /^(?:workflow|flow)$/i.test(refText.replace(/\b(?:the|name|title)\b/gi, ' ').trim())) {
      const name = value.slice(0, MAX_NAME_LENGTH);
      return { ok: true, action: 'update', changed: name !== workflow.name, workflow: { ...workflow, steps, name }, selectedId: null, message: `Renamed the workflow to ${quoteMark(name)}.` };
    }
    const found = findStep(steps, refText, quotes);
    if (found.error) return { ok: false, error: found.error };
    const step = { ...steps[found.index], [field]: field === 'name' ? value.slice(0, MAX_NAME_LENGTH) : value };
    let note = '';
    if (field === 'config' && step.type === 'condition') {
      const rule = parseRule(value);
      if (rule) Object.assign(step, rule);
      else note = ' This text is only a note: choose the test in Step details, or say, for example, “feedback contains urgent”.';
    }
    const changed = Object.keys(step).some(key => step[key] !== steps[found.index][key]);
    steps[found.index] = step;
    return { ok: true, action: 'update', changed, workflow: { ...workflow, steps }, selectedId: step.id, message: field === 'name' ? `Renamed step ${found.index + 1} to ${quoteMark(step.name)}.` : `Updated the ${fieldLabel[field]} of ${quoteMark(step.name)}.${note}` };
  }

  function remove(body, workflow, quotes) {
    if (!body.trim()) return { ok: false, error: 'Say which step to delete, for example “delete step 3”.' };
    const found = findStep(workflow.steps, body, quotes);
    if (found.error) return { ok: false, error: found.error };
    const step = workflow.steps[found.index];
    const steps = Schema.removeStep(workflow.steps, found.index);
    const more = steps.length < workflow.steps.length - 1 ? (step.type === 'error' ? ' and its handler steps' : ' and the steps that closed it') : '';
    return { ok: true, action: 'delete', changed: true, workflow: { ...workflow, steps }, selectedId: steps[Math.min(found.index, steps.length - 1)]?.id ?? null, message: `Deleted ${quoteMark(step.name)}${more}.` };
  }

  // Interprets one instruction against `workflow` ({ name, steps }) without
  // changing it. Returns { ok: true, action, changed, workflow, selectedId,
  // message } with an updated copy of the workflow, or { ok: false, error }.
  // `options.id` creates ids for new steps.
  function interpret(prompt, workflow, options = {}) {
    const source = { ...workflow, name: text(workflow?.name), steps: list(workflow?.steps) };
    const makeId = typeof options.id === 'function' ? options.id : (() => { let n = 0; return () => `step-${Date.now()}-${n++}`; })();
    const quotes = [];
    const body = text(prompt).replace(/["“]([^"”]*)["”]/g, (_, quote) => `"${quotes.push(quote.trim()) - 1}"`).replace(/\s+/g, ' ').trim();
    if (!body) return { ok: false, error: HINT };
    const restore = value => value.replace(new RegExp(QUOTE, 'g'), (_, n) => quotes[n]);
    const lower = body.toLowerCase();
    const verb = VERBS.map(([action, pattern]) => ({ action, match: pattern.exec(lower) })).filter(item => item.match).sort((a, b) => a.match.index - b.match.index)[0];
    if (!verb) return { ok: false, error: HINT };
    const rest = body.slice(verb.match.index + verb.match[0].length).trim().replace(/[.!?]+$/, '');
    if (verb.action === 'create') return create(rest, source, quotes, makeId);
    if (verb.action === 'read') return read(rest, source, quotes);
    if (verb.action === 'update') return update(verb.match[1], rest, source, quotes, restore);
    return remove(rest, source, quotes);
  }

  return { HINT, TEMPLATES, LABELS, parseRule, MAX_NAME_LENGTH, typeOf, findStep, interpret };
});

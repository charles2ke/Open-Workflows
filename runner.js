// Runs workflows. The same engine powers the preview in the page, where actions
// are simulated, and the automation server, where they are performed. Loaded by
// the page as a classic script after memory.js, sandbox.js and schema.js
// (exposed as `WorkflowRunner`) and by Node via require.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./memory'), require('./sandbox'), require('./schema'));
  else root.WorkflowRunner = factory(root.WorkflowMemory, root.WorkflowSandbox, root.WorkflowSchema);
})(typeof self !== 'undefined' ? self : this, (Memory, Sandbox, Schema) => {
  const NO_TRIGGER = 'Add a trigger as the first step before running.';
  const MAX_ITEMS = 100;
  const MAX_EXECUTED = 1000;
  const MAX_TEXT = 100000;
  const MAX_JOURNAL_RESPONSES = 256000;
  const JOURNAL_FALLBACK = { limit: true };
  const MAX_CALL_DEPTH = 5;
  const MAX_WAIT_SECONDS = 3600;
  const list = value => (Array.isArray(value) ? value : []);
  const text = value => String(value ?? '');
  const asText = value => (value === undefined || value === null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value));

  // A step that failed. `retry` is false when trying again cannot help.
  class StepError extends Error {
    constructor(message, retry = false) { super(message); this.retry = retry; }
  }
  // Requested between steps so that a long run lets the server do other work.
  const TURN = { type: 'turn' };
  // Ends the run early: Stopped, Rejected, Paused, Waiting or Failed.
  class Halt {
    constructor(status, index, details = {}) { Object.assign(this, { status, index }, details); }
  }

  function sentimentOf(value) {
    if (/\b(love|great|good|easy|excellent|happy)\b/i.test(value)) return 'positive';
    if (/\b(bad|slow|poor|hate|broken|difficult)\b/i.test(value)) return 'negative';
    return 'neutral';
  }

  // Finds the value of a reference such as `fetch_user.output.name`. Text that
  // holds JSON can be read into, so fields of feedback and responses work too.
  function resolve(reference, frame) {
    const [root, ...path] = reference.split('.').map(part => part.trim());
    let value;
    if (Object.hasOwn(frame.variables, root)) value = frame.variables[root];
    else if (Object.hasOwn(frame.results, root)) {
      const result = frame.results[root];
      if (path.length && !Object.hasOwn(result, path[0])) value = result.output;
      else value = path.length ? result : result.output;
    }
    else if (root === 'memory') value = path.length ? Memory.recall(frame.context.memory, path.splice(0).join('.'))?.value : '';
    else if (frame.names.has(root)) return undefined;
    else throw new StepError(`{{${reference}}} does not match a step or variable`);
    for (const key of path) {
      if (typeof value === 'string') try { value = JSON.parse(value); } catch { return undefined; }
      if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
      value = value[key];
    }
    return value;
  }
  // Replaces references, passing the preceding literal to the encoder.
  function fill(template, frame, encode = asText) {
    template = text(template);
    const reference = new RegExp(Schema.REFERENCE.source, Schema.REFERENCE.flags);
    const parts = [];
    const values = new Map();
    let length = 0;
    let last = 0;
    for (const match of template.matchAll(reference)) {
      const literal = template.slice(last, match.index);
      if (!values.has(match[1])) values.set(match[1], resolve(match[1], frame));
      const replacement = text(encode(
        values.get(match[1]),
        literal,
      ));
      length += literal.length + replacement.length;
      if (length > MAX_TEXT) throw new StepError('The text is too long after replacing references');
      parts.push(literal, replacement);
      last = match.index + match[0].length;
    }
    const tail = template.slice(last);
    if (length + tail.length > MAX_TEXT) throw new StepError('The text is too long after replacing references');
    parts.push(tail);
    return parts.join('');
  }
  // Half of a surrogate pair cannot be encoded, so it is replaced.
  const inUrl = value => encodeURIComponent(asText(value).replace(/\p{Surrogate}/gu, '\ufffd'));
  function fillUrl(template, frame) {
    template = text(template).trim();
    const normalizeControls = value => value.replace(/[\t\r\n]/g, '');
    const authority = /^https?:\/\/[^/?#{}\\\s@]+/i.exec(normalizeControls(template))?.[0] || '';
    const beforeQuery = value => value.slice(authority.length).split(/[?#]/, 1)[0];
    const referenceMarker = '__URL_REFERENCE_VALUE__';
    const maskedTemplate = normalizeControls(template.replace(Schema.REFERENCE, referenceMarker));
    const templateSegments = beforeQuery(maskedTemplate).split(/[\\/]/);
    const result = fill(template, frame, inUrl);
    const resultSegments = beforeQuery(normalizeControls(result)).split(/[\\/]/);
    if (templateSegments.some((segment, index) => {
      if (!segment.includes(referenceMarker)) return false;
      const resultSegment = resultSegments[index];
      return resultSegment === '' || ['.', '..'].includes(resultSegment?.replace(/%2e/gi, '.'));
    })) {
      throw new StepError('A URL path value cannot be empty or a dot segment');
    }
    return result;
  }
  // Values inside "…" are escaped; elsewhere they are written as JSON.
  const jsonEncoder = () => {
    let quoted = false;
    return (value, literal) => {
      for (let i = 0; i < literal.length; i++) {
        if (literal[i] === '\\' && i + 1 < literal.length && literal[i + 1] !== '\n' && literal[i + 1] !== '\r') i++;
        else if (literal[i] === '"') quoted = !quoted;
      }
      return quoted ? JSON.stringify(asText(value)).slice(1, -1) : JSON.stringify(value ?? null);
    };
  };

  function test(step, frame) {
    const operator = Object.hasOwn(Schema.OPERATORS, step.operator || '') ? step.operator : 'not_empty';
    const left = (text(step.left).trim() ? fill(step.left, frame) : frame.variables.feedback).trim();
    const right = ['empty', 'not_empty'].includes(operator) ? '' : fill(step.right, frame).trim();
    const [a, b] = [left.toLowerCase(), right.toLowerCase()];
    const number = value => {
      if (!value || !Number.isFinite(Number(value))) throw new StepError(`“${value.slice(0, 80)}” is not a number`);
      return Number(value);
    };
    let passed;
    if (operator === 'not_empty') passed = Boolean(left);
    else if (operator === 'empty') passed = !left;
    else if (operator === 'equals') passed = a === b;
    else if (operator === 'not_equals') passed = a !== b;
    else if (operator === 'contains') passed = a.includes(b);
    else if (operator === 'not_contains') passed = !a.includes(b);
    else if (operator === 'greater') passed = number(left) > number(right);
    else if (operator === 'less') passed = number(left) < number(right);
    else try { passed = Sandbox.matches(right, left); } catch (error) { throw new StepError(error.message); }
    const subject = text(step.left).trim() ? step.left.trim() : 'feedback';
    const why = operator === 'not_empty' ? `${subject} is empty` : operator === 'empty' ? `${subject} is not empty` : `${subject} ${Schema.OPERATORS[operator]} “${right.slice(0, 80)}” is not true`;
    return { passed, why };
  }

  function itemsOf(value) {
    let items;
    const source = value.trim();
    try { items = JSON.parse(source); } catch { items = source.split('\n').map(line => line.trim()).filter(Boolean); }
    if (!Array.isArray(items)) {
      if (items !== null && typeof items === 'object') throw new StepError('The items are not a list');
      items = [items];
    }
    if (items.length > MAX_ITEMS) throw new StepError(`A loop can have up to ${MAX_ITEMS} items; this one has ${items.length}`);
    return items;
  }

  // The outside work of an action step, with references filled in.
  function effectOf(step, frame) {
    const base = { type: step.kind, credential: text(step.credential).trim(), preview: step.preview || '' };
    if (step.kind === 'http') {
      if (!Schema.originOf(step.url)) throw new StepError('The address is not a valid web address');
      const isJson = /^\s*[{[]/.test(text(step.body)) && !/^\s*\{\{/.test(step.body);
      const body = isJson ? fill(step.body, frame, jsonEncoder()) : fill(step.body, frame);
      if (isJson) try { JSON.parse(body); } catch { throw new StepError('The body is not valid JSON'); }
      const method = step.method || 'POST';
      return { ...base, method, url: fillUrl(step.url, frame), body: method === 'GET' ? '' : body, json: isJson, sample: text(step.sample) };
    }
    const message = text(step.message).trim() ? fill(step.message, frame) : frame.variables.output;
    return step.kind === 'slack' ? { ...base, message } : { ...base, to: fill(step.to, frame).trim(), subject: fill(step.subject, frame).replace(/\s+/g, ' ').trim() || 'Workflow result', message };
  }
  // What the page answers instead of performing an action.
  function simulate(effect) {
    if (effect.type === 'wait') return { ok: true };
    if (effect.type === 'approval') return { ok: true, approved: effect.preview !== 'fail', note: 'Simulated in a preview' };
    if (effect.preview === 'fail' || (effect.preview === 'fail_once' && effect.attempt === 1)) return { ok: false, error: 'Simulated failure', retry: true };
    if (effect.type === 'http') return { ok: true, output: effect.sample || `Preview: ${effect.method} ${effect.url} (not sent)`, fields: { status_code: 200 } };
    return { ok: true, output: effect.type === 'slack' ? `Preview: Slack message (not sent): ${effect.message}` : `Preview: email to ${effect.to} (not sent): ${effect.message}` };
  }

  // Performs one step and returns { status, output, fields, … }. It yields the
  // outside work it needs and receives the result.
  function* perform(step, frame, attempts, index) {
    const { variables, context } = frame;
    const input = variables.output;
    if (step.type === 'merge' && frame.mergeFailures.has(index)) {
      const message = frame.mergeFailures.get(index);
      frame.mergeFailures.delete(index);
      throw new StepError(message);
    }
    if (step.type === 'trigger') {
      const first = step === frame.steps[0] && typeof frame.input === 'string';
      variables.feedback = (first ? frame.input : text(step.config)).trim();
      return { output: variables.feedback };
    }
    if (step.type === 'agent') return { output: input ? `Summary: ${input.slice(0, 180)}${input.length > 180 ? '…' : ''} (sentiment: ${sentimentOf(input)})` : input };
    if (step.type === 'condition') {
      const { passed, why } = test(step, frame);
      if (passed) return { status: 'Passed', passed, output: input };
      if (Schema.opensBlock(step)) return { status: 'Not met', passed, output: input };
      return { status: 'Stopped', passed, output: `Condition not met: ${why}.` };
    }
    if (step.type === 'loop') {
      const items = itemsOf(text(step.config).trim() ? fill(step.config, frame) : input);
      return { items, shown: `${items.length} item${items.length === 1 ? '' : 's'}`, output: input, fields: { count: items.length } };
    }
    if (step.type === 'code') {
      const saved = Object.fromEntries(Object.entries(variables).filter(([name]) => !Schema.RESERVED.includes(name)));
      try { return { output: asText(Sandbox.run(step.config, { input, feedback: variables.feedback, vars: saved, steps: frame.results, item: variables.item ?? null, index: variables.index ?? null })) }; } catch (error) { throw new StepError(error.message); }
    }
    if (step.type === 'memory') {
      const key = Memory.normalizeKey(step.config);
      if (!key) return { shown: 'No memory key set; nothing was saved.', output: input };
      const previous = Memory.recall(context.memory, key);
      context.memory = Memory.remember(context.memory, key, input, { at: context.at });
      context.remembered = [...context.remembered.filter(entry => !Memory.recall([entry], key)), { key, value: input }];
      return { shown: `Saved to memory as “${key}”. Previous value: ${previous ? previous.value || '(empty)' : '(none)'}`, output: input };
    }
    if (step.type === 'approval') {
      const message = text(step.config).trim() ? fill(step.config, frame) : 'Approve this run?';
      const reply = yield { type: 'approval', step: step.name, message, preview: step.preview || '' };
      if (reply.waiting) throw new Halt('Waiting', null, { waiting: { step: text(step.name), message } });
      const note = text(reply.note);
      return { status: reply.approved ? 'Approved' : 'Rejected', shown: `${reply.approved ? 'Approved' : 'Rejected'}${note ? `: ${note}` : ''}`, output: input, fields: { approved: Boolean(reply.approved), note } };
    }
    if (step.type === 'workflow') {
      const workflow = Schema.findWorkflow(context.workflows, step.config);
      if (!workflow) throw new StepError(`There is no workflow named “${text(step.config).trim()}”`);
      if (frame.depth >= MAX_CALL_DEPTH) throw new StepError(`Workflows can call each other up to ${MAX_CALL_DEPTH} levels deep`);
      const result = yield* execute(list(workflow.steps), text(step.input).trim() ? fill(step.input, frame) : input, context, frame.depth + 1);
      if (result.status === 'Waiting') throw new Halt('Waiting', null, { waiting: result.waiting, children: result.trace });
      if (result.status === 'Rejected') return { status: 'Rejected', output: result.output, children: result.trace };
      if (result.error || result.status === 'Failed') throw Object.assign(new StepError(`“${text(workflow.name)}”: ${result.error || (result.failure ? `${result.failure.step}: ${result.failure.message}` : 'the approval was rejected')}`, Boolean(result.failure?.retry)), { children: result.trace });
      if (result.status === 'Stopped') return { status: 'Stopped', output: result.output, children: result.trace };
      return { output: result.output, children: result.trace };
    }
    if (step.type === 'action' && ['http', 'slack', 'email'].includes(step.kind)) {
      const reply = yield { ...effectOf(step, frame), attempt: attempts.count };
      if (reply.limit) throw new StepError('Action response exceeded the 256,000-character run limit; the action may already have been performed');
      if (!reply.ok) throw new StepError(text(reply.error) || 'The action failed', reply.retry !== false);
      return { output: text(reply.output).slice(0, MAX_TEXT), fields: reply.fields };
    }
    if (step.type === 'action') return { output: `${fill(step.config, frame) || 'Output'}: ${input || '(empty)'}` };
    return { output: input };
  }

  // Runs a list of steps. A generator, so the same code serves the page, which
  // answers each request for outside work at once, and the server, which waits.
  function* execute(steps, input, context, depth = 0) {
    const blank = { steps: 0, trace: [], paused: null, variables: { feedback: '', output: '' }, references: {}, waiting: null, failure: null };
    if (steps[0]?.type !== 'trigger') return { status: 'Not started', error: NO_TRIGGER, output: '', ...blank };
    const layout = Schema.structure(steps);
    if (layout.problems.length) return { status: 'Not started', error: `${layout.problems[0].message}.`, output: '', ...blank };
    const slugs = Schema.slugs(steps);
    const frame = {
      steps, input, context, depth, results: {}, mergeFailures: new Map(), variables: { feedback: '', output: '' },
      names: new Set([...slugs, 'item', 'index', 'error', ...steps.map(step => text(step.saveAs).trim()).filter(Boolean)]),
    };
    const { variables, results } = frame;
    const trace = [];
    const round = [];
    let executed = 0;
    let paused = null;
    let failure = null;
    const baseOf = step => ({ id: step.id, name: step.name, type: step.type, ...(round.length ? { round: round.map(({ index, count }) => `${index} of ${count}`).join(', ') } : {}) });
    // Lists steps that did not run.
    const unrun = (from, to, status) => {
      for (let index = from; index < to; index++) trace.push({ ...baseOf(steps[index]), input: '', status, output: '', variables: null });
    };

    // Runs one step with its retries and records it. Throws a Halt when the
    // run cannot go on.
    function* one(index) {
      const step = steps[index];
      const before = variables.output;
      if (depth === 0 && executed >= context.limit) throw new Halt('Paused', index);
      if (++context.executed > MAX_EXECUTED) throw new Halt('Failed', index, { failure: { step: text(step.name), message: `A run can process up to ${MAX_EXECUTED} steps` }, final: true });
      executed++;
      yield TURN;
      const attempts = { count: 1 };
      const retries = Schema.canRetry(step) ? Math.min(Math.max(parseInt(step.retries, 10) || 0, 0), Schema.MAX_RETRIES) : 0;
      const delay = Math.min(Math.max(parseInt(step.retryDelay || '1', 10) || 0, 0), Schema.MAX_RETRY_DELAY);
      const errors = [];
      let result;
      for (;;) {
        try {
          result = yield* perform(step, frame, attempts, index);
          if (result.output.length > MAX_TEXT) throw new StepError(`Output can have up to ${MAX_TEXT} characters`);
          break;
        } catch (error) {
          if (error instanceof Halt) { trace.push({ ...baseOf(step), input: before, status: error.status, output: error.waiting.message, variables: null, ...(error.children ? { children: error.children } : {}) }); executed--; throw new Halt(error.status, index, { waiting: error.waiting, listed: true }); }
          if (!(error instanceof StepError)) throw error;
          errors.push(error.message);
          if (error.retry && attempts.count <= retries) {
            yield { type: 'wait', ms: Math.min(delay * 2 ** (attempts.count - 1), MAX_WAIT_SECONDS) * 1000 };
            attempts.count++;
            continue;
          }
          result = { status: 'Failed', shown: error.message, output: before, error: error.message, retry: error.retry, children: error.children };
          break;
        }
      }
      variables.output = result.output;
      const status = result.status || 'Done';
      const variable = text(step.saveAs).trim();
      if (variable && !result.error && !Schema.RESERVED.includes(variable)) variables[variable] = result.output;
      results[slugs[index]] = { output: result.output, input: before, status, ...result.fields, ...(result.error ? { error: result.error } : {}) };
      const shown = result.shown ?? result.output;
      trace.push({
        ...baseOf(step), input: before, status, output: shown, variables: { ...variables },
        ...(attempts.count > 1 || result.error ? { attempts: attempts.count, errors } : {}),
        ...(result.children ? { children: result.children } : {}),
      });
      if (status === 'Stopped' || status === 'Rejected') throw new Halt(status, index);
      if (result.error && step.onError !== 'continue') throw new Halt('Failed', index, { failure: { step: text(step.name), message: result.error, retry: result.retry } });
      return result;
    }

    function* range(from, to) {
      for (let index = from; index < to; index++) {
        const step = steps[index];
        const result = yield* one(index);
        const block = layout.blocks.get(index);
        if (!block) continue;
        if (step.type === 'loop') {
          const outer = { item: variables.item, index: variables.index };
          const outputs = [];
          const items = result.items || [];
          if (!items.length) unrun(index + 1, block.end, 'Skipped');
          for (const [number, item] of items.entries()) {
            variables.item = asText(item);
            variables.index = String(number + 1);
            variables.output = variables.item;
            round.push({ index: number + 1, count: items.length });
            yield* range(index + 1, block.end);
            round.pop();
            outputs.push(variables.output);
          }
          for (const name of ['item', 'index']) if (outer[name] === undefined) delete variables[name]; else variables[name] = outer[name];
          // Joining is what the loop's Merge step does.
          if (!result.error) {
            const length = outputs.reduce((total, output) => total + output.length, Math.max(0, outputs.length - 1));
            if (length > MAX_TEXT) frame.mergeFailures.set(block.end, `Merged output can have up to ${MAX_TEXT} characters`);
            else variables.output = outputs.join('\n');
          }
        } else {
          const branch = block.otherwise ?? block.end;
          if (result.error) {
            yield* range(index + 1, branch);
            unrun(branch, block.end, 'Skipped');
          } else if (result.passed) {
            yield* range(index + 1, branch);
            unrun(branch, block.end, 'Skipped');
          } else {
            unrun(index + 1, branch, 'Skipped');
            yield* range(branch, block.end);
          }
        }
        index = block.end - 1;
      }
    }

    const mainEnd = layout.errorAt === -1 ? steps.length : layout.errorAt;
    let status = 'Completed';
    let waiting = null;
    function* part(from, to) {
      try { yield* range(from, to); return null; } catch (error) {
        if (!(error instanceof Halt)) throw error;
        round.length = 0;
        const pending = error.status === 'Paused' || error.status === 'Waiting';
        if (pending) paused = error.listed ? trace.length - 1 : trace.length;
        if (error.status === 'Paused') trace.push({ ...baseOf(steps[error.index]), input: variables.output, status: 'Pending', output: '', variables: null });
        unrun(error.index + 1, pending ? steps.length : to, pending ? 'Pending' : 'Skipped');
        return error;
      }
    }
    let halt = yield* part(0, mainEnd);
    if (halt?.status === 'Failed' && mainEnd < steps.length && !halt.final) {
      failure = halt.failure;
      variables.error = { message: failure.message, step: failure.step };
      halt = yield* part(mainEnd, steps.length);
      status = 'Error handled';
    } else if (mainEnd < steps.length && !['Paused', 'Waiting'].includes(halt?.status)) unrun(mainEnd, steps.length, 'Skipped');
    if (halt) { status = halt.status; waiting = halt.waiting ?? null; failure = halt.failure ?? failure; }
    return { status, output: variables.output, steps: executed, trace, paused, variables: { ...variables }, references: results, waiting, failure };
  }
  function start(steps, input, options) {
    const context = {
      memory: list(options.memory).slice(),
      remembered: [],
      at: options.at || new Date().toISOString(),
      limit: Number.isInteger(options.limit) && options.limit >= 0 ? options.limit : Infinity,
      workflows: list(options.workflows),
      executed: 0,
    };
    return { context, run: execute(list(steps), input, context) };
  }
  const finish = (result, context, journal) => ({ ...result, memory: context.memory, remembered: context.remembered, journal });
  const appendJournal = (journal, effect, reply, size) => {
    if (effect.type === 'approval') {
      reply = { ok: true, approved: Boolean(reply.approved), note: text(reply.note).slice(0, 500) };
    } else if (effect.type === 'wait') {
      reply = { ok: true };
    } else if (!reply.limit) {
      const length = JSON.stringify(reply).length;
      if (size + length > MAX_JOURNAL_RESPONSES) reply = JOURNAL_FALLBACK;
      else size += length;
    }
    journal.push(reply);
    return [reply, size];
  };

  // Previews a workflow: runs the steps and records what each one produced.
  // Actions are simulated, nothing is sent. When `input` is a string it replaces
  // the first trigger's sample feedback, so a workflow can be tested with other
  // input without editing it. Options:
  // - `limit` runs only that many steps and pauses before the next one, which is
  //   how the debugger steps through a workflow. The remaining steps are listed
  //   as Pending and `paused` is the position of the next one in the trace.
  // - `memory` is the workflow's memory. The result's `memory` holds the updated
  //   entries and the given entries are not changed.
  // - `workflows` are the workflows that Sub-workflow steps can call.
  // - `approvals: 'ask'` waits at Approval steps instead of simulating an answer.
  // - `journal` continues a waiting run: the results of its outside work so far,
  //   with the decision added. The run is repeated with those results.
  // - `rememberAfter` excludes writes replayed before the specified approval.
  // The trace lists steps in the order they ran, with one entry for each round
  // of a loop. `references` holds what {{step.field}} can refer to.
  function runSteps(steps, input, options = {}) {
    const { context, run } = start(steps, input, options);
    const known = list(options.journal);
    const journal = [];
    let journalSize = 0;
    let next = run.next();
    while (!next.done) {
      const effect = next.value;
      if (effect === TURN) { next = run.next(); continue; }
      // A preview saves what it remembered when it starts to wait. Saving that
      // again after the decision could replace values saved by later previews.
      if (effect.type === 'approval' && (options.rememberAfter === undefined ? journal.length < known.length : journal.length === options.rememberAfter)) context.remembered = [];
      let reply = known[journal.length] || (effect.type === 'approval' && options.approvals === 'ask' ? { waiting: true } : simulate(effect));
      if (!reply.waiting) [reply, journalSize] = appendJournal(journal, effect, reply, journalSize);
      next = run.next(reply);
    }
    return finish(next.value, context, journal);
  }

  // Runs a workflow for real: `act` performs each request for outside work and
  // returns (or resolves to) { ok, output, fields } or { ok: false, error,
  // retry }. Takes the same options as runSteps; Approval steps always wait.
  async function runAsync(steps, input, options, act) {
    const { context, run } = start(steps, input, options);
    const known = list(options.journal);
    const journal = [];
    let journalSize = 0;
    let next = run.next();
    while (!next.done) {
      const effect = next.value;
      if (effect === TURN) { await new Promise(done => setTimeout(done, 0)); next = run.next(); continue; }
      if (effect.type === 'approval' && (options.rememberAfter === undefined ? journal.length < known.length : journal.length === options.rememberAfter)) context.remembered = [];
      let reply = known[journal.length] || (effect.type === 'approval' ? { waiting: true } : await act(effect));
      if (!reply.waiting) [reply, journalSize] = appendJournal(journal, effect, reply, journalSize);
      next = run.next(reply);
    }
    return finish(next.value, context, journal);
  }

  // Returns the limit to pass to runSteps so that a run continuing after step
  // `from` pauses before the next step with a breakpoint, or runs to the end.
  // Use `from` = -1 to include a breakpoint on the first step. For workflows
  // with branches or loops, pass the steps that ran (see `executedSteps`).
  function nextPause(steps, from, breakpoints) {
    steps = list(steps);
    const marked = new Set(breakpoints || []);
    const index = steps.findIndex((step, i) => i > from && marked.has(step.id));
    return index === -1 ? steps.length : index;
  }
  const executedSteps = result => result.trace.filter(item => item.status !== 'Skipped' && item.status !== 'Pending');

  return { NO_TRIGGER, sentimentOf, runSteps, runAsync, nextPause, executedSteps };
});

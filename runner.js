// Local preview runner for workflows. Loaded by the page as a classic script
// after memory.js (exposed as `WorkflowRunner`) and by Node tests via require.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./memory'));
  else root.WorkflowRunner = factory(root.WorkflowMemory);
})(typeof self !== 'undefined' ? self : this, Memory => {
  const NO_TRIGGER = 'Add a trigger as the first step before running.';
  const list = value => (Array.isArray(value) ? value : []);
  const text = value => String(value ?? '');

  function sentimentOf(value) {
    if (/\b(love|great|good|easy|excellent|happy)\b/i.test(value)) return 'positive';
    if (/\b(bad|slow|poor|hate|broken|difficult)\b/i.test(value)) return 'negative';
    return 'neutral';
  }

  // Runs the steps in order and records what each one produced. When `input`
  // is a string it replaces the first trigger's sample feedback, so a workflow
  // can be tested with other input without editing it. `options.limit` runs
  // only that many steps and pauses before the next one, which is how the
  // debugger steps through a workflow; paused results list the remaining steps
  // as Pending and set `paused` to the index of the next step.
  // `options.memory` is the workflow's memory. Memory steps save the current
  // output under their key and pass it on unchanged; the result's `memory`
  // holds the updated entries and the given entries are not changed.
  function runSteps(steps, input, options = {}) {
    steps = list(steps);
    let memory = list(options.memory).slice();
    if (steps[0]?.type !== 'trigger') return { status: 'Not started', error: NO_TRIGGER, output: '', steps: 0, trace: [], variables: { feedback: '', output: '' }, memory };
    const at = options.at || new Date().toISOString();
    const limit = Number.isInteger(options.limit) && options.limit >= 0 ? options.limit : Infinity;
    let output = '';
    let feedback = '';
    let status = 'Completed';
    let paused = null;
    const trace = [];
    for (const [index, step] of steps.entries()) {
      const base = { id: step.id, name: step.name, type: step.type, input: output };
      if (status === 'Stopped') { trace.push({ ...base, input: '', status: 'Skipped', output: '', variables: null }); continue; }
      if (index >= limit) {
        // Only the step the run is paused at knows its input yet.
        const next = paused === null;
        if (next) { paused = index; status = 'Paused'; }
        trace.push({ ...base, input: next ? output : '', status: 'Pending', output: '', variables: null });
        continue;
      }
      let stepStatus = 'Done';
      let stepOutput = null;
      if (step.type === 'trigger') { feedback = (index === 0 && typeof input === 'string' ? input : text(step.config)).trim(); output = feedback; }
      if (step.type === 'agent' && output) output = `Summary: ${output.slice(0, 180)}${output.length > 180 ? '…' : ''} (sentiment: ${sentimentOf(output)})`;
      if (step.type === 'condition') {
        if (feedback) stepStatus = 'Passed';
        else { status = 'Stopped'; stepStatus = 'Stopped'; output = 'Condition not met: feedback is empty.'; }
      }
      if (step.type === 'action') output = `${text(step.config) || 'Output'}: ${output || '(empty)'}`;
      if (step.type === 'memory') {
        const key = Memory.normalizeKey(step.config);
        if (!key) stepOutput = 'No memory key set; nothing was saved.';
        else {
          const previous = Memory.recall(memory, key);
          memory = Memory.remember(memory, key, output, { at });
          stepOutput = `Saved to memory as “${key}”. Previous value: ${previous ? previous.value || '(empty)' : '(none)'}`;
        }
      }
      trace.push({ ...base, status: stepStatus, output: stepOutput ?? output, variables: { feedback, output } });
    }
    const processed = trace.filter(item => item.status !== 'Skipped' && item.status !== 'Pending').length;
    return { status, output, steps: processed, trace, paused, variables: { feedback, output }, memory };
  }

  // Returns the limit to pass to runSteps so that a run continuing after step
  // `from` pauses before the next step with a breakpoint, or runs to the end.
  // Use `from` = -1 to include a breakpoint on the first step.
  function nextPause(steps, from, breakpoints) {
    steps = list(steps);
    const marked = new Set(breakpoints || []);
    const index = steps.findIndex((step, i) => i > from && marked.has(step.id));
    return index === -1 ? steps.length : index;
  }

  return { NO_TRIGGER, sentimentOf, runSteps, nextPause };
});

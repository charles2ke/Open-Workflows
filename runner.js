// Local preview runner for workflows. Loaded by the page as a classic script
// (exposed as `WorkflowRunner`) and by Node tests via require.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.WorkflowRunner = api;
})(typeof self !== 'undefined' ? self : this, () => {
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
  // can be tested with other input without editing it.
  function runSteps(steps, input) {
    steps = list(steps);
    if (steps[0]?.type !== 'trigger') return { status: 'Not started', error: NO_TRIGGER, output: '', steps: 0, trace: [] };
    let output = '';
    let feedback = '';
    let status = 'Completed';
    const trace = [];
    for (const [index, step] of steps.entries()) {
      if (status === 'Stopped') { trace.push({ id: step.id, name: step.name, type: step.type, status: 'Skipped', output: '' }); continue; }
      let stepStatus = 'Done';
      if (step.type === 'trigger') { feedback = (index === 0 && typeof input === 'string' ? input : text(step.config)).trim(); output = feedback; }
      if (step.type === 'agent' && output) output = `Summary: ${output.slice(0, 180)}${output.length > 180 ? '…' : ''} (sentiment: ${sentimentOf(output)})`;
      if (step.type === 'condition') {
        if (feedback) stepStatus = 'Passed';
        else { status = 'Stopped'; stepStatus = 'Stopped'; output = 'Condition not met: feedback is empty.'; }
      }
      if (step.type === 'action') output = `${text(step.config) || 'Output'}: ${output || '(empty)'}`;
      trace.push({ id: step.id, name: step.name, type: step.type, status: stepStatus, output });
    }
    return { status, output, steps: trace.filter(item => item.status !== 'Skipped').length, trace };
  }

  return { NO_TRIGGER, sentimentOf, runSteps };
});

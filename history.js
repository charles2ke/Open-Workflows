// Undo and redo for the editor. Keeps earlier states of { name, steps } in
// memory; steps are copied one level deep because all step values are text.
// Loaded by the page as a classic script (exposed as `WorkflowHistory`) and by
// Node tests via require.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.WorkflowHistory = api;
})(typeof self !== 'undefined' ? self : this, () => {
  const MAX_CHANGES = 100;
  const snapshot = ({ name, steps }) => ({ name, steps: steps.map(step => ({ ...step })) });

  // `record` is called with the workflow after each change. Changes with the
  // same `group` (typing in one field) are undone together.
  function createHistory(workflow) {
    let current = snapshot(workflow);
    let past = [];
    let future = [];
    let lastGroup = null;
    const step = (from, to) => {
      if (!from.length) return null;
      to.push(current);
      current = from.pop();
      lastGroup = null;
      return snapshot(current);
    };
    return {
      record(next, group = null) {
        if (group === null || group !== lastGroup) past = [...past, current].slice(-MAX_CHANGES);
        current = snapshot(next);
        future = [];
        lastGroup = group;
      },
      reset(next) { current = snapshot(next); past = []; future = []; lastGroup = null; },
      undo: () => step(past, future),
      redo: () => step(future, past),
      get canUndo() { return past.length > 0; },
      get canRedo() { return future.length > 0; },
    };
  }

  return { MAX_CHANGES, createHistory };
});

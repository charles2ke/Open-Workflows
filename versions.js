// Version management helpers for workflow snapshots. Loaded by the page as a
// classic script (exposed as `WorkflowVersions`) and by Node tests via require.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.WorkflowVersions = api;
})(typeof self !== 'undefined' ? self : this, () => {
  const MAX_VERSIONS = 30;
  const MAX_NOTE_LENGTH = 140;
  const clone = value => JSON.parse(JSON.stringify(value));
  const list = value => (Array.isArray(value) ? value : []);

  // Compares every setting of a step; a missing one is the same as an empty one.
  const isEdited = (before, after) => Object.keys({ ...before, ...after }).some(field => field !== 'id' && (before[field] ?? '') !== (after[field] ?? ''));

  function diffWorkflows(before = {}, after = {}) {
    const beforeSteps = list(before.steps);
    const afterSteps = list(after.steps);
    const beforeById = new Map(beforeSteps.map(step => [step.id, step]));
    const afterIds = new Set(afterSteps.map(step => step.id));
    const added = afterSteps.filter(step => !beforeById.has(step.id)).map(step => step.name);
    const removed = beforeSteps.filter(step => !afterIds.has(step.id)).map(step => step.name);
    const edited = afterSteps
      .filter(step => beforeById.has(step.id) && isEdited(beforeById.get(step.id), step))
      .map(step => step.name);
    const keptBefore = beforeSteps.filter(step => afterIds.has(step.id)).map(step => step.id);
    const keptAfter = afterSteps.filter(step => beforeById.has(step.id)).map(step => step.id);
    const reordered = keptBefore.some((stepId, index) => stepId !== keptAfter[index]);
    const renamed = typeof before.name === 'string' && typeof after.name === 'string' && before.name !== after.name;
    return { added, removed, edited, reordered, renamed };
  }

  const hasChanges = diff => Boolean(diff.added.length || diff.removed.length || diff.edited.length || diff.reordered || diff.renamed);

  function summarizeChanges(diff) {
    const parts = [];
    if (diff.renamed) parts.push('workflow renamed');
    if (diff.added.length) parts.push(`${diff.added.length} added`);
    if (diff.removed.length) parts.push(`${diff.removed.length} removed`);
    if (diff.edited.length) parts.push(`${diff.edited.length} edited`);
    if (diff.reordered) parts.push('steps reordered');
    return parts.length ? parts.join(', ') : 'No changes';
  }

  const findVersion = (versions, id) => list(versions).find(version => version.id === id);

  // The version the current workflow was last saved as or restored from; falls
  // back to the newest version when that one has been deleted.
  const baseVersion = state => findVersion(state.versions, state.baseVersionId) || list(state.versions)[0];

  const nextVersionNumber = state => Math.max(Number(state.lastVersionNumber) || 0, ...list(state.versions).map(version => Number(version.number) || 0)) + 1;

  // Adds a snapshot of the current workflow and makes it the base version.
  // Returns the new version.
  function saveVersion(state, { id, at = new Date().toISOString(), note = '' } = {}) {
    const version = {
      id,
      number: nextVersionNumber(state),
      at,
      name: state.name,
      note: String(note).trim().slice(0, MAX_NOTE_LENGTH),
      steps: clone(state.steps),
    };
    state.versions = [version, ...list(state.versions)].slice(0, MAX_VERSIONS);
    state.lastVersionNumber = version.number;
    state.baseVersionId = version.id;
    return version;
  }

  // Replaces the workflow with a saved version. Unsaved changes are kept as a
  // backup version first so a restore never loses work. Returns the backup
  // version, if one was created.
  function restoreVersion(state, versionId, { id, at } = {}) {
    const version = findVersion(state.versions, versionId);
    if (!version) throw new Error('Version not found');
    const base = baseVersion(state);
    let backup = null;
    if (!base || hasChanges(diffWorkflows(base, state))) {
      backup = saveVersion(state, { id, at, note: `Automatic backup before restoring version ${version.number}` });
      // Keep the version being restored even if the backup pushed it past the limit.
      if (!findVersion(state.versions, version.id)) state.versions.splice(state.versions.length - 1, 1, version);
    }
    state.steps = clone(version.steps);
    if (typeof version.name === 'string') state.name = version.name;
    state.baseVersionId = version.id;
    return backup;
  }

  function deleteVersion(state, versionId) {
    const before = list(state.versions).length;
    state.lastVersionNumber = Math.max(Number(state.lastVersionNumber) || 0, ...list(state.versions).map(version => Number(version.number) || 0));
    state.versions = list(state.versions).filter(version => version.id !== versionId);
    if (state.baseVersionId === versionId) state.baseVersionId = null;
    return state.versions.length !== before;
  }

  return { MAX_VERSIONS, MAX_NOTE_LENGTH, diffWorkflows, hasChanges, summarizeChanges, findVersion, baseVersion, nextVersionNumber, saveVersion, restoreVersion, deleteVersion };
});

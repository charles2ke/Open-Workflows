const test = require('node:test');
const assert = require('node:assert/strict');
const Versions = require('../versions');

const step = (id, name, extra = {}) => ({ id, type: 'agent', name, description: '', config: '', ...extra });
const workflow = () => ({ name: 'Digest', steps: [step('a', 'A'), step('b', 'B'), step('c', 'C')], versions: [], runs: [] });

test('diffs workflows by step id', () => {
  const before = workflow();
  const after = workflow();
  assert.equal(Versions.hasChanges(Versions.diffWorkflows(before, after)), false);
  assert.equal(Versions.summarizeChanges(Versions.diffWorkflows(before, after)), 'No changes');

  after.name = 'Renamed';
  after.steps = [step('c', 'C'), step('a', 'A2'), step('d', 'D')];
  const diff = Versions.diffWorkflows(before, after);
  assert.deepEqual(diff, { added: ['D'], removed: ['B'], edited: ['A2'], reordered: true, renamed: true });
  assert.equal(Versions.summarizeChanges(diff), 'workflow renamed, 1 added, 1 removed, 1 edited, steps reordered');
});

test('does not report removals as reordering and ignores missing legacy names', () => {
  const before = workflow();
  const after = { steps: [step('a', 'A'), step('c', 'C')] };
  assert.deepEqual(Versions.diffWorkflows(before, after), { added: [], removed: ['B'], edited: [], reordered: false, renamed: false });
});

test('saves numbered snapshots with notes and tracks the base version', () => {
  const state = workflow();
  const first = Versions.saveVersion(state, { id: 'v1', at: '2026-01-01T00:00:00.000Z', note: '  Initial  ' });
  assert.equal(first.number, 1);
  assert.equal(first.note, 'Initial');
  assert.equal(first.name, 'Digest');
  assert.equal(state.baseVersionId, 'v1');
  state.steps[0].name = 'Changed';
  assert.equal(first.steps[0].name, 'A', 'snapshot is a copy');
  const second = Versions.saveVersion(state, { id: 'v2', note: 'x'.repeat(500) });
  assert.equal(second.number, 2);
  assert.equal(second.note.length, Versions.MAX_NOTE_LENGTH);
  assert.deepEqual(state.versions.map(version => version.id), ['v2', 'v1']);
});

test('keeps version numbers unique after deleting the newest version', () => {
  const state = workflow();
  Versions.saveVersion(state, { id: 'v1' });
  Versions.saveVersion(state, { id: 'v2' });
  assert.equal(Versions.deleteVersion(state, 'v2'), true);
  assert.equal(state.baseVersionId, null);
  assert.equal(Versions.baseVersion(state).id, 'v1');
  assert.equal(Versions.saveVersion(state, { id: 'v3' }).number, 3);
  assert.equal(Versions.deleteVersion(state, 'missing'), false);
});

test('numbers versions after legacy snapshots without a counter', () => {
  const state = { ...workflow(), versions: [{ id: 'old', number: 4, at: '', steps: [] }] };
  assert.equal(Versions.saveVersion(state, { id: 'new' }).number, 5);
});

test('preserves legacy version numbers when deleting the highest version', () => {
  const state = {
    ...workflow(),
    versions: [
      { id: 'newest', number: 4, at: '', steps: [] },
      { id: 'older', number: 3, at: '', steps: [] },
    ],
  };
  Versions.deleteVersion(state, 'newest');
  assert.equal(Versions.saveVersion(state, { id: 'next' }).number, 5);
});

test('limits the number of saved versions', () => {
  const state = workflow();
  for (let i = 0; i < Versions.MAX_VERSIONS + 5; i++) Versions.saveVersion(state, { id: `v${i}` });
  assert.equal(state.versions.length, Versions.MAX_VERSIONS);
  assert.equal(state.versions[0].number, Versions.MAX_VERSIONS + 5);
});

test('restores a version without a backup when there are no unsaved changes', () => {
  const state = workflow();
  Versions.saveVersion(state, { id: 'v1' });
  state.steps.pop();
  state.name = 'Other';
  Versions.saveVersion(state, { id: 'v2' });
  assert.equal(Versions.restoreVersion(state, 'v1', { id: 'backup' }), null);
  assert.equal(state.steps.length, 3);
  assert.equal(state.name, 'Digest');
  assert.equal(state.baseVersionId, 'v1');
  assert.equal(state.versions.length, 2);
  state.steps[0].name = 'Edited after restore';
  assert.equal(state.versions[1].steps[0].name, 'A', 'restored steps are a copy');
});

test('backs up unsaved changes before restoring', () => {
  const state = workflow();
  Versions.saveVersion(state, { id: 'v1' });
  state.steps.push(step('d', 'D'));
  const backup = Versions.restoreVersion(state, 'v1', { id: 'backup' });
  assert.equal(backup.number, 2);
  assert.equal(backup.note, 'Automatic backup before restoring version 1');
  assert.equal(backup.steps.length, 4);
  assert.equal(state.steps.length, 3);
  assert.equal(state.baseVersionId, 'v1');
  assert.equal(Versions.hasChanges(Versions.diffWorkflows(Versions.baseVersion(state), state)), false);
});

test('keeps the restored version at the limit', () => {
  const state = workflow();
  for (let i = 0; i < Versions.MAX_VERSIONS; i++) Versions.saveVersion(state, { id: `v${i}` });
  Versions.deleteVersion(state, `v${Versions.MAX_VERSIONS - 1}`);
  Versions.saveVersion(state, { id: 'latest' });
  state.steps = [];
  const backup = Versions.restoreVersion(state, 'v0', { id: 'backup' });
  assert.ok(backup);
  assert.equal(state.versions.length, Versions.MAX_VERSIONS);
  assert.ok(Versions.findVersion(state.versions, 'v0'));
  assert.equal(state.baseVersionId, 'v0');

  const fresh = { ...workflow(), versions: [{ id: 'legacy', number: 1, at: '', steps: [step('x', 'X')] }], baseVersionId: 'gone' };
  assert.equal(Versions.baseVersion(fresh).id, 'legacy');
  assert.throws(() => Versions.restoreVersion(fresh, 'missing'), /Version not found/);
});

test('notices changes to any step setting', () => {
  const before = { name: 'W', steps: [{ id: 'a', type: 'action', name: 'A', description: '', config: '' }] };
  const after = { name: 'W', steps: [{ ...before.steps[0], kind: 'http', url: 'https://a.example' }] };
  assert.deepEqual(Versions.diffWorkflows(before, after).edited, ['A']);
  assert.deepEqual(Versions.diffWorkflows(before, { name: 'W', steps: [{ ...before.steps[0], kind: '' }] }).edited, []);
});

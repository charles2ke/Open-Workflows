const test = require('node:test');
const assert = require('node:assert/strict');
const Memory = require('../memory');

test('remembers values newest first and replaces earlier values for a key', () => {
  const empty = [];
  let entries = Memory.remember(empty, '  last   summary ', 'First', { at: '2026-01-01T00:00:00.000Z' });
  assert.deepEqual(empty, []);
  assert.deepEqual(entries, [{ key: 'last summary', value: 'First', at: '2026-01-01T00:00:00.000Z' }]);
  entries = Memory.remember(entries, 'other', 'X', { at: 'b' });
  entries = Memory.remember(entries, 'Last Summary', 'Second', { at: 'c' });
  assert.deepEqual(entries.map(entry => [entry.key, entry.value]), [['Last Summary', 'Second'], ['other', 'X']]);
  assert.equal(Memory.recall(entries, 'last summary').value, 'Second');
  assert.equal(Memory.recall(entries, 'missing'), undefined);
  assert.equal(Memory.recall(entries, '   '), undefined);
});

test('requires a key and limits key and value length', () => {
  assert.throws(() => Memory.remember([], '  ', 'value'), /key is required/);
  const [entry] = Memory.remember([], 'k'.repeat(100), 'v'.repeat(5000));
  assert.equal(entry.key.length, Memory.MAX_KEY_LENGTH);
  assert.equal(entry.value.length, Memory.MAX_VALUE_LENGTH);
});

test('drops the least recently updated key when memory is full', () => {
  let entries = [];
  for (let index = 0; index <= Memory.MAX_ENTRIES; index++) entries = Memory.remember(entries, `key ${index}`, String(index));
  assert.equal(entries.length, Memory.MAX_ENTRIES);
  assert.equal(Memory.recall(entries, 'key 0'), undefined);
  assert.equal(entries[0].key, `key ${Memory.MAX_ENTRIES}`);
});

test('forgets a key without changing the given entries', () => {
  const entries = Memory.remember(Memory.remember([], 'a', '1'), 'b', '2');
  const remaining = Memory.forget(entries, 'A');
  assert.deepEqual(remaining.map(entry => entry.key), ['b']);
  assert.equal(entries.length, 2);
});

test('cleans damaged saved memory', () => {
  assert.deepEqual(Memory.cleanMemory(undefined), []);
  const cleaned = Memory.cleanMemory([null, 'text', { key: '' }, { key: 'a', value: 1, at: 'x' }, { key: 'A', value: 'duplicate' }, { key: 'b' }]);
  assert.deepEqual(cleaned, [{ key: 'a', value: '1', at: 'x' }, { key: 'b', value: '', at: '' }]);
});

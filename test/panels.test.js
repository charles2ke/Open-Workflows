const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const Versions = require('../versions');

const source = fs.readFileSync(require.resolve('../panels'), 'utf8');
const start = source.indexOf('const AI_SETTING_LABELS =');
const end = source.indexOf('\n// Asks the server\'s model', start);
const renderChanges = vm.runInNewContext(`${source.slice(start, end)}\naiChangeDetails`, {
  Versions,
  escapeHTML: value => String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]),
});

test('AI confirmation shows current and proposed outgoing-action and Code settings', () => {
  const before = {
    name: 'Workflow',
    steps: [
      { id: 'send', type: 'action', name: 'Send', kind: 'http', url: 'https://old.example', credential: 'Old token' },
      { id: 'script', type: 'code', name: 'Transform', config: 'return "old";' },
    ],
  };
  const after = {
    name: 'Workflow',
    steps: [
      { ...before.steps[0], url: 'https://new.example', credential: 'New token' },
      { ...before.steps[1], config: 'return "new";' },
    ],
  };
  const html = renderChanges(before, after);

  assert.match(html, /Destination URL/);
  assert.match(html, /https:\/\/old\.example/);
  assert.match(html, /https:\/\/new\.example/);
  assert.match(html, /Credential/);
  assert.match(html, /Old token/);
  assert.match(html, /New token/);
  assert.match(html, /<th scope="row">Code<\/th>/);
  assert.match(html, /return &quot;old&quot;;/);
  assert.match(html, /return &quot;new&quot;;/);
});

test('AI confirmation shows complete added and removed settings as escaped text', () => {
  const before = { name: 'Before', steps: [{ id: 'old', type: 'action', name: 'Old', url: 'https://old.example' }] };
  const after = {
    name: 'After',
    steps: [{ id: 'new', type: 'action', name: '<img src=x>', url: 'https://new.example' }],
  };
  const html = renderChanges(before, after);

  assert.match(html, /Workflow name/);
  assert.match(html, /Added step:/);
  assert.match(html, /Removed step: Old/);
  assert.match(html, /&lt;img src=x&gt;/);
  assert.match(html, /https:\/\/old\.example/);
  assert.match(html, /https:\/\/new\.example/);
  assert.doesNotMatch(html, /<img src=x>/);
});

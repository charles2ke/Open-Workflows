const test = require('node:test');
const assert = require('node:assert/strict');
const Sandbox = require('../sandbox');

const run = (code, variables) => Sandbox.run(code, variables);

test('runs common JavaScript', () => {
  assert.equal(run('return input.trim().toUpperCase()', { input: ' hi ' }), 'HI');
  assert.deepEqual(run('const data = JSON.parse(input);\nlet total = 0;\nfor (const item of data) { if (item.n > 5) continue; total += item.n; }\nreturn { total, count: data.length };', { input: '[{"n":1},{"n":9},{"n":4}]' }), { total: 5, count: 3 });
  assert.equal(run('const words = ["b", "a"]; return words.sort().map((word, index) => `${index}:${word}`).join(", ")'), '0:a, 1:b');
  assert.deepEqual(run('const list = []; for (let i = 0; i < 3; i++) list.push(() => i); return list.map(read => read())'), [0, 1, 2]);
  assert.equal(run('return 2 + 3 * 4 ** 2 / 2 - 1'), 25);
  assert.equal(run('return missing?.a.b', { missing: null }), undefined);
  assert.deepEqual(run('return [3, 1, 2].filter(n => n > 1).reduce((a, b) => a + b, 0)'), 5);
});

test('code cannot reach anything but its variables', () => {
  for (const name of ['process', 'require', 'globalThis', 'window', 'document', 'fetch', 'Function', 'eval', 'localStorage']) assert.throws(() => run(`return ${name}`), /not defined/, name);
  assert.equal(run('return "".constructor'), undefined);
  assert.equal(run('return [].map.constructor'), undefined);
  assert.equal(run('return (() => 1).constructor'), undefined);
  assert.equal(run('return ({}).__proto__'), undefined);
  assert.throws(() => run('return [].constructor.constructor("return process")()'), /Cannot read/);
  run('const o = {}; o["__proto__"] = { polluted: true }; const p = JSON.parse("{\\"__proto__\\":{\\"polluted\\":true}}"); return 1');
  assert.equal({}.polluted, undefined);
  const outside = { list: [1] };
  run('data.list.push(2); return data', { data: outside });
  assert.deepEqual(outside, { list: [1] });
  assert.throws(() => run('Math.PI = 3'), /Cannot set/);
  assert.throws(() => run('input = 1', { input: '' }), /cannot be changed/);
});

test('limits work, text and nesting', () => {
  for (const code of ['while (true) {}', 'const f = n => f(n + 1); return f(0)', 'return "a".repeat(1e9)', 'return "a".padEnd(1e9)', 'let s = "x"; while (true) s += s', 'let a = [1]; for (let i = 0; i < 40; i++) a = [a, a]; return a + ""', 'let a = [1]; for (let i = 0; i < 40; i++) a = [a, a]; return a', 'let a = [1]; a.push(a); return a', 'let a = [1]; while (true) a = a.concat(a)', `return ${'('.repeat(5000)}`]) {
    const start = Date.now();
    assert.throws(() => run(code), Error, code);
    assert.ok(Date.now() - start < 2000, code);
  }
});

test('built-in functions cannot do unlimited work', () => {
  const lists = 'const a = "x".repeat(10000).split("");';
  for (const code of [
    'const t = "a".repeat(100000); const p = "a".repeat(50000) + "b"; for (let i = 0; i < 20; i++) t.indexOf(p); return 1',
    'const t = "a".repeat(100000); return t.replaceAll("a".repeat(50000) + "b", "")',
    'const t = "a".repeat(100000); return t.split("a".repeat(50000) + "b").length',
    `${lists} return a.flatMap(() => a).length`,
    `${lists} return a.map(() => a).flat().length`,
    `${lists} return [].concat(...a.map(() => a)).length`,
    'const s = "a".repeat(99999); const a = []; for (let i = 0; i < 9000; i++) a.push(s); a.push(s + "b"); return a.sort().length',
  ]) {
    const start = Date.now();
    assert.throws(() => run(code), Error, code);
    assert.ok(Date.now() - start < 1000, code);
  }
  assert.deepEqual(run('return [[1, 2], 3].flatMap(v => v).concat([4], 5, [[6]].flat())'), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(run('return [[1]].flat(0)'), [[1]]);
  assert.deepEqual(run('return [[[1]]].flat(1)'), [[1]]);
  assert.deepEqual(run('return [[[1]]].flat(2)'), [1]);
  assert.deepEqual(run('return [[1, 2]].flat(1)'), [1, 2]);
  assert.deepEqual(run('return [[[1]]].flat(100000)'), [1]);
  assert.deepEqual(run('return [[[1]]].flat(Infinity)'), [1]);
  assert.deepEqual(run('return [[1], [2]].flat(-1)'), [[1], [2]]);
  assert.deepEqual(run('return [[1], [2]].flat(NaN)'), [[1], [2]]);
  assert.throws(() => run('const a = []; a.push(a); return a.flat(Infinity)'), /nested too deeply/);
  assert.deepEqual(run('return "a, b, c".replaceAll(", ", "-").split("-")'), ['a', 'b', 'c']);
});

test('explains mistakes with a line number', () => {
  assert.throws(() => run('const a = 1;\nreturn b;'), { message: '“b” is not defined (line 2)' });
  assert.throws(() => run('throw new Error("No customer")'), { message: 'No customer' });
  assert.equal(Sandbox.check('return 1'), null);
  assert.match(Sandbox.check('return 1 +'), /Unexpected the end of the code/);
  assert.match(Sandbox.check('if (a == b) {}'), /Use === instead of ==/);
  assert.match(Sandbox.check('class A {}'), /not supported/);
});

test('reading JSON and numbers from long text counts as work', () => {
  const start = Date.now();
  for (const code of ['const s = "{" + "\\"a\\":1,".repeat(16000) + "\\"a\\":1}"; while (true) { JSON.parse(s) }', 'const s = "1".repeat(100000); while (true) { +s; s - 1; parseInt(s) }', 'const a = "x".repeat(100000), b = "x".repeat(99999) + "x"; while (true) { a === b }']) assert.throws(() => run(code), /too much work/);
  assert.ok(Date.now() - start < 2000);
  assert.equal(run('return JSON.parse(JSON.stringify("x".repeat(90000))).length'), 90000);
});

test('implicit numeric conversions in text and list methods count as work', () => {
  for (const expression of ['"a".charAt(s)', '"a".slice(s)', '[1].slice(s)', '[1].splice(s, 0)']) {
    const code = `const s = "1".repeat(100000); for (let i = 0; i < 10; i++) ${expression}; return 1`;
    assert.throws(() => Sandbox.run(code, {}, { maxOps: 8000 }), /too much work/, expression);
  }
  assert.deepEqual(run('return ["abc".charAt("1"), "abc".slice("1"), [1, 2, 3].slice("1")]'), ['b', 'bc', [2, 3]]);
});

test('copying long object keys counts against the work budget', () => {
  const key = 'x'.repeat(100000);
  const value = { [key]: 1 };
  assert.throws(() => run('return values', { values: Array(200).fill(value) }), /too much work/);
});

test('computed property reads and writes count key length as work', () => {
  for (const expression of ['a[key]', 'a[key] = 1', 'text[key]']) {
    const code = `const key = "0".repeat(100000); const a = []; const text = "a"; for (let i = 0; i < 10; i++) ${expression}; return 1`;
    assert.throws(() => Sandbox.run(code, {}, { maxOps: 8000 }), /too much work/, expression);
  }
  assert.deepEqual(run('const a = [1]; const o = {}; a["0"] = 2; o["key"] = a[0]; return [o.key, "abc"["1"]]'), [2, 'b']);
});

test('copying error messages counts against the work budget', () => {
  assert.deepEqual(run('return [new Error("hello")]'), ['hello']);
  assert.throws(() => run('const error = new Error("x".repeat(100000)); const values = []; for (let i = 0; i < 1000; i++) values.push(error); return values'), /too much work/);
});

test('list search indexes cannot perform unbounded native coercion', () => {
  for (const method of ['includes', 'indexOf', 'lastIndexOf']) {
    const code = `let a = [1]; for (let i = 0; i < 17; i++) a = [a, a]; return [1].${method}(1, a)`;
    assert.throws(() => Sandbox.run(code, {}, { maxOps: 2000 }), /A number was expected/);
    assert.throws(() => run(`return [1].${method}(1, {})`), /A number was expected/);
  }
  assert.deepEqual(run('const item = {}; const a = [item, 1, item]; return [a.includes(item), a.indexOf(item, "1"), a.lastIndexOf(item), a.lastIndexOf(item, undefined), a.lastIndexOf(item, -2), a.indexOf(item, Infinity), a.includes(item, NaN)]'), [true, 2, 2, 0, 0, -1, true]);
});

test('string concatenation checks its size before constructing the result', () => {
  assert.throws(() => run('const text = "x".repeat(60000); return text.concat(text)'), /Text can have up to 100000 characters/);
});

test('JSON serialization counts indentation and escaped text before constructing the result', () => {
  const data = { 'a"\n': ['\ud800', '😀', undefined, null], ignored: undefined };
  for (const indent of [0, 3, 10]) {
    assert.equal(run(`return JSON.stringify(data, null, ${indent})`, { data }), JSON.stringify(data, null, indent));
  }
  assert.equal(run('return JSON.stringify("x".repeat(99998)).length'), 100000);
  assert.throws(() => run('return JSON.stringify("x".repeat(99999))'), /Text can have up to 100000 characters/);
  assert.throws(() => run('return JSON.stringify("\\n".repeat(50000))'), /Text can have up to 100000 characters/);
  assert.throws(() => run('const a = "x".repeat(9000).split(""); return JSON.stringify([a, a], null, 10)'), /Text can have up to 100000 characters/);
});

test('patterns match like regular expressions, ignoring case', () => {
  for (const [pattern, text, expected] of [['^a+b$', 'AAB', true], ['\\bfoo\\b', 'a foo.', true], ['\\bfoo\\b', 'afoo', false], ['a{2,3}c', 'xaac', true], ['a{2}c', 'xac', false], ['[^\\d-]+', '12-3', false], ['(?:ab|cd)*e', 'abcde', true], ['[a-f]\\.x', 'E.X', true], ['', '', true], ['^$', 'a', false]]) assert.equal(Sandbox.matches(pattern, text), expected, `${pattern} on ${text}`);
  for (const pattern of ['(', 'a)', '*a', '[a', 'a{3,2}', '(?=a)', '(a)\\1', '(a{100}){100}']) assert.throws(() => Sandbox.compilePattern(pattern), /not valid/, pattern);
});

test('patterns that make regular expressions hang finish quickly', () => {
  const start = Date.now();
  assert.equal(Sandbox.matches('^(a+)+$', `${'a'.repeat(10000)}!`), false);
  assert.equal(Sandbox.matches('(a*)*(a*)*b', 'a'.repeat(10000)), false);
  assert.throws(() => Sandbox.matches('[a-z]{0,300}!', 'z'.repeat(20000)), /too much work/);
  assert.ok(Date.now() - start < 3000);
});

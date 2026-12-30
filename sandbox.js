// Runs the JavaScript of Code steps. The code is parsed and interpreted here
// instead of being passed to the JavaScript engine, so it works the same in the
// browser (whose Content Security Policy blocks eval) and on the server, and it
// can reach only the variables it is given: no page, network, files, timers or
// prototypes. Work, text and list sizes are limited. It supports a subset of
// JavaScript: const/let, if/else, for, for…of, while, arrow functions, template
// literals, and the usual text, list, Math, JSON and Object helpers. Loaded by
// the page as a classic script (exposed as `WorkflowSandbox`) and by Node.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.WorkflowSandbox = api;
})(typeof self !== 'undefined' ? self : this, () => {
  const MAX_CODE = 10000;
  const MAX_OPS = 200000;
  const MAX_TEXT = 100000;
  const MAX_LIST = 10000;
  const MAX_CALLS = 100;
  const MAX_NESTING = 100;

  class CodeError extends Error {}
  const fail = (message, line) => { throw new CodeError(line ? `${message} (line ${line})` : message); };

  const PUNCTUATION = ['===', '!==', '...', '**=', '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '++', '--', '+=', '-=', '*=', '/=', '%=', '**', '{', '}', '(', ')', '[', ']', ';', ',', '<', '>', '+', '-', '*', '/', '%', '!', '?', ':', '=', '.'];
  const ESCAPES = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' };

  function tokenize(source) {
    const tokens = [];
    let at = 0;
    let line = 1;
    let newline = false;
    const push = (type, value, extra) => { tokens.push({ type, value, line, newline, ...extra }); newline = false; };
    const escape = () => {
      const character = source[++at];
      at++;
      if (character === 'u' || character === 'x') {
        const match = /^(?:\{([0-9a-f]{1,6})\}|([0-9a-f]{4}))/i.exec(character === 'u' ? source.slice(at, at + 8) : `00${source.slice(at, at + 2)}`);
        if (!match || parseInt(match[1] || match[2], 16) > 0x10ffff) fail('Invalid character escape', line);
        at += character === 'u' ? match[0].length : 2;
        return String.fromCodePoint(parseInt(match[1] || match[2], 16));
      }
      if (character === '\n') { line++; return ''; }
      return Object.hasOwn(ESCAPES, character) ? ESCAPES[character] : character ?? '';
    };
    while (at < source.length) {
      const character = source[at];
      if (character === '\n') { line++; newline = true; at++; continue; }
      if (/\s/.test(character)) { at++; continue; }
      if (source.startsWith('//', at)) { while (at < source.length && source[at] !== '\n') at++; continue; }
      if (source.startsWith('/*', at)) {
        const end = source.indexOf('*/', at + 2);
        if (end === -1) fail('Comment is not closed', line);
        for (; at < end + 2; at++) if (source[at] === '\n') { line++; newline = true; }
        continue;
      }
      if (/[0-9]/.test(character) || (character === '.' && /[0-9]/.test(source[at + 1] || ''))) {
        const match = /^(?:0x[0-9a-f]+|(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)/i.exec(source.slice(at, at + 400))[0];
        at += match.length;
        if (/[\w$]/.test(source[at] || '')) fail('Invalid number', line);
        push('number', Number(match));
        continue;
      }
      if (/[A-Za-z_$]/.test(character)) {
        const start = at;
        while (at < source.length && /[\w$]/.test(source[at])) at++;
        push('name', source.slice(start, at));
        continue;
      }
      if (character === '"' || character === "'") {
        let value = '';
        at++;
        while (source[at] !== character) {
          if (at >= source.length || source[at] === '\n') fail('Text is not closed', line);
          if (source[at] === '\\') value += escape();
          else value += source[at++];
        }
        at++;
        push('string', value);
        continue;
      }
      if (character === '`') {
        const parts = [''];
        const expressions = [];
        const start = line;
        at++;
        while (source[at] !== '`') {
          if (at >= source.length) fail('Template text is not closed', start);
          if (source[at] === '\\') parts[parts.length - 1] += escape();
          else if (source.startsWith('${', at)) {
            // Finds the matching brace, skipping text inside the expression.
            const from = at + 2;
            let depth = 1;
            at = from;
            while (depth) {
              if (at >= source.length) fail('Template text is not closed', start);
              const next = source[at];
              if (next === '`') fail('Template text inside template text is not supported', line);
              if (next === '"' || next === "'") {
                at++;
                while (at < source.length && source[at] !== next) at += source[at] === '\\' ? 2 : 1;
              } else if (next === '{') depth++;
              else if (next === '}') depth--;
              at++;
            }
            expressions.push(source.slice(from, at - 1));
            parts.push('');
          } else {
            if (source[at] === '\n') line++;
            parts[parts.length - 1] += source[at++];
          }
        }
        at++;
        push('template', parts, { expressions });
        continue;
      }
      const punctuation = PUNCTUATION.find(item => source.startsWith(item, at));
      if (!punctuation) fail(`Unexpected “${character}”`, line);
      at += punctuation.length;
      push('punctuation', punctuation);
    }
    tokens.push({ type: 'end', value: 'the end of the code', line, newline: true });
    return tokens;
  }

  const RESERVED = new Set(['const', 'let', 'var', 'if', 'else', 'for', 'while', 'do', 'of', 'in', 'return', 'throw', 'new', 'break', 'continue', 'typeof', 'function', 'class', 'this', 'import', 'export', 'async', 'await', 'try', 'catch', 'finally', 'switch', 'case', 'delete', 'void', 'yield', 'with', 'true', 'false', 'null', 'instanceof', 'super', 'debugger']);
  const BINARY = { '??': 1, '||': 2, '&&': 3, '===': 4, '!==': 4, '<': 5, '>': 5, '<=': 5, '>=': 5, '+': 6, '-': 6, '*': 7, '/': 7, '%': 7, '**': 8 };
  const ASSIGN = new Set(['=', '+=', '-=', '*=', '/=', '%=', '**=']);

  function parse(source) {
    if (source.length > MAX_CODE) fail(`Code can have up to ${MAX_CODE} characters`);
    const tokens = tokenize(source);
    let at = 0;
    let nesting = 0;
    const peek = (offset = 0) => tokens[Math.min(at + offset, tokens.length - 1)];
    const is = (value, offset = 0) => { const token = peek(offset); return (token.type === 'punctuation' || token.type === 'name') && token.value === value; };
    const unexpected = token => fail(`Unexpected ${token.type === 'end' ? token.value : `“${Array.isArray(token.value) ? '`' : token.value}”`}`, token.line);
    const take = value => (is(value) ? tokens[at++] : null);
    const expect = value => take(value) || unexpected(peek());
    const nested = parser => {
      if (++nesting > MAX_NESTING) fail('Code is nested too deeply', peek().line);
      const node = parser();
      nesting--;
      return node;
    };
    const name = () => {
      const token = peek();
      if (token.type !== 'name' || RESERVED.has(token.value)) unexpected(token);
      at++;
      return token.value;
    };
    const endStatement = () => {
      if (take(';') || is('}') || peek().type === 'end' || peek().newline) return;
      unexpected(peek());
    };

    const block = () => {
      const { line } = expect('{');
      const body = [];
      while (!is('}')) {
        if (peek().type === 'end') fail('A { is not closed', line);
        body.push(statement());
      }
      at++;
      return { type: 'block', body, line };
    };
    const declaration = () => {
      const token = tokens[at++];
      const items = [];
      do {
        const variable = name();
        items.push({ name: variable, value: take('=') ? expression() : null });
        if (token.value === 'const' && !items.at(-1).value && !is('of')) fail(`“${variable}” needs a value`, token.line);
      } while (take(','));
      return { type: 'declare', constant: token.value === 'const', items, line: token.line };
    };
    const statement = () => nested(() => {
      const token = peek();
      const { line } = token;
      if (take(';')) return { type: 'block', body: [], line };
      if (is('{')) return block();
      if (is('const') || is('let')) { const node = declaration(); endStatement(); return node; }
      if (take('if')) {
        expect('(');
        const test = expression();
        expect(')');
        const then = statement();
        return { type: 'if', test, then, otherwise: take('else') ? statement() : null, line };
      }
      if (take('while')) {
        expect('(');
        const test = expression();
        expect(')');
        return { type: 'for', start: null, test, update: null, body: statement(), line };
      }
      if (take('for')) {
        expect('(');
        if ((is('const') || is('let')) && is('of', 2)) {
          const constant = tokens[at++].value === 'const';
          const variable = name();
          expect('of');
          const list = expression();
          expect(')');
          return { type: 'each', constant, name: variable, list, body: statement(), line };
        }
        const start = is(';') ? null : is('const') || is('let') ? declaration() : { type: 'expression', value: expression(), line };
        expect(';');
        const test = is(';') ? null : expression();
        expect(';');
        const update = is(')') ? null : expression();
        expect(')');
        return { type: 'for', start, test, update, body: statement(), line };
      }
      if (take('return')) {
        const value = is(';') || is('}') || peek().type === 'end' || peek().newline ? null : expression();
        endStatement();
        return { type: 'return', value, line };
      }
      if (take('throw')) { const value = expression(); endStatement(); return { type: 'throw', value, line }; }
      if (take('break')) { endStatement(); return { type: 'break', line }; }
      if (take('continue')) { endStatement(); return { type: 'continue', line }; }
      if (token.type === 'name' && RESERVED.has(token.value) && !['new', 'typeof', 'true', 'false', 'null'].includes(token.value)) fail(`“${token.value}” is not supported in Code steps`, line);
      const value = expression();
      endStatement();
      return { type: 'expression', value, line };
    });

    // Looks ahead for `name =>` or `(a, b) =>`.
    const arrowParameters = () => {
      if (peek().type === 'name' && !RESERVED.has(peek().value) && is('=>', 1)) { const parameters = [name()]; at++; return parameters; }
      if (!is('(')) return null;
      let offset = 1;
      const parameters = [];
      while (!is(')', offset)) {
        const token = peek(offset);
        if (token.type !== 'name' || RESERVED.has(token.value)) return null;
        parameters.push(token.value);
        offset++;
        if (is(',', offset)) offset++;
        else if (!is(')', offset)) return null;
      }
      if (!is('=>', offset + 1)) return null;
      at += offset + 2;
      return parameters;
    };
    const expression = () => nested(() => {
      const { line } = peek();
      const parameters = arrowParameters();
      if (parameters) {
        const body = is('{') ? block() : { type: 'return', value: expression(), line };
        return { type: 'arrow', parameters, body, line };
      }
      const left = conditional();
      if (peek().type === 'punctuation' && ASSIGN.has(peek().value)) {
        const operator = tokens[at++].value;
        if (left.type !== 'name' && left.type !== 'member') fail('Only variables and fields can be assigned', line);
        return { type: 'assign', operator: operator.slice(0, -1), target: left, value: expression(), line };
      }
      return left;
    });
    const conditional = () => {
      const test = binary(0);
      const { line } = peek();
      if (!take('?')) return test;
      const then = expression();
      expect(':');
      return { type: 'conditional', test, then, otherwise: expression(), line };
    };
    const binary = minimum => {
      let left = unary();
      for (;;) {
        const token = peek();
        if (token.type === 'punctuation' && (token.value === '==' || token.value === '!=')) fail(`Use ${token.value}= instead of ${token.value}`, token.line);
        const priority = token.type === 'punctuation' ? BINARY[token.value] : undefined;
        if (!priority || priority <= minimum) return left;
        at++;
        const right = binary(token.value === '**' ? priority - 1 : priority);
        left = { type: 'binary', operator: token.value, left, right, line: token.line };
      }
    };
    const unary = () => nested(() => {
      const token = peek();
      for (const operator of ['!', '-', '+', 'typeof']) if (take(operator)) return { type: 'unary', operator, value: unary(), line: token.line };
      for (const operator of ['++', '--']) if (take(operator)) return step(unary(), operator, true, token.line);
      const value = postfix(primary());
      for (const operator of ['++', '--']) if (!peek().newline && take(operator)) return step(value, operator, false, token.line);
      return value;
    });
    const step = (target, operator, before, line) => {
      if (target.type !== 'name' && target.type !== 'member') fail('Only variables and fields can be assigned', line);
      return { type: 'step', target, by: operator === '++' ? 1 : -1, before, line };
    };
    const list = end => {
      const items = [];
      while (!take(end)) {
        const { line } = peek();
        items.push(take('...') ? { type: 'spread', value: expression(), line } : expression());
        if (!take(',')) { expect(end); break; }
      }
      return items;
    };
    const postfix = target => {
      let node = target;
      for (;;) {
        const { line } = peek();
        if (take('.')) node = { type: 'member', object: node, key: { type: 'value', value: property() }, line };
        else if (take('?.')) {
          if (take('[')) { node = { type: 'member', object: node, key: expression(), optional: true, line }; expect(']'); }
          else node = { type: 'member', object: node, key: { type: 'value', value: property() }, optional: true, line };
        } else if (take('[')) { node = { type: 'member', object: node, key: expression(), line }; expect(']'); }
        else if (take('(')) node = { type: 'call', callee: node, args: list(')'), line };
        else return node.type === 'member' || node.type === 'call' ? { ...node, chain: true } : node;
      }
    };
    const property = () => { const token = peek(); if (token.type !== 'name') unexpected(token); at++; return token.value; };
    const primary = () => {
      const token = peek();
      const { line } = token;
      if (token.type === 'number' || token.type === 'string') { at++; return { type: 'value', value: token.value, line }; }
      if (token.type === 'template') {
        at++;
        return { type: 'template', parts: token.value, values: token.expressions.map(item => { const parsed = parse(`(${item}\n)`); if (parsed.length !== 1 || parsed[0].type !== 'expression') fail('Invalid template text', line); return parsed[0].value; }), line };
      }
      if (take('(')) { const value = expression(); expect(')'); return value.type === 'member' || value.type === 'call' ? { ...value, chain: false } : value; }
      if (take('[')) return { type: 'list', items: list(']'), line };
      if (take('{')) {
        const fields = [];
        while (!take('}')) {
          const key = peek();
          if (take('...')) fields.push({ spread: expression() });
          else if (take('[')) { const computed = expression(); expect(']'); expect(':'); fields.push({ key: computed, value: expression() }); }
          else {
            if (!['name', 'string', 'number'].includes(key.type)) unexpected(key);
            at++;
            if (take(':')) fields.push({ key: { type: 'value', value: String(key.value) }, value: expression() });
            else if (key.type === 'name' && !RESERVED.has(key.value)) fields.push({ key: { type: 'value', value: key.value }, value: { type: 'name', name: key.value, line } });
            else unexpected(peek());
          }
          if (!take(',')) { expect('}'); break; }
        }
        return { type: 'object', fields, line };
      }
      if (take('new')) {
        if (peek().value !== 'Error') fail('Only “new Error(…)” can be created with new', line);
        at++;
        expect('(');
        return { type: 'error', args: list(')'), line };
      }
      if (take('true')) return { type: 'value', value: true, line };
      if (take('false')) return { type: 'value', value: false, line };
      if (take('null')) return { type: 'value', value: null, line };
      if (token.type === 'name' && RESERVED.has(token.value)) fail(`“${token.value}” is not supported in Code steps`, line);
      if (token.type === 'name') { at++; return { type: 'name', name: token.value, line }; }
      return unexpected(token);
    };

    const body = [];
    while (peek().type !== 'end') body.push(statement());
    return body;
  }

  // Functions of the interpreted code and helpers it can call. They are not
  // JavaScript functions, so built-in methods can never call them by accident.
  class Callable { constructor(call) { this.call = call; } }
  class Thrown { constructor(message) { this.message = message; } }
  const isPrimitive = value => value === null || (typeof value !== 'object' && typeof value !== 'function');
  const isRecord = value => !isPrimitive(value) && !Array.isArray(value) && !(value instanceof Callable) && !(value instanceof Thrown);
  const STRING_METHODS = new Set(['at', 'charAt', 'charCodeAt', 'codePointAt', 'concat', 'endsWith', 'includes', 'indexOf', 'lastIndexOf', 'localeCompare', 'padEnd', 'padStart', 'repeat', 'replace', 'replaceAll', 'slice', 'split', 'startsWith', 'substring', 'toLowerCase', 'toUpperCase', 'trim', 'trimEnd', 'trimStart']);
  const SEARCHES = new Set(['includes', 'indexOf', 'lastIndexOf', 'split', 'replace', 'replaceAll']);
  const LIST_CALLBACKS = new Set(['every', 'filter', 'find', 'findIndex', 'flatMap', 'forEach', 'map', 'reduce', 'some']);
  const LIST_METHODS = new Set(['at', 'concat', 'flat', 'includes', 'indexOf', 'join', 'lastIndexOf', 'pop', 'push', 'reverse', 'shift', 'slice', 'sort', 'splice', 'unshift', ...LIST_CALLBACKS]);
  const MATH = ['abs', 'ceil', 'floor', 'max', 'min', 'pow', 'round', 'sign', 'sqrt', 'trunc', 'log', 'log10', 'log2', 'exp'];
  const BREAK = { type: 'break' };
  const CONTINUE = { type: 'continue' };

  // Runs `source` with `variables` and returns what it returns, as plain data.
  // Throws an Error with a readable message when the code fails.
  function run(source, variables = {}, { maxOps = MAX_OPS } = {}) {
    let ops = 0;
    let calls = 0;
    let line = 1;
    const charge = amount => { ops += amount; if (ops > maxOps) fail('The code did too much work and was stopped', line); };
    // Reading a number from text takes time for each character.
    const chargeText = value => { if (typeof value === 'string') charge(value.length / 64); };
    const sized = value => {
      if (typeof value === 'string') { if (value.length > MAX_TEXT) fail(`Text can have up to ${MAX_TEXT} characters`, line); charge(1 + value.length / 64); }
      if (Array.isArray(value)) { if (value.length > MAX_LIST) fail(`Lists can have up to ${MAX_LIST} items`, line); charge(1 + value.length); }
      return value;
    };
    // Copies plain data, so the code cannot reach or change outside objects.
    const copyIn = (value, depth = 0) => {
      charge(1);
      if (depth > MAX_NESTING) fail('Data is nested too deeply', line);
      if (typeof value === 'string') return sized(value);
      if (value === undefined || value === null || typeof value === 'number' || typeof value === 'boolean') return value;
      if (Array.isArray(value)) return sized(value.map(item => copyIn(item, depth + 1)));
      if (typeof value !== 'object') return undefined;
      const record = Object.create(null);
      for (const [key, item] of Object.entries(value)) record[key] = copyIn(item, depth + 1);
      return record;
    };
    const copyOut = (value, depth = 0) => {
      charge(1);
      if (depth > MAX_NESTING) fail('Data is nested too deeply', line);
      if (typeof value === 'string') return sized(value);
      if (isPrimitive(value)) return value;
      if (value instanceof Thrown) return sized(value.message);
      if (value instanceof Callable) fail('Functions cannot be used as data', line);
      if (Array.isArray(value)) return value.map(item => copyOut(item, depth + 1));
      return Object.fromEntries(Object.entries(value).map(([key, item]) => {
        chargeText(key);
        return [key, copyOut(item, depth + 1)];
      }));
    };
    const str = (value, depth = 0) => {
      charge(1);
      if (depth > MAX_NESTING) fail('Data is nested too deeply', line);
      if (isPrimitive(value)) return String(value);
      if (value instanceof Thrown) return value.message;
      if (value instanceof Callable) return '[function]';
      if (!Array.isArray(value)) return '[object Object]';
      return joinList(value, ',', depth);
    };
    const readable = value => { const text = str(value); chargeText(text); return text; };
    const joinList = (value, separator, depth = 0) => {
      const parts = value.map(item => (item === null || item === undefined ? '' : str(item, depth + 1)));
      if (parts.reduce((total, part) => total + part.length + separator.length, 0) > MAX_TEXT + separator.length) fail(`Text can have up to ${MAX_TEXT} characters`, line);
      return sized(parts.join(separator));
    };
    const number = value => { if (!isPrimitive(value)) fail('A number was expected', line); chargeText(value); return Number(value); };
    const plain = value => { if (!isPrimitive(value)) fail('Text or a number was expected', line); return value; };
    const boundedPlain = value => { chargeText(value); return plain(value); };
    const json = (value, indent) => {
      const data = copyOut(value);
      const space = indent === undefined ? 0 : Math.max(0, Math.floor(Math.min(number(indent) || 0, 10)));
      let length = 0;
      const add = count => {
        length += count;
        if (length > MAX_TEXT) fail(`Text can have up to ${MAX_TEXT} characters`, line);
      };
      const quoted = text => {
        chargeText(text);
        add(2);
        for (let i = 0; i < text.length; i++) {
          const code = text.charCodeAt(i);
          if (code === 34 || code === 92 || code === 8 || code === 9 || code === 10 || code === 12 || code === 13) add(2);
          else if (code < 32) add(6);
          else if (code >= 0xd800 && code <= 0xdbff && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) { add(2); i++; }
          else if (code >= 0xd800 && code <= 0xdfff) add(6);
          else add(1);
        }
      };
      const measure = (item, depth) => {
        charge(1);
        if (typeof item === 'string') { quoted(item); return; }
        if (item === undefined || item === null) { add(4); return; }
        if (typeof item !== 'object') { add(JSON.stringify(item).length); return; }
        const array = Array.isArray(item);
        const entries = array ? item : Object.entries(item).filter(([, entry]) => entry !== undefined);
        add(2);
        let count = 0;
        for (const entry of entries) {
          const [key, child] = array ? [null, entry] : entry;
          if (count++) add(1);
          if (space) add(1 + (depth + 1) * space);
          if (!array) { quoted(key); add(space ? 2 : 1); }
          measure(child, depth + 1);
        }
        if (space && count) add(1 + depth * space);
      };
      if (data === undefined) return undefined;
      measure(data, 0);
      const text = JSON.stringify(data, null, space);
      return text === undefined ? undefined : sized(text);
    };
    const helper = action => new Callable(args => action(...args));
    const record = entries => Object.assign(Object.create(null), entries);
    const recordOf = value => { if (!isRecord(value) && !Array.isArray(value)) fail('An object was expected', line); return value; };

    const callFunction = (callee, args) => {
      charge(1);
      if (!(callee instanceof Callable)) fail('Only functions can be called', line);
      if (++calls > MAX_CALLS) fail('Functions call each other too deeply', line);
      const result = callee.call(args);
      calls--;
      return result;
    };

    const fits = length => { if (length > MAX_LIST) fail(`Lists can have up to ${MAX_LIST} items`, line); };
    function callString(text, method, args) {
      args = args.map(boundedPlain);
      const [first, second] = args;
      // Searching can compare the whole search text at every position.
      if (SEARCHES.has(method)) charge(text.length * Math.min(String(first).length, text.length) / 256);
      if (method === 'repeat' || method === 'padStart' || method === 'padEnd') {
        const size = method === 'repeat' ? text.length * number(first) : number(first);
        if (!(size <= MAX_TEXT)) fail(`Text can have up to ${MAX_TEXT} characters`, line);
        if (method === 'repeat' && number(first) < 0) fail('repeat needs a positive number', line);
      }
      if (method === 'concat' && text.length + args.reduce((size, value) => size + String(value).length, 0) > MAX_TEXT) fail(`Text can have up to ${MAX_TEXT} characters`, line);
      if (method === 'replace') return sized(text.replace(String(first), () => String(second)));
      if (method === 'replaceAll') {
        const parts = text.split(String(first));
        if (text.length + parts.length * String(second).length > MAX_TEXT * 2) fail(`Text can have up to ${MAX_TEXT} characters`, line);
        return sized(text.replaceAll(String(first), () => String(second)));
      }
      charge(text.length / 64);
      return sized(text[method](...args));
    }
    function callList(list, method, args) {
      charge(1 + list.length);
      if (LIST_CALLBACKS.has(method)) {
        const [callback, ...rest] = args;
        if (!(callback instanceof Callable)) fail(`${method} needs a function`, line);
        if (method === 'reduce' && !list.length && !rest.length) fail('reduce of an empty list needs a starting value', line);
        if (method === 'flatMap') {
          const result = [];
          list.forEach((item, index) => {
            const mapped = callFunction(callback, [item, index]);
            fits(result.length + (Array.isArray(mapped) ? mapped.length : 1));
            if (Array.isArray(mapped)) result.push(...mapped); else result.push(mapped);
          });
          return sized(result);
        }
        return sized(list[method]((...items) => callFunction(callback, items.slice(0, method === 'reduce' ? 3 : 2)), ...rest.slice(0, 1)));
      }
      if (method === 'join') return joinList(list, args[0] === undefined ? ',' : str(args[0]));
      if (method === 'sort') {
        const [callback] = args;
        if (callback !== undefined && !(callback instanceof Callable)) fail('sort needs a function', line);
        if (!callback && !list.every(isPrimitive)) fail('Sorting objects needs a function', line);
        if (!callback) charge(list.reduce((total, item) => total + (typeof item === 'string' ? item.length : 0), 0) * Math.log2(list.length + 1) / 256);
        return callback ? list.sort((a, b) => number(callFunction(callback, [a, b]))) : list.sort();
      }
      // Checked before the new list is made, which could otherwise be huge.
      const added = items => items.reduce((total, item) => total + (Array.isArray(item) ? item.length : 1), 0);
      if (method === 'flat') {
        let depth = args.length && args[0] !== undefined ? number(args[0]) : 1;
        if (Number.isNaN(depth) || depth < 0) depth = 0;
        else if (depth !== Infinity) depth = Math.floor(depth);
        const ancestry = new Set();
        const countFlat = (value, remaining, nesting) => {
          charge(1);
          if (!Array.isArray(value)) return 1;
          if (nesting > MAX_NESTING) fail('Data is nested too deeply', line);
          if (remaining <= 0) {
            let count = 0;
            for (let index = 0; index < value.length; index++) {
              if (Object.prototype.hasOwnProperty.call(value, index)) count++;
              if (count > MAX_LIST) break;
            }
            return count;
          }
          if (ancestry.has(value)) fail('Data is nested too deeply', line);
          ancestry.add(value);
          let count = 0;
          for (let index = 0; index < value.length; index++) {
            if (!Object.prototype.hasOwnProperty.call(value, index)) continue;
            const item = value[index];
            count += Array.isArray(item) ? countFlat(item, remaining === Infinity ? Infinity : remaining - 1, nesting + 1) : 1;
            if (count > MAX_LIST) break;
          }
          ancestry.delete(value);
          return count;
        };
        const count = countFlat(list, depth, 0);
        fits(count);
        return sized(list.flat(depth));
      }
      if (method === 'concat') fits(list.length + added(args));
      if (SEARCHES.has(method) && typeof args[0] === 'string') charge(list.length * args[0].length / 256);
      if (['includes', 'indexOf', 'lastIndexOf'].includes(method) && args.length > 1) args[1] = number(args[1]);
      const result = list[method](...(['concat', 'push', 'unshift', 'includes', 'indexOf', 'lastIndexOf'].includes(method) ? args : args.map((arg, index) => (method === 'splice' && index > 1 ? arg : boundedPlain(arg)))));
      sized(list);
      return sized(result);
    }

    const getMember = (object, key) => {
      charge(1);
      if (object === undefined || object === null) fail(`Cannot read “${str(key)}” of ${object}`, line);
      const property = String(boundedPlain(key));
      if (typeof object === 'string') {
        if (property === 'length') return object.length;
        if (/^\d+$/.test(property)) return object[property];
        if (STRING_METHODS.has(property)) return new Callable(args => callString(object, property, args));
        return undefined;
      }
      if (typeof object === 'number') return property === 'toFixed' ? new Callable(args => object.toFixed(Math.min(Math.max(number(args[0] ?? 0) || 0, 0), 20))) : property === 'toString' ? new Callable(() => String(object)) : undefined;
      if (Array.isArray(object)) {
        if (property === 'length') return object.length;
        if (/^\d+$/.test(property)) return object[property];
        if (LIST_METHODS.has(property)) return new Callable(args => callList(object, property, args));
        return undefined;
      }
      if (object instanceof Thrown) return property === 'message' ? object.message : undefined;
      return isRecord(object) && Object.hasOwn(object, property) ? object[property] : undefined;
    };
    const setMember = (object, key, value) => {
      const property = String(boundedPlain(key));
      if (Array.isArray(object)) {
        if (!/^\d+$/.test(property) || Number(property) > object.length || Number(property) >= MAX_LIST) fail(`Cannot set “${property}” of a list`, line);
        object[property] = value;
      } else if (isRecord(object) && !Object.isFrozen(object)) object[property] = value;
      else fail(`Cannot set “${property}”`, line);
    };

    const globals = new Map(Object.entries({
      undefined: undefined,
      NaN,
      Infinity,
      Math: Object.freeze(record({ PI: Math.PI, E: Math.E, ...Object.fromEntries(MATH.map(method => [method, helper((...args) => Math[method](...args.map(number)))])) })),
      JSON: Object.freeze(record({
        parse: helper(text => {
          text = str(text);
          charge(text.length / 8);
          let value;
          try { value = JSON.parse(text); } catch { fail('The text is not valid JSON', line); }
          return copyIn(value);
        }),
        stringify: helper((value, _, indent) => json(value, indent)),
      })),
      Object: Object.freeze(record({
        keys: helper(value => sized(Object.keys(recordOf(value)))),
        values: helper(value => sized(Object.values(recordOf(value)))),
        entries: helper(value => sized(Object.entries(recordOf(value)))),
        fromEntries: helper(value => {
          const result = Object.create(null);
          if (!Array.isArray(value)) fail('A list was expected', line);
          for (const entry of value) { charge(1); if (!Array.isArray(entry)) fail('A list of pairs was expected', line); result[String(plain(entry[0]))] = entry[1]; }
          return result;
        }),
      })),
      Array: Object.freeze(record({ isArray: helper(value => Array.isArray(value)) })),
      Number: helper(value => number(value)),
      String: helper(value => str(value)),
      Boolean: helper(value => Boolean(value)),
      parseInt: helper((value, base) => parseInt(readable(value), base === undefined ? undefined : number(base))),
      parseFloat: helper(value => parseFloat(readable(value))),
      isNaN: helper(value => Number.isNaN(number(value))),
    }).map(([key, value]) => [key, { value, constant: true }]));
    const lookup = (scope, name) => {
      for (let current = scope; current; current = current.parent) if (current.values.has(name)) return current.values.get(name);
      return fail(`“${name}” is not defined`, line);
    };
    const declare = (scope, name, value, constant) => {
      if (scope.values.has(name)) fail(`“${name}” is already defined`, line);
      scope.values.set(name, { value, constant });
    };
    const child = parent => ({ parent, values: new Map() });

    const calculate = (operator, a, b) => {
      chargeText(a);
      chargeText(b);
      if (operator === '===') return a === b;
      if (operator === '!==') return a !== b;
      if (operator === '+' && (typeof a === 'string' || typeof b === 'string' || !isPrimitive(a) || !isPrimitive(b))) {
        const text = str(a) + str(b);
        return sized(text);
      }
      plain(a);
      plain(b);
      switch (operator) {
        case '+': return a + b;
        case '-': return a - b;
        case '*': return a * b;
        case '/': return a / b;
        case '%': return a % b;
        case '**': return a ** b;
        case '<': return a < b;
        case '>': return a > b;
        case '<=': return a <= b;
        default: return a >= b;
      }
    };
    const assign = (target, scope, change) => {
      if (target.type === 'name') {
        const variable = lookup(scope, target.name);
        if (variable.constant) fail(`“${target.name}” cannot be changed`, target.line);
        const before = variable.value;
        variable.value = change(before);
        return [before, variable.value];
      }
      const object = evaluate(target.object, scope);
      const key = evaluate(target.key, scope);
      const before = getMember(object, key);
      const after = change(before);
      setMember(object, key, after);
      return [before, after];
    };
    const spread = (items, scope) => {
      const values = [];
      for (const item of items) {
        if (item.type === 'spread') {
          const list = evaluate(item.value, scope);
          if (!Array.isArray(list)) fail('Only lists can be spread here', line);
          sized(list);
          for (const value of list) values.push(value);
        } else values.push(evaluate(item, scope));
        if (values.length > MAX_LIST) fail(`Lists can have up to ${MAX_LIST} items`, line);
      }
      return values;
    };

    // `a?.b.c` gives undefined when a is missing: SHORT passes through the rest
    // of the chain and becomes undefined at its end.
    const SHORT = {};
    const chainValue = (node, scope) => {
      charge(1);
      if (node.line) line = node.line;
      if (node.type === 'member') {
        const object = chainPart(node.object, scope);
        if (object === SHORT || (node.optional && (object === undefined || object === null))) return SHORT;
        return getMember(object, evaluate(node.key, scope));
      }
      const callee = chainPart(node.callee, scope);
      if (callee === SHORT) return SHORT;
      const args = spread(node.args, scope);
      line = node.line;
      if (!(callee instanceof Callable) && node.callee.type === 'member' && node.callee.key.type === 'value') fail(`“${node.callee.key.value}” is not a function here`, line);
      return callFunction(callee, args);
    };
    const chainPart = (node, scope) => ((node.type === 'member' || node.type === 'call') && node.chain !== false ? chainValue(node, scope) : evaluate(node, scope));

    function evaluate(node, scope) {
      charge(1);
      if (node.line) line = node.line;
      switch (node.type) {
        case 'value': return node.value;
        case 'name': return lookup(scope, node.name).value;
        case 'template': return sized(node.parts.reduce((text, part, index) => sized(text + part + (index < node.values.length ? str(evaluate(node.values[index], scope)) : '')), ''));
        case 'list': return spread(node.items, scope);
        case 'object': {
          const result = Object.create(null);
          for (const field of node.fields) {
            if (field.spread) {
              const source = evaluate(field.spread, scope);
              if (source !== undefined && source !== null) for (const [key, value] of Object.entries(recordOf(source))) { charge(1); result[key] = value; }
            } else result[String(plain(evaluate(field.key, scope)))] = evaluate(field.value, scope);
          }
          return result;
        }
        case 'arrow': return new Callable(args => {
          const inner = child(scope);
          node.parameters.forEach((parameter, index) => inner.values.set(parameter, { value: args[index], constant: false }));
          const result = execute(node.body, inner);
          return result?.type === 'return' ? result.value : undefined;
        });
        case 'error': return new Thrown(node.args.length ? str(evaluate(node.args[0], scope)) : 'Error');
        case 'unary': {
          if (node.operator === 'typeof') { const value = evaluate(node.value, scope); return value instanceof Callable ? 'function' : typeof value; }
          const value = evaluate(node.value, scope);
          return node.operator === '!' ? !value : node.operator === '-' ? -number(value) : number(value);
        }
        case 'binary': {
          const left = evaluate(node.left, scope);
          if (node.operator === '&&') return left && evaluate(node.right, scope);
          if (node.operator === '||') return left || evaluate(node.right, scope);
          if (node.operator === '??') return left ?? evaluate(node.right, scope);
          const right = evaluate(node.right, scope);
          line = node.line;
          return calculate(node.operator, left, right);
        }
        case 'conditional': return evaluate(evaluate(node.test, scope) ? node.then : node.otherwise, scope);
        case 'assign': {
          if (!node.operator && node.target.type === 'member') {
            const object = evaluate(node.target.object, scope);
            const key = evaluate(node.target.key, scope);
            const value = evaluate(node.value, scope);
            setMember(object, key, value);
            return value;
          }
          return assign(node.target, scope, before => { const value = evaluate(node.value, scope); return node.operator ? calculate(node.operator, before, value) : value; })[1];
        }
        case 'step': { const [before, after] = assign(node.target, scope, value => number(value) + node.by); return node.before ? after : before; }
        case 'member':
        case 'call': { const value = chainValue(node, scope); return value === SHORT ? undefined : value; }
        default: return fail('This code is not supported', line);
      }
    }

    function execute(node, scope) {
      charge(1);
      line = node.line || line;
      switch (node.type) {
        case 'block': return executeAll(node.body, child(scope));
        case 'expression': evaluate(node.value, scope); return null;
        case 'declare': for (const item of node.items) declare(scope, item.name, item.value ? evaluate(item.value, scope) : undefined, node.constant); return null;
        case 'if': return evaluate(node.test, scope) ? execute(node.then, child(scope)) : node.otherwise ? execute(node.otherwise, child(scope)) : null;
        case 'return': return { type: 'return', value: node.value ? evaluate(node.value, scope) : undefined };
        case 'throw': { const value = evaluate(node.value, scope); throw new CodeError(str(value)); }
        case 'break': return BREAK;
        case 'continue': return CONTINUE;
        case 'each': {
          const source = evaluate(node.list, scope);
          if (typeof source !== 'string' && !Array.isArray(source)) fail('for…of needs a list or text', node.line);
          for (const value of source) {
            const inner = child(scope);
            inner.values.set(node.name, { value, constant: node.constant });
            const result = execute(node.body, inner);
            if (result === BREAK) break;
            if (result?.type === 'return') return result;
          }
          return null;
        }
        case 'for': {
          // Each round gets its own copy of the loop variables, as in JavaScript,
          // so functions created in the loop remember the values of their round.
          let inner = child(scope);
          if (node.start) execute(node.start, inner);
          while (!node.test || evaluate(node.test, inner)) {
            const result = execute(node.body, child(inner));
            if (result === BREAK) break;
            if (result?.type === 'return') return result;
            const next = child(scope);
            for (const [key, variable] of inner.values) next.values.set(key, { ...variable });
            inner = next;
            if (node.update) evaluate(node.update, inner);
          }
          return null;
        }
        default: return fail('This code is not supported', line);
      }
    }
    const executeAll = (body, scope) => {
      for (const node of body) {
        const result = execute(node, scope);
        if (result) return result;
      }
      return null;
    };

    try {
      const body = parse(String(source ?? ''));
      const scope = child({ parent: null, values: globals });
      for (const [key, value] of Object.entries(variables)) scope.values.set(key, { value: copyIn(value), constant: true });
      const result = executeAll(body, child(scope));
      if (result === BREAK || result === CONTINUE) fail(`“${result.type}” can be used only inside a loop`);
      return copyOut(result?.value);
    } catch (error) {
      if (error instanceof CodeError) throw new Error(error.message);
      if (error instanceof RangeError) throw new Error('The code is too complex');
      throw new Error(`The code could not run (line ${line})`);
    }
  }

  // Returns the first problem with the code's syntax, or null.
  function check(source) {
    try { parse(String(source ?? '')); return null; } catch (error) { return error instanceof CodeError ? error.message : 'The code is too complex'; }
  }

  // Regular expressions for conditions. JavaScript's own can take exponential
  // time on some patterns; this one follows all alternatives at once, so the
  // time grows only with pattern length × text length. It supports characters,
  // ., [classes], \\d \\w \\s \\b, ^, $, groups, | and the * + ? {n,m} repeats, and
  // ignores upper and lower case. It has no lookaround or back references.
  const MAX_PATTERN = 200;
  const MAX_STATES = 1000;
  const MAX_MATCH_TEXT = 20000;
  const MAX_MATCH_WORK = 2000000;
  const CLASSES = { d: /\d/, D: /\D/, w: /\w/, W: /\W/, s: /\s/, S: /\S/ };
  function compilePattern(source) {
    const pattern = Array.from(String(source ?? ''));
    if (pattern.length > MAX_PATTERN) throw new Error(`Patterns can have up to ${MAX_PATTERN} characters`);
    let at = 0;
    let nesting = 0;
    const bad = message => { throw new Error(`The pattern is not valid: ${message}`); };
    const same = value => { const lower = value.toLowerCase(); return character => character === lower; };
    const escaped = () => {
      const character = pattern[at++];
      if (character === undefined) bad('it ends with \\');
      if (Object.hasOwn(CLASSES, character)) return { test: value => CLASSES[character].test(value) };
      if (/[1-9kpPux]/.test(character)) bad(`\\${character} is not supported`);
      const literal = { n: '\n', t: '\t', r: '\r' }[character] ?? character;
      return { test: same(literal), literal };
    };
    const charClass = () => {
      const negated = pattern[at] === '^' && Boolean(++at);
      const tests = [];
      for (let first = true; pattern[at] !== ']' || first; first = false) {
        if (at >= pattern.length) bad('[ is not closed');
        const one = () => { const character = pattern[at++]; return character === '\\' ? escaped() : { test: same(character), literal: character }; };
        const from = one();
        if (pattern[at] === '-' && pattern[at + 1] !== ']' && at + 1 < pattern.length && from.literal !== undefined) {
          at++;
          const to = one();
          if (to.literal === undefined || to.literal < from.literal) bad('a range is out of order');
          tests.push(value => (value >= from.literal && value <= to.literal) || (value.toUpperCase() >= from.literal && value.toUpperCase() <= to.literal));
        } else tests.push(from.test);
      }
      at++;
      const known = new Map();
      return { type: 'test', test: value => {
        if (!known.has(value)) known.set(value, tests.some(test => test(value)) !== negated);
        return known.get(value);
      } };
    };
    const alternatives = () => {
      if (++nesting > 50) bad('it is nested too deeply');
      const options = [[]];
      while (at < pattern.length && pattern[at] !== ')') {
        const character = pattern[at++];
        if (character === '|') { options.push([]); continue; }
        let node;
        if (character === '(') {
          if (pattern[at] === '?') { if (pattern[at + 1] !== ':') bad('only (?:…) groups are supported'); at += 2; }
          node = alternatives();
          if (pattern[at++] !== ')') bad('( is not closed');
        } else if (character === '[') node = charClass();
        else if (character === '.') node = { type: 'test', test: value => value !== '\n' };
        else if (character === '^' || character === '$') node = { type: 'assert', kind: character };
        else if (character === '\\' && (pattern[at] === 'b' || pattern[at] === 'B')) node = { type: 'assert', kind: pattern[at++] };
        else if ('*+?'.includes(character)) bad(`${character} has nothing to repeat`);
        else node = { type: 'test', test: character === '\\' ? escaped().test : same(character) };
        const range = /^\{(\d{1,3})(?:(,)(\d{1,3})?)?\}/.exec(pattern.slice(at, at + 9).join(''));
        const repeat = range ? [Number(range[1]), range[2] ? (range[3] ? Number(range[3]) : Infinity) : Number(range[1])] : { '*': [0, Infinity], '+': [1, Infinity], '?': [0, 1] }[pattern[at]];
        if (repeat) {
          at += range ? range[0].length : 1;
          if (repeat[0] > repeat[1]) bad('a repeat is out of order');
          if (pattern[at] === '?') at++;
          if ('*+'.includes(pattern[at] || ' ')) bad(`${pattern[at]} has nothing to repeat`);
          node = { type: 'repeat', node, min: repeat[0], max: repeat[1] };
        }
        options.at(-1).push(node);
      }
      nesting--;
      return { type: 'any', options };
    };
    const tree = alternatives();
    if (at < pattern.length) bad(') has no (');
    // Builds the states back to front: each one knows what follows it.
    const states = [{ type: 'match' }];
    const add = state => { if (states.length >= MAX_STATES) bad('it repeats too much'); return states.push(state) - 1; };
    const build = (node, next) => {
      if (node.type === 'test' || node.type === 'assert') return add({ ...node, next });
      if (node.type === 'any') return add({ type: 'split', to: node.options.map(option => option.reduceRight((after, item) => build(item, after), next)) });
      let start = next;
      if (node.max === Infinity) {
        start = add({ type: 'split', to: [next] });
        states[start].to.push(build(node.node, start));
      } else for (let count = node.min; count < node.max; count++) start = add({ type: 'split', to: [next, build(node.node, start)] });
      for (let count = 0; count < node.min; count++) start = build(node.node, start);
      return start;
    };
    return { states, start: build(tree, 0) };
  }
  function matches(source, value) {
    const { states, start } = compilePattern(source);
    const characters = Array.from(String(value ?? ''));
    if (characters.length > MAX_MATCH_TEXT) throw new Error(`Patterns can check up to ${MAX_MATCH_TEXT} characters of text`);
    const isWord = character => character !== undefined && /\w/.test(character);
    let active = new Set();
    let work = 0;
    for (let at = 0; at <= characters.length; at++) {
      const pending = [...active, start];
      const reached = new Set();
      while (pending.length) {
        const index = pending.pop();
        if (reached.has(index)) continue;
        reached.add(index);
        if (++work > MAX_MATCH_WORK) throw new Error('The pattern takes too much work for this text. Use a simpler pattern or a shorter text');
        const state = states[index];
        if (state.type === 'match') return true;
        if (state.type === 'split') pending.push(...state.to);
        if (state.type === 'assert') {
          const edge = isWord(characters[at - 1]) !== isWord(characters[at]);
          if (state.kind === '^' ? at === 0 : state.kind === '$' ? at === characters.length : (state.kind === 'b') === edge) pending.push(state.next);
        }
      }
      active = new Set();
      if (at === characters.length) break;
      const character = characters[at].toLowerCase();
      for (const index of reached) if (states[index].type === 'test' && states[index].test(character)) active.add(states[index].next);
    }
    return false;
  }

  return { MAX_CODE, MAX_TEXT, run, check, compilePattern, matches };
});

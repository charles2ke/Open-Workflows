const test = require('node:test');
const assert = require('node:assert/strict');
const dns = require('node:dns');
const http = require('node:http');
const Integrations = require('../integrations');

test('plaintext credentials are sent only to verified private addresses', async t => {
  const check = Integrations.checkCredential;
  for (const origin of ['http://8.8.8.8', 'http://192.0.2.1', 'http://[2001:4860:4860::8888]']) {
    assert.throws(() => check('http', { origin, value: 'secret' }, { allowPrivate: true }), /HTTPS/);
  }
  assert.throws(() => check('http', { origin: 'http://127.0.0.1', value: 'secret' }), /https/);
  assert.equal(check('http', { origin: 'http://127.0.0.1', value: 'secret' }, { allowPrivate: true }).origin, 'http://127.0.0.1');
  const server = http.createServer((request, response) => response.end('ok'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;
  t.mock.method(dns, 'lookup', (hostname, options, callback) => {
    const addresses = hostname === 'private.test' ? ['127.0.0.1'] : hostname === 'mixed.test' ? ['127.0.0.1', '8.8.8.8'] : ['8.8.8.8'];
    if (options.all) callback(null, addresses.map(address => ({ address, family: 4 })));
    else callback(null, addresses[0], 4);
  });
  const run = host => Integrations.perform(
    { type: 'http', credential: 'key', method: 'GET', url: `http://${host}:${port}/` },
    () => ({ type: 'http', values: { origin: `http://${host}:${port}`, header: 'X-Key', value: 'secret' } }),
    { allowPrivate: true, timeout: 100 },
  );
  assert.equal((await run('private.test')).ok, true);
  for (const host of ['public.test', 'mixed.test', '8.8.8.8']) {
    const result = await run(host);
    assert.equal(result.retry, false);
    assert.match(result.error, /HTTPS/);
  }
  const slack = await Integrations.perform({ type: 'slack', credential: 's', message: 'hi' },
    () => ({ type: 'slack', values: { url: 'http://public.test/' } }), { allowPrivate: true });
  assert.match(slack.error, /HTTPS/);
  await assert.rejects(Integrations.assist({ prompt: 'hi', workflow: { name: 'W', steps: [{ type: 'trigger', name: 'Start', description: '', config: '' }] } },
    { url: 'http://public.test/', model: 'm', key: 'secret' }, { allowPrivate: true }), /HTTPS/);
});

test('email subjects split encoded words on UTF-8 boundaries', () => {
  const subject = '😀'.repeat(14) + ' café';
  const message = Integrations.buildMessage({ from: 'a@example.com', to: ['b@example.com'], subject, message: '' });
  const header = /Subject: ([^\r\n]*(?:\r\n [^\r\n]*)*)/.exec(message)[1];
  const words = header.split(/\r\n /);
  assert.ok(words.length > 1);
  assert.ok(words.every(word => word.length <= 75));
  assert.equal(words.map(word => Buffer.from(/^=\?UTF-8\?B\?(.+)\?=$/.exec(word)[1], 'base64').toString('utf8')).join(''), subject);
});

test('email recipient headers fold between addresses and reject oversized mailboxes', async () => {
  const to = Array.from({ length: 50 }, (_, i) => `${'a'.repeat(35)}${i}@example.com`);
  const message = Integrations.buildMessage({ from: 'a@example.com', to, subject: 'hello', message: '' });
  const header = /To: ([^\r\n]*(?:\r\n [^\r\n]*)*)/.exec(message)[1];
  assert.equal(header.replace(/\r\n /g, ' '), to.map(address => `<${address}>`).join(', '));
  assert.ok(message.split('\r\n').every(line => Buffer.byteLength(line) <= 998));
  const result = await Integrations.perform({ type: 'email', credential: 'mail', to: `${'a'.repeat(250)}@example.com`, subject: '', message: '' },
    () => ({ type: 'email', values: {} }));
  assert.match(result.error, /email addresses/);
  assert.throws(() => Integrations.checkCredential('email', { host: 'mail.example.com', port: '25', from: `${'a'.repeat(250)}@example.com` }), /sender address/);
});

// Performs the outside work of action steps on the automation server: HTTP
// requests, Slack messages and email, plus the optional AI assistant. Uses only
// Node's standard library. Addresses in private networks are refused unless
// `allowPrivate` is set, so a workflow cannot reach internal services by default.
const crypto = require('node:crypto');
const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const Schema = require('./schema');

const TIMEOUT = 30000;
const AI_TIMEOUT = 90000;
const MAX_RESPONSE = 1000000;
const MAX_OUTPUT = 100000;

const blocked = new net.BlockList();
for (const [address, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]]) blocked.addSubnet(address, prefix, 'ipv4');
// Teredo, documentation and 6to4 ranges, which can stand for other addresses.
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16]]) blocked.addSubnet(address, prefix, 'ipv6');
const globalV6 = new net.BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const privateAddresses = new net.BlockList();
for (const [address, prefix] of [['10.0.0.0', 8], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16]]) privateAddresses.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [['::1', 128], ['fc00::', 7], ['fe80::', 10]]) privateAddresses.addSubnet(address, prefix, 'ipv6');

function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return !blocked.check(address, 'ipv4');
  // Mapped, local and private IPv6 addresses are outside 2000::/3.
  return family === 6 && globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}
const PRIVATE = 'The address is in a private network, which this server does not allow';
const HTTPS_REQUIRED = 'Credentials require HTTPS unless the destination is private or local';
const isPrivateAddress = address => {
  const family = net.isIP(address);
  return family !== 0 && privateAddresses.check(address, family === 4 ? 'ipv4' : 'ipv6');
};
// Checks the addresses a name resolves to at the time of connecting, so a name
// cannot pass a check and then point somewhere else.
const lookupFor = (allowPrivate, privateOnly = false) => (hostname, options, callback) => dns.lookup(hostname, options, (error, result, family) => {
  if (error) return callback(error);
  const addresses = Array.isArray(result) ? result.map(item => item.address) : [result];
  if (privateOnly && (!addresses.length || !addresses.every(isPrivateAddress))) return callback(Object.assign(new Error(HTTPS_REQUIRED), { blocked: true }));
  if (!allowPrivate && !addresses.every(isPublicAddress)) return callback(Object.assign(new Error(PRIVATE), { blocked: true }));
  return callback(null, result, family);
});
function checkHost(hostname, allowPrivate) {
  const host = hostname.replace(/^\[|\]$/g, '');
  if (!allowPrivate && net.isIP(host) && !isPublicAddress(host)) throw Object.assign(new Error(PRIVATE), { blocked: true });
  return host;
}

// Sends one request without following redirects. Resolves to { status, body }.
function send(address, { method = 'GET', headers = {}, body = '', allowPrivate = false, timeout = TIMEOUT, credentialed = false } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(address);
    checkHost(url.hostname, allowPrivate);
    const privateOnly = credentialed && url.protocol === 'http:';
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (credentialed && url.protocol !== 'https:' && (!privateOnly || !allowPrivate || (net.isIP(host) && !isPrivateAddress(host)))) throw Object.assign(new Error(HTTPS_REQUIRED), { blocked: true });
    const payload = Buffer.from(body);
    const client = url.protocol === 'https:' ? https : http;
    const request = client.request(url, {
      method, agent: false, lookup: lookupFor(allowPrivate, privateOnly),
      headers: { 'User-Agent': 'Open-Workflows', Accept: '*/*', ...headers, ...(payload.length || !['GET', 'DELETE'].includes(method) ? { 'Content-Length': payload.length } : {}) },
    }, response => {
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_RESPONSE) request.destroy(Object.assign(new Error('The response is too large'), { blocked: true }));
        else chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => { clearTimeout(timer); resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }); });
    });
    const stop = error => { clearTimeout(timer); reject(error); request.destroy(); };
    const timer = setTimeout(() => stop(new Error(`No complete answer within ${timeout / 1000} seconds`)), timeout);
    request.on('error', stop);
    // Without this, a server that switches protocols would never end the request.
    request.on('upgrade', (response, socket) => { socket.destroy(); stop(Object.assign(new Error('The server tried to switch to another protocol'), { blocked: true })); });
    request.on('close', () => stop(new Error('The connection was closed before the answer was complete')));
    request.end(payload);
  });
}
const failed = (error, retry) => ({ ok: false, error, retry });
const reason = error => error.message || error.code || 'The connection failed';
const temporary = status => status === 408 || status === 429 || status >= 500;

async function sendHttp(effect, credential, options) {
  const headers = effect.body ? { 'Content-Type': effect.json ? 'application/json' : 'text/plain; charset=utf-8' } : {};
  if (credential) {
    if (new URL(effect.url).origin !== credential.origin) return failed(`The credential can only be used for ${credential.origin}`, false);
    headers[credential.header] = credential.value;
  }
  const { status, body } = await send(effect.url, { ...options, method: effect.method, headers, body: effect.body, credentialed: !!credential });
  if (status >= 200 && status < 300) return { ok: true, output: body.slice(0, MAX_OUTPUT), fields: { status_code: status } };
  const detail = body.trim().replace(/\s+/g, ' ').slice(0, 200);
  return failed(`The server answered ${status}${status >= 300 && status < 400 ? ' (redirects are not followed)' : detail ? `: ${detail}` : ''}`, temporary(status));
}

async function sendSlack(effect, credential, options) {
  const { status, body } = await send(credential.url, { ...options, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: effect.message.slice(0, 40000) }), credentialed: true });
  return status >= 200 && status < 300 ? { ok: true, output: 'Message posted' } : failed(`Slack answered ${status}: ${body.trim().slice(0, 100)}`, temporary(status));
}

const ADDRESS = /^[^\s@<>,;:"()[\]\\]+@[^\s@<>,;:"()[\]\\]+$/;
const validAddress = value => ADDRESS.test(value) && Buffer.byteLength(value) <= 254;
function encodeWord(value) {
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  const parts = [];
  let part = '';
  let bytes = 0;
  for (const char of value) {
    const size = Buffer.byteLength(char);
    if (bytes + size > 42) { parts.push(part); part = ''; bytes = 0; }
    part += char;
    bytes += size;
  }
  if (part) parts.push(part);
  return parts.map(text => `=?UTF-8?B?${Buffer.from(text).toString('base64')}?=`).join('\r\n ');
}

function buildMessage({ from, to, subject, message }, { id = crypto.randomUUID(), date = new Date() } = {}) {
  return [
    `From: <${from}>`, `To: ${to.map(address => `<${address}>`).join(',\r\n ')}`, `Subject: ${encodeWord(subject.slice(0, 200).replace(/[\uD800-\uDBFF]$/, ''))}`,
    `Date: ${date.toUTCString().replace('GMT', '+0000')}`, `Message-ID: <${id}@${from.split('@')[1]}>`,
    'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '',
    ...(Buffer.from(message).toString('base64').match(/.{1,76}/g) || ['']),
  ].join('\r\n');
}

// Reads SMTP replies, which can have several lines (“250-…” then “250 …”).
function smtpConnection(socket) {
  let buffer = '';
  let received = 0;
  let lines = [];
  const replies = [];
  const waiting = [];
  let ended = null;
  const settle = () => {
    while (waiting.length && (replies.length || ended)) {
      const { resolve, reject } = waiting.shift();
      if (replies.length) resolve(replies.shift()); else reject(ended);
    }
  };
  const onData = chunk => {
    received += chunk.length;
    if (received > 100000) { socket.destroy(new Error('The mail server sent too much')); return; }
    buffer += chunk.toString('utf8');
    let at;
    while ((at = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, at).trimEnd();
      buffer = buffer.slice(at + 1);
      lines.push(line);
      if (/^\d{3}(?: |$)/.test(line)) { replies.push({ code: Number(line.slice(0, 3)), lines }); lines = []; }
    }
    settle();
  };
  const onEnd = error => { ended = ended || (error instanceof Error ? error : new Error('The mail server closed the connection')); settle(); };
  socket.on('data', onData).on('error', onEnd).on('close', onEnd);
  return {
    // Anything sent before encryption starts must not be read as if it was protected.
    detach() { socket.off('data', onData).off('error', onEnd).off('close', onEnd); if (buffer || replies.length) throw new Error('The mail server sent unexpected data before encryption'); },
    async command(line, expected) {
      if (line !== null) socket.write(`${line}\r\n`);
      const reply = await new Promise((resolve, reject) => { waiting.push({ resolve, reject }); settle(); });
      if (Math.floor(reply.code / 100) !== expected) throw Object.assign(new Error(`The mail server answered: ${reply.lines.at(-1).slice(0, 200)}`), { permanent: reply.code >= 500 });
      return reply;
    },
  };
}
const connected = (socket, event) => new Promise((resolve, reject) => { socket.once(event, resolve); socket.once('error', reject); socket.once('close', () => reject(new Error('The mail server closed the connection'))); });

async function sendEmail(effect, credential, { allowPrivate = false, timeout = TIMEOUT, ca } = {}) {
  const to = effect.to.split(',').map(address => address.trim()).filter(Boolean);
  if (!to.length || to.length > 50 || !to.every(validAddress)) return failed('The To field needs one or more email addresses, separated by commas', false);
  if (!validAddress(credential.from)) return failed('The sender address is not valid', false);
  const { host, port, security } = credential;
  checkHost(host, allowPrivate);
  let socket = net.connect({ host, port: Number(port), lookup: lookupFor(allowPrivate) });
  let current = socket;
  const timer = setTimeout(() => { current.destroy(new Error(`The mail server did not finish within ${timeout / 1000} seconds`)); }, timeout);
  const secure = async () => { socket = tls.connect({ socket, host, servername: net.isIP(host) ? '' : host, ca }); current = socket; await connected(socket, 'secureConnect'); };
  let handedOver = false;
  try {
    await connected(socket, 'connect');
    if (security === 'tls') await secure();
    let smtp = smtpConnection(socket);
    await smtp.command(null, 2);
    await smtp.command('EHLO open-workflows', 2);
    if (security === 'starttls') {
      await smtp.command('STARTTLS', 2);
      smtp.detach();
      await secure();
      smtp = smtpConnection(socket);
      await smtp.command('EHLO open-workflows', 2);
    }
    if (credential.user) await smtp.command(`AUTH PLAIN ${Buffer.from(`\0${credential.user}\0${credential.password}`).toString('base64')}`, 2);
    await smtp.command(`MAIL FROM:<${credential.from}>`, 2);
    for (const address of to) await smtp.command(`RCPT TO:<${address}>`, 2);
    await smtp.command('DATA', 3);
    handedOver = true;
    // Base64 lines never start with a dot, so nothing needs to be escaped.
    await smtp.command(`${buildMessage({ from: credential.from, to, subject: effect.subject, message: effect.message })}\r\n.`, 2);
    socket.write('QUIT\r\n');
    return { ok: true, output: `Email sent to ${to.join(', ')}` };
  } catch (error) {
    // Once the message is handed over it may have been sent, so trying again
    // could send it twice.
    return failed(reason(error), !handedOver && !error.permanent && !error.blocked);
  } finally {
    clearTimeout(timer);
    socket.on('error', () => {});
    socket.end();
    setTimeout(() => socket.destroy(), 1000).unref();
  }
}

// Checks a credential before it is saved. Returns the values to keep.
const CREDENTIAL_TYPES = ['http', 'slack', 'email', 'ai'];
function checkCredential(type, values, { allowPrivate = false } = {}) {
  const read = (key, label, optional, trim = true) => {
    const value = values?.[key];
    if (value === undefined || value === '') { if (optional) return ''; throw new Error(`Enter ${label}`); }
    if (typeof value !== 'string' || value.length > 4000 || /[\r\n\0]/.test(value)) throw new Error(`${label} is not valid`);
    return trim ? value.trim() : value;
  };
  const address = (key, label) => {
    const value = read(key, label);
    let url;
    try { url = new URL(value); } catch { throw new Error(`${label} is not a web address`); }
    if (url.username || url.password) throw new Error(`${label} cannot contain a user name or password`);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && allowPrivate)) throw new Error(`${label} must start with https://`);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (url.protocol === 'http:' && net.isIP(host) && !isPrivateAddress(host)) throw new Error(HTTPS_REQUIRED);
    return url;
  };
  if (type === 'http') {
    const header = read('header', 'the header name', true) || 'Authorization';
    if (!/^[A-Za-z0-9-]+$/.test(header) || /^(host|content-length|transfer-encoding|connection|upgrade|expect|te|trailer)$/i.test(header)) throw new Error('The header name is not valid');
    const value = read('value', 'the header value');
    if (!/^[\x20-\x7e]+$/.test(value)) throw new Error('The header value is not valid');
    return { origin: address('origin', 'the server address').origin, header, value };
  }
  if (type === 'slack') return { url: address('url', 'the Slack webhook address').href };
  if (type === 'ai') return { url: address('url', 'the address of the chat completions API').href, model: read('model', 'the model name'), key: read('key', 'the API key') };
  if (type === 'email') {
    const result = { host: read('host', 'the mail server'), port: read('port', 'the port'), security: read('security', 'the encryption', true) || 'tls', user: read('user', 'the user name', true), password: read('password', 'the password', true, false), from: read('from', 'the sender address') };
    if (!/^[\w.:-]+$/.test(result.host)) throw new Error('The mail server is not valid');
    if (!/^\d+$/.test(result.port) || Number(result.port) < 1 || Number(result.port) > 65535) throw new Error('The port is not valid');
    if (!['tls', 'starttls', 'none'].includes(result.security)) throw new Error('The encryption is not valid');
    if (result.security === 'none' && result.user) throw new Error('A user name and password can only be used with encryption');
    if (!validAddress(result.from)) throw new Error('The sender address is not valid');
    return result;
  }
  throw new Error('The credential type is not known');
}

// Performs an effect requested by the runner. `credentialOf(name)` returns
// { type, values } or throws. Never throws: problems become a failed result.
async function perform(effect, credentialOf, options = {}) {
  try {
    let credential = null;
    if (effect.credential || effect.type !== 'http') {
      const found = credentialOf(effect.credential);
      if (found.type !== effect.type) return failed(`“${effect.credential}” is not a credential for this kind of action`, false);
      credential = found.values;
    }
    return await { http: sendHttp, slack: sendSlack, email: sendEmail }[effect.type](effect, credential, options);
  } catch (error) {
    return failed(reason(error), !error.blocked && !error.permanent && !(error instanceof TypeError));
  }
}

// Asks an OpenAI-compatible model to change a workflow. Returns { workflow } or
// { question } when the instruction is unclear. The answer is checked like an
// imported file; nothing is applied here.
async function assist({ prompt, workflow }, credential, options = {}) {
  const describe = type => Schema.settingsOf(type).map(field => `${field.key}${field.options ? ` (${field.options.map(([value, label]) => `"${value}" = ${label}`).join('; ')})` : ''}`).join(', ');
  const instructions = [
    'You edit workflows. Answer with one JSON object and nothing else.',
    'To change the workflow answer {"name": string, "steps": [ ... ]} with every step, including the unchanged ones.',
    'If the instruction is unclear, could mean several steps, or is not about the workflow, answer {"question": string} and change nothing.',
    'Every step has the text settings type, name, description and config, plus the settings of its type. Leave out empty settings. The first step must be a trigger.',
    'Types and settings:', ...Schema.TYPES.map(type => `- ${type}: ${describe(type)}`),
    'config is: the sample input of a trigger, the items of a loop, the JavaScript of a code step, the message of an approval, the name of the workflow to call, otherwise the main text.',
    'A condition with otherwise "branch" and a loop must be closed by a merge step. An else step can come between a branching condition and its merge. Steps after an error step run when a step fails.',
    'References: {{feedback}}, {{output}}, {{item}}, {{index}}, {{error.message}}, {{step_name}}, {{step_name.field}}.',
  ].join('\n');
  const { steps } = Schema.exportWorkflow(workflow);
  const { status, body } = await send(credential.url, {
    ...options, timeout: options.timeout || AI_TIMEOUT, method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: ['Bearer', credential.key].join(' ') },
    body: JSON.stringify({ model: credential.model, messages: [{ role: 'system', content: instructions }, { role: 'user', content: `Workflow:\n${JSON.stringify({ name: workflow.name, steps })}\n\nInstruction:\n${prompt}` }] }), credentialed: true,
  });
  if (status < 200 || status >= 300) throw new Error(`The AI service answered ${status}`);
  let answer;
  try { answer = JSON.parse(JSON.parse(body).choices[0].message.content.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')); } catch { throw new Error('The AI service did not return a workflow'); }
  if (typeof answer?.question === 'string') return { question: answer.question.slice(0, 500) };
  let imported;
  try { imported = Schema.importWorkflow({ format: 'open-workflows', version: 1, name: answer?.name ?? workflow.name, steps: answer?.steps }); } catch (error) { throw new Error(`The AI service returned a workflow that cannot be used: ${error.message}`); }
  const [problem] = Schema.problems(imported.steps);
  if (problem) throw new Error(`The AI service returned a workflow that cannot be used: step ${problem.index + 1}: ${problem.message}`);
  return { workflow: Schema.exportWorkflow(imported) };
}

module.exports = { CREDENTIAL_TYPES, isPublicAddress, send, perform, buildMessage, checkCredential, assist };

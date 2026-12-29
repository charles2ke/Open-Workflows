const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const zlib = require('node:zlib');
const { createServer, acceptedEncodings, matchesETag, embedFrameAncestors } = require('../server');

const root = path.join(__dirname, '..');

function request(port, options = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, agent: false, ...options }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

async function withServer(run) {
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await run(server.address().port, server);
  } finally {
    await server.shutdown(1000);
  }
}

const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer().listen(0, () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  }).on('error', reject);
});

test('serves each page file with its content type and security headers', () => withServer(async port => {
  for (const [pathname, file, type] of [['/', 'index.html', 'text/html'], ['/styles.css', 'styles.css', 'text/css'], ['/app.js', 'app.js', 'text/javascript'], ['/panels.js', 'panels.js', 'text/javascript'], ['/cron.js', 'cron.js', 'text/javascript'], ['/sandbox.js', 'sandbox.js', 'text/javascript'], ['/schema.js', 'schema.js', 'text/javascript'], ['/history.js', 'history.js', 'text/javascript'], ['/templates.js', 'templates.js', 'text/javascript'], ['/versions.js', 'versions.js', 'text/javascript'], ['/memory.js', 'memory.js', 'text/javascript'], ['/runner.js', 'runner.js', 'text/javascript'], ['/nl2flow.js', 'nl2flow.js', 'text/javascript']]) {
    const response = await request(port, { path: pathname });
    assert.equal(response.status, 200);
    assert.match(response.headers['content-type'], new RegExp(`^${type}`));
    assert.deepEqual(response.body, fs.readFileSync(path.join(root, file)));
    assert.equal(response.headers['x-content-type-options'], 'nosniff');
    assert.equal(response.headers['x-frame-options'], 'DENY');
    assert.ok(response.headers['content-security-policy']);
    assert.equal(response.headers['cache-control'], 'no-cache');
    assert.ok(response.headers.etag);
  }
}));

test('allows the inline theme script in index.html through the CSP', () => withServer(async port => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const script = html.match(/<script\b(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script\s*>/i)[1];
  const digest = crypto.createHash('sha256').update(script).digest('base64');
  const response = await request(port, { path: '/' });
  assert.ok(response.headers['content-security-policy'].includes(`'sha256-${digest}'`));
}));

test('loads web fonts in parallel with styles.css instead of through a blocking @import', () => {
  const css = fs.readFileSync(path.join(root, 'styles.css'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.doesNotMatch(css, /@import/);
  assert.match(html, /<link rel="preconnect" href="https:\/\/fonts\.gstatic\.com" crossorigin>/);
  const fonts = html.indexOf('href="https://fonts.googleapis.com/css2?');
  assert.ok(fonts > 0 && fonts < html.indexOf('href="styles.css"'));
});

test('allows the designer to be framed only through /?embed', () => withServer(async port => {
  const embed = await request(port, { path: '/?embed' });
  assert.equal(embed.status, 200);
  assert.deepEqual(embed.body, fs.readFileSync(path.join(root, 'index.html')));
  assert.match(embed.headers['content-security-policy'], /frame-ancestors \*$/);
  assert.equal(embed.headers['x-frame-options'], undefined);
  const revalidated = await request(port, { path: '/?embed=1&theme=light', headers: { 'If-None-Match': embed.headers.etag } });
  assert.equal(revalidated.status, 304);
  assert.equal(revalidated.headers['x-frame-options'], undefined);

  for (const pathname of ['/', '/?theme=light', '/app.js?embed', '/missing?embed']) {
    const response = await request(port, { path: pathname });
    assert.match(response.headers['content-security-policy'], /frame-ancestors 'none'$/, pathname);
    assert.equal(response.headers['x-frame-options'], 'DENY', pathname);
  }
}));

test('limits which sites can embed the designer with EMBED_FRAME_ANCESTORS', async () => {
  assert.equal(embedFrameAncestors(undefined), '*');
  assert.equal(embedFrameAncestors('  '), '*');
  assert.equal(embedFrameAncestors("'self'  https://example.com"), "'self' https://example.com");
  const error = console.error;
  console.error = () => {};
  try {
    assert.equal(embedFrameAncestors('https://example.com; script-src *'), "'none'");
    assert.equal(embedFrameAncestors('https://a.example,https://b.example'), "'none'");
  } finally {
    console.error = error;
  }
  assert.equal(embedFrameAncestors("'none'"), "'none'");

  const previous = process.env.EMBED_FRAME_ANCESTORS;
  process.env.EMBED_FRAME_ANCESTORS = 'https://example.com';
  try {
    await withServer(async port => {
      const response = await request(port, { path: '/?embed' });
      assert.match(response.headers['content-security-policy'], /frame-ancestors https:\/\/example\.com$/);
    });
  } finally {
    if (previous === undefined) delete process.env.EMBED_FRAME_ANCESTORS;
    else process.env.EMBED_FRAME_ANCESTORS = previous;
  }
});

test('compresses responses when the client accepts it', () => withServer(async port => {
  const original = fs.readFileSync(path.join(root, 'app.js'));
  const br = await request(port, { path: '/app.js', headers: { 'Accept-Encoding': 'gzip, deflate, br' } });
  assert.equal(br.headers['content-encoding'], 'br');
  assert.equal(br.headers.vary, 'Accept-Encoding');
  assert.deepEqual(zlib.brotliDecompressSync(br.body), original);

  const gzip = await request(port, { path: '/app.js', headers: { 'Accept-Encoding': 'gzip, br;q=0' } });
  assert.equal(gzip.headers['content-encoding'], 'gzip');
  assert.deepEqual(zlib.gunzipSync(gzip.body), original);

  const identity = await request(port, { path: '/app.js', headers: { 'Accept-Encoding': 'identity' } });
  assert.equal(identity.headers['content-encoding'], undefined);
  assert.deepEqual(identity.body, original);
}));

test('respects explicit encoding exclusions and rejects unacceptable representations', () => withServer(async port => {
  const excluded = await request(port, { path: '/app.js', headers: { 'Accept-Encoding': 'gzip, br;q=0, *;q=0.5' } });
  assert.equal(excluded.status, 200);
  assert.equal(excluded.headers['content-encoding'], 'gzip');

  const unacceptable = await request(port, { path: '/app.js', headers: { 'Accept-Encoding': 'br;q=0, gzip;q=0, identity;q=0' } });
  assert.equal(unacceptable.status, 406);
  assert.equal(unacceptable.headers.vary, 'Accept-Encoding');
}));

test('returns 304 when the ETag matches', () => withServer(async port => {
  const first = await request(port, { path: '/styles.css' });
  const second = await request(port, { path: '/styles.css', headers: { 'If-None-Match': first.headers.etag } });
  assert.equal(second.status, 304);
  assert.equal(second.body.length, 0);
  const changed = await request(port, { path: '/styles.css', headers: { 'If-None-Match': '"other"' } });
  assert.equal(changed.status, 200);
}));

test('answers HEAD without a body and rejects other methods', () => withServer(async port => {
  const head = await request(port, { path: '/', method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.ok(Number(head.headers['content-length']) > 0);
  assert.equal(head.body.length, 0);
  const post = await request(port, { path: '/', method: 'POST' });
  assert.equal(post.status, 405);
  assert.equal(post.headers.allow, 'GET, HEAD');
}));

test('returns 404 for unknown paths and does not serve other files', () => withServer(async port => {
  for (const pathname of ['/missing', '/server.js', '/automation.js', '/integrations.js', '/api/status', '/package.json', '/../server.js', '/%2e%2e/server.js']) {
    assert.equal((await request(port, { path: pathname })).status, 404, pathname);
  }
}));

test('reports health and readiness, and readiness fails while shutting down', () => withServer(async (port, server) => {
  const health = await request(port, { path: '/healthz' });
  assert.equal(health.status, 200);
  assert.deepEqual(JSON.parse(health.body), { status: 'ok' });
  assert.equal((await request(port, { path: '/readyz' })).status, 200);
  // Start a request, begin shutting down while it is in flight, then finish it.
  const socket = net.connect(port, '127.0.0.1');
  await new Promise(resolve => socket.once('connect', resolve));
  socket.write('GET /readyz HTTP/1.1\r\nHost: localhost\r\n');
  await new Promise(resolve => setTimeout(resolve, 50));
  const shutdown = server.shutdown(1000);
  let raw = '';
  socket.on('data', chunk => { raw += chunk; });
  const closed = new Promise(resolve => socket.on('close', resolve));
  socket.write('\r\n');
  await closed;
  assert.match(raw, /^HTTP\/1\.1 503/);
  assert.match(raw, /connection: close/i);
  assert.match(raw, /"shutting down"/);
  await shutdown;
}));

test('exposes Prometheus metrics with request counts by status code', () => withServer(async port => {
  await request(port, { path: '/' });
  await request(port, { path: '/' });
  await request(port, { path: '/missing' });
  const response = await request(port, { path: '/metrics' });
  assert.equal(response.status, 200);
  assert.match(response.headers['content-type'], /^text\/plain; version=0\.0\.4/);
  assert.equal(response.headers['cache-control'], 'no-store');
  const body = response.body.toString();
  assert.match(body, /^# TYPE open_workflows_http_requests_total counter$/m);
  assert.match(body, /^open_workflows_http_requests_total\{code="200"\} 2$/m);
  assert.match(body, /^open_workflows_http_requests_total\{code="404"\} 1$/m);
  assert.match(body, /^open_workflows_http_requests_in_flight 1$/m);
  assert.match(body, /^open_workflows_ready 1$/m);
  assert.match(body, /^open_workflows_uptime_seconds \d+(\.\d+)?$/m);
  assert.match(body, /^open_workflows_resident_memory_bytes [1-9]\d*$/m);
}));

test('parses Accept-Encoding and If-None-Match headers', () => {
  assert.deepEqual([...acceptedEncodings('gzip;q=0.5, br;q=0, *')], [['gzip', 0.5], ['br', 0], ['*', 1]]);
  assert.deepEqual([...acceptedEncodings(undefined)], []);
  assert.equal(matchesETag('W/"abc", "def"', '"abc"'), true);
  assert.equal(matchesETag('*', '"abc"'), true);
  assert.equal(matchesETag('"xyz"', '"abc"'), false);
});

test('shuts down cleanly on SIGTERM, including with multiple workers', async () => {
  for (const workers of ['1', '2']) {
    const port = await freePort();
    const child = spawn(process.execPath, [path.join(root, 'server.js')], { env: { ...process.env, PORT: String(port), WEB_CONCURRENCY: workers } });
    let output = '';
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`Server did not start: ${output}`));
      }, 5000);
      child.stdout.on('data', data => {
        output += data;
        if (output.includes('running')) { clearTimeout(timer); resolve(); }
      });
      child.on('exit', code => { clearTimeout(timer); reject(new Error(`Server exited with code ${code}: ${output}`)); });
    });
    assert.equal((await request(port, { path: '/healthz' })).status, 200);
    child.removeAllListeners('exit');
    const code = await new Promise(resolve => {
      child.on('exit', resolve);
      child.kill('SIGTERM');
    });
    assert.equal(code, 0, `WEB_CONCURRENCY=${workers}`);
  }
});

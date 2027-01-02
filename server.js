const http = require('node:http');
const cluster = require('node:cluster');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const Automation = require('./automation');

const files = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/cron.js': ['cron.js', 'text/javascript; charset=utf-8'],
  '/sandbox.js': ['sandbox.js', 'text/javascript; charset=utf-8'],
  '/schema.js': ['schema.js', 'text/javascript; charset=utf-8'],
  '/history.js': ['history.js', 'text/javascript; charset=utf-8'],
  '/templates.js': ['templates.js', 'text/javascript; charset=utf-8'],
  '/panels.js': ['panels.js', 'text/javascript; charset=utf-8'],
  '/versions.js': ['versions.js', 'text/javascript; charset=utf-8'],
  '/memory.js': ['memory.js', 'text/javascript; charset=utf-8'],
  '/runner.js': ['runner.js', 'text/javascript; charset=utf-8'],
  '/nl2flow.js': ['nl2flow.js', 'text/javascript; charset=utf-8'],
};

const numberFromEnv = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};

const hash = (content, encoding) => crypto.createHash('sha256').update(content).digest(encoding);

function inlineScriptHashes(html) {
  return [...html.matchAll(/<script\b(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script\s*>/gi)].map(match => `'sha256-${hash(match[1], 'base64')}'`);
}

// Sources allowed to embed the designer (`/?embed`) in a frame. A value that
// could add or end CSP directives is ignored and framing is denied.
function embedFrameAncestors(value = process.env.EMBED_FRAME_ANCESTORS) {
  const sources = String(value ?? '').trim();
  if (!sources) return '*';
  if (/[;,]/.test(sources)) {
    console.error('Ignoring EMBED_FRAME_ANCESTORS because it contains ";" or ","; embedding is disabled');
    return "'none'";
  }
  return sources.split(/\s+/).join(' ');
}

function securityHeaders(scriptHashes, frameAncestors) {
  const csp = [
    "default-src 'none'",
    `script-src 'self' ${scriptHashes.join(' ')}`.trim(),
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    'font-src https://fonts.gstatic.com',
    "img-src 'self' data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    `frame-ancestors ${frameAncestors || "'none'"}`,
  ].join('; ');
  return {
    'Content-Security-Policy': csp,
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    ...(frameAncestors ? {} : { 'X-Frame-Options': 'DENY' }),
  };
}

// Reads every asset once and prepares identity, gzip and brotli versions so
// requests are served from memory without disk access or per-request compression.
function loadAssets(root = __dirname) {
  const assets = new Map();
  let scriptHashes = [];
  for (const [pathname, [file, type]] of Object.entries(files)) {
    const content = fs.readFileSync(path.join(root, file));
    if (file === 'index.html') scriptHashes = inlineScriptHashes(content.toString('utf8'));
    const tag = hash(content, 'base64url').slice(0, 27);
    assets.set(pathname, {
      type,
      variants: {
        br: { body: zlib.brotliCompressSync(content, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: content.length } }), etag: `"${tag}-br"` },
        gzip: { body: zlib.gzipSync(content, { level: 9 }), etag: `"${tag}-gz"` },
        identity: { body: content, etag: `"${tag}"` },
      },
    });
  }
  return { assets, headers: securityHeaders(scriptHashes), embedHeaders: securityHeaders(scriptHashes, embedFrameAncestors()) };
}

function acceptedEncodings(header = '') {
  const accepted = new Map();
  for (const part of String(header).toLowerCase().split(',')) {
    const [name, ...params] = part.trim().split(';');
    const q = params.map(param => param.trim()).find(param => param.startsWith('q='));
    const quality = q ? Number(q.slice(2)) : 1;
    if (name && Number.isFinite(quality) && quality >= 0 && quality <= 1) accepted.set(name.trim(), quality);
  }
  return accepted;
}

function chooseVariant(asset, acceptEncoding) {
  if (acceptEncoding === undefined) return ['identity', asset.variants.identity];
  const accepted = acceptedEncodings(acceptEncoding);
  const wildcard = accepted.get('*');
  const quality = encoding => {
    if (accepted.has(encoding)) return accepted.get(encoding);
    if (encoding === 'identity') return wildcard === 0 ? 0 : 1;
    return wildcard ?? 0;
  };
  const candidates = ['br', 'gzip', 'identity']
    .map(encoding => [encoding, asset.variants[encoding], quality(encoding)])
    .filter(([encoding, variant, q]) => q > 0 && (encoding === 'identity' || variant.body.length < asset.variants.identity.body.length))
    .sort((a, b) => b[2] - a[2]);
  if (candidates.length) {
    const [encoding, variant] = candidates[0];
    return [encoding, variant];
  }
  return null;
}

function matchesETag(header, etag) {
  if (!header) return false;
  return String(header).split(',').some(value => {
    const candidate = value.trim().replace(/^W\//, '');
    return candidate === '*' || candidate === etag;
  });
}

function createServer(options = {}) {
  const { assets, headers, embedHeaders } = loadAssets(options.root);
  const { automation = null } = options;
  let shuttingDown = false;
  const startedAt = Date.now();
  const statusCounts = new Map();
  let inFlight = 0;

  // Prometheus text format. Counters are per process; with WEB_CONCURRENCY > 1
  // each scrape is answered by whichever worker receives it.
  const metrics = () => {
    const lines = [
      '# HELP open_workflows_http_requests_total HTTP requests completed by this process, by status code.',
      '# TYPE open_workflows_http_requests_total counter',
      ...[...statusCounts].sort(([a], [b]) => a - b).map(([code, count]) => `open_workflows_http_requests_total{code="${code}"} ${count}`),
      '# HELP open_workflows_http_requests_in_flight HTTP requests currently being handled by this process.',
      '# TYPE open_workflows_http_requests_in_flight gauge',
      `open_workflows_http_requests_in_flight ${inFlight}`,
      '# HELP open_workflows_ready Whether this process is accepting traffic (1) or shutting down (0).',
      '# TYPE open_workflows_ready gauge',
      `open_workflows_ready ${shuttingDown ? 0 : 1}`,
      '# HELP open_workflows_uptime_seconds Seconds since this process started serving.',
      '# TYPE open_workflows_uptime_seconds gauge',
      `open_workflows_uptime_seconds ${(Date.now() - startedAt) / 1000}`,
      '# HELP open_workflows_resident_memory_bytes Resident memory of this process.',
      '# TYPE open_workflows_resident_memory_bytes gauge',
      `open_workflows_resident_memory_bytes ${process.memoryUsage.rss()}`,
    ];
    return `${lines.join('\n')}\n`;
  };

  const send = (request, response, status, body, extraHeaders = {}) => {
    const payload = Buffer.from(body);
    response.writeHead(status, {
      ...headers,
      'Cache-Control': 'no-store',
      'Content-Length': payload.length,
      'Content-Type': 'text/plain; charset=utf-8',
      ...(shuttingDown ? { Connection: 'close' } : {}),
      ...extraHeaders,
    });
    response.end(request.method === 'HEAD' ? undefined : payload);
  };

  const server = http.createServer((request, response) => {
    inFlight++;
    response.once('close', () => {
      inFlight--;
      if (response.writableFinished) {
        statusCounts.set(response.statusCode, (statusCounts.get(response.statusCode) || 0) + 1);
      }
    });
    try {
      let pathname;
      let embed;
      try {
        const url = new URL(request.url, 'http://localhost');
        pathname = url.pathname;
        embed = pathname === '/' && url.searchParams.has('embed');
      } catch {
        send(request, response, 400, 'Bad request');
        return;
      }

      if (automation?.handles(pathname)) {
        automation.handle(request, pathname, (status, value, extra) => {
          if (!response.headersSent && !response.destroyed) send(request, response, status, JSON.stringify(value), { 'Content-Type': 'application/json; charset=utf-8', ...extra });
        });
        return;
      }

      if (request.method !== 'GET' && request.method !== 'HEAD') {
        send(request, response, 405, 'Method not allowed', { Allow: 'GET, HEAD' });
        return;
      }

      if (pathname === '/healthz') {
        send(request, response, 200, JSON.stringify({ status: 'ok' }), { 'Content-Type': 'application/json' });
        return;
      }
      if (pathname === '/readyz') {
        const ready = !shuttingDown;
        send(request, response, ready ? 200 : 503, JSON.stringify({ status: ready ? 'ready' : 'shutting down' }), { 'Content-Type': 'application/json' });
        return;
      }
      if (pathname === '/metrics') {
        send(request, response, 200, metrics(), { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
        return;
      }

      const asset = assets.get(pathname);
      if (!asset) {
        send(request, response, 404, 'Not found');
        return;
      }

      const selected = chooseVariant(asset, request.headers['accept-encoding']);
      if (!selected) {
        send(request, response, 406, 'Not acceptable', { Vary: 'Accept-Encoding' });
        return;
      }
      const [encoding, variant] = selected;
      const assetHeaders = {
        ...(embed ? embedHeaders : headers),
        'Cache-Control': 'no-cache',
        ETag: variant.etag,
        Vary: 'Accept-Encoding',
        ...(shuttingDown ? { Connection: 'close' } : {}),
      };
      if (matchesETag(request.headers['if-none-match'], variant.etag)) {
        response.writeHead(304, assetHeaders);
        response.end();
        return;
      }
      response.writeHead(200, {
        ...assetHeaders,
        'Content-Length': variant.body.length,
        'Content-Type': asset.type,
        ...(encoding === 'identity' ? {} : { 'Content-Encoding': encoding }),
      });
      response.end(request.method === 'HEAD' ? undefined : variant.body);
    } catch (error) {
      console.error('Request failed:', error);
      if (!response.headersSent) send(request, response, 500, 'Internal server error');
      else response.destroy(error);
    }
  });

  server.headersTimeout = numberFromEnv('HEADERS_TIMEOUT_MS', 10000);
  server.requestTimeout = numberFromEnv('REQUEST_TIMEOUT_MS', 30000);
  server.keepAliveTimeout = numberFromEnv('KEEP_ALIVE_TIMEOUT_MS', 5000);

  // Stops accepting connections, reports not ready, lets in-flight requests
  // finish and closes idle keep-alive connections.
  server.shutdown = (timeoutMs = numberFromEnv('SHUTDOWN_TIMEOUT_MS', 10000)) => new Promise(resolve => {
    if (shuttingDown) {
      resolve();
      return;
    }
    shuttingDown = true;
    const timer = setTimeout(() => {
      server.closeAllConnections();
      resolve();
    }, timeoutMs);
    timer.unref();
    server.close(() => {
      clearTimeout(timer);
      resolve();
    });
    server.closeIdleConnections();
  });

  return server;
}

function startWorker(port, announce) {
  const automation = Automation.fromEnvironment(process.env, workerCount());
  const server = createServer({ automation });
  server.on('error', error => {
    console.error(`Server error: ${error.message}`);
    process.exit(1);
  });
  server.listen(port, () => {
    automation?.start();
    if (announce) console.log(`Open Workflows running on http://localhost:${port}${automation ? ' with automation' : ''}`);
  });
  const stop = async signal => {
    if (announce) console.log(`Received ${signal}, shutting down`);
    await Promise.all([server.shutdown(), automation?.stop()]);
    process.exit(0);
  };
  process.once('SIGTERM', () => stop('SIGTERM'));
  process.once('SIGINT', () => stop('SIGINT'));
  process.on('unhandledRejection', error => {
    console.error('Unhandled rejection:', error);
  });
  return server;
}

function workerCount() {
  const value = process.env.WEB_CONCURRENCY;
  if (value === 'auto') return os.availableParallelism();
  return Math.max(1, Math.floor(Number(value)) || 1);
}

function startPrimary(port, count) {
  let stopping = false;
  let announced = false;
  const fork = () => { if (!stopping) cluster.fork(); };
  const listening = new Set();
  cluster.on('listening', worker => {
    listening.add(worker.id);
    if (!announced) {
      announced = true;
      console.log(`Open Workflows running on http://localhost:${port} with ${count} workers`);
    }
  });
  cluster.on('exit', (worker, code, signal) => {
    if (stopping) {
      if (Object.keys(cluster.workers).length === 0) process.exit(0);
      return;
    }
    if (!listening.delete(worker.id)) {
      console.error(`Worker ${worker.process.pid} exited (${signal || code}) before it started listening`);
      process.exit(1);
    }
    console.error(`Worker ${worker.process.pid} exited (${signal || code}), starting a replacement`);
    setTimeout(fork, 1000);
  });
  const stop = signal => {
    if (stopping) return;
    stopping = true;
    console.log(`Received ${signal}, shutting down workers`);
    for (const worker of Object.values(cluster.workers)) worker.process.kill('SIGTERM');
    setTimeout(() => process.exit(0), numberFromEnv('SHUTDOWN_TIMEOUT_MS', 10000) + 1000).unref();
  };
  process.once('SIGTERM', () => stop('SIGTERM'));
  process.once('SIGINT', () => stop('SIGINT'));
  for (let i = 0; i < count; i++) fork();
}

if (require.main === module) {
  const port = process.env.PORT || 3000;
  const count = workerCount();
  if (process.env.AUTOMATION_TOKEN && count > 1) {
    console.error('Automation needs a single process: set WEB_CONCURRENCY to 1');
    process.exit(1);
  }
  if (count > 1 && cluster.isPrimary) startPrimary(port, count);
  else startWorker(port, !cluster.isWorker);
}

module.exports = { createServer, loadAssets, acceptedEncodings, matchesETag, embedFrameAncestors };

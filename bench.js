const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const requests = Number(process.env.BENCH_REQUESTS) || 500;
const concurrency = Number(process.env.BENCH_CONCURRENCY) || 10;
const paths = ['/', '/styles.css', '/app.js', '/panels.js', '/cron.js', '/sandbox.js', '/schema.js', '/history.js', '/templates.js', '/versions.js', '/memory.js', '/runner.js', '/nl2flow.js'];

const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer().listen(0, () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  }).on('error', reject);
});

function startServer(port) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'server.js')], { env: { ...process.env, PORT: String(port) } });
    const timer = setTimeout(() => { child.kill(); reject(new Error('Server did not start within 5 seconds')); }, 5000);
    child.stdout.on('data', data => { if (String(data).includes('running')) { clearTimeout(timer); resolve(child); } });
    child.on('exit', code => { clearTimeout(timer); reject(new Error(`Server exited with code ${code}`)); });
  });
}

function request(agent, port, pathname) {
  return new Promise(resolve => {
    const start = process.hrtime.bigint();
    const done = ok => resolve({ ok, ms: Number(process.hrtime.bigint() - start) / 1e6 });
    http.get({ host: '127.0.0.1', port, path: pathname, agent, timeout: 5000 }, response => {
      let bytes = 0;
      response.on('data', chunk => { bytes += chunk.length; });
      response.on('end', () => done(response.statusCode === 200 && bytes > 0));
      response.on('error', () => done(false));
    }).on('timeout', function () { this.destroy(); }).on('error', () => done(false));
  });
}

async function benchmark(port, pathname) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: concurrency });
  const results = [];
  let next = 0;
  const started = process.hrtime.bigint();
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < requests) {
      next++;
      results.push(await request(agent, port, pathname));
    }
  }));
  const seconds = Number(process.hrtime.bigint() - started) / 1e9;
  agent.destroy();
  const times = results.map(result => result.ms).sort((a, b) => a - b);
  const percentile = p => times[Math.min(times.length - 1, Math.ceil(p / 100 * times.length) - 1)];
  const ok = results.filter(result => result.ok).length;
  return {
    path: pathname,
    requests: results.length,
    ok,
    'success %': +(ok / results.length * 100).toFixed(2),
    'p50 ms': +percentile(50).toFixed(2),
    'p95 ms': +percentile(95).toFixed(2),
    'p99 ms': +percentile(99).toFixed(2),
    'max ms': +times[times.length - 1].toFixed(2),
    'req/s': Math.round(results.length / seconds),
  };
}

(async () => {
  const port = await freePort();
  const server = await startServer(port);
  try {
    console.log(`Benchmarking ${requests} requests per path with concurrency ${concurrency} (Node ${process.version})`);
    const rows = [];
    for (const pathname of paths) rows.push(await benchmark(port, pathname));
    console.table(rows);
    if (rows.some(row => row.ok !== row.requests)) process.exitCode = 1;
  } finally {
    server.removeAllListeners('exit');
    server.kill();
  }
})().catch(error => { console.error(error.message); process.exit(1); });

// Measures how quickly the studio responds with large workflows. Starts
// server.js on a free port, opens the page in headless Chromium with a saved
// workflow of 50, 100 and 150 steps (plus 100 runs and 30 versions) and times
// common actions from the moment they start until the next frame is drawn.
// Requires Playwright: npm install --no-save playwright && npx playwright install chromium
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const sizes = (process.env.BENCH_UI_STEPS || '50,100,150').split(',').map(Number).filter(n => Number.isInteger(n) && n >= 4);
const repeat = Math.max(1, Number(process.env.BENCH_UI_REPEAT) || 10);
const budget = Number(process.env.BENCH_UI_BUDGET_MS) || 0;
const throttle = Number(process.env.BENCH_UI_CPU_THROTTLE) || 1;

let chromium;
try {
  ({ chromium } = require('playwright'));
} catch {
  console.error('Playwright is not installed. Run: npm install --no-save playwright && npx playwright install chromium');
  process.exit(1);
}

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

// A saved workflow with `count` steps: a trigger followed by agents,
// conditions and actions, ending with an action, plus 100 runs and 30 versions.
function workflow(count) {
  const kinds = ['agent', 'condition', 'action'];
  const steps = Array.from({ length: count }, (_, index) => {
    const type = index === 0 ? 'trigger' : index === count - 1 ? 'action' : kinds[(index - 1) % kinds.length];
    return { id: `step-${index}`, type, name: `Step ${index + 1} ${type}`, description: `Description of step ${index + 1}. `.repeat(3), config: index === 0 ? 'The product is easy to use, but I would love faster reporting.' : `Settings for step ${index + 1}` };
  });
  const at = new Date(2026, 0, 1).toISOString();
  const versions = Array.from({ length: 30 }, (_, index) => ({
    id: `version-${30 - index}`, number: 30 - index, at, name: 'Large workflow', note: `Version ${30 - index}`,
    steps: steps.slice(0, count - (index % 5)).map((step, i) => (i === index % count ? { ...step, name: `${step.name} (old)` } : step)),
  }));
  const runs = Array.from({ length: 100 }, (_, index) => ({ id: `run-${index}`, name: 'Large workflow', at, status: 'Completed', steps: count, output: 'Team: Summary: The product is easy to use. (sentiment: positive)' }));
  return { name: 'Large workflow', steps, versions, runs, lastVersionNumber: 30, baseVersionId: 'version-30' };
}

// Runs in the page. Times `action` twice: until its script, style and layout
// work is done (`work`), and until the next frame has been drawn (`frame`),
// which is what a person notices and is rounded up to the display's frame rate.
const PAGE_HELPERS = () => {
  window.__time = async action => {
    const start = performance.now();
    const result = action();
    if (result?.then) await result;
    document.body.getBoundingClientRect();
    const work = performance.now() - start;
    await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
    return { work, frame: performance.now() - start };
  };
};

async function benchmarkSize(browser, origin, count) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.route(/fonts\.(googleapis|gstatic)\.com/, route => route.abort());
  const saved = JSON.stringify(workflow(count));
  await context.addInitScript(([key, value]) => {
    if (!sessionStorage.getItem('bench-seeded')) { localStorage.setItem(key, value); sessionStorage.setItem('bench-seeded', '1'); }
  }, ['open-workflows-v1', saved]);
  await context.addInitScript(PAGE_HELPERS);
  const page = await context.newPage();
  if (throttle > 1) await (await context.newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: throttle });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const failures = [];
  const check = (ok, message) => { if (!ok) failures.push(`${count} steps: ${message}`); };
  const samples = {};
  const record = (name, ms) => { (samples[name] ||= []).push(typeof ms === 'number' ? { work: ms, frame: ms } : ms); };
  // Playwright evaluates the expression itself, so the page's Content Security
  // Policy (which blocks eval) still applies only to the page's own scripts.
  const time = async (name, action, arg) => {
    await page.evaluate(value => { window.__benchArg = value; }, arg ?? null);
    record(name, await page.evaluate(`window.__time(() => (${action})(window.__benchArg))`));
  };
  const nodes = () => page.evaluate(() => document.querySelectorAll('#flow .flow-node').length);

  for (let i = 0; i < Math.min(repeat, 3); i++) {
    await page.goto(origin, { waitUntil: 'load' });
    record('Load page', await page.evaluate(() => performance.getEntriesByType('navigation')[0].loadEventEnd));
  }
  check(await nodes() === count, `expected ${count} steps on the canvas after loading, found ${await nodes()}`);

  for (let i = 0; i < repeat; i++) {
    await time('Select a step', index => document.querySelector(`[data-step="step-${index}"]`).click(), Math.floor((i + 1) * count / (repeat + 1)));
  }
  check(await page.evaluate(() => document.querySelectorAll('#flow .flow-node.selected').length) === 1, 'expected exactly one selected step');

  for (let i = 0; i < repeat; i++) {
    await time('Type in step name', character => {
      const input = document.querySelector('#step-name');
      input.value += character;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }, String.fromCharCode(97 + i % 26));
  }
  check(await page.evaluate(() => document.querySelector('#flow .flow-node.selected strong').textContent === document.querySelector('#step-name').value), 'canvas step name does not match the name field');

  for (let i = 0; i < repeat; i++) await time('Move a step', direction => document.querySelector(direction).click(), i % 2 ? '#move-up' : '#move-down');

  for (let i = 0; i < repeat; i++) {
    await page.evaluate(() => document.querySelector('#add-step').click());
    await time('Add a step', () => document.querySelector('[data-add="agent"]').click());
    check(await nodes() === count + 1, `expected ${count + 1} steps after adding one`);
    await time('Delete a step', () => document.querySelector('#delete-step').click());
    check(await nodes() === count, `expected ${count} steps after deleting one`);
  }

  for (let i = 0; i < repeat; i++) await time('Zoom', button => document.querySelector(button).click(), i % 2 ? '#zoom-in' : '#zoom-out');

  for (let i = 0; i < repeat; i++) {
    await time('Assistant: show the steps', () => {
      document.querySelector('#prompt').value = 'show the steps';
      document.querySelector('#prompt-form').requestSubmit();
    });
  }
  check(await page.evaluate(() => !document.querySelector('#assistant-reply').classList.contains('error')), 'the assistant could not show the steps');

  for (let i = 0; i < repeat; i++) {
    await time('Open version history', () => document.querySelector('#versions-button').click());
    check(await page.evaluate(() => document.querySelectorAll('.version-row').length) === 30, 'expected 30 versions in version history');
    await page.evaluate(() => document.querySelector('#modal').close());
  }

  for (let i = 0; i < repeat; i++) {
    await time('Run workflow', () => document.querySelector('#run-button').click());
    await time('Open the editor', () => document.querySelector('.tab[data-view="editor"]').click());
  }
  check(await nodes() === count, `expected ${count} steps after returning to the editor`);

  for (let i = 0; i < repeat; i++) {
    await time('Open live test', async () => {
      document.querySelector('.tab[data-view="test"]').click();
      await new Promise(resolve => requestAnimationFrame(() => resolve()));
    });
    await page.evaluate(() => document.querySelector('.tab[data-view="editor"]').click());
  }
  await page.evaluate(() => document.querySelector('.tab[data-view="test"]').click());
  for (let i = 0; i < repeat; i++) {
    await time('Type in live test', async character => {
      const input = document.querySelector('#test-input');
      input.value += character;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(resolve => requestAnimationFrame(() => resolve()));
    }, String.fromCharCode(97 + i % 26));
  }
  check(await page.evaluate(() => document.querySelectorAll('.test-step').length) === count, `expected ${count} steps in the live test`);

  for (let i = 0; i < repeat; i++) {
    await time('Debugger: start', () => document.querySelector('#debug-start').click());
    await time('Debugger: step', () => document.querySelector('#debug-step').click());
    await page.evaluate(() => document.querySelector('#debug-stop').click());
  }

  await page.evaluate(() => document.querySelector('.tab[data-view="editor"]').click());
  await page.waitForTimeout(400);
  check(await page.evaluate(() => !document.querySelector('#save-status').classList.contains('unsaved')), 'changes were not saved');
  check(await page.evaluate(count => JSON.parse(localStorage.getItem('open-workflows-v1')).steps.length === count, count), `expected ${count} saved steps`);
  for (const message of errors) failures.push(`${count} steps: page error: ${message}`);
  await context.close();

  const median = values => values.sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)];
  return Object.entries(samples).map(([action, values]) => ({
    steps: count,
    action,
    runs: values.length,
    'work ms': +median(values.map(value => value.work)).toFixed(1),
    'max work ms': +Math.max(...values.map(value => value.work)).toFixed(1),
    'next frame ms': +median(values.map(value => value.frame)).toFixed(1),
  })).concat(failures.map(message => ({ failure: message })));
}

(async () => {
  const port = await freePort();
  const server = await startServer(port);
  let browser;
  try {
    browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
    console.log(`Benchmarking the studio with ${sizes.join(', ')} steps, ${repeat} times per action${throttle > 1 ? `, CPU slowed down ${throttle}×` : ''} (Chromium ${browser.version()}, Node ${process.version})`);
    const rows = [];
    for (const count of sizes) rows.push(...await benchmarkSize(browser, `http://127.0.0.1:${port}/`, count));
    const failures = rows.filter(row => row.failure).map(row => row.failure);
    const results = rows.filter(row => !row.failure);
    console.table(results);
    if (budget) {
      for (const row of results) if (row.action !== 'Load page' && row['work ms'] > budget) failures.push(`${row.steps} steps: ${row.action} took ${row['work ms']} ms (median), over the ${budget} ms budget`);
    }
    for (const failure of failures) console.error(`FAIL ${failure}`);
    if (failures.length) process.exitCode = 1;
  } finally {
    try {
      if (browser) await browser.close();
    } finally {
      server.removeAllListeners('exit');
      server.kill();
    }
  }
})().catch(error => { console.error(error.message); process.exit(1); });

// The optional automation server: runs published workflows when a webhook is
// called, on a schedule or on request, and keeps their run history, memory and
// encrypted credentials in a folder. Used by server.js when AUTOMATION_TOKEN and
// DATA_DIR are set. It must be the only process using that folder.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Cron = require('./cron');
const Integrations = require('./integrations');
const Memory = require('./memory');
const Runner = require('./runner');
const Schema = require('./schema');

const MAX_RUNS = 200;
const MAX_WAITING = 200;
const MAX_QUEUED = 100;
const MAX_PUBLISHED = 100;
const MAX_CREDENTIALS = 100;
const MAX_INPUT = 100000;
const MAX_SHOWN = 2000;
const MIN_SECRET = 16;
const ACTIVE = ['Queued', 'Running'];

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const digest = value => crypto.createHash('sha256').update(String(value)).digest();
const sameSecret = (a, b) => crypto.timingSafeEqual(digest(a), digest(b));
const shorten = value => { const text = String(value ?? ''); return text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN)}…` : text; };
// The trace to keep: input and output of every step, without the variables.
const compactTrace = trace => trace.map(({ variables, children, errors, ...item }) => ({ ...item, input: shorten(item.input), output: shorten(item.output), ...(errors ? { errors: errors.map(shorten) } : {}), ...(children ? { children: compactTrace(children) } : {}) }));

function writeJson(file, value) {
  const temporary = `${file}.tmp`;
  const handle = fs.openSync(temporary, 'w', 0o600);
  try { fs.writeFileSync(handle, JSON.stringify(value)); fs.fsyncSync(handle); } finally { fs.closeSync(handle); }
  fs.renameSync(temporary, file);
}
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw new Error(`Cannot read ${file}: ${error.message}`);
  }
}

// Credentials are encrypted with AES-256-GCM. The key is derived from
// CREDENTIALS_KEY, which is never written to the folder.
function createVault(file, secret) {
  const data = readJson(file, { salt: crypto.randomBytes(16).toString('base64'), entries: {} });
  const entries = new Map(Object.entries(data.entries));
  const key = secret ? crypto.scryptSync(secret, Buffer.from(data.salt, 'base64'), 32) : null;
  const save = () => writeJson(file, { salt: data.salt, entries: Object.fromEntries(entries) });
  const idOf = name => String(name ?? '').trim().toLowerCase();
  const context = (id, type) => Buffer.from(JSON.stringify([id, type]));
  return {
    enabled: Boolean(key),
    list: () => [...entries.values()].map(({ name, type, updatedAt }) => ({ name, type, updatedAt })).sort((a, b) => a.name.localeCompare(b.name)),
    has: name => entries.has(idOf(name)),
    set(name, type, values) {
      if (!key) throw new HttpError(409, 'Set CREDENTIALS_KEY on the server to store credentials');
      const id = idOf(name);
      if (!entries.has(id) && entries.size >= MAX_CREDENTIALS) throw new HttpError(409, `The server keeps up to ${MAX_CREDENTIALS} credentials`);
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv).setAAD(context(id, type));
      const secretData = Buffer.concat([cipher.update(JSON.stringify(values), 'utf8'), cipher.final()]);
      const previous = entries.get(id);
      entries.set(id, { name: name.trim(), type, updatedAt: new Date().toISOString(), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: secretData.toString('base64') });
      try { save(); } catch (error) { if (previous) entries.set(id, previous); else entries.delete(id); throw error; }
    },
    delete(name) {
      const id = idOf(name);
      const previous = entries.get(id);
      const found = entries.delete(id);
      if (found) { try { save(); } catch (error) { entries.set(id, previous); throw error; } }
      return found;
    },
    get(name) {
      const entry = entries.get(idOf(name));
      if (!entry) throw Object.assign(new Error(`There is no credential named “${name}” on the server`), { permanent: true });
      try {
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(entry.iv, 'base64'), { authTagLength: 16 }).setAAD(context(idOf(name), entry.type)).setAuthTag(Buffer.from(entry.tag, 'base64'));
        return { type: entry.type, values: JSON.parse(Buffer.concat([decipher.update(Buffer.from(entry.data, 'base64')), decipher.final()]).toString('utf8')) };
      } catch { throw Object.assign(new Error(`The credential “${name}” cannot be read with the current CREDENTIALS_KEY`), { permanent: true }); }
    },
  };
}

function createAutomation({ dataDir, token, credentialsKey = '', allowPrivate = false, now = () => new Date(), log = console, ca }) {
  if (String(token ?? '').length < MIN_SECRET) throw new Error(`AUTOMATION_TOKEN must have at least ${MIN_SECRET} characters`);
  if (credentialsKey && credentialsKey.length < MIN_SECRET) throw new Error(`CREDENTIALS_KEY must have at least ${MIN_SECRET} characters`);
  if (!dataDir) throw new Error('DATA_DIR is needed for automation');
  const runsDir = path.join(dataDir, 'runs');
  fs.mkdirSync(runsDir, { recursive: true, mode: 0o700 });
  const publishedFile = path.join(dataDir, 'workflows.json');
  const published = new Map(readJson(publishedFile, []).map(item => [item.id, item]));
  const vault = createVault(path.join(dataDir, 'credentials.json'), credentialsKey);
  const options = { allowPrivate, ca };
  const runs = new Map();
  const queues = new Map();
  const waitingReservations = new Set();
  const nextRuns = new Map();
  let timer = null;
  let stopping = false;
  let nextQueueOrder = 0;

  const savePublished = () => writeJson(publishedFile, [...published.values()]);
  const runFile = id => path.join(runsDir, `${id}.json`);
  const saveRun = run => writeJson(runFile(run.id), run);
  const saveRemembered = (item, remembered, at, originalMemory) => {
    if (!item || !remembered.length) return;
    const writes = originalMemory
      ? remembered.filter(({ key }) => JSON.stringify(Memory.recall(originalMemory, key)) === JSON.stringify(Memory.recall(item.memory, key)))
      : remembered;
    if (!writes.length) return;
    const previousMemory = item.memory;
    for (const { key, value } of writes) item.memory = Memory.remember(item.memory, key, value, { at });
    try { savePublished(); } catch (error) {
      item.memory = previousMemory;
      throw Object.assign(new Error('The run could not be saved'), { persistence: true, cause: error });
    }
  };
  const summaryOf = ({ id, workflowId, name, trigger, status, startedAt, finishedAt, waiting, failure, output }) => ({ id, workflowId, name, trigger, status, startedAt, finishedAt, waiting, failure, output: shorten(output) });
  const newest = () => [...runs.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  function prune() {
    for (const run of newest().filter(item => !ACTIVE.includes(item.status) && item.status !== 'Waiting').slice(MAX_RUNS)) {
      runs.delete(run.id);
      fs.rmSync(runFile(run.id), { force: true });
    }
  }

  const queued = [];
  // Only summaries stay in memory; the details of a run are read when needed.
  for (const file of fs.readdirSync(runsDir)) {
    if (!/^[\w-]+\.json$/.test(file)) continue;
    let run;
    try { run = readJson(path.join(runsDir, file)); } catch (error) { log.error(`Skipping a run that cannot be read: ${error.message}`); continue; }
    if (run.status === 'Waiting' && run.waiting && run.waiting.occurrenceId === undefined) {
      run.waiting.occurrenceId = String(run.journal.length);
      saveRun(run);
    }
    if (Number.isSafeInteger(run.queueOrder) && run.queueOrder > 0 && run.queueOrder > nextQueueOrder) nextQueueOrder = run.queueOrder;
    if (run.status === 'Queued') queued.push(run);
    else if (ACTIVE.includes(run.status)) {
      // It is not repeated, because its actions may already have been performed.
      const message = 'The server stopped during this run. It was not repeated';
      Object.assign(run, { status: 'Failed', failure: { step: '', message }, finishedAt: now().toISOString(), snapshot: undefined, journal: undefined });
      saveRun(run);
    }
    if (run.status === 'Waiting' || run.status === 'Queued' || run.status === 'Running') {
      const steps = [...(run.snapshot?.steps || []), ...(run.snapshot?.workflows || []).flatMap(workflow => workflow.steps || [])];
      if (steps.some(step => step.type === 'approval')) waitingReservations.add(run.id);
    }
    runs.set(run.id, summaryOf(run));
  }
  prune();

  const schedule = item => {
    const [trigger] = item.file.steps;
    nextRuns.delete(item.id);
    if (trigger.start === 'schedule') nextRuns.set(item.id, Cron.next(trigger.cron, now()));
  };
  for (const item of published.values()) schedule(item);

  async function execute(run) {
    run.status = 'Running';
    let result;
    try {
      saveRun(run);
      runs.set(run.id, summaryOf(run));
      const { steps, workflows, memory } = run.snapshot;
      const act = effect => (effect.type === 'wait' ? new Promise(resolve => { setTimeout(() => resolve({ ok: true }), effect.ms).unref(); }) : Integrations.perform(effect, name => vault.get(name), options));
      const replayOptions = { workflows: [...workflows, { name: run.name, steps }], memory, at: run.startedAt };
      let memoryCheckpoint = Number.isSafeInteger(run.memoryCheckpoint) && run.memoryCheckpoint >= 0 ? run.memoryCheckpoint : undefined;
      if (memoryCheckpoint === undefined && run.journal.length) {
        const priorJournal = run.journal.slice(0, -1);
        const replay = await Runner.runAsync(steps, run.input, { ...replayOptions, journal: priorJournal, rememberAfter: -1 }, () => {
          throw new Error('The waiting run does not have a complete journal');
        });
        if (replay.status !== 'Waiting' || replay.journal.length !== priorJournal.length) throw new Error('The waiting run could not be replayed safely');
        saveRemembered(published.get(run.workflowId), replay.remembered, now().toISOString(), memory);
        memoryCheckpoint = run.memoryCheckpoint = priorJournal.length;
      }
      result = await Runner.runAsync(steps, run.input, { ...replayOptions, journal: run.journal, ...(memoryCheckpoint === undefined ? {} : { rememberAfter: memoryCheckpoint }) }, act);
    } catch (error) {
      log.error('Automation run failed:', error);
      result = { status: 'Failed', output: '', trace: [], failure: { step: '', message: error.persistence ? error.message : 'The server had a problem during this run' }, remembered: [] };
    }
    Object.assign(run, { status: result.error ? 'Failed' : result.status, output: shorten(result.output), trace: compactTrace(result.trace), waiting: result.waiting ?? null, failure: result.error ? { step: '', message: result.error } : result.failure ?? null });
    if (run.status === 'Waiting') {
      run.journal = result.journal;
      // Each accepted decision advances the journal, including in loops and sub-workflows.
      run.waiting.occurrenceId = String(run.journal.length);
      try {
        saveRemembered(published.get(run.workflowId), result.remembered, now().toISOString());
        run.memoryCheckpoint = run.journal.length;
      } catch (error) {
        log.error('Automation memory could not be saved:', error);
        Object.assign(run, {
          status: 'Failed',
          output: '',
          waiting: null,
          failure: { step: '', message: 'The run could not be saved' },
          finishedAt: now().toISOString(),
          snapshot: undefined,
          journal: undefined,
          memoryCheckpoint: undefined,
        });
        waitingReservations.delete(run.id);
      }
    }
    else {
      Object.assign(run, { finishedAt: now().toISOString(), snapshot: undefined, journal: undefined, memoryCheckpoint: undefined });
      waitingReservations.delete(run.id);
      const item = published.get(run.workflowId);
      if (item && result.remembered.length) {
        try { saveRemembered(item, result.remembered, run.finishedAt); } catch (error) {
          log.error('Automation memory could not be saved:', error);
          Object.assign(run, {
            status: 'Failed',
            output: '',
            waiting: null,
            failure: { step: '', message: 'The run could not be saved' },
          });
        }
      }
    }
    saveRun(run);
    runs.set(run.id, summaryOf(run));
    prune();
  }

  // Runs of one workflow happen one after another, so they see each other's memory.
  function enqueue(run, prepare = () => {}) {
    const queue = queues.get(run.workflowId) || { length: 0, last: Promise.resolve() };
    if (queue.blocked) throw new HttpError(503, 'Runs of this workflow are paused because a run could not be saved; restart the server to recover');
    queue.length++;
    queues.set(run.workflowId, queue);
    queue.last = queue.last.then(() => { if (stopping || queue.blocked) return undefined; prepare(); return execute(run); }).catch(error => {
      queue.blocked = true;
      log.error('Automation run could not be saved:', error);
    }).finally(() => { if (--queue.length === 0 && !queue.blocked) queues.delete(run.workflowId); });
  }
  const mayWait = item => [item.file, ...item.file.workflows].some(workflow => workflow.steps.some(step => step.type === 'approval'));
  function startRun(item, trigger, input) {
    if (stopping) throw new HttpError(503, 'The server is shutting down');
    if (queues.get(item.id)?.blocked) throw new HttpError(503, 'Runs of this workflow are paused because a run could not be saved; restart the server to recover');
    if ((queues.get(item.id)?.length || 0) >= MAX_QUEUED) throw new HttpError(429, 'Too many runs are waiting to start');
    if (mayWait(item) && waitingReservations.size >= MAX_WAITING) throw new HttpError(429, 'Too many runs are waiting for approval');
    const { steps, workflows } = item.file;
    const run = { id: crypto.randomUUID(), workflowId: item.id, name: item.file.name, trigger, status: 'Queued', startedAt: now().toISOString(), queueOrder: ++nextQueueOrder, finishedAt: null, input: input ?? steps[0].config, output: '', waiting: null, failure: null, trace: [], snapshot: { steps, workflows, memory: [] }, journal: [] };
    saveRun(run);
    if (mayWait(item)) waitingReservations.add(run.id);
    runs.set(run.id, summaryOf(run));
    enqueueNew(run);
    return run.id;
  }
  const enqueueNew = run => enqueue(run, () => { run.snapshot.memory = published.get(run.workflowId)?.memory || []; });
  // Runs that were accepted but had not started when the server stopped. A run
  // with a journal continues after an approval and keeps the memory it had.
  const hasQueueOrder = run => Number.isSafeInteger(run.queueOrder) && run.queueOrder > 0;
  for (const run of queued.sort((a, b) => {
    if (hasQueueOrder(a) !== hasQueueOrder(b)) return hasQueueOrder(a) ? 1 : -1;
    if (hasQueueOrder(a) && a.queueOrder !== b.queueOrder) return a.queueOrder - b.queueOrder;
    return a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id);
  })) (run.journal.length ? enqueue : enqueueNew)(run);

  // Starts scheduled runs that are due. Times missed while the server was
  // stopped are skipped, and so is a time when the previous run is not finished.
  function tick() {
    for (const [id, at] of nextRuns) {
      if (!at || at > now()) continue;
      const item = published.get(id);
      nextRuns.set(id, Cron.next(item.file.steps[0].cron, now()));
      if (queues.has(id) || [...runs.values()].some(run => run.workflowId === id && run.status === 'Waiting')) { log.error(`Skipped a scheduled run of “${item.file.name}” because the previous run is not finished`); continue; }
      try { startRun(item, 'schedule'); } catch (error) { log.error(`Could not start a scheduled run: ${error.message}`); }
    }
  }

  const describe = item => {
    const [trigger] = item.file.steps;
    return { id: item.id, name: item.file.name, publishedAt: item.publishedAt, start: trigger.start || '', cron: trigger.cron || '', nextRun: nextRuns.get(item.id)?.toISOString() ?? null, hook: trigger.start === 'webhook' ? `hooks/${item.hook}` : null };
  };

  function publish(id, body) {
    if (!/^[\w-]{1,64}$/.test(id)) throw new HttpError(400, 'The workflow id is not valid');
    let imported;
    try { imported = Schema.importWorkflow(body); } catch (error) { throw new HttpError(400, error.message); }
    const availableWorkflows = [...imported.workflows, imported];
    for (const workflow of [imported, ...imported.workflows]) {
      const [problem] = Schema.problems(workflow.steps, { workflows: availableWorkflows });
      if (problem) throw new HttpError(422, `“${workflow.name}”, step ${problem.index + 1}: ${problem.message}`);
    }
    const existing = published.get(id);
    if (!existing && published.size >= MAX_PUBLISHED) throw new HttpError(409, `The server keeps up to ${MAX_PUBLISHED} workflows`);
    const item = { id, hook: existing?.hook || crypto.randomBytes(24).toString('base64url'), publishedAt: now().toISOString(), memory: existing?.memory || [], file: imported };
    published.set(id, item);
    try { savePublished(); } catch (error) { if (existing) published.set(id, existing); else published.delete(id); throw error; }
    schedule(item);
    const names = [imported, ...imported.workflows].flatMap(workflow => workflow.steps).filter(step => step.type === 'action' && step.kind && step.credential).map(step => step.credential.trim());
    return { ...describe(item), missingCredentials: [...new Set(names)].filter(name => name && !vault.has(name)) };
  }

  function decide(id, { approved, note = '', occurrenceId }) {
    if (typeof approved !== 'boolean' || typeof note !== 'string' || typeof occurrenceId !== 'string' || !occurrenceId) throw new HttpError(400, 'Send approved (true or false), occurrenceId, and an optional note');
    if (stopping) throw new HttpError(503, 'The server is shutting down');
    if (runs.get(id)?.status !== 'Waiting') throw new HttpError(409, 'This run is not waiting for a decision');
    if (queues.get(runs.get(id).workflowId)?.blocked) throw new HttpError(503, 'Runs of this workflow are paused because a run could not be saved; restart the server to recover');
    const run = readJson(runFile(id));
    if (run.waiting?.occurrenceId !== occurrenceId) throw new HttpError(409, 'This approval is no longer waiting for a decision');
    run.journal.push({ ok: true, approved, note: note.slice(0, 500) });
    // Saved as queued first, so the decision cannot be given twice.
    run.status = 'Queued';
    run.waiting = null;
    run.queueOrder = ++nextQueueOrder;
    saveRun(run);
    runs.set(id, summaryOf(run));
    enqueue(run);
  }

  const readBody = (request, limit) => new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', chunk => {
      size += chunk.length;
      if (size > limit) { reject(new HttpError(413, 'The request is too large')); request.removeAllListeners('data'); request.resume(); } else chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
    request.on('close', () => reject(new HttpError(400, 'The request was not complete')));
  });
  const readObject = async (request, limit = MAX_INPUT * 2) => {
    let value;
    try { value = JSON.parse(await readBody(request, limit) || '{}'); } catch (error) { throw error instanceof HttpError ? error : new HttpError(400, 'The request is not valid JSON'); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'The request must be a JSON object');
    return value;
  };
  const found = (map, id) => { if (!map.has(id)) throw new HttpError(404, 'Not found'); return map.get(id); };

  // Each route returns [status, value].
  const routes = [
    ['GET', /^\/api\/status$/, () => [200, { credentials: vault.enabled, assistant: vault.list().some(item => item.type === 'ai') }]],
    ['GET', /^\/api\/workflows$/, () => [200, [...published.values()].map(describe)]],
    ['PUT', /^\/api\/workflows\/([^/]+)$/, async (request, id) => [200, publish(id, await readObject(request, Schema.MAX_FILE))]],
    ['DELETE', /^\/api\/workflows\/([^/]+)$/, (request, id) => {
      const item = found(published, id);
      const hadNext = nextRuns.has(id);
      const previousNext = nextRuns.get(id);
      published.delete(id);
      nextRuns.delete(id);
      try { savePublished(); } catch (error) { published.set(id, item); if (hadNext) nextRuns.set(id, previousNext); else nextRuns.delete(id); throw error; }
      return [200, {}];
    }],
    ['POST', /^\/api\/workflows\/([^/]+)\/run$/, async (request, id) => {
      const { input } = await readObject(request);
      if (input !== undefined && (typeof input !== 'string' || input.length > MAX_INPUT)) throw new HttpError(400, `input must be text of up to ${MAX_INPUT} characters`);
      return [202, { run: startRun(found(published, id), 'manual', input) }];
    }],
    ['GET', /^\/api\/runs$/, () => {
      const all = newest();
      const unfinished = all.filter(run => ACTIVE.includes(run.status) || run.status === 'Waiting');
      const finished = all.filter(run => !ACTIVE.includes(run.status) && run.status !== 'Waiting').slice(0, MAX_RUNS);
      return [200, [...unfinished, ...finished].sort((a, b) => b.startedAt.localeCompare(a.startedAt))];
    }],
    ['GET', /^\/api\/runs\/([^/]+)$/, (request, id) => { found(runs, id); const { snapshot, journal, queueOrder, memoryCheckpoint, ...run } = readJson(runFile(id)); return [200, { ...run, input: shorten(run.input) }]; }],
    ['POST', /^\/api\/runs\/([^/]+)\/decision$/, async (request, id) => { found(runs, id); decide(id, await readObject(request)); return [202, {}]; }],
    ['GET', /^\/api\/credentials$/, () => [200, vault.list()]],
    ['PUT', /^\/api\/credentials\/([^/]+)$/, async (request, name) => {
      if (!name.trim() || name.length > 60) throw new HttpError(400, 'A credential name can have 1 to 60 characters');
      const { type, values } = await readObject(request);
      let checked;
      try { checked = Integrations.checkCredential(type, values, options); } catch (error) { throw new HttpError(400, error.message); }
      vault.set(name, type, checked);
      return [200, {}];
    }],
    ['DELETE', /^\/api\/credentials\/([^/]+)$/, (request, name) => { if (!vault.delete(name)) throw new HttpError(404, 'Not found'); return [200, {}]; }],
    ['POST', /^\/api\/assist$/, async request => {
      const { prompt, workflow } = await readObject(request, Schema.MAX_FILE);
      const entry = vault.list().find(item => item.type === 'ai');
      if (!entry) throw new HttpError(409, 'Add an AI credential first');
      if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 4000) throw new HttpError(400, 'Enter an instruction of up to 4000 characters');
      let current;
      try { current = Schema.importWorkflow(workflow); } catch (error) { throw new HttpError(400, error.message); }
      try { return [200, await Integrations.assist({ prompt, workflow: current }, vault.get(entry.name).values, options)]; } catch (error) { throw new HttpError(502, error.message); }
    }],
  ];

  async function route(request, pathname) {
    const hook = /^\/hooks\/([\w-]{1,64})$/.exec(pathname);
    if (hook) {
      if (request.method !== 'POST') throw Object.assign(new HttpError(405, 'Method not allowed'), { allow: 'POST' });
      const item = [...published.values()].find(entry => sameSecret(entry.hook, hook[1]) && entry.file.steps[0].start === 'webhook');
      if (!item) throw new HttpError(404, 'Not found');
      const input = await readBody(request, MAX_INPUT);
      if (published.get(item.id) !== item) throw new HttpError(404, 'Not found');
      return [202, { run: startRun(item, 'webhook', input) }];
    }
    const [scheme, given] = String(request.headers.authorization || '').split(' ');
    if (scheme.toLowerCase() !== 'bearer' || !given || !sameSecret(given, token)) throw new HttpError(401, 'The automation token is missing or not correct');
    const matching = routes.filter(([, pattern]) => pattern.test(pathname));
    if (!matching.length) throw new HttpError(404, 'Not found');
    const match = matching.find(([method]) => method === request.method);
    if (!match) throw Object.assign(new HttpError(405, 'Method not allowed'), { allow: matching.map(([method]) => method).join(', ') });
    let value;
    try { value = decodeURIComponent(match[1].exec(pathname)[1] ?? ''); } catch { throw new HttpError(400, 'Bad request'); }
    return match[2](request, value);
  }

  return {
    handles: pathname => pathname.startsWith('/api/') || pathname.startsWith('/hooks/'),
    // Answers a request with `reply(status, value, headers)`.
    async handle(request, pathname, reply) {
      try {
        const [status, value] = await route(request, pathname);
        reply(status, value);
      } catch (error) {
        if (!(error instanceof HttpError)) log.error('Automation request failed:', error);
        const status = error instanceof HttpError ? error.status : 500;
        reply(status, { error: status === 500 ? 'Internal server error' : error.message }, { ...(error.allow ? { Allow: error.allow } : {}), ...(status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {}), ...(status === 413 ? { Connection: 'close' } : {}) });
      }
    },
    tick,
    start() { timer = setInterval(tick, 1000); timer.unref(); },
    // Starts nothing new and gives current runs some time to finish. Runs that
    // do not finish are reported as failed when the server starts again, and
    // runs that have not started are started then.
    async stop(timeoutMs = 5000) {
      stopping = true;
      clearInterval(timer);
      let limit;
      await Promise.race([Promise.all([...queues.values()].map(queue => queue.last)), new Promise(resolve => { limit = setTimeout(resolve, timeoutMs); })]);
      clearTimeout(limit);
    },
  };
}

// Reads the settings of the automation server. Returns null when it is not used.
function fromEnvironment(env, processes) {
  if (!env.AUTOMATION_TOKEN) return null;
  if (processes > 1) throw new Error('Automation needs a single process: set WEB_CONCURRENCY to 1');
  return createAutomation({ dataDir: env.DATA_DIR, token: env.AUTOMATION_TOKEN, credentialsKey: env.CREDENTIALS_KEY, allowPrivate: env.ALLOW_PRIVATE_NETWORK === 'true' });
}

module.exports = { createAutomation, fromEnvironment };

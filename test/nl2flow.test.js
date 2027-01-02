const test = require('node:test');
const assert = require('node:assert/strict');
const NL2Flow = require('../nl2flow');

const workflow = () => ({
  name: 'Customer feedback digest',
  steps: [
    { id: 't', type: 'trigger', name: 'New feedback received', description: '', config: 'The product is easy to use.' },
    { id: 's', type: 'agent', name: 'Summarize feedback', description: '', config: 'Summarize the key points.' },
    { id: 'c', type: 'condition', name: 'Check sentiment', description: '', config: 'Continue if feedback is not empty' },
    { id: 'a', type: 'action', name: 'Send to team', description: '', config: 'Customer experience team' },
  ],
});
const ids = () => { let n = 0; return () => `new-${++n}`; };
const run = (prompt, source = workflow()) => NL2Flow.interpret(prompt, source, { id: ids() });
const names = result => result.workflow.steps.map(step => step.name);

test('create: adds a step of the type described, at the end by default', () => {
  const result = run('Add a condition');
  assert.equal(result.ok, true);
  assert.equal(result.action, 'create');
  assert.equal(result.changed, true);
  assert.deepEqual(result.workflow.steps.at(-1), { id: 'new-1', type: 'condition', name: 'Check feedback', description: 'Continue when the feedback contains text.', config: 'Continue if feedback is not empty' });
  assert.equal(result.selectedId, 'new-1');
  assert.equal(result.message, 'Added “Check feedback” as step 5.');
});

test('create: places steps before or after another step and reads names and settings', () => {
  const after = run('add a slack message to the sales channel after the trigger');
  assert.deepEqual(names(after), ['New feedback received', 'Send notification', 'Summarize feedback', 'Check sentiment', 'Send to team']);
  assert.equal(after.workflow.steps[1].config, 'Sales channel');
  const agent = run('add an agent to translate feedback if needed').workflow.steps.at(-1);
  assert.equal(agent.type, 'agent');
  assert.equal(agent.config, 'Translate feedback if needed.');
  assert.equal(run('add a notification to Slack').workflow.steps.at(-1).config, 'Slack');
  assert.equal(run('add a notification for the AI team').workflow.steps.at(-1).config, 'AI team');
  assert.equal(run('add a notification to SendGrid').workflow.steps.at(-1).config, 'SendGrid');
  assert.equal(run('add a notification to Postmark').workflow.steps.at(-1).config, 'Postmark');
  assert.equal(run('add a Slack notification').workflow.steps.at(-1).config, 'Slack');
  assert.equal(run('add a SendGrid notification').workflow.steps.at(-1).config, 'SendGrid');
  assert.equal(run('add a Postmark notification').workflow.steps.at(-1).config, 'Postmark');
  assert.equal(run('add an AI team notification').workflow.steps.at(-1).config, 'AI team');
  assert.equal(run('add a notification to the Operations team for US customers').workflow.steps.at(-1).config, 'Operations team for US customers');
  assert.equal(run('add a step to summarize feedback').workflow.steps.at(-1).type, 'agent');
  const genericAction = run('add a step to send a message').workflow.steps.at(-1);
  assert.equal(genericAction.type, 'action');
  assert.equal(genericAction.config, 'Team');
  assert.equal(run('add a step to send feedback to Slack').workflow.steps.at(-1).config, 'Slack');
  assert.equal(run('add an action for sending a message').workflow.steps.at(-1).config, 'Team');
  const before = run('insert a condition called "Has text" before step 4');
  assert.equal(before.workflow.steps[3].name, 'Has text');
  assert.equal(run('add a summary at the start').workflow.steps[0].type, 'agent');
  assert.equal(run('add a step to summarize feedback by sentiment').workflow.steps[4].config, 'Summarize feedback by sentiment.');
});

test('create: builds several steps from one instruction in order', () => {
  const result = run('Create a trigger, a summary and a check, then a notification to Support', { name: 'New', steps: [] });
  assert.deepEqual(result.workflow.steps.map(step => step.type), ['trigger', 'agent', 'condition', 'action']);
  assert.equal(result.workflow.steps[3].config, 'Support');
  assert.equal(result.selectedId, 'new-4');
  assert.match(result.message, /^Added 4 steps: /);
});

test('create: explicit leading step types take precedence over task keywords', () => {
  for (const [prompt, types] of [
    ['add a loop over the output', ['loop', 'merge']],
    ['add an approval step if feedback is negative', ['approval']],
    ['add a code step for a message', ['code']],
    ['add a code step if output is empty', ['code']],
    ['add an approval step if output is empty', ['approval']],
  ]) {
    const result = run(prompt, { name: '', steps: [] });
    assert.equal(result.ok, true, prompt);
    assert.deepEqual(result.workflow.steps.map(step => step.type), types, prompt);
  }
  assert.equal(NL2Flow.typeOf('loop over the output'), 'action');
  assert.equal(NL2Flow.findStep([{ id: 'a', type: 'action', name: 'Notify' }], 'loop over the output').index, 0);
});

test('create: refuses a duplicate error path', () => {
  const existing = { name: '', steps: [
    { id: 't', type: 'trigger', name: 'Start' },
    { id: 'e', type: 'error', name: 'If something fails' },
  ] };
  assert.equal(run('add an error path', existing).ok, false);
  assert.match(run('add an error path', existing).error, /already has an error path/i);
  assert.match(run('add an error path, then an error path', { name: '', steps: [] }).error, /already has an error path/i);
});

test('read: lists the steps or describes and selects one without changing anything', () => {
  const source = workflow();
  const all = run('show the steps', source);
  assert.equal(all.action, 'read');
  assert.equal(all.changed, false);
  assert.equal(all.workflow.steps, source.steps);
  assert.equal(all.message, 'The workflow has 4 steps: 1. New feedback received (Trigger) → 2. Summarize feedback (AI agent) → 3. Check sentiment (Condition) → 4. Send to team (Action)');
  const one = run('what does step 2 do?', source);
  assert.equal(one.selectedId, 's');
  assert.equal(one.message, 'Step 2 · AI agent · Summarize feedback — Summarize the key points.');
  assert.equal(run('select the condition').selectedId, 'c');
});

test('update: renames steps and the workflow and changes step settings', () => {
  const source = workflow();
  const renamed = run('rename step 2 to Triage', source);
  assert.equal(renamed.workflow.steps[1].name, 'Triage');
  assert.equal(source.steps[1].name, 'Summarize feedback', 'the input workflow is not changed');
  assert.equal(run('rename "Send to team" to Alert sales').workflow.steps[3].name, 'Alert sales');
  const workflowName = run('change the name of the workflow to Daily digest');
  assert.equal(workflowName.workflow.name, 'Daily digest');
  assert.equal(workflowName.message, 'Renamed the workflow to “Daily digest”.');
  const config = run('set step 2 instructions to translate to French');
  assert.equal(config.workflow.steps[1].config, 'translate to French');
  assert.equal(run('set the destination of the action to Sales team').workflow.steps[3].config, 'Sales team');
  assert.equal(run('update the description of the trigger to "Runs on new feedback"').workflow.steps[0].description, 'Runs on new feedback');
  assert.equal(run(`rename step 1 to ${'x'.repeat(100)}`).workflow.steps[0].name.length, NL2Flow.MAX_NAME_LENGTH);
});

test('update: moves steps', () => {
  assert.deepEqual(names(run('move the condition to the top')), ['Check sentiment', 'New feedback received', 'Summarize feedback', 'Send to team']);
  assert.deepEqual(names(run('move step 1 down')), ['Summarize feedback', 'New feedback received', 'Check sentiment', 'Send to team']);
  assert.deepEqual(names(run('move the action after step 1')), ['New feedback received', 'Send to team', 'Summarize feedback', 'Check sentiment']);
  assert.deepEqual(names(run('move step 4 to position 2')), ['New feedback received', 'Send to team', 'Summarize feedback', 'Check sentiment']);
  assert.deepEqual(names(run('move step 1 after step 3')), ['Summarize feedback', 'Check sentiment', 'New feedback received', 'Send to team']);
  assert.deepEqual(names(run('move step 1 before step 3')), ['Summarize feedback', 'New feedback received', 'Check sentiment', 'Send to team']);
  assert.deepEqual(names(run('move step 1 after step 4')), ['Summarize feedback', 'Check sentiment', 'Send to team', 'New feedback received']);
  assert.equal(run('move step 2 after step 2').ok, false);
  const same = run('move step 1 up');
  assert.equal(same.changed, false);
  assert.equal(same.message, '“New feedback received” is already step 1.');
});

test('delete: removes the referenced step and selects a neighbour', () => {
  const last = run('delete the last step');
  assert.equal(last.action, 'delete');
  assert.deepEqual(names(last), ['New feedback received', 'Summarize feedback', 'Check sentiment']);
  assert.equal(last.selectedId, 'c');
  assert.equal(last.message, 'Deleted “Send to team”.');
  assert.deepEqual(names(run('remove Check sentiment')), ['New feedback received', 'Summarize feedback', 'Send to team']);
  const extra = run('add a condition', workflow()).workflow;
  assert.equal(run('delete the second condition', extra).workflow.steps.length, 4);
  assert.equal(run('delete the 2nd condition', extra).workflow.steps.some(step => step.id === 'new-1'), false);
  assert.equal(run('delete step 1', { name: '', steps: [workflow().steps[0]] }).selectedId, null);
  const shortName = run('delete the last step', { name: '', steps: [
    { id: 'a', type: 'agent', name: 'A' },
    { id: 'f', type: 'agent', name: 'Finish' },
  ] });
  assert.deepEqual(names(shortName), ['A']);
  assert.equal(shortName.message, 'Deleted “Finish”.');
  const wordSubstring = run('delete the last step', { name: '', steps: [
    { id: 'l', type: 'agent', name: 'Lasting' },
    { id: 'f', type: 'agent', name: 'Finish' },
  ] });
  assert.deepEqual(names(wordSubstring), ['Lasting']);
});

test('delete: removing an error path removes its handler steps', () => {
  const source = { name: 'W', steps: [
    { id: 'start', type: 'trigger', name: 'Start' },
    { id: 'error', type: 'error', name: 'On error' },
    { id: 'alert', type: 'action', name: 'Alert' },
  ] };
  const result = run('delete the error path', source);
  assert.deepEqual(result.workflow.steps.map(step => step.id), ['start']);
  assert.match(result.message, /handler steps/);
});

test('reports instructions it cannot apply instead of guessing', () => {
  assert.equal(run('hello').ok, false);
  assert.equal(run('').error, NL2Flow.HINT);
  assert.equal(run('add a step').ok, false);
  assert.equal(run('delete step 9').error, 'There is no step 9; the workflow has 4 steps.');
  assert.equal(run('delete feedback').error, '2 steps match “feedback”. Say which one, for example “step 1”.');
  assert.match(run('delete the condition', run('add a condition').workflow).error, /^2 steps match/);
  const sentiment = { name: '', steps: [
    { id: 'c', type: 'condition', name: 'Check sentiment' },
    { id: 'a', type: 'agent', name: 'Sentiment review' },
  ] };
  assert.equal(run('delete sentiment', sentiment).error, '2 steps match “sentiment”. Say which one, for example “step 1”.');
  assert.equal(run('delete alice', { name: '', steps: [{ id: 'm', type: 'agent', name: 'Malice' }] }).ok, false);
  assert.equal(run('delete "alice"', { name: '', steps: [{ id: 'm', type: 'agent', name: 'Malice' }] }).ok, false);
  assert.equal(run('delete "Missing"').error, 'No step is named “Missing”.');
  assert.equal(run('rename step 2 to').ok, false);
  assert.equal(run('change step 2 to Triage').ok, false);
  assert.equal(run('move step 2 somewhere').ok, false);
  assert.equal(run('show step 1', { name: '', steps: [] }).error, 'The workflow has no steps yet. Try “add a trigger”.');
});

test('findStep resolves names, numbers, ordinals and types', () => {
  const { steps } = workflow();
  assert.deepEqual(NL2Flow.findStep(steps, 'the summarize feedback step'), { index: 1 });
  assert.deepEqual(NL2Flow.findStep(steps, 'step 3'), { index: 2 });
  assert.deepEqual(NL2Flow.findStep(steps, '4'), { index: 3 });
  assert.deepEqual(NL2Flow.findStep(steps, 'the first step'), { index: 0 });
  assert.deepEqual(NL2Flow.findStep(steps, 'the notification'), { index: 3 });
  assert.equal(NL2Flow.typeOf('send an email'), 'action');
  assert.equal(NL2Flow.typeOf('hello'), null);
});

test('adds memory steps and sets their key', () => {
  const added = run('add a memory step called Remember digest after step 2');
  assert.equal(added.ok, true);
  const step = added.workflow.steps[2];
  assert.equal(step.type, 'memory');
  assert.equal(step.name, 'Remember digest');
  assert.equal(step.config, NL2Flow.TEMPLATES.memory[2]);
  assert.equal(run('add a step to remember the summary').workflow.steps[4].type, 'memory');
  for (const prompt of ['add a memory step for the output', 'add a step to remember the output', 'add a step to recall the output']) {
    assert.equal(run(prompt).workflow.steps.at(-1).type, 'memory', prompt);
  }
  for (const prompt of ['add an action to remember the output', 'add a step to send memory to the team']) {
    assert.equal(run(prompt).workflow.steps.at(-1).type, 'action', prompt);
  }
  const updated = run('set the key of step 3 to Weekly digest', added.workflow);
  assert.equal(updated.workflow.steps[2].config, 'Weekly digest');
  assert.equal(run('set the memory key of step 3 to Daily', added.workflow).workflow.steps[2].config, 'Daily');
  for (const value of ['Last prompt', 'Last description', 'Last instructions', 'prompt to use']) {
    assert.equal(run(`set the memory key of step 3 to ${value}`, added.workflow).workflow.steps[2].config, value);
  }
  assert.match(run('show the steps', added.workflow).message, /Remember digest \(Memory\)/);
  const keyPoints = { name: '', steps: [{ id: 'k', type: 'agent', name: 'Key points', description: '', config: '' }] };
  assert.equal(run('change the Key points description to hello', keyPoints).workflow.steps[0].description, 'hello');
  assert.equal(run('set Key points instructions to hi', keyPoints).workflow.steps[0].config, 'hi');
  const keyToSuccess = { name: '', steps: [{ id: 'k', type: 'agent', name: 'Key to success', description: '', config: '' }] };
  assert.equal(run('set Key to success instructions to hi', keyToSuccess).workflow.steps[0].config, 'hi');
  assert.equal(run('set the name of Send to team to Alert').workflow.steps[3].name, 'Alert');
});

test('adds branches, loops and other flow steps with the steps that close them', () => {
  const types = result => result.workflow.steps.slice(4).map(step => step.type);
  assert.deepEqual(types(run('add a branch')), ['condition', 'else', 'merge']);
  assert.equal(run('add a branch').workflow.steps[4].otherwise, 'branch');
  const loop = run('add a loop');
  assert.deepEqual(types(loop), ['loop', 'merge']);
  assert.equal(loop.message, 'Added 2 steps: “For each item”, “Merge”.');
  for (const [prompt, type] of [['add an approval step', 'approval'], ['add a code step', 'code'], ['add a sub-workflow', 'workflow'], ['add an error path', 'error']]) assert.deepEqual(types(run(prompt)), [type], prompt);
  assert.equal(run('delete the loop', loop.workflow).workflow.steps.length, 4);
  assert.deepEqual(types(run('add a notification to Sales', run('add an error path').workflow)), ['action', 'error']);
});

test('reads condition rules and says when it cannot', () => {
  const pick = ({ left, operator, right }) => ({ left, operator, right });
  const added = run('add a condition if feedback contains "very urgent"').workflow.steps[4];
  assert.deepEqual(pick(added), { left: '{{feedback}}', operator: 'contains', right: 'very urgent' });
  assert.equal(added.name, 'Check feedback');
  const changed = run('set the rule of step 3 to {{feedback.total}} is greater than 100');
  assert.deepEqual(pick(changed.workflow.steps[2]), { left: '{{feedback.total}}', operator: 'greater', right: '100' });
  const unclear = run('set the rule of step 3 to only happy customers');
  assert.equal(unclear.workflow.steps[2].config, 'only happy customers');
  assert.equal(unclear.workflow.steps[2].operator, undefined);
  assert.match(unclear.message, /only a note/);
});

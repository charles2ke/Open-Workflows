// Ready-made workflows for the template gallery, in the export format of
// schema.js without the format header. Loaded by the page as a classic script
// (exposed as `WorkflowTemplates`) and by Node tests via require.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.WorkflowTemplates = api;
})(typeof self !== 'undefined' ? self : this, () => {
  const step = (type, name, description, config = '', settings = {}) => ({ type, name, description, config, ...settings });
  const merge = (name = 'Merge') => step('merge', name, 'Paths continue together from here.');
  const errorPath = () => step('error', 'If something fails', 'The steps below run when a step fails.');

  return [
    {
      id: 'daily-digest',
      name: 'Daily digest',
      description: 'Every weekday morning, collect new items from a web API, summarize them and post the digest to Slack.',
      tags: ['digest', 'schedule'],
      steps: [
        step('trigger', 'Every weekday at 9:00', 'Starts on a schedule, in UTC.', 'Start', { start: 'schedule', cron: '0 9 * * 1-5' }),
        step('action', 'Get new items', 'Replace the address with your own API.', '', { kind: 'http', method: 'GET', url: 'https://api.example.com/items?status=new', retries: '3', retryDelay: '5', sample: '[{"title":"Faster reporting"},{"title":"Dark mode is great"}]' }),
        step('loop', 'For each item', 'Repeat the steps up to Merge for every item.', '{{get_new_items}}'),
        step('code', 'Format the item', 'Turn the item into one line.', 'const data = JSON.parse(item);\nreturn `${index}. ${data.title}`;'),
        merge('Collect the lines'),
        step('memory', 'Remember the digest', 'Save the digest so the next run can see it.', 'Last digest'),
        step('action', 'Post the digest', 'Needs a Slack credential on the automation server.', '', { kind: 'slack', credential: 'Team Slack', message: 'Good morning! New items:\n{{output}}' }),
      ],
    },
    {
      id: 'feedback-triage',
      name: 'Feedback triage',
      description: 'Send urgent feedback to support and everything else to the product team.',
      tags: ['feedback', 'branching'],
      steps: [
        step('trigger', 'New feedback', 'Start with customer feedback.', 'Urgent: the export is broken since this morning.'),
        step('agent', 'Summarize feedback', 'Create a concise summary of the feedback.', 'Summarize the key points.', { saveAs: 'summary' }),
        step('condition', 'Is it urgent?', 'Checks the words used in the feedback.', 'Urgent words', { left: '{{feedback}}', operator: 'matches', right: '\\b(urgent|broken|down|outage)\\b', otherwise: 'branch' }),
        step('action', 'Alert support', 'Prepare an alert for the support team.', 'Support, please look now'),
        step('else', 'Otherwise', 'Runs when the condition does not pass.'),
        step('action', 'Add to backlog', 'Prepare a note for the product team.', 'Product backlog'),
        merge(),
        step('action', 'Record the result', 'Combine the result with the saved summary.', 'Handled ({{summary}})'),
      ],
    },
    {
      id: 'approval-reminder',
      name: 'Approval reminder',
      description: 'Prepare an email, wait for a person to approve it, then send it.',
      tags: ['approval', 'email'],
      steps: [
        step('trigger', 'Request received', 'Start with the request to approve.', 'Refund of 40 EUR for order 1042'),
        step('approval', 'Manager approval', 'The run waits until someone approves or rejects.', 'Approve this request?\n{{feedback}}'),
        step('action', 'Send the email', 'Needs an email credential on the automation server.', '', { kind: 'email', to: 'finance@example.com', subject: 'Approved: {{feedback}}', message: 'This request was approved.\n\n{{feedback}}\n\nNote: {{manager_approval.note}}', credential: 'Company email' }),
      ],
    },
    {
      id: 'webhook-orders',
      name: 'Orders from a webhook',
      description: 'Receive an order as JSON, send large ones to another system, retry on failure and report errors.',
      tags: ['webhook', 'error handling'],
      steps: [
        step('trigger', 'Order received', 'Starts when the webhook is called.', '{"id":1042,"customer":"Ada","total":180}', { start: 'webhook' }),
        step('condition', 'Is it a large order?', 'Continue only for large orders.', 'Large orders only', { left: '{{feedback.total}}', operator: 'greater', right: '100' }),
        step('action', 'Create the order', 'Replace the address with your own system.', '', { kind: 'http', url: 'https://api.example.com/orders', body: '{"order": {{feedback.id}}, "customer": "{{feedback.customer}}"}', retries: '3', retryDelay: '2', sample: '{"status":"created"}', preview: 'fail_once' }),
        step('action', 'Confirm', 'Prepare a confirmation.', 'Order {{feedback.id}} for {{feedback.customer}}'),
        errorPath(),
        step('action', 'Report the problem', 'Prepare a message about the failure.', 'Order {{feedback.id}} failed at {{error.step}}: {{error.message}}'),
      ],
    },
    {
      id: 'shared-summary',
      name: 'Weekly report with a sub-workflow',
      description: 'Reuse one summary workflow for every section of a report.',
      tags: ['sub-workflow', 'loop'],
      steps: [
        step('trigger', 'Report sections', 'One section per line.', 'Sales were great this week\nSupport was slow on Monday'),
        step('loop', 'For each section', 'Repeat the steps up to Merge for every section.', '{{feedback}}'),
        step('workflow', 'Summarize the section', 'Runs the included workflow.', 'Summarize a section', { input: '{{item}}' }),
        merge('Collect the sections'),
        step('action', 'Send the report', 'Prepare the report.', 'Weekly report'),
      ],
      workflows: [{
        name: 'Summarize a section',
        tags: ['sub-workflow'],
        steps: [
          step('trigger', 'Section text', 'The section to summarize.', 'Sample section'),
          step('agent', 'Summarize', 'Create a concise summary.', 'Summarize the section.'),
        ],
      }],
    },
  ];
});

# Open Workflows

A browser-based workflow studio for exploring how to automate repetitive tasks.

## Run locally

Requires Node.js 18 or newer. From the repository directory, run:

```sh
npm start
```

Open <http://localhost:3000>. Set `PORT` to use a different port.

## Using the studio

Select a canvas step to edit, reorder, or delete it. Add a step using the canvas
button or a simple natural-language instruction such as “add a condition” or
“add a notification”. Save snapshots in Version history and restore them later.
Run a workflow to preview its output, inspect run history and monitoring metrics,
or use Evaluations to check its basic structure.

This is a local prototype, not a distributed execution service. Workflows,
versions and runs are saved in the current browser's local storage and can be
lost if browser data is cleared. The natural-language assistant recognizes a
small set of keywords; it does not call an AI model. Runs use sample feedback
and a deterministic text summary, conditions check for non-empty text, and
actions prepare output without sending messages or contacting external services.
Agent instructions, condition labels and destination labels are descriptive;
they do not configure external integrations or change the preview logic.

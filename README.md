# Open Workflows

A browser-based workflow studio for exploring how to automate repetitive tasks.

![Workflow editor with the canvas and step details panel](docs/screenshots/editor.png)

## Run locally

Requires Node.js 18 or newer. From the repository directory, run:

```sh
npm start
```

Open <http://localhost:3000>. Set `PORT` to use a different port.

## Publish to GitHub Pages

The [Deploy to GitHub Pages](.github/workflows/pages.yml) workflow publishes
`index.html`, `styles.css` and `app.js` to
<https://charles2ke.github.io/Open-Workflows/> whenever `main` is updated. You
can also run it manually from the Actions tab. Before the first deployment, open
the repository's **Settings → Pages** and set **Build and deployment → Source**
to **GitHub Actions**. GitHub Pages sometimes reports “Deployment failed, try
again later”, so the workflow retries the deployment once. If it still fails,
open the failed run in the Actions tab and choose **Re-run jobs**. If you add
another file that the page loads, add it to both the workflow and `server.js`.

## Using the studio

Select a canvas step to edit, reorder, or delete it. Add a step using the canvas
button or a simple natural-language instruction such as “add a condition” or
“add a notification”. Save snapshots in Version history and restore them later.
Run a workflow to preview its output, inspect run history and monitoring metrics,
or use Evaluations to check its basic structure.

| Run history | Evaluations | Monitoring |
| --- | --- | --- |
| ![Run history showing a completed local preview run](docs/screenshots/run-history.png) | ![Evaluations showing passed structure checks](docs/screenshots/evaluations.png) | ![Monitoring dashboard with run metrics and recent activity](docs/screenshots/monitoring.png) |

Screenshots are stored in [`docs/screenshots`](docs/screenshots) and show the
default demo workflow after one run.

This is a local prototype, not a distributed execution service. Workflows,
versions and runs are saved in the current browser's local storage and can be
lost if browser data is cleared. The natural-language assistant recognizes a
small set of keywords; it does not call an AI model. Runs use sample feedback
and a deterministic text summary, conditions check for non-empty text, and
actions prepare output without sending messages or contacting external services.
Agent instructions, condition labels and destination labels are descriptive;
they do not configure external integrations or change the preview logic.

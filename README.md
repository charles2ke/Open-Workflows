# Open Workflows

A browser-based workflow studio for exploring how to automate repetitive tasks.

![Workflow editor with the canvas and step details panel](docs/screenshots/editor.png)

## Architecture

```mermaid
flowchart TB
  subgraph Browser["Visitor's browser"]
    direction LR
    page["index.html + styles.css"]
    app["app.js<br/>UI, canvas, assistant"]
    versions["versions.js<br/>WorkflowVersions"]
    runner["runner.js<br/>WorkflowRunner"]
    nl2flow["nl2flow.js<br/>WorkflowNL2Flow"]
    storage[("localStorage<br/>workflows, versions,<br/>runs, theme")]
    page --> app
    app --> versions
    app --> runner
    app --> nl2flow
    app <--> storage
  end

  fonts["Google Fonts"]
  pages["GitHub Pages"]
  subgraph Node["server.js (Node.js, no dependencies)"]
    assets["Page files in memory<br/>identity, gzip, Brotli"]
    ops["/healthz, /readyz, /metrics"]
  end
  lb["Load balancer or<br/>Kubernetes Service"]

  Browser -- "page files" --> pages
  Browser -- "page files" --> lb
  Browser -- "web fonts" --> fonts
  lb --> assets
  lb -. "probes, scrapes" .-> ops
```

Open Workflows is a static web app. The browser loads `index.html`,
`styles.css` and four scripts: `versions.js` (version management),
`runner.js` (run and debug logic) and `nl2flow.js` (natural-language
instructions) are plain modules with no UI, and `app.js` uses them to draw the studio. Everything a visitor creates is kept in their
browser's local storage; no workflow data is sent to a server. The page files
are served either by GitHub Pages or by `server.js`, which keeps them in memory
and adds health, readiness and metrics endpoints. Locally you open
`server.js` directly; in production any number of stateless copies can run in
containers or on Kubernetes behind a load balancer (see
[Production deployment](#production-deployment)).

## Run locally

Requires Node.js 18 or newer. From the repository directory, run:

```sh
npm start
```

Open <http://localhost:3000>. Set `PORT` to use a different port.

## Server

`server.js` has no dependencies. It serves only `index.html`, `styles.css`,
`app.js`, `versions.js`, `runner.js` and `nl2flow.js`; every other path returns 404.

- **From memory:** it reads the files once at startup and keeps identity, gzip
  and Brotli versions in memory. Clients that send `Accept-Encoding` get the
  smallest version they accept. Restart the server after you change a file.
- **Caching:** responses include an `ETag` and `Cache-Control: no-cache`, so
  browsers revalidate and get `304 Not Modified` when nothing has changed.
- **Methods:** only `GET` and `HEAD` are allowed; other methods return `405`.
- **Security headers:** a Content Security Policy that allows only the page's
  own files, its inline theme script (by hash) and Google Fonts. Responses also
  include `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy` and
  `Cross-Origin-Opener-Policy`. If the page starts loading something from
  another origin, update the policy in `server.js`.
- **Embedding:** other pages cannot show the studio in a frame, except for the
  embedded canvas at `/?embed` (see [Embed the canvas](#embed-the-canvas)).
  By default any site can embed it. Set `EMBED_FRAME_ANCESTORS` to a
  space-separated list of CSP sources, such as `https://example.com`, to allow
  only those sites, or to `'none'` to turn embedding off. If the value contains
  `;` or `,`, it is ignored and embedding is turned off.
- **Health checks:** `GET /healthz` returns 200 while the process is running.
  `GET /readyz` returns 200 when the server can take traffic, and 503 once it
  is shutting down.
- **Metrics:** `GET /metrics` returns Prometheus text-format metrics: requests
  completed by status code, requests in flight, readiness, uptime and resident
  memory. The values are for the process that answers the request, so with
  `WEB_CONCURRENCY` above 1 each scrape shows only one worker. The endpoint has
  no authentication; if the counts should not be public, block `/metrics` at
  your load balancer or ingress.
- **Graceful shutdown:** on `SIGTERM` or `SIGINT` it stops accepting
  connections, lets in-flight requests finish and then exits. Requests that are
  still running after `SHUTDOWN_TIMEOUT_MS` (default 10000) are closed.
- **Timeouts:** `HEADERS_TIMEOUT_MS` (default 10000), `REQUEST_TIMEOUT_MS`
  (default 30000) and `KEEP_ALIVE_TIMEOUT_MS` (default 5000). Behind a load
  balancer, set `KEEP_ALIVE_TIMEOUT_MS` higher than the balancer's idle timeout.
- **Multiple CPU cores:** set `WEB_CONCURRENCY` to a number of worker processes,
  or to `auto` for one per available CPU. The default is a single process. If a
  worker crashes after it starts, it is replaced. Extra workers help only when
  one process is CPU-bound; for a few small static files, a CDN or GitHub Pages
  usually scales better than adding workers.

## Production deployment

The server keeps no state between requests: workflows, versions and runs are
saved in each visitor's browser, not on the server. Any number of copies can
run behind a load balancer without shared storage or sticky sessions, so you
scale it by adding instances.

### Container image

```sh
docker build -t open-workflows .
docker run --rm -p 3000:3000 --read-only --cap-drop ALL open-workflows
```

The [`Dockerfile`](Dockerfile) copies only the page files, `server.js` and
`package.json` into the official `node:24-alpine` image, runs as the
unprivileged `node` user and checks `/readyz` with a Docker `HEALTHCHECK`. The
server writes nothing to disk, so the container works with a read-only file
system. The [Container](.github/workflows/container.yml) workflow builds the
image and smoke-tests it (health check, page, metrics and a clean stop) for
every pull request. Docker Hub often rate-limits shared CI runners, so the
workflow builds from the same official image through Google's mirror
(`--build-arg NODE_IMAGE=mirror.gcr.io/library/node:24-alpine`); you can pass
that build argument locally too. On every push to `main` it also publishes the image to
`ghcr.io/charles2ke/open-workflows`, tagged with the commit SHA and `latest`.

### Kubernetes

[`deploy/kubernetes`](deploy/kubernetes) contains a Kustomize base:

- a **Deployment** whose pods are spread across zones and nodes, rolling
  updates that never drop below the desired count, startup, readiness
  (`/readyz`) and liveness (`/healthz`) probes, CPU and memory requests, a
  memory limit and a restricted security context (non-root, read-only root file
  system, no capabilities). A 5-second `preStop` pause gives the load balancer
  time to stop sending traffic before the server starts shutting down;
- a **Service** on port 80;
- a **HorizontalPodAutoscaler** that sets the replica count, from 3 to 20 at
  70% CPU (requires the Kubernetes metrics server). The Deployment does not set
  `replicas`, so re-applying the manifests does not reset a scaled-up count;
- a **PodDisruptionBudget** that keeps at least 2 pods running during node
  maintenance.

```sh
kubectl apply -k deploy/kubernetes
```

The GHCR package is private by default. Before deploying, either make
`ghcr.io/charles2ke/open-workflows` public or configure image-pull credentials
for the namespace so the cluster can pull it.

To deploy a specific image, change `images` in
`deploy/kubernetes/kustomization.yaml` (for example to a commit SHA tag). Add
an Ingress or Gateway for your cluster to expose the Service outside it. Each
pod runs one process (`WEB_CONCURRENCY=1`); scale with replicas rather than
workers. `KEEP_ALIVE_TIMEOUT_MS` is set to 65000, above the 60-second idle
timeout used by many load balancers; adjust it to yours. The CI workflow checks
that the manifests build with `kubectl kustomize`; it does not deploy them to a
cluster.

## Test

```sh
npm test
```

Uses Node's built-in test runner. The [CI](.github/workflows/ci.yml) workflow
runs the tests and the benchmark on Node.js 18, 20, 22 and 24 for every pull
request and every push to `main`.

## Benchmark

To measure how quickly and reliably the local server returns the page files, run:

```sh
npm run bench
```

The script starts `server.js` on a free port and requests `/`, `/styles.css`,
`/app.js`, `/versions.js`, `/runner.js` and `/nl2flow.js` 500 times each, with 10 requests in flight at a time. For each
path it prints the number of successful responses, latency percentiles
(p50/p95/p99/max) and requests per second. A request succeeds only if it returns
status 200 with a non-empty body. If any request fails, the script exits with a
non-zero code. Set `BENCH_REQUESTS` and `BENCH_CONCURRENCY` to change the number
of requests and how many run at once. Results depend on the machine. The script
measures only the local Node server, not GitHub Pages or how long the browser
takes to render the page.

## Publish to GitHub Pages

The [Deploy to GitHub Pages](.github/workflows/pages.yml) workflow publishes
`index.html`, `styles.css`, `app.js`, `versions.js`, `runner.js` and `nl2flow.js` to
<https://charles2ke.github.io/Open-Workflows/> whenever `main` is updated. You
can also run it manually from the Actions tab. Before the first deployment, open
the repository's **Settings → Pages** and set **Build and deployment → Source**
to **GitHub Actions**. GitHub Pages sometimes reports “Deployment failed, try
again later”, so the workflow retries the deployment once. If it still fails,
open the failed run in the Actions tab and choose **Re-run jobs**. If you add
another file that the page loads, add it to both the workflow and `server.js`.

## Using the studio

The studio uses a dark theme by default. If your system prefers a light theme,
the studio starts in light mode instead. Use the sun or moon button in the top
bar to switch themes. Your choice is saved in this browser.

![Workflow editor in light theme](docs/screenshots/editor-light.png)

Select a canvas step to edit, reorder, or delete it. Add a step using the canvas
button, or describe a change to the assistant below the canvas (see
[Natural language to flows](#natural-language-to-flows-nl2flow)). Run a workflow to preview its output, inspect run history
and monitoring metrics, or use Evaluations to check its basic structure.

| Add a step | NL2Flow assistant |
| --- | --- |
| ![Add a step dialog with trigger, agent, condition and action choices](docs/screenshots/add-step.png) | ![NL2Flow assistant after adding a notification step from an instruction](docs/screenshots/assistant.png) |

### Natural language to flows (NL2Flow)

Type an instruction in the assistant box below the canvas and press Enter. The
assistant can create, read, update and delete (CRUD) steps, and shows what it
did, or why it could not, under the box:

| Operation | Examples |
| --- | --- |
| Create | “add a condition”, “add a notification to Sales after step 2”, “insert a summary at the start”, “add a condition called "Has text" before the action”, “create a trigger, a summary and a check, then a notification to Support” |
| Read | “show the steps”, “what does step 2 do?”, “select the condition” |
| Update | “rename step 2 to Triage”, “rename the workflow to Daily digest”, “set the destination of step 4 to Sales team”, “change the instructions of the summary to translate to French”, “move the condition up”, “move step 4 after step 1” |
| Delete | “delete the last step”, “remove step 3”, “delete the second condition” |

Steps are found by name, number (“step 2”, “2nd”), position (“first”, “last”)
or type (“the condition”, “the notification”); “the second condition” means the
second condition step. Put a name in double quotes if it contains words such as
“to”, “after” or “before”. If an instruction is ambiguous, for example two steps
match, nothing changes and the assistant asks you to be more specific. Changes
are saved like any other edit; to undo one, restore a version you saved earlier.

![NL2Flow assistant listing the steps of the workflow](docs/screenshots/nl2flow.png)

The assistant matches keywords and simple phrases in `nl2flow.js` (covered by
`test/nl2flow.test.js`); it does not call an AI model.

### Phones and tablets

The studio adapts to the screen size. Below 760 pixels wide, the sidebar is
hidden (the tabs give access to every section), the step details panel moves
below the canvas, the heading buttons share the full width and the tabs scroll
sideways. On screens 420 pixels wide or less, the breadcrumb shows only the
workflow name. Text fields use a 16-pixel font on touch screens so the browser
does not zoom in when you type. The layout has been checked for horizontal
overflow at 320, 375, 768, 1024 and 1440 pixels wide.

| Canvas | Step details | Live test |
| --- | --- | --- |
| ![Workflow canvas on a phone](docs/screenshots/mobile-editor.png) | ![Step details and assistant on a phone](docs/screenshots/mobile-details.png) | ![Live test on a phone](docs/screenshots/mobile-test.png) |

### Performance

- **Fonts load in parallel.** `index.html` connects to Google Fonts early and
  loads the font stylesheet alongside `styles.css`, instead of `styles.css`
  importing it, which made the browser wait for one file before requesting the
  next. Text is shown in a system font until the web fonts arrive.
- **Typing stays fast.** Edits to a step's name, description or instructions
  are saved 300 ms after you stop typing, rather than on every keystroke, and
  any pending change is saved when the page is hidden or closed. Other changes,
  such as adding, moving or deleting a step, are saved immediately. In one
  measurement in headless Chromium, with a saved workflow of 40 steps, 100 runs
  and 30 versions, 200 keystrokes in a step field took about 2 seconds of script
  time before this change and under 5 ms after it. Results depend on the device
  and how much is saved.
- **Live test redraws once per frame.** While you type in **Live test**, the
  results are redrawn at most once per screen refresh.
- **Lighter effects.** The large panels no longer blur what is behind them
  (only the top bar, sidebar, zoom controls and dialog backdrop do), and the
  animated step connectors move with GPU-friendly transforms. If your system
  asks for reduced motion, animations and transitions are turned off.

### Live test

Open **Live test** to try the workflow with different input without changing it.
The test input starts with the trigger's sample feedback. As you type, the
workflow runs again and shows what each step produced, whether a condition
passed or stopped the run, which steps were skipped, and the final output.
**Use sample feedback** puts the trigger's sample back. Live tests use the same
local preview logic as **Run workflow** but are not added to run history or
monitoring, and the test input is not saved. The run logic lives in `runner.js`
and is covered by `test/runner.test.js`.

![Live test showing each step's output for the sample feedback](docs/screenshots/live-test.png)

### Live debugging

The **Debugger** in **Live test** runs the workflow one step at a time so you
can see where a result comes from:

- **Breakpoints:** click the circle next to a step to pause before it runs.
  Click it again to remove the breakpoint.
- **Start debugging** pauses at the first breakpoint, or before the first step
  if no breakpoints are set. **Step** runs the next step, **Continue** runs to
  the next breakpoint or the end, **Restart** starts again and **Stop
  debugging** returns to the normal live test.
- While debugging, each step shows the input it received and the output it
  produced. The step the run is paused at is highlighted, later steps are
  **Pending**, and **Variables** shows the current `feedback` and `output`.
- Debugging is live: if you change the test input while paused, the run is
  repeated up to the same step with the new input.

Breakpoints and the debugger position are kept only while the page is open;
they are not saved. Pausing is handled by `runSteps` in `runner.js` (the
`limit` option) and `nextPause`, both covered by `test/runner.test.js`.

![Debugger paused at a breakpoint on the condition step](docs/screenshots/debugger.png)

### Embed the canvas

To show the workflow canvas inside another web page, select the **</>** button
in the top bar and choose **Copy code**, then paste the code into the page. The
code is an `<iframe>` that loads the studio with `?embed` added to its address,
for example:

```html
<iframe src="https://charles2ke.github.io/Open-Workflows/?embed" title="Open Workflows canvas" width="100%" height="640" style="border:0;max-width:100%"></iframe>
```

![Embed dialog with the iframe code and a Copy code button](docs/screenshots/embed-code.png)

The embedded page shows only the canvas, filling the frame: the steps, the
**Add a step** button and the zoom controls. The sidebar, top bar, workflow
title and buttons, tabs, step details panel and assistant are hidden, so
visitors can select steps, add steps and zoom, but cannot edit a step's text,
run the workflow or open version history from the embed. Add `&theme=light` or
`&theme=dark` to the address to choose a theme; otherwise it follows the
visitor's system setting. The canvas adapts to the width of the frame, so the
same code works on desktop, tablet and phone screens.

Steps added in an embedded canvas are saved in the visitor's browser, like the
full studio. Most current browsers keep this storage separate for each site
that embeds the canvas. If a browser blocks storage in embedded frames, the
canvas still works but changes are lost when the page is closed.

![Workflow canvas embedded in another page](docs/screenshots/embedded.png)

### Version history

Use **Version history** to manage changes to a workflow:

- **Save a version** with an optional note (up to 140 characters) describing
  what changed. Versions are numbered in order, and numbers are never reused,
  even after a version is deleted. Saving is skipped when nothing has changed
  since the current version.
- **See what changed.** The dialog shows whether the workflow has unsaved
  changes since the version it was last saved as or restored from, and each
  version lists how it differs from the version before it: steps added,
  removed, edited or reordered. Open **Compare with current workflow** to see
  which steps differ from the workflow you are editing.
- **Restore a version** to replace the workflow with it. If the workflow has
  unsaved changes, they are first saved as a new version with the note
  “Automatic backup before restoring version N”, so restoring never loses work.
- **Delete** versions you no longer need.

![Version history with a saved version, unsaved changes and a comparison](docs/screenshots/version-history.png)

The 30 most recent versions are kept. The version-management logic lives in
`versions.js` and is covered by `test/versions.test.js`.

| Run history | Evaluations | Monitoring |
| --- | --- | --- |
| ![Run history showing a completed local preview run](docs/screenshots/run-history.png) | ![Evaluations showing passed structure checks](docs/screenshots/evaluations.png) | ![Monitoring dashboard with run metrics and recent activity](docs/screenshots/monitoring.png) |

Screenshots are stored in [`docs/screenshots`](docs/screenshots). Most show
the default demo workflow after one run; the version history screenshot shows
one saved version followed by an edit, and the phone screenshots show the demo
before any run. They were taken with Playwright in Chromium at 1440×900 (phone
screenshots at 390×844), so the embed code shows a local address.

The studio itself is a local prototype, not a distributed execution service: scaling the server (see [Production deployment](#production-deployment)) serves the page to more visitors but does not share workflows between them. Workflows,
versions and runs are saved in the current browser's local storage and can be
lost if browser data is cleared. The NL2Flow assistant recognizes a
small set of keywords and phrases; it does not call an AI model. Runs use sample feedback
and a deterministic text summary, conditions check for non-empty text, and
actions prepare output without sending messages or contacting external services.
Agent instructions, condition labels and destination labels are descriptive;
they do not configure external integrations or change the preview logic.

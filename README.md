# Open Workflows

[![Sponsor](https://img.shields.io/badge/Sponsor-charles2ke-ea4aaa?logo=githubsponsors)](https://github.com/sponsors/charles2ke)

A browser-based workflow studio for automating repetitive tasks. Design and test
workflows in the browser; run them for real, on webhooks and schedules, by
turning on [automation](#automation) on your own server.

![Workflow editor with the canvas and step details panel](docs/screenshots/editor.png)

## Architecture

```mermaid
flowchart TB
  subgraph Browser["Visitor's browser"]
    direction LR
    page["index.html + styles.css"]
    app["app.js<br/>UI, canvas, assistant"]
    panels["panels.js<br/>library, sharing, runs, automation"]
    modules["Plain modules, no UI<br/>schema, runner, sandbox, cron, history,<br/>templates, versions, memory, nl2flow"]
    storage[("localStorage<br/>workflows, versions,<br/>runs, memory, theme")]
    page --> app
    app <--> panels
    app --> modules
    panels --> modules
    app <--> storage
  end

  fonts["Google Fonts"]
  pages["GitHub Pages"]
  subgraph Node["server.js (Node.js, no dependencies)"]
    assets["Page files in memory<br/>identity, gzip, Brotli"]
    ops["/healthz, /readyz, /metrics"]
    automation["automation.js + integrations.js<br/>optional: /api, /hooks, schedules"]
    data[("DATA_DIR<br/>published workflows, runs,<br/>encrypted credentials")]
    automation <--> data
  end
  lb["Load balancer or<br/>Kubernetes Service"]

  Browser -- "page files" --> pages
  Browser -- "page files" --> lb
  Browser -- "web fonts" --> fonts
  lb --> assets
  lb -. "probes, scrapes" .-> ops
  Browser -- "publish, runs (with token)" --> automation
  services["HTTP APIs, Slack,<br/>SMTP, AI model"]
  automation --> services
```

Open Workflows is a static web app with an optional automation server. The
browser loads `index.html`, `styles.css` and classic scripts. `app.js` and
`panels.js` draw the studio; the other scripts are plain modules with no UI:

| File | Purpose |
| --- | --- |
| `schema.js` | Step types and settings, structure checks, export, import and share links |
| `runner.js` | Runs and debugs workflows; used by the page and the automation server |
| `sandbox.js` | Interpreter for the JavaScript of Code steps |
| `cron.js` | Schedules |
| `history.js` | Undo and redo |
| `templates.js` | Template gallery |
| `versions.js`, `memory.js`, `nl2flow.js` | Version history, workflow memory, the assistant |
| `automation.js`, `integrations.js` | Server only: published workflows, runs, credentials and outgoing requests |

Everything a visitor creates is kept in their browser's local storage. Nothing
is sent to a server unless the visitor connects to an automation server and
publishes a workflow or uses its AI model. The page files are served either by
GitHub Pages or by `server.js`, which keeps them in memory and adds health,
readiness and metrics endpoints. Without automation, any number of stateless
copies can run in containers or on Kubernetes behind a load balancer (see
[Production deployment](#production-deployment)).

## Run locally

Requires Node.js 22 or newer. From the repository directory, run:

```sh
npm start
```

Open <http://localhost:3000>. Set `PORT` to use a different port.

## Server

`server.js` has no dependencies. It serves only the page files listed at the top
of `server.js`; every other path returns 404, including `/api` and `/hooks`
unless [automation](#automation) is on.

- **From memory:** it reads the files once at startup and keeps identity, gzip
  and Brotli versions in memory. Clients that send `Accept-Encoding` get the
  smallest version they accept. Restart the server after you change a file.
- **Caching:** responses include an `ETag` and `Cache-Control: no-cache`, so
  browsers revalidate and get `304 Not Modified` when nothing has changed.
- **Methods:** only `GET` and `HEAD` are allowed for pages; other methods return `405`.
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

## Automation

Automation runs published workflows on your server, even when no browser is
open. It is off by default and is not available on GitHub Pages. To turn it on:

```sh
umask 077
mkdir -p "$HOME/.config/open-workflows"
chmod 700 "$HOME/.config/open-workflows"
test -e "$HOME/.config/open-workflows/automation-token" ||
  openssl rand -hex 24 >"$HOME/.config/open-workflows/automation-token"
test -e "$HOME/.config/open-workflows/credentials-key" ||
  openssl rand -hex 24 >"$HOME/.config/open-workflows/credentials-key"
chmod 600 "$HOME/.config/open-workflows/automation-token" \
  "$HOME/.config/open-workflows/credentials-key"
```

The setup above generates each value separately and saves it outside the
repository, with private permissions, only if that value does not already exist.
Do not commit either file. Use the automation token to connect from the
**Automation** tab; keep the credentials key somewhere private as well, because
credentials cannot be decrypted without it.

Reuse the saved values whenever you start the server:

```sh
export AUTOMATION_TOKEN="$(cat "$HOME/.config/open-workflows/automation-token")"
export CREDENTIALS_KEY="$(cat "$HOME/.config/open-workflows/credentials-key")"
DATA_DIR=./data npm start
```

To connect in the browser, print and copy the automation token:

```sh
cat "$HOME/.config/open-workflows/automation-token"
```

Do not paste or share the displayed token in chat, screenshots, issue reports or
other public places. Enter it only in the **Automation** tab.

Then open the **Automation** tab, enter the automation token, and select
**Publish this workflow**.

| Setting | Meaning |
| --- | --- |
| `AUTOMATION_TOKEN` | Turns automation on. At least 16 characters. Anyone with it can publish and run workflows and use the stored credentials. |
| `DATA_DIR` | Required. Folder for published workflows, runs and credentials. Only one server process may use it. |
| `CREDENTIALS_KEY` | At least 16 characters. Needed to store credentials. |
| `ALLOW_PRIVATE_NETWORK` | Set to `true` to let workflows reach private and local addresses. |

![Automation tab with a published webhook workflow and stored credentials](docs/screenshots/automation.png)

- **Triggers.** In the trigger's step details choose **When a webhook is
  called** or **On a schedule**. A webhook gets a secret address when it is
  published; send it a `POST` request and the request body becomes the input.
  It answers `202` with the run's ID. Schedules use five-field cron expressions
  in **UTC**. Times that pass while the server is stopped are skipped.
- **Actions.** An Action step can send an HTTP request, post to Slack (incoming
  webhook) or send an email (SMTP). Previews in the browser never send anything.
- **Runs** appear in **Run history** with the input, output, tries and errors of
  every step. Approvals are answered there too. A server decision is rejected
  if another operator has already advanced the run; refresh the run history
  before deciding on the next approval. API clients must send the displayed
  run's `waiting.occurrenceId` as `occurrenceId` with each decision. The latest
  200 finished runs are kept, and long step texts are shortened. A run retains up
  to 256,000 serialized characters of action responses for replay, even when it
  has no Approval step, plus bounded space for decisions and replay bookkeeping.
  A response over that limit is reported as an action failure, although the
  action may already have been performed.
  Runs of one workflow happen one at a time.
- **Restarts.** Runs waiting for approval continue after a restart. A run that
  was interrupted is marked **Failed** and is not repeated, so an action never
  happens twice by surprise. Runs that had not started yet start after the restart.
- **Agent steps** use the same simple text summary as in the browser. They do
  not call an AI model.
- **AI assistant (optional).** Save a credential of the type **AI assistant**
  with the address of an OpenAI-compatible chat completions API, a model and
  your key. A checkbox under the assistant box then sends your instruction and
  the open workflow to that model. It suggests changes, or asks a question if the
  instruction is unclear; nothing changes until you select **Apply**. If the
  workflow changes before you apply the suggestion, ask the assistant again.

With Docker, mount a volume at `/data`:

```sh
docker run --rm -p 3000:3000 --read-only --cap-drop ALL -v open-workflows:/data \
  -e DATA_DIR=/data -e AUTOMATION_TOKEN -e CREDENTIALS_KEY open-workflows
```

Run exactly one copy with one process: the server refuses to start automation
with `WEB_CONCURRENCY` above 1. The Kubernetes base in this repository runs
several replicas and leaves automation off.

### Security

- **Where credentials live.** Only on the automation server, in `DATA_DIR`,
  encrypted with AES-256-GCM using a key derived from `CREDENTIALS_KEY`. Keep
  that key apart from backups of the folder. The API lists names and types but
  never returns values. Workflows refer to credentials by name, so exported
  files, share links and local storage do not contain them. Text you type
  directly into a step, such as a key in a request body, *is* part of the
  workflow: use a credential instead.
- **The automation token** is kept in the page's memory only and is forgotten
  when the page is reloaded.
- **Use HTTPS** in front of the server when it is reachable from other machines.
  The token, credentials and webhook addresses are sent to it.
- **Webhook addresses are secrets.** Anyone who has one can start the workflow.
- **Outgoing requests.** Private and local addresses are blocked unless
  `ALLOW_PRIVATE_NETWORK` is on, redirects are not followed, and an HTTP
  credential is only sent to the server address saved with it. Credentials,
  Slack webhooks and AI keys require HTTPS, except when private networking is
  enabled and the destination resolves to a private or local address. Referenced URL
  path segments must not resolve to an empty value, `.` or `..`.
- **Run data is not encrypted.** Inputs and outputs are stored as plain JSON in
  `DATA_DIR`; protect the folder.
- **Code steps** run in an interpreter that can reach only the workflow's
  values, with limits on work and size.

## Production deployment

Without automation, the server keeps no state between requests: workflows, versions and runs are
saved in each visitor's browser, not on the server. Any number of copies can
run behind a load balancer without shared storage or sticky sessions, so you
scale it by adding instances.

### Container image

```sh
docker build -t open-workflows .
docker run --rm -p 3000:3000 --read-only --cap-drop ALL open-workflows
```

The [`Dockerfile`](Dockerfile) copies only the page files, the server files and
`package.json` into the official `node:26-alpine` image, runs as the
unprivileged `node` user and checks `/readyz` with a Docker `HEALTHCHECK`. The
server writes nothing to disk unless automation is on, so the container works with a read-only file
system. The [Container](.github/workflows/container.yml) workflow builds the
image and smoke-tests it (health check, page, metrics and a clean stop) for
every pull request. Docker Hub often rate-limits shared CI runners, so the
workflow builds from the same official image through Google's mirror
(`--build-arg NODE_IMAGE=mirror.gcr.io/library/node:26-alpine`); you can pass
that build argument locally too. On every push to `main` and on a weekly
schedule, it pulls the current base, tests and publishes the image to
`ghcr.io/charles2ke/open-workflows`, tagged with the commit SHA and `latest`.
Both tags can be overwritten by rebuilds. For reproducible deployments and
rollbacks, use the published package digest
(`ghcr.io/charles2ke/open-workflows@sha256:...`) instead. To roll out a
refreshed base image, select the digest from the latest successful Container
run in GitHub Packages and update the deployment's image reference to that
digest; deployments pinned to an older digest do not update automatically.
GitHub automatically disables scheduled workflows in public repositories after
60 days without repository activity, so the weekly refresh can stop during
inactivity. If that happens, open **Actions → Container**, enable the workflow
if GitHub disabled it, then choose **Run workflow** to refresh the image
manually. A push to `main` also runs the workflow.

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
`deploy/kubernetes/kustomization.yaml` to replace `newTag` with the published
`digest: sha256:...`. Add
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
runs the tests and the benchmark on Node.js 22, 24 and 26, and the
[UI benchmark](#ui-benchmark) on Node.js 26, for every pull request and every
push to `main`.

## Production readiness

| Checklist item | Status |
| --- | --- |
| Dependencies current and vulnerabilities resolved | The app has no npm runtime dependencies. Dependabot monitors GitHub Actions and npm development dependencies; CodeQL scanning runs on pull requests. The container is rebuilt weekly against the current Node base. |
| Dependency versions pinned/locked | CI actions are pinned to commit SHAs and Playwright is locked in the npm lockfile; Dependabot checks both for updates. Node versions and image tags are maintained manually. |
| CI build, lint and tests on pull requests | Partial: CI runs unit tests and server benchmarks on Node.js 22, 24 and 26; the container workflow builds and smoke-tests the image and validates Kubernetes manifests. No linter is configured. |
| Core-path coverage; no failing or skipped tests | Done: built-in Node tests cover the workflow logic, persistence/version helpers, HTTP behavior and shutdown. CI fails on test failures; no tests are intentionally skipped. |
| Secrets management | Optional automation uses a token and can store encrypted credentials; see [Automation](#automation). The browser loads Google Fonts without credentials; publishing uses GitHub's `GITHUB_TOKEN` secret. |
| Authentication, authorization and input validation | The app has no user accounts. Optional automation uses a shared token for its API; see [Automation](#automation) for its security limitations. The server allowlists assets and methods and applies security headers; restrict `/metrics` at the ingress if needed. |
| Dependency and code scanning | Done: Dependabot checks GitHub Actions and npm manifests; CodeQL scanning is enabled for pull requests. |
| Observability | Partial: `/healthz`, `/readyz`, and `/metrics` provide health, readiness and Prometheus metrics; the server logs request and worker errors to standard error, but does not use structured logging. |
| Configuration and environments | Supported server environment variables and deployment settings are documented above. Optional automation stores data in `DATA_DIR`. |
| Setup, architecture, deployment, contribution, license and security docs | Done: see this README, [CONTRIBUTING.md](CONTRIBUTING.md), [LICENSE](LICENSE), and [SECURITY.md](SECURITY.md). |
| Release process | Done: [CONTRIBUTING.md](CONTRIBUTING.md) documents semantic versioning, changelog updates and Git tags; deploy by published image digest instead of mutable tags. |
| Bit-for-bit reproducible builds | N/A: the app has no compiled artifacts; container builds intentionally track patched upstream Node images and GitHub-hosted runners, so rebuilding a commit is not guaranteed to produce identical bytes. |
| Timeouts, retries, graceful shutdown and load sanity | Done: the server has request/connection timeouts and graceful shutdown; GitHub Pages retries deployment once; CI runs server and UI benchmarks. |
| Separate dev/stage/prod environments, error tracking | Environments are deployment concerns; external error tracking could expose workflow data. The browser loads fonts from Google Fonts. |

## Benchmark

To measure how quickly and reliably the local server returns the page files, run:

```sh
npm run bench
```

The script starts `server.js` on a free port and requests every page file 500
times each, with 10 requests in flight at a time. For each
path it prints the number of successful responses, latency percentiles
(p50/p95/p99/max) and requests per second. A request succeeds only if it returns
status 200 with a non-empty body. If any request fails, the script exits with a
non-zero code. Set `BENCH_REQUESTS` and `BENCH_CONCURRENCY` to change the number
of requests and how many run at once. Results depend on the machine. The script
measures only the local Node server, not GitHub Pages or how long the browser
takes to render the page.

### UI benchmark

To measure how quickly the studio responds with large workflows, install the
locked development dependency and Chromium, then run the UI benchmark:

```sh
npm ci
npx playwright install chromium
npm run bench:ui
```

`bench-ui.js` starts `server.js` on a free port and opens the studio in headless
Chromium at 1440×900 with a saved workflow of 50, 100 and 150 steps, 100 runs
and 30 versions. For each size it repeats common actions 10 times: selecting,
renaming, moving, adding and deleting a step, zooming, asking the assistant to
show the steps, opening version history, running the workflow, switching tabs,
typing in **Live test** and stepping through the debugger. It also loads the
page three times. For each action it prints two medians:

- **work ms:** time for the action's script, style and layout work.
- **next frame ms:** time until the next frame is drawn, which is closer to what
  you notice. It is rounded up to the display's frame rate (about 16.7 ms).

It also prints the slowest work time. The script checks the results as it goes:
the canvas must show the right number of steps after loading, adding and
deleting, the step name on the canvas must match the name field, version
history must list 30 versions, the live test must list every step, the changes
must be saved, and the page must not throw an error. If a check fails, the
script exits with a non-zero code.

Settings:

- `BENCH_UI_STEPS`: comma-separated workflow sizes. The default is `50,100,150`.
- `BENCH_UI_REPEAT`: how many times to repeat each action. The default is 10.
- `BENCH_UI_CPU_THROTTLE`: slow the CPU down, for example `4` for 4× slower, to
  approximate a mid-range phone.
- `BENCH_UI_BUDGET_MS`: fail if an action's median work time (page load not
  included) is above this many milliseconds.
- `CHROME_PATH`: use another Chromium or Chrome executable.

The CI workflow runs the UI benchmark on Node.js 26 with a 100 ms budget, so it
fails only on large slowdowns.

Median work time in milliseconds with the CPU slowed down 4×, before and after
the optimizations listed under [Performance](#performance). Measured once in
headless Chromium 161 on the development container; results vary between runs
and machines.

| Action | 50 steps before → after | 100 steps before → after | 150 steps before → after |
| --- | --- | --- | --- |
| Load page (until the load event) | 150 → 112 | 201 → 185 | 293 → 175 |
| Select a step | 31 → 8 | 57 → 9 | 84 → 11 |
| Move a step | 40 → 11 | 68 → 12 | 100 → 15 |
| Add a step | 51 → 31 | 112 → 33 | 139 → 39 |
| Delete a step | 39 → 19 | 65 → 21 | 87 → 26 |
| Zoom | 42 → 22 | 61 → 24 | 79 → 29 |
| Assistant: show the steps | 29 → 7 | 52 → 7 | 71 → 9 |
| Open version history | 51 → 43 | 69 → 51 | 85 → 60 |
| Run workflow | 69 → 30 | 85 → 34 | 104 → 34 |
| Open the editor | 37 → 15 | 49 → 17 | 67 → 22 |
| Debugger: step | 16 → 16 | 30 → 31 | 39 → 43 |

Without CPU slowdown, every action except page load took a median of 11 ms or
less at 150 steps after the changes. The live test and debugger were not
changed: their time still grows with the number of steps.

## Publish to GitHub Pages

The [Deploy to GitHub Pages](.github/workflows/pages.yml) workflow publishes
the page files to
<https://charles2ke.github.io/Open-Workflows/> whenever `main` is updated. You
can also run it manually from the Actions tab. Before the first deployment, open
the repository's **Settings → Pages** and set **Build and deployment → Source**
to **GitHub Actions**. GitHub Pages sometimes reports “Deployment failed, try
again later”, so the workflow retries the deployment once. If it still fails,
open the failed run in the Actions tab and choose **Re-run jobs**. If you add
another file that the page loads, add it to the workflow, `server.js`, `Dockerfile`, `.dockerignore`,
`bench.js` and `test/server.test.js`.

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
| ![Add a step dialog with step and flow choices](docs/screenshots/add-step.png) | ![NL2Flow assistant after adding a notification step from an instruction](docs/screenshots/assistant.png) |

Undo and redo with the buttons above the canvas or Ctrl+Z and Ctrl+Shift+Z.
Inside a text field, Ctrl+Z undoes typing in that field. Undo covers the
workflow's name and steps until the page is reloaded or another workflow is opened.

### Library, templates and sharing

- **Library** lists the workflows in this browser. Search by name or tag, and
  open, tag, duplicate or delete them. Each has its own versions, runs and memory.
- **Templates** add a working example: a daily digest, feedback triage with a
  branch, an approval reminder, orders from a webhook with an error path, and a
  report that uses a sub-workflow.
- **Share** exports a JSON file or makes a link. Both include the steps and any
  sub-workflows, but not runs, versions, memory or credentials. The link holds
  the whole workflow after `#`, so it is not sent to the web server.
- **Import** checks the whole file first. A damaged or invalid file is rejected
  and nothing changes. An imported workflow is always added as a new one.

![Workflow library with search, tags and templates](docs/screenshots/library.png)

### Conditions, branches, loops and other steps

| Step | What it does |
| --- | --- |
| Condition | Tests a value: is (not) empty, equals, contains, greater or less than, or matches a regular expression. If it does not pass, the workflow stops or takes the **Otherwise** path. |
| Branch | Adds a condition with **Otherwise** and **Merge**. |
| Loop | Runs the steps up to its **Merge** once per item of a JSON list or per line (up to 100). Use `{{item}}` and `{{index}}`. |
| Code | Transforms data with a subset of JavaScript, for example `return input.toUpperCase();`. It can read `input`, `feedback`, `item`, `vars` and `steps`. |
| Approval | Waits in **Run history** until a person approves or rejects. |
| Sub-workflow | Runs another workflow from the library by name. |
| Error path | The steps after it run only when a step above fails. |

**References.** Text settings can use earlier results: `{{feedback}}`,
`{{output}}` (the previous step), `{{step_name}}`, `{{step_name.field}}` for a
field of a JSON result, or a name chosen under **Save output as variable**. Open
**Use results of other steps** in the step details to insert one.
Step metadata such as `output`, `input`, `status`, `error` and `children` takes
precedence over a same-named JSON field. To address JSON explicitly, use
`{{step_name.output.field}}`, for example `{{fetch.output.id}}`.

**Errors.** Outgoing actions can retry (the wait doubles each time), and steps
that can fail can continue despite an error. Otherwise the error path runs, with
`{{error.step}}` and `{{error.message}}`. To try this without a server, set
**In previews** of an action to fail once or always. Retries apply to individual
outgoing actions, not to an entire sub-workflow, so earlier actions are not repeated.
Deleting an Error path also deletes its handler steps.

Steps with a problem, such as a missing Merge, are marked on the canvas and
listed under **Evaluations**.

![Feedback triage workflow with a branch](docs/screenshots/branch.png)

### Natural language to flows (NL2Flow)

Type an instruction in the assistant box below the canvas and press Enter. The
assistant can create, read, update and delete (CRUD) steps, and shows what it
did, or why it could not, under the box:

| Operation | Examples |
| --- | --- |
| Create | “add a condition”, “add a notification to Sales after step 2”, “insert a summary at the start”, “add a condition called "Has text" before the action”, “create a trigger, a summary and a check, then a notification to Support”, “add a memory step after step 2” |
| Read | “show the steps”, “what does step 2 do?”, “select the condition” |
| Update | “rename step 2 to Triage”, “rename the workflow to Daily digest”, “set the destination of step 4 to Sales team”, “set the key of step 3 to Weekly digest”, “change the instructions of the summary to translate to French”, “move the condition up”, “move step 4 after step 1” |
| Delete | “delete the last step”, “remove step 3”, “delete the second condition” |

Steps are found by name, number (“step 2”, “2nd”), position (“first”, “last”)
or type (“the condition”, “the notification”); “the second condition” means the
second condition step. Put a name in double quotes if it contains words such as
“to”, “after” or “before”. If an instruction is ambiguous, for example two steps
match, nothing changes and the assistant asks you to be more specific. Changes
are saved like any other edit; use **Undo** to go back.
It can also add branches, loops, approvals, code steps and an error path (“add a branch”, “add a loop”).

![NL2Flow assistant listing the steps of the workflow](docs/screenshots/nl2flow.png)

The assistant matches keywords and simple phrases in `nl2flow.js` (covered by
`test/nl2flow.test.js`); it does not call an AI model unless you connect one (see
[Automation](#automation)).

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
- **The canvas updates only what changed.** Selecting, renaming, moving,
  adding or deleting a step updates that step's box on the canvas instead of
  rebuilding every step, and zooming no longer redraws the canvas or the step
  details. Steps scrolled out of view are skipped when the browser lays out
  and draws the page (`content-visibility: auto`).
- **Saving does not rewrite versions.** Saved versions are kept under their own
  key in local storage (`open-workflows-v1-versions`) and are written only when
  a version is saved, restored or deleted. Before, every edit rewrote all 30
  snapshots; for a 150-step workflow that was about 850 KB per save. Workflows
  saved in the older single-key format are moved over on the next save; if the
  browser has no room for the move, the studio keeps saving in the older
  format.
- **Dates are formatted with one shared formatter**, which makes run history,
  monitoring and version history faster to draw.
- **Damaged saves still load.** Steps with an unknown type, entries that are
  not objects and versions without steps are skipped when the page loads, and
  dates that cannot be read show as “Unknown date”, instead of stopping the
  studio from loading.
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
monitoring, do not change [workflow memory](#workflow-memory), and the test
input is not saved. The run logic lives in `runner.js`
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
  **Pending**, and **Variables** shows `feedback`, `output`, the current
  loop item, named variables and the result of every finished step. Each round
  of a loop is listed separately.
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

### Workflow memory

A workflow can remember values from one run to the next, for example the last
summary it produced:

- **Memory steps.** Add a **Memory** step (with **Add a step**, or tell the
  assistant “add a memory step after step 2”) and set its **Memory key**, such
  as `Last summary`. When you select **Run workflow**, the step saves the output
  of the step before it under that key, replacing the value saved before, and
  passes the output on unchanged. Its result shows the value that was saved
  before, or `(none)` the first time. Keys are matched without regard to case.
- **Approvals in the browser.** Values saved before an **Approval** step are
  stored when the run starts to wait, even if it is later rejected. Answering the
  approval does not save them again, so newer values are not replaced.
- **Live test and debugging** show what a Memory step would save and the value
  saved before, but do not change memory, so you can test freely.
- **Manage memory** in the **Memory** tab: see each key, its value and when it
  was last updated; save a value yourself (a new key, or **Edit** an existing
  one); **Delete** a key; or **Clear memory** to remove everything.
- **Limits.** Memory keeps up to 50 keys of up to 40 characters, with values of
  up to 1,000 characters; longer values are shortened. When memory is full,
  saving a new key removes the key that was updated longest ago.
- **On the automation server,** a published workflow has its own memory, separate
  from the one in the browser. Values written before an Approval step are saved
  when the run waits. Resuming keeps the run's original memory snapshot for
  replay but does not save those earlier writes again over newer runs' values.

Memory is saved with the workflow in this browser, is not part of saved
versions (restoring a version does not change it) and is cleared when you
reset the demo. The memory logic lives in `memory.js` and is covered by
`test/memory.test.js`; Memory steps are run by `runner.js`.

![Memory tab listing remembered values](docs/screenshots/memory.png)

### Run history and replay

**Run workflow** adds a preview to **Run history**. **Details** shows the input
and output of each step, for the latest 10 runs and those waiting for approval.
**Replay** runs the current version of the workflow again with the same or
edited input, or opens that input in **Live test**. Approval decisions are tied
to the displayed prompt. If another tab advances the run first, refresh run
history before deciding on its next approval.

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

## Limits

Workflows, versions and runs are saved in the current browser and can be lost if
its data is cleared: export the ones you want to keep. In the browser, runs are
previews that contact no external service. Publishing to an automation server
copies the workflow; later edits take effect there after **Publish changes**.
Scaling the page server does not share workflows between visitors. Automation
has one shared token and no user accounts, and runs in a single process.
Agent instructions and condition notes are descriptive and do not change how a
step runs.

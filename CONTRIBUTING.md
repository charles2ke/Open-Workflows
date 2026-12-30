# Contributing

## Development

Install a maintained Node.js LTS release (22 or newer) and run the app with:

```sh
npm start
```

Before opening a pull request, run:

```sh
npm test
npm run bench
```

The test suite uses Node's built-in test runner. The app has no npm runtime
dependencies; Playwright is a development dependency for the optional UI benchmark.
Keep changes focused, add tests for behavior changes, and update the README when
user-facing behavior or deployment requirements change.

## Pull requests and releases

Pull requests should pass the CI and container workflows. Use semantic versioning
for releases and add user-visible changes under `Unreleased` in
[CHANGELOG.md](CHANGELOG.md). When releasing, move those entries under the new
version and date. Run `npm version 1.2.3 --no-git-tag-version` (replacing
`1.2.3` with the release version) to update `package.json` and
`package-lock.json`, commit those changes with the
changelog, then create a matching `vMAJOR.MINOR.PATCH` Git tag. The
container workflow publishes the main-branch image; use its published digest
(`ghcr.io/charles2ke/open-workflows@sha256:...`) for reproducible deployments.
Commit-SHA and `latest` tags can both be overwritten on rebuild.
